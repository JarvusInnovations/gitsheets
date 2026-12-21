// A submission's changes come from its tree, not its trailers: commits added
// to a submission branch outside the API (a fix on top, the target merged in,
// a config change) show in the list, the detail, the accept check and
// beforeWrite. See specs/api/http.md § The submission object (a branch with
// more than the API's commit), § GET /v0/submissions/{id}, § accept step 0.

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { gitsheetsApi, localAuthorize, localBackend, type WriteDraft } from '../src/index.js';
import { makeWriteFixture, png, type WriteFixture } from './write-fixture.js';

let fx: WriteFixture;
let app: FastifyInstance;
let drafts: WriteDraft[];

const json = (res: LightMyRequestResponse): any => JSON.parse(res.body);
const post = (url: string, payload: unknown) =>
  app.inject({ method: 'POST', url, headers: { host: 'localhost', 'content-type': 'application/json' }, payload: JSON.stringify(payload) });
const get = (url: string) => app.inject({ method: 'GET', url, headers: { host: 'localhost' } });

const jane = { name: 'Jane Q', email: 'jane@example.org' };

beforeEach(async () => {
  fx = await makeWriteFixture();
  drafts = [];
  app = Fastify();
  await app.register(gitsheetsApi, {
    backend: localBackend({ gitDir: fx.gitDir }),
    authorize: localAuthorize,
    beforeWrite: (_request, draft) => {
      drafts.push(draft);
    },
  });
  await app.ready();
});

afterEach(async () => {
  await app?.close();
  await fx?.cleanup();
});

async function submitTip(id = 't1'): Promise<{ id: string; ref: string; commit: string }> {
  const res = await post('/v0/submissions', { message: 'A tip', changes: [{ op: 'upsert', sheet: 'tips', record: { id } }] });
  expect(res.statusCode, res.body).toBe(201);
  return json(res).submission;
}

describe('a submission branch with more than the API\'s commit', () => {
  it('a commit added on top shows in the list, the detail, commits and authors, and beforeWrite; accept merges it all', async () => {
    const sub = await submitTip();
    await fx.repo.transact({ parent: sub.ref, branch: sub.ref, message: 'Also a new place', author: jane, committer: jane }, async (tx) => {
      const places = await tx.sheet('places');
      await places.upsert({ slug: 'w2', kind: 'water', name: 'Pump' });
      await places.upsert({ slug: 'f1', kind: 'food', name: 'Pantry', hours: '8-4' });
    });

    const listed = json(await get('/v0/submissions')).submissions;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: sub.id, subject: 'A tip', actor: { kind: 'person', slug: 'local' }, sheets: ['places', 'tips'] });
    expect(listed[0].commit).not.toBe(sub.commit);

    const detail = json(await get(`/v0/submissions/${sub.id}`));
    expect(detail.changes.map((c: { sheet: string; path: string; status: string }) => [c.sheet, c.path, c.status])).toEqual([
      ['places', 'food/f1', 'modified'],
      ['places', 'water/w2', 'added'],
      ['tips', 't1', 'added'],
    ]);
    expect(detail).toMatchObject({ commits: 2, authors: ['local', 'Jane Q'], outside: [], check: { ok: true } });

    const acc = await post(`/v0/submissions/${sub.id}/accept`, {});
    expect(acc.statusCode, acc.body).toBe(200);
    expect(drafts.at(-1)!.changes).toEqual([
      { op: 'upsert', sheet: 'places', path: 'food/f1', exists: true },
      { op: 'upsert', sheet: 'places', path: 'water/w2', exists: false },
      { op: 'upsert', sheet: 'tips', path: 't1', exists: false },
    ]);
    const merged = await fx.repo.openSheets({ ref: 'refs/heads/main' });
    expect(await merged['places']!.get('water/w2')).toMatchObject({ name: 'Pump' });
    expect(await merged['tips']!.get('t1')).toBeDefined();
    // Accepted: base is the tip the submission was made from, so the detail still shows both commits.
    const after = json(await get(`/v0/submissions/${sub.id}`));
    expect(after).toMatchObject({ status: 'accepted', commits: 2, sheets: ['places', 'tips'], check: null });
  });

  it('the target merged into the branch: the target\'s own changes stay out of the detail, and the accept still works', async () => {
    const sub = await submitTip();
    const direct = await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'south', label: 'South' } }] });
    expect(direct.statusCode, direct.body).toBe(201);
    const merged = await fx.repo.merge({ theirs: 'refs/heads/main', ours: sub.ref, fastForward: false, message: 'Update branch', author: jane, committer: jane });
    expect(merged.outcome).toBe('merged');

    const detail = json(await get(`/v0/submissions/${sub.id}`));
    expect(detail).toMatchObject({ status: 'open', subject: 'A tip', sheets: ['tips'], base: json(direct).commit, commits: 2, authors: ['local', 'Jane Q'] });
    expect(detail.changes.map((c: { sheet: string; path: string }) => `${c.sheet}/${c.path}`)).toEqual(['tips/t1']);
    const acc = await post(`/v0/submissions/${sub.id}/accept`, {});
    expect(acc.statusCode, acc.body).toBe(200);
    expect(drafts.at(-1)!.changes).toEqual([{ op: 'upsert', sheet: 'tips', path: 't1', exists: false }]);
  });

  it('an attachment added outside the API lists its record, modified, with the attachment', async () => {
    const sub = await submitTip();
    await fx.repo.transact({ parent: sub.ref, branch: sub.ref, message: 'A photo', author: jane, committer: jane }, async (tx) => {
      const places = await tx.sheet('places');
      await places.setAttachments('water/w1', { 'photo.png': await png() });
    });
    const detail = json(await get(`/v0/submissions/${sub.id}`));
    expect(detail.sheets).toEqual(['places', 'tips']);
    const w1 = detail.changes.find((c: { path: string }) => c.path === 'water/w1');
    expect(w1).toMatchObject({ sheet: 'places', status: 'modified', attachments: [{ name: 'photo.png', status: 'added', before: null }] });
    expect(w1.before).toEqual(w1.after);
    expect(detail.outside).toEqual([]);
  });

  it('a change to a sheet config or a file outside every sheet is `outside`: check.ok is false and the accept is 409 submission_outside_sheets', async () => {
    const sub = await submitTip();
    await fx.repo.transact({ parent: sub.ref, branch: sub.ref, message: 'Loosen the policy', author: jane, committer: jane }, async (tx) => {
      tx.writeFile('.gitsheets/tips.toml', "[gitsheet]\nroot = 'tips'\npath = '${{ id }}'\n\n[gitsheet.submissions]\nmode = 'direct'\nallow = ['create', 'update', 'delete']\n");
      tx.writeFile('README.md', 'hello\n');
      tx.writeFile('places/notes.txt', 'a file in a sheet root that is no record\n');
    });
    const detail = json(await get(`/v0/submissions/${sub.id}`));
    expect(detail.outside).toEqual(['.gitsheets/tips.toml', 'README.md', 'places/notes.txt']);
    expect(detail.check.ok).toBe(false);
    // The library's transaction also refreshed the rollup sheet: a real record change on the branch.
    expect(detail.changes.map((c: { sheet: string; path: string }) => `${c.sheet}/${c.path}`)).toEqual(['area-count/all', 'tips/t1']);
    const tip = await fx.tip();
    const acc = await post(`/v0/submissions/${sub.id}/accept`, {});
    expect(acc.statusCode, acc.body).toBe(409);
    expect(json(acc)).toMatchObject({ code: 'submission_outside_sheets', paths: ['.gitsheets/tips.toml', 'README.md', 'places/notes.txt'] });
    expect(await fx.tip()).toBe(tip);
  });

  it('a branch whose submission commit cannot be found is not a submission', async () => {
    const sub = await submitTip();
    // Rewrite the branch to a commit the API did not make.
    const other = await fx.repo.transact({ parent: await fx.tip(), branch: 'scratch', message: 'Not a submission', author: jane, committer: jane }, async (tx) => {
      tx.writeFile('tips/t9.toml', "id = 't9'\n");
    });
    await fx.git('update-ref', sub.ref, other.commitHash!);
    expect(json(await get('/v0/submissions')).total).toBe(0);
    expect((await get(`/v0/submissions/${sub.id}`)).statusCode).toBe(404);
  });
});
