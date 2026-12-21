// The GitHub mirror's credential handling: the token reaches git only
// through the child's environment, is sent only to the API's and the
// remote's origins, never follows a redirect, never lands in a command line,
// the repository's config, an object, an error or a log line. See
// specs/api/http.md § Credentials never leave the process.

import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { gitsheetsApi, localAuthorize, localBackend, type GithubMirrorOptions, type LocalBackend } from '../src/index.js';
import { parseRemote, remoteEnv } from '../src/github/git-remote.js';
import { basicCredential, Secrets } from '../src/github/redact.js';
import { FakeGitHttp, FakeGithub, FakeRemote, gitIn, Recorder } from './github-fake.js';
import { makeWriteFixture, type WriteFixture } from './write-fixture.js';

const TOKEN = 'ghp_SECURITYtest9876543210zyxwvuTSRQPO';
const BASIC = basicCredential(TOKEN);

let fx: WriteFixture;
let remote: FakeRemote;
let gh: FakeGithub;
let http: FakeGitHttp;
let recorder: Recorder;
let backend: LocalBackend;
let app: FastifyInstance;
let logs: string;
let argvLog: string;
let wrapperDir: string;
const savedPath = process.env['PATH'];

const json = (res: LightMyRequestResponse): any => JSON.parse(res.body);
const post = (url: string, payload: unknown) =>
  app.inject({ method: 'POST', url, headers: { host: 'localhost', 'content-type': 'application/json' }, payload: JSON.stringify(payload) });

async function setup(github: Partial<GithubMirrorOptions> = {}): Promise<void> {
  backend = localBackend({
    gitDir: fx.gitDir,
    github: { repo: 'o/n', token: TOKEN, apiUrl: gh.apiUrl, remote: http.url, syncIntervalMs: 0, timeoutMs: 30_000, ...github },
  });
  logs = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      logs += String(chunk);
      cb();
    },
  });
  app = Fastify({ logger: { level: 'trace', stream } });
  await app.register(gitsheetsApi, { backend, authorize: localAuthorize });
  await app.ready();
}

async function submit(id = 't1') {
  const res = await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'tips', record: { id } }] });
  expect(res.statusCode, res.body).toBe(201);
  return json(res).submission;
}

/** Everything git keeps: config, every object (loose and packed), every ref. */
async function everythingInTheRepository(): Promise<string> {
  const config = await readFile(join(fx.gitDir, 'config'), 'utf8');
  const objects = await gitIn(fx.gitDir, 'cat-file', '--batch-all-objects', '--batch');
  const refs = await gitIn(fx.gitDir, 'for-each-ref');
  return `${config}\n${objects}\n${refs}`;
}

function expectNoToken(text: string, where: string): void {
  expect(text.includes(TOKEN), `the token in ${where}`).toBe(false);
  expect(text.includes(BASIC), `the token's Basic form in ${where}`).toBe(false);
}

beforeEach(async () => {
  fx = await makeWriteFixture();
  remote = await FakeRemote.cloneOf(fx.gitDir);
  gh = await FakeGithub.start(remote);
  http = await FakeGitHttp.start(remote);
  recorder = await Recorder.start();
  gh.tokens.add(TOKEN);
  http.tokens.add(TOKEN);
  // Every git the process starts goes through a wrapper that records its command line.
  wrapperDir = await mkdtemp(join(tmpdir(), 'gitsheets-argv-'));
  argvLog = join(wrapperDir, 'argv.log');
  await writeFile(argvLog, '');
  const realGit = (await import('node:child_process')).execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(join(wrapperDir, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${argvLog}'\nexec '${realGit}' "$@"\n`);
  await chmod(join(wrapperDir, 'git'), 0o755);
  process.env['PATH'] = `${wrapperDir}:${savedPath}`;
});

afterEach(async () => {
  process.env['PATH'] = savedPath;
  backend?.close();
  await app?.close();
  await gh?.stop();
  await http?.stop();
  await recorder?.stop();
  await remote?.cleanup();
  await fx?.cleanup();
  await rm(wrapperDir, { recursive: true, force: true });
});

describe('git over HTTP', () => {
  it('authenticates with the token from the environment only: not in argv, the config, any object or ref', async () => {
    await setup();
    const sub = await submit();
    expect(sub.mirror).toEqual({ state: 'ok', error: null });
    expect(await remote.tip(`gitsheets/submissions/main/${sub.id}`)).toBe(sub.commit);
    // The fake git server got the token, as Basic x-access-token:<token>.
    expect(http.seen.some((s) => s.authorization === `Basic ${BASIC}`)).toBe(true);
    const accept = await post(`/v0/submissions/${sub.id}/accept`, { message: 'ok' });
    expect(accept.statusCode).toBe(200);
    await backend.sync();

    const argv = await readFile(argvLog, 'utf8');
    expect(argv).toMatch(/push --porcelain -- http:\/\/127\.0\.0\.1:\d+\/o\/n\.git/);
    expect(argv).toMatch(/fetch --prune/);
    expectNoToken(argv, 'a git command line');
    expect(argv).not.toMatch(/extraheader/i);
    expectNoToken(await everythingInTheRepository(), 'the repository');
    expect(await readFile(join(fx.gitDir, 'config'), 'utf8')).not.toMatch(/extraheader|127\.0\.0\.1/i);
    expectNoToken(logs, 'the server log');
  });

  it('a refused token is a pending mirror with a redacted error, and works once the token is good', async () => {
    http.tokens.clear();
    await setup();
    const sub = await submit();
    expect(sub.mirror.state).toBe('pending');
    expect(sub.mirror.error).toMatch(/git push/);
    expectNoToken(JSON.stringify(sub), 'the response');
    http.tokens.add(TOKEN);
    expect((await backend.sync())!).toMatchObject({ ok: true, opened: [sub.id] });
  });

  it('git never follows a redirect: the token is not sent to the other origin', async () => {
    http.redirectTo = recorder.origin;
    await setup();
    const sub = await submit();
    expect(sub.mirror.state).toBe('pending');
    expect(recorder.seen).toEqual([]);
    expect(http.seen.length).toBeGreaterThan(0);
  });
});

describe('the REST API', () => {
  it('sends the token only to the API origin and the remote origin', async () => {
    await setup();
    const sub = await submit();
    await post(`/v0/submissions/${sub.id}/reject`, { reason: 'no' });
    await backend.sync();
    expect(gh.requests.length).toBeGreaterThan(2);
    for (const r of gh.requests) expect(r.authorization).toBe(`Bearer ${TOKEN}`);
    for (const s of http.seen) if (s.authorization !== undefined) expect(s.authorization).toBe(`Basic ${BASIC}`);
    expect(recorder.seen).toEqual([]);
  });

  it('a redirect from the API is not followed with credentials: the request fails, the mirror is pending', async () => {
    gh.redirectTo = recorder.origin;
    await setup();
    const sub = await submit();
    expect(sub.mirror.state).toBe('pending');
    expect(sub.mirror.error, JSON.stringify(sub.mirror)).toMatch(/redirect \(307\)/);
    expect(recorder.seen).toEqual([]);
  });

  it('a token echoed in an error is redacted from mirror.error, the sync report, problem documents and the log', async () => {
    await setup({ acceptVia: 'api' });
    const echo = { message: `Bad credentials for ${TOKEN} (Authorization: Bearer ${TOKEN}) basic ${BASIC}` };
    gh.fail({ match: /^POST \/repos\/o\/n\/pulls$/, status: 401, body: echo });
    const sub = await submit();
    expect(sub.mirror.error).toContain('[redacted]');
    expectNoToken(JSON.stringify(sub), 'mirror.error');
    gh.fail({ match: /^POST \/repos\/o\/n\/pulls$/, status: 401, body: echo });
    const report = await backend.sync();
    expectNoToken(JSON.stringify(report), 'the sync report');
    expect(report!.error).toContain('[redacted]');
    await backend.sync();
    gh.fail({ match: /^PUT /, status: 500, body: echo });
    const refused = await post(`/v0/submissions/${sub.id}/accept`, {});
    expect(refused.statusCode).toBe(502);
    expectNoToken(refused.body, 'a problem document');
    expectNoToken(logs, 'the server log');
    expect(logs).toContain('mirror_failed');
  });
});

describe('refs', () => {
  it('only the base and submission branches named by an id are ever pushed, deleted or imported', async () => {
    await setup();
    const sub = await submit();
    // Branches under the prefix that are not submissions, locally and on GitHub.
    await fx.git('update-ref', 'refs/heads/gitsheets/submissions/main/not-an-id', sub.commit);
    await fx.git('update-ref', `refs/heads/gitsheets/submissions/main/${sub.id}0`, sub.commit);
    await fx.git('update-ref', `refs/heads/gitsheets/submissions/main/${sub.id.slice(0, 19)}/x`, sub.commit);
    await remote.git('update-ref', 'refs/heads/gitsheets/submissions/main/evil', sub.commit);
    await remote.git('update-ref', 'refs/heads/gitsheets/submissions/other/0123456789abcdef0123', sub.commit);
    const report = (await backend.sync())!;
    expect(report.imported).toEqual([]);
    expect(await remote.branches()).toEqual(
      ['gitsheets/submissions/main/evil', `gitsheets/submissions/main/${sub.id}`, 'gitsheets/submissions/other/0123456789abcdef0123', 'main'].sort(),
    );
    const local = await fx.refs();
    expect(local).not.toContain('refs/heads/gitsheets/submissions/main/evil');
    expect(local).not.toContain('refs/heads/gitsheets/submissions/other/0123456789abcdef0123');
    expect(gh.prs).toHaveLength(1);
  });

  it("a fork's pull request from a branch of the same name is never taken for the submission's", async () => {
    await setup();
    gh.fail({ match: /^POST \/repos\/o\/n\/pulls$/, status: 500 });
    const sub = await submit();
    gh.prs.push({ number: 9, title: 'x', body: '', head: `gitsheets/submissions/main/${sub.id}`, base: 'main', headSha: sub.commit, state: 'open', merged: false, mergedAt: null, comments: [], fork: 'evil/n' });
    expect((await backend.sync())!).toMatchObject({ opened: [sub.id] });
    const detail = json(await app.inject({ method: 'GET', url: `/v0/submissions/${sub.id}`, headers: { host: 'localhost' } }));
    expect(detail.pullRequest.number).toBe(2);
  });
});

describe('units', () => {
  it('redacts registered secrets, their Basic form, and token-shaped strings', () => {
    const s = new Secrets();
    s.add('s3cret-token-value');
    const text = `a s3cret-token-value b ${basicCredential('s3cret-token-value')} c ghp_abcdefghijklmnopqrstuvwxyz0123 d github_pat_11AAAAAAA0abcdefghijklmnop e eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxIn0.c2lnbmF0dXJlLWJ5dGVz f Authorization: Bearer xyz`;
    const out = s.redact(text);
    expect(out).toBe('a [redacted] b [redacted] c [redacted] d [redacted] e [redacted] f Authorization: Bearer [redacted]');
  });

  it('scopes the credential header to the remote origin, in the environment, and empties the host helpers', () => {
    const env = remoteEnv(parseRemote('https://github.example:8443/o/n.git'), TOKEN);
    const pairs = Object.fromEntries(
      Array.from({ length: Number(env['GIT_CONFIG_COUNT']) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]),
    );
    expect(pairs).toEqual({
      'credential.helper': '',
      'http.followRedirects': 'false',
      'protocol.allow': 'never',
      'protocol.https.allow': 'always',
      'http.https://github.example:8443/.extraHeader': `Authorization: Basic ${BASIC}`,
    });
    expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });
    expect(remoteEnv(parseRemote('/srv/data.git'), TOKEN)['GIT_CONFIG_COUNT']).toBe('4');
  });
});
