// The local backend's GitHub mirror against a fake GitHub (REST API plus a
// bare repository as the remote). See specs/api/http.md § Mirroring
// submissions to GitHub pull requests.

import { execFile } from 'node:child_process';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { openRepo } from 'gitsheets';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { gitsheetsApi, localAuthorize, localBackend, type GithubMirrorOptions, type LocalBackend, type WriteDraft } from '../src/index.js';
import { FakeGithub, FakeRemote, gitIn } from './github-fake.js';
import { makeWriteFixture, type WriteFixture } from './write-fixture.js';

const exec = promisify(execFile);
const TOKEN = 'ghp_MIRRORtest0123456789abcdefABCDEFghij';

let fx: WriteFixture;
let remote: FakeRemote;
let gh: FakeGithub;
let backend: LocalBackend;
let app: FastifyInstance;
let drafts: WriteDraft[];

const json = (res: LightMyRequestResponse): any => JSON.parse(res.body);
const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, headers: { host: 'localhost', 'content-type': 'application/json', ...headers }, payload: JSON.stringify(payload) });
const get = (url: string) => app.inject({ method: 'GET', url, headers: { host: 'localhost' } });

async function setup(github: Partial<GithubMirrorOptions> = {}): Promise<void> {
  fx = await makeWriteFixture();
  remote = await FakeRemote.cloneOf(fx.gitDir);
  gh = await FakeGithub.start(remote);
  gh.tokens.add(TOKEN);
  backend = localBackend({
    gitDir: fx.gitDir,
    github: { repo: 'o/n', token: TOKEN, apiUrl: gh.apiUrl, remote: remote.bare, syncIntervalMs: 0, timeoutMs: 10_000, ...github },
  });
  drafts = [];
  app = Fastify();
  await app.register(gitsheetsApi, {
    backend,
    authorize: localAuthorize,
    beforeWrite: (_r, d) => {
      drafts.push(d);
    },
  });
  await app.ready();
}

afterEach(async () => {
  vi.useRealTimers();
  backend?.close();
  await app?.close();
  await gh?.stop();
  await remote?.cleanup();
  await fx?.cleanup();
});

async function submit(record: Record<string, unknown> = { id: 't1' }, sheet = 'tips', message?: string, headers: Record<string, string> = {}) {
  const res = await post('/v0/submissions', { ...(message !== undefined ? { message } : {}), changes: [{ op: 'upsert', sheet, record }] }, headers);
  expect([200, 201], res.body).toContain(res.statusCode);
  return json(res).submission;
}

/** Make the remote unreachable for the duration of `fn` by moving its repository away. */
async function offline<T>(fn: () => Promise<T>): Promise<T> {
  const away = `${remote.bare}.away`;
  await rename(remote.bare, away);
  try {
    return await fn();
  } finally {
    await rename(away, remote.bare);
  }
}

/** Commit on a branch of the remote as a person would: clone, commit with the library, push. */
async function commitOnRemote(branch: string, fn: Parameters<Awaited<ReturnType<typeof openRepo>>['transact']>[1], message = 'Pushed on GitHub'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'gitsheets-remote-clone-'));
  try {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
    await exec('git', ['clone', '-q', '--bare', remote.bare, join(dir, 'c.git')], { env });
    const clone = await openRepo({ gitDir: join(dir, 'c.git'), branch });
    const person = { name: 'Maintainer', email: 'm@example.org' };
    const res = await clone.transact({ parent: `refs/heads/${branch}`, branch: `refs/heads/${branch}`, message, author: person, committer: person }, fn);
    await exec('git', ['--git-dir', join(dir, 'c.git'), 'push', '-q', remote.bare, `refs/heads/${branch}:refs/heads/${branch}`], { env });
    return res.commitHash!;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const branchOf = (id: string) => `gitsheets/submissions/main/${id}`;

describe('submit', () => {
  it('pushes the branch and opens exactly one pull request with the right head, base, title and body; list and detail carry it', async () => {
    await setup();
    const sub = await submit({ slug: 's1', kind: 'water', name: 'Spring' }, 'places', 'Add the spring @octocat fixes #12\n\nA private note from the visitor.');
    expect(sub.pullRequest).toEqual({ number: 1, url: 'https://github.example/o/n/pull/1', state: 'open' });
    expect(sub.mirror).toEqual({ state: 'ok', error: null });
    expect(gh.prs).toHaveLength(1);
    const pr = gh.prs[0]!;
    expect(pr).toMatchObject({ head: branchOf(sub.id), base: 'main', state: 'open', headSha: sub.commit });
    expect(pr.title).toBe('Add the spring ＠octocat fixes ＃12');
    expect(pr.body).toContain(`submission \`${sub.id}\``);
    expect(pr.body).toContain('- `places` `water/s1`: added');
    expect(pr.body).toContain('opened by the application on behalf of a suggestion');
    expect(pr.body).not.toContain('private note');
    expect(await remote.tip(branchOf(sub.id))).toBe(sub.commit);
    expect(await fx.git('cat-file', 'blob', `refs/gitsheets/github/main/${sub.id}`)).toBe('{"number":1,"url":"https://github.example/o/n/pull/1","state":"open"}');

    // The list with include=changes carries the mirror's members and the changes.
    const [withChanges] = json(await get('/v0/submissions?include=changes')).submissions;
    expect(withChanges).toMatchObject({
      id: sub.id,
      pullRequest: { number: 1, url: 'https://github.example/o/n/pull/1', state: 'open' },
      mirror: { state: 'ok', error: null },
      changes: [{ sheet: 'places', path: 'water/s1', status: 'added' }],
    });
    expect(json(await get('/v0/submissions')).submissions[0]).not.toHaveProperty('changes');

    const listed = json(await get('/v0/submissions')).submissions;
    expect(listed[0]).toMatchObject({ id: sub.id, pullRequest: { number: 1, state: 'open' }, mirror: { state: 'ok', error: null } });
    const detail = json(await get(`/v0/submissions/${sub.id}`));
    expect(detail).toMatchObject({ pullRequest: { number: 1 }, mirror: { state: 'ok' }, changes: [{ path: 'water/s1' }] });

    // The same Idempotency-Key, or a sync, opens no second one.
    expect((await backend.sync())!).toMatchObject({ ok: true, opened: [], pending: [] });
    expect(gh.prs).toHaveLength(1);
  });

  it('a failed pull request is 201 with mirror pending; the next write and the next sync retry it without a duplicate', async () => {
    await setup();
    gh.fail({ match: /^POST \/repos\/o\/n\/pulls$/, status: 502, body: { message: 'Server Error' } });
    const one = await submit({ id: 't1' });
    expect(one.pullRequest).toBeNull();
    expect(one.mirror.state).toBe('pending');
    expect(one.mirror.error).toMatch(/POST \/api\/v3\/repos\/o\/n\/pulls: 502 Server Error/);
    expect(gh.prs).toHaveLength(0);
    // The branch got there; only the pull request is missing.
    expect(await remote.tip(branchOf(one.id))).toBe(one.commit);

    // The next write retries it.
    const two = await submit({ id: 't2' });
    expect(two.pullRequest).toMatchObject({ number: 1, state: 'open' });
    expect(gh.prs.map((p) => p.head).sort()).toEqual([branchOf(one.id), branchOf(two.id)].sort());
    expect(json(await get(`/v0/submissions/${one.id}`)).mirror).toEqual({ state: 'ok', error: null });
    await backend.sync();
    expect(gh.prs).toHaveLength(2);
  });

  it('a create whose answer was lost: the retry finds the open pull request for the head instead of opening another', async () => {
    await setup();
    gh.fail({ match: /^POST \/repos\/o\/n\/pulls$/, status: 500 });
    const sub = await submit();
    // Meanwhile it was opened after all (by the lost request, or by hand).
    gh.prs.push({ number: 7, title: 't', body: '', head: branchOf(sub.id), base: 'main', headSha: sub.commit, state: 'open', merged: false, mergedAt: null, comments: [] });
    const report = (await backend.sync())!;
    expect(report).toMatchObject({ ok: true, opened: [] });
    expect(gh.prs).toHaveLength(1);
    expect(json(await get(`/v0/submissions/${sub.id}`)).pullRequest).toEqual({ number: 7, url: 'https://github.example/o/n/pull/7', state: 'open' });
  });

  it('a 422 "already exists" from the create is followed by the lookup', async () => {
    await setup();
    // The lookup misses once (GitHub's list lagging), the create then says it exists.
    let sub: { id: string; commit: string } | undefined;
    gh.fail({ match: /^GET \/repos\/o\/n\/pulls$/, status: 200, body: [], times: 1 });
    const realPush = gh.prs.push.bind(gh.prs);
    gh.fail({ match: /^POST \/repos\/o\/n\/pulls$/, status: 422, body: { message: 'Validation Failed', errors: [{ message: 'A pull request already exists' }] } });
    sub = await submit();
    // The create was refused and nothing exists yet: still pending, and one pull request after the sync.
    expect(sub!.pullRequest).toBeNull();
    realPush({ number: 3, title: 't', body: '', head: branchOf(sub!.id), base: 'main', headSha: sub!.commit, state: 'open', merged: false, mergedAt: null, comments: [] });
    await backend.sync();
    expect(gh.prs).toHaveLength(1);
    expect(json(await get(`/v0/submissions/${sub!.id}`)).pullRequest.number).toBe(3);
  });

  it('the remote unreachable: the submission stays valid locally, pending; a sync once it is back pushes and opens', async () => {
    await setup();
    const sub = await offline(() => submit());
    expect(sub).toMatchObject({ status: 'open', pullRequest: null, mirror: { state: 'pending' } });
    expect(sub.mirror.error).toMatch(/git push/);
    expect(json(await get('/v0/submissions')).total).toBe(1);
    const report = (await backend.sync())!;
    expect(report).toMatchObject({ ok: true, opened: [sub.id], pending: [] });
    expect(gh.prs).toHaveLength(1);
  });

  it('a direct write pushes the target', async () => {
    await setup();
    const res = await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'south' } }] });
    expect(res.statusCode, res.body).toBe(201);
    expect(await remote.tip('main')).toBe(json(res).commit);
  });
});

describe('accept and reject', () => {
  it('accept pushes the merge: GitHub shows the head in its base and the pull request merged; the remote branch is deleted', async () => {
    await setup();
    const sub = await submit();
    const acc = await post(`/v0/submissions/${sub.id}/accept`, {});
    expect(acc.statusCode, acc.body).toBe(200);
    const merge = json(acc).commit;
    expect(await remote.tip('main')).toBe(merge);
    expect(await remote.isAncestor(sub.commit, merge)).toBe(true);
    expect(gh.prs[0]).toMatchObject({ state: 'closed', merged: true });
    // No merge call: GitHub saw the head reachable from its base.
    expect(gh.requests.some((r) => r.method === 'PUT')).toBe(false);
    expect(await remote.tip(branchOf(sub.id))).toBeNull();
    expect(json(await get(`/v0/submissions/${sub.id}`))).toMatchObject({ status: 'accepted', pullRequest: { state: 'merged' }, mirror: { state: 'ok' } });
  });

  it('accept with the push failing: done locally, pending, pushed by the next sync, never merged twice', async () => {
    await setup();
    const sub = await submit();
    const acc = await offline(() => post(`/v0/submissions/${sub.id}/accept`, {}));
    expect(acc.statusCode, acc.body).toBe(200);
    expect(json(await get(`/v0/submissions/${sub.id}`))).toMatchObject({ status: 'accepted', mirror: { state: 'pending' } });
    const report = (await backend.sync())!;
    expect(report).toMatchObject({ ok: true, target: 'pushed', merged: [sub.id] });
    expect(await remote.tip('main')).toBe(json(acc).commit);
    const merges = await fx.git('log', '--format=%H', '--grep', `Submission-Id: ${sub.id}`, '--merges', 'main');
    expect(merges.split('\n').filter(Boolean)).toHaveLength(1);
    expect(json(await get(`/v0/submissions/${sub.id}`))).toMatchObject({ pullRequest: { state: 'merged' }, mirror: { state: 'ok' } });
    expect(await remote.tip(branchOf(sub.id))).toBeNull();
  });

  it('reject closes the pull request with the reason as a comment and deletes the remote branch', async () => {
    await setup();
    const sub = await submit();
    const rej = await post(`/v0/submissions/${sub.id}/reject`, { reason: 'Duplicate of #3, ask @kat' });
    expect(rej.statusCode, rej.body).toBe(200);
    expect(gh.prs[0]).toMatchObject({ state: 'closed', merged: false, comments: ['Rejected in the application: Duplicate of ＃3, ask ＠kat'] });
    expect(await remote.tip(branchOf(sub.id))).toBeNull();
    expect(await fx.refs()).not.toContain(`refs/gitsheets/github/main/${sub.id}`);
  });

  it('reject with GitHub failing: kept to retry; a sync finishes it, commenting once; the branch is not brought back', async () => {
    await setup();
    const sub = await submit();
    gh.fail({ match: /^PATCH \/repos\/o\/n\/pulls\/1$/, status: 503 });
    expect((await post(`/v0/submissions/${sub.id}/reject`, { reason: 'Spam' })).statusCode).toBe(200);
    expect(gh.prs[0]).toMatchObject({ state: 'open', comments: ['Rejected in the application: Spam'] });
    expect((await get(`/v0/submissions/${sub.id}`)).statusCode).toBe(404);
    const report = (await backend.sync())!;
    expect(report).toMatchObject({ ok: true, imported: [] });
    expect(gh.prs[0]).toMatchObject({ state: 'closed', comments: ['Rejected in the application: Spam'] });
    expect(await remote.tip(branchOf(sub.id))).toBeNull();
    expect(await fx.refs()).not.toContain(`refs/heads/${branchOf(sub.id)}`);
  });

  it("acceptVia 'api': merges through GitHub with merge_method merge and the head's sha; the target fast-forwards to GitHub's merge", async () => {
    await setup({ acceptVia: 'api' });
    const sub = await submit();
    const acc = await post(`/v0/submissions/${sub.id}/accept`, { message: 'Accept the tip\n\nLooks right.' });
    expect(acc.statusCode, acc.body).toBe(200);
    const put = gh.requests.find((r) => r.method === 'PUT')!;
    expect(put.path).toBe('/api/v3/repos/o/n/pulls/1/merge');
    expect(put.body).toMatchObject({ merge_method: 'merge', sha: sub.commit, commit_title: 'Accept the tip' });
    expect((put.body as { commit_message: string }).commit_message).toMatch(/^Looks right\.\n\nAction: submission\.accept\nActor-Slug: local\nSubmission-Id: /);
    const merge = json(acc).commit;
    expect(await fx.tip()).toBe(merge);
    expect(await remote.tip('main')).toBe(merge);
    expect((await fx.repo.readCommit(merge))!.parents).toEqual([fx.seed, sub.commit]);
    expect(json(await get(`/v0/submissions/${sub.id}`))).toMatchObject({ status: 'accepted', pullRequest: { state: 'merged' }, mirror: { state: 'ok' } });
  });

  it("acceptVia 'api': 409 mirror_pending before the pull request exists, 502 mirror_failed when GitHub refuses; nothing moves", async () => {
    await setup({ acceptVia: 'api' });
    gh.fail({ match: /^POST \/repos\/o\/n\/pulls$/, status: 500 });
    const sub = await submit();
    const tip = await fx.tip();
    const pending = await post(`/v0/submissions/${sub.id}/accept`, {});
    expect(pending.statusCode, pending.body).toBe(409);
    expect(json(pending).code).toBe('mirror_pending');
    await backend.sync();
    gh.fail({ match: /^PUT \/repos\/o\/n\/pulls\/1\/merge$/, status: 405, body: { message: 'Required status check "ci" is expected.' } });
    const refused = await post(`/v0/submissions/${sub.id}/accept`, {});
    expect(refused.statusCode, refused.body).toBe(502);
    expect(json(refused).code).toBe('mirror_failed');
    expect(await fx.tip()).toBe(tip);
    expect(await remote.tip('main')).toBe(tip);
  });
});

describe('sync', () => {
  it('a pull request merged on GitHub: the target fast-forwards, the submission reads accepted, the branch is deleted', async () => {
    await setup();
    const sub = await submit();
    const merged = await gh.mergeInUi(1);
    const report = (await backend.sync())!;
    expect(report).toMatchObject({ ok: true, target: 'fast-forwarded', merged: [sub.id] });
    expect(await fx.tip()).toBe(merged);
    expect(json(await get(`/v0/submissions/${sub.id}`))).toMatchObject({ status: 'accepted', pullRequest: { state: 'merged' }, mirror: { state: 'ok' } });
    expect(json(await get('/v0/submissions')).total).toBe(0);
    expect(await remote.tip(branchOf(sub.id))).toBeNull();
  });

  it('a pull request closed unmerged on GitHub drops the local branch, and the branch is not brought back', async () => {
    await setup();
    const sub = await submit();
    gh.closeInUi(1);
    expect((await backend.sync())!).toMatchObject({ ok: true, closed: [sub.id] });
    expect((await get(`/v0/submissions/${sub.id}`)).statusCode).toBe(404);
    expect(await remote.tip(branchOf(sub.id))).toBe(sub.commit);
    expect((await backend.sync())!).toMatchObject({ imported: [] });
    expect(await fx.refs()).not.toContain(`refs/heads/${branchOf(sub.id)}`);
    // Once the branch is gone on GitHub too, the record goes.
    await remote.git('update-ref', '-d', `refs/heads/${branchOf(sub.id)}`);
    await backend.sync();
    expect(await fx.refs()).not.toContain(`refs/gitsheets/github/main/${sub.id}`);
  });

  it('a commit pushed to a submission branch on GitHub is picked up: in the detail and in beforeWrite', async () => {
    await setup();
    const sub = await submit();
    const pushed = await commitOnRemote(branchOf(sub.id), async (tx) => {
      await (await tx.sheet('places')).upsert({ slug: 'w3', kind: 'water', name: 'Well' });
    });
    expect((await backend.sync())!).toMatchObject({ ok: true, updated: [sub.id] });
    const detail = json(await get(`/v0/submissions/${sub.id}`));
    expect(detail).toMatchObject({ commit: pushed, commits: 2, authors: ['local', 'Maintainer'], sheets: ['places', 'tips'], mirror: { state: 'ok' } });
    expect((await post(`/v0/submissions/${sub.id}/accept`, {})).statusCode).toBe(200);
    expect(drafts.at(-1)!.changes.map((c) => `${c.sheet}/${c.path}`)).toEqual(['places/water/w3', 'tips/t1']);
  });

  it('a submission branch made on GitHub, or present after a fresh clone, is imported with its pull request', async () => {
    await setup();
    const sub = await submit();
    // A fresh clone: no submission branch and no record locally.
    await fx.git('update-ref', '-d', `refs/heads/${branchOf(sub.id)}`);
    await fx.git('update-ref', '-d', `refs/gitsheets/github/main/${sub.id}`);
    expect(json(await get('/v0/submissions')).total).toBe(0);
    const report = (await backend.sync())!;
    expect(report).toMatchObject({ ok: true, imported: [sub.id], opened: [] });
    expect(json(await get('/v0/submissions')).submissions[0]).toMatchObject({ id: sub.id, pullRequest: { number: 1 }, mirror: { state: 'ok' } });
    expect(gh.prs).toHaveLength(1);
  });

  it('diverged histories are reported, never forced: nothing moves on either side', async () => {
    await setup();
    await commitOnRemote('main', async (tx) => {
      await (await tx.sheet('areas')).upsert({ id: 'east', label: 'East' });
    });
    const remoteTip = await remote.tip('main');
    const write = await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'west' } }] });
    expect(write.statusCode).toBe(201);
    const localTip = await fx.tip();
    const report = (await backend.sync())!;
    expect(report.target).toBe('diverged');
    expect(report.ok).toBe(true);
    expect(await fx.tip()).toBe(localTip);
    expect(await remote.tip('main')).toBe(remoteTip);
    // An accept still lands locally, and says it cannot reach GitHub as things are.
    const sub = await submit();
    expect((await post(`/v0/submissions/${sub.id}/accept`, {})).statusCode).toBe(200);
    expect(json(await get(`/v0/submissions/${sub.id}`)).mirror.state).toBe('diverged');
    expect(await remote.tip('main')).toBe(remoteTip);
    // A person merges GitHub's side in; the next sync pushes.
    await fx.git('fetch', '-q', remote.bare, 'main');
    const person = { name: 'Person', email: 'p@example.org' };
    const m = await fx.repo.merge({ theirs: remoteTip!, ours: 'refs/heads/main', fastForward: false, message: 'Merge GitHub', author: person, committer: person });
    expect(m.outcome).toBe('merged');
    expect((await backend.sync())!).toMatchObject({ target: 'pushed' });
    expect(json(await get(`/v0/submissions/${sub.id}`)).mirror.state).toBe('ok');
  });
});

describe('the cap and rate limits', () => {
  it('maxOpenPullRequests: past it a submission stays local, deferred; a later sync opens it once there is room', async () => {
    await setup({ maxOpenPullRequests: 1 });
    const one = await submit({ id: 't1' });
    const two = await submit({ id: 't2' });
    expect(one.mirror.state).toBe('ok');
    expect(two).toMatchObject({ pullRequest: null, mirror: { state: 'deferred', error: null } });
    expect(gh.prs).toHaveLength(1);
    expect(await remote.tip(branchOf(two.id))).toBeNull();
    expect((await backend.sync())!).toMatchObject({ pending: [two.id], opened: [] });
    await gh.mergeInUi(1);
    expect((await backend.sync())!).toMatchObject({ merged: [one.id], opened: [two.id], pending: [] });
    expect(gh.prs).toHaveLength(2);
  });

  it('a 403 with x-ratelimit-remaining 0 is a backoff until x-ratelimit-reset, never a failed write', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
    await setup();
    const reset = Math.floor(Date.now() / 1000) + 120;
    gh.fail({
      match: /^GET \/repos\/o\/n\/pulls$/,
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
      body: { message: 'API rate limit exceeded' },
    });
    const sub = await submit();
    expect(sub).toMatchObject({ status: 'open', pullRequest: null, mirror: { state: 'pending' } });
    expect(sub.mirror.error).toMatch(/rate limited by GitHub until 2026-12-20T12:02:00/);
    const calls = gh.requests.length;
    const report = (await backend.sync())!;
    expect(report).toMatchObject({ retryAt: '2026-12-20T12:02:00.000Z', pending: [sub.id] });
    expect(gh.requests.length).toBe(calls);
    vi.setSystemTime(new Date('2026-12-20T12:02:01Z'));
    expect((await backend.sync())!).toMatchObject({ ok: true, opened: [sub.id], retryAt: null });
  });

  it('a 429 with retry-after backs off that long; a secondary limit without one waits a minute, doubling', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
    await setup();
    gh.fail({ match: /^GET \/repos\/o\/n\/pulls$/, status: 429, headers: { 'retry-after': '30' } });
    const sub = await submit();
    expect((await backend.sync())!.retryAt).toBe('2026-12-20T12:00:30.000Z');
    vi.setSystemTime(new Date('2026-12-20T12:00:31Z'));
    gh.fail({ match: /^GET \/repos\/o\/n\/pulls$/, status: 403, body: { message: 'You have exceeded a secondary rate limit.' } });
    expect((await backend.sync())!.retryAt).toBe('2026-12-20T12:02:31.000Z');
    vi.setSystemTime(new Date('2026-12-20T12:02:32Z'));
    expect((await backend.sync())!).toMatchObject({ opened: [sub.id], retryAt: null });
  });
});

describe('options', () => {
  it('without github: sync is null and nothing is mirrored', async () => {
    fx = await makeWriteFixture();
    const plain = localBackend({ gitDir: fx.gitDir });
    expect(await plain.sync()).toBeNull();
    plain.close();
  });

  it('refuses a remote with credentials in it, a bad repo, a non-https API, a bad token', () => {
    const base = { repo: 'o/n', token: 'x'.repeat(20) };
    expect(() => localBackend({ github: { ...base, remote: 'https://user:secret@github.com/o/n.git' } })).toThrow(/must not carry a user name or password/);
    expect(() => localBackend({ github: { ...base, remote: 'http://github.com/o/n.git' } })).toThrow(/loopback/);
    expect(() => localBackend({ github: { ...base, remote: 'ext::sh -c touch% /tmp/x' } })).toThrow(/github.remote/);
    expect(() => localBackend({ github: { ...base, repo: '../n' } })).toThrow(/owner\/name/);
    expect(() => localBackend({ github: { ...base, apiUrl: 'http://api.github.com' } })).toThrow(/https/);
    expect(() => localBackend({ github: { ...base, token: 'a b\r\nX-Evil: 1' } })).toThrow(/token/);
    expect(() => localBackend({ github: { ...base, maxOpenPullRequests: -1 } })).toThrow(/maxOpenPullRequests/);
  });

  it('the remote-tracking refs and records stay out of the submission list and are never pushed', async () => {
    await setup();
    const sub = await submit();
    const remoteRefs = (await remote.git('for-each-ref', '--format=%(refname)')).split('\n');
    expect(remoteRefs.filter((r) => r.startsWith('refs/gitsheets/'))).toEqual([]);
    expect(await gitIn(fx.gitDir, 'for-each-ref', '--format=%(refname)', 'refs/gitsheets/')).toBe(
      [`refs/gitsheets/github-remote/main/base`, `refs/gitsheets/github-remote/main/submissions/${sub.id}`, `refs/gitsheets/github/main/${sub.id}`].sort().join('\n'),
    );
  });
});
