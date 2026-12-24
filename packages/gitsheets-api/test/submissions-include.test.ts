// GET /v0/submissions?include=changes: each listed submission carries the
// records it changes, its detail's changes reduced to sheet, path and
// status, without the accept check. See specs/api/http.md
// § GET /v0/submissions?page=&perPage=&include=.

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { ConfigError, Repository, Sheet } from 'gitsheets';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createClient } from '../src/client.js';
import { Lru, memo } from '../src/backend/lru.js';
import { GENERIC_DETAIL } from '../src/errors.js';
import { gitsheetsApi, localAuthorize, localBackend, type Backend, type LocalBackend } from '../src/index.js';
import { submissionsInclude } from '../src/routes/write.js';
import { makeWriteFixture, multipart, png, type WriteFixture } from './write-fixture.js';

/** Submissions of every action, delete included, so a submission can delete. */
const REPORTS = `[gitsheet]
root = 'reports'
path = '\${{ id }}'

[gitsheet.submissions]
mode = 'submission'
allow = ['create', 'update', 'delete']
`;

const jane = { name: 'Jane Q', email: 'jane@example.org' };

let fx: WriteFixture;
let backend: LocalBackend;
let app: FastifyInstance;

const json = (res: LightMyRequestResponse): any => JSON.parse(res.body);
const get = (url: string, on: FastifyInstance = app) => on.inject({ method: 'GET', url, headers: { host: 'localhost' } });
const post = (url: string, payload: unknown) =>
  app.inject({ method: 'POST', url, headers: { host: 'localhost', 'content-type': 'application/json' }, payload: JSON.stringify(payload) });

async function makeApp(
  opts: { exposeErrors?: boolean; wrap?: (b: LocalBackend) => Backend; logs?: string[] } = {},
): Promise<{ app: FastifyInstance; backend: LocalBackend }> {
  const b = localBackend({ gitDir: fx.gitDir });
  const logs = opts.logs;
  const a = logs === undefined ? Fastify() : Fastify({ logger: { level: 'error', stream: { write: (line: string) => void logs.push(line) } } });
  await a.register(gitsheetsApi, { backend: opts.wrap?.(b) ?? b, authorize: localAuthorize, ...(opts.exposeErrors === undefined ? {} : { exposeErrors: opts.exposeErrors }) });
  await a.ready();
  return { app: a, backend: b };
}

beforeEach(async () => {
  fx = await makeWriteFixture();
  await fx.repo.transact({ message: 'fixture: a sheet whose submissions may delete' }, async (tx) => {
    tx.writeFile('.gitsheets/reports.toml', REPORTS);
    const reports = await tx.sheet('reports');
    await reports.upsert({ id: 'r1', text: 'old' });
    await reports.upsert({ id: 'r2', text: 'draft' });
  });
  ({ app, backend } = await makeApp());
});

afterEach(async () => {
  vi.restoreAllMocks();
  backend?.close();
  await app?.close();
  await fx?.cleanup();
});

async function submit(changes: unknown[], message?: string): Promise<{ id: string; ref: string; commit: string }> {
  const res = await post('/v0/submissions', { ...(message === undefined ? {} : { message }), changes });
  expect(res.statusCode, res.body).toBe(201);
  return json(res).submission;
}

type Summary = { sheet: string; path: string; status: string };
const summary = (detail: { changes: Summary[] }): Summary[] => detail.changes.map(({ sheet, path, status }) => ({ sheet, path, status }));

/** Every kind of change the spec names, one submission each. */
async function everyKind() {
  const added = await submit([{ op: 'upsert', sheet: 'places', record: { slug: 's1', kind: 'water', name: 'Spring' } }], 'Add a spring');
  const patched = await submit([{ op: 'patch', sheet: 'places', path: 'food/f1', patch: { hours: '9-5' } }], 'Pantry hours');
  const deleted = await submit([{ op: 'delete', sheet: 'reports', path: 'r1' }], 'Drop a report');
  const twoSheets = await submit(
    [
      { op: 'upsert', sheet: 'tips', record: { id: 't1' } },
      { op: 'patch', sheet: 'reports', path: 'r2', patch: { text: 'final' } },
    ],
    'Two sheets',
  );
  // A branch with more than the API's commit: one on top, then the target merged in.
  const branch = await submit([{ op: 'upsert', sheet: 'tips', record: { id: 't2' } }], 'A tip');
  await fx.repo.transact({ parent: branch.ref, branch: branch.ref, message: 'Also a pump', author: jane, committer: jane }, async (tx) => {
    await (await tx.sheet('places')).upsert({ slug: 'w2', kind: 'water', name: 'Pump' });
  });
  const direct = await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'south', label: 'South' } }] });
  expect(direct.statusCode, direct.body).toBe(201);
  const merged = await fx.repo.merge({ theirs: 'refs/heads/main', ours: branch.ref, fastForward: false, message: 'Update branch', author: jane, committer: jane });
  expect(merged.outcome).toBe('merged');
  // Attachments only: the record's file does not change.
  const attachment = await postPhoto();
  return { added, patched, deleted, twoSheets, branch, attachment };
}

async function postPhoto(): Promise<{ id: string; ref: string; commit: string }> {
  const mp = multipart({ message: 'A photo', changes: [{ op: 'patch', sheet: 'places', path: 'water/w1', patch: {}, attachments: { 'a.png': 'f' } }] }, [
    { part: 'f', bytes: await png(), type: 'image/png' },
  ]);
  const res = await app.inject({ method: 'POST', url: '/v0/submissions', headers: { host: 'localhost', 'content-type': mp.contentType }, payload: mp.body });
  expect(res.statusCode, res.body).toBe(201);
  return json(res).submission;
}

describe('GET /v0/submissions?include=changes', () => {
  it("each submission's changes are its detail's changes reduced to sheet, path and status, for every kind of change", async () => {
    const subs = await everyKind();
    const list = await get('/v0/submissions?include=changes');
    expect(list.statusCode, list.body).toBe(200);
    expect(list.headers['cache-control']).toBe('no-store');
    const listed = json(list);
    expect(listed.total).toBe(6);
    const byId = new Map<string, any>(listed.submissions.map((s: { id: string }) => [s.id, s]));
    for (const [kind, sub] of Object.entries(subs)) {
      const detail = json(await get(`/v0/submissions/${sub.id}`));
      expect(byId.get(sub.id).changes, kind).toEqual(summary(detail));
      // Nothing else: exactly three members per change, and no detail-only member on the submission.
      for (const c of byId.get(sub.id).changes) expect(Object.keys(c).sort(), kind).toEqual(['path', 'sheet', 'status']);
      for (const member of ['outside', 'commits', 'authors', 'check']) expect(byId.get(sub.id), `${kind}: ${member}`).not.toHaveProperty(member);
    }
    // What each kind lists, so the equality above is not of empty lists.
    expect(byId.get(subs.added.id).changes).toEqual([{ sheet: 'places', path: 'water/s1', status: 'added' }]);
    expect(byId.get(subs.patched.id).changes).toEqual([{ sheet: 'places', path: 'food/f1', status: 'modified' }]);
    expect(byId.get(subs.deleted.id).changes).toEqual([{ sheet: 'reports', path: 'r1', status: 'deleted' }]);
    expect(byId.get(subs.twoSheets.id).changes).toEqual([
      { sheet: 'reports', path: 'r2', status: 'modified' },
      { sheet: 'tips', path: 't1', status: 'added' },
    ]);
    // The commit on top counts; the target's own change, merged in, does not.
    expect(byId.get(subs.branch.id).changes).toEqual([
      { sheet: 'places', path: 'water/w2', status: 'added' },
      { sheet: 'tips', path: 't2', status: 'added' },
    ]);
    // An attachment-only change lists its record, as the detail does: modified.
    expect(byId.get(subs.attachment.id).changes).toEqual([{ sheet: 'places', path: 'water/w1', status: 'modified' }]);
  });

  it('without include the body is byte for byte the list it was: the submission objects, no changes', async () => {
    await everyKind();
    const plain = await get('/v0/submissions');
    expect(plain.statusCode).toBe(200);
    const listed = json(plain);
    // Rebuilt from each submission's detail less the detail's own members, in the list's order.
    const objects = [];
    for (const s of listed.submissions as Array<{ id: string }>) {
      const { changes: _c, outside: _o, commits: _n, authors: _a, check: _k, ...object } = json(await get(`/v0/submissions/${s.id}`));
      objects.push(object);
    }
    expect(plain.body).toBe(JSON.stringify({ target: 'refs/heads/main', total: 6, submissions: objects }));
    expect(plain.body).not.toContain('"changes"');
    // With include, the same submissions in the same order, each plus changes.
    const withChanges = json(await get('/v0/submissions?include=changes'));
    expect(withChanges.submissions.map(({ changes: _c, ...rest }: { changes: unknown }) => rest)).toEqual(listed.submissions);
  });

  it('never runs the accept check: no dry-run merge, no checkRecords, with include or without', async () => {
    await everyKind();
    const merge = vi.spyOn(Repository.prototype, 'merge');
    const checkRecords = vi.spyOn(Sheet.prototype, 'checkRecords');
    expect(json(await get('/v0/submissions?include=changes')).submissions).toHaveLength(6);
    expect(json(await get('/v0/submissions')).submissions).toHaveLength(6);
    expect(merge).not.toHaveBeenCalled();
    expect(checkRecords).not.toHaveBeenCalled();
    // The spies see the check where it does run: the detail.
    const [first] = json(await get('/v0/submissions')).submissions;
    expect(json(await get(`/v0/submissions/${first.id}`)).check).not.toBeNull();
    expect(merge).toHaveBeenCalled();
    expect(checkRecords).toHaveBeenCalled();
  });

  it('refuses an unknown, empty or miscased name with 400 request_invalid before the backend lists; repeats are one set', async () => {
    await submit([{ op: 'upsert', sheet: 'tips', record: { id: 't1' } }]);
    const list = vi.spyOn(backend, 'submissions');
    for (const q of ['include=changes,%20changes', 'include=%20changes', 'include=outside', 'include=Changes', 'include=', 'include=changes,', 'include=,changes', 'include=changes,check', 'include=changes&include=']) {
      const res = await get(`/v0/submissions?${q}`);
      expect(res.statusCode, q).toBe(400);
      expect(res.headers['content-type'], q).toMatch(/^application\/problem\+json/);
      expect(json(res), q).toMatchObject({ code: 'request_invalid', type: 'urn:gitsheets:problem:request_invalid' });
    }
    expect(list).not.toHaveBeenCalled();
    const once = json(await get('/v0/submissions?include=changes'));
    for (const q of ['include=changes,changes', 'include=changes&include=changes']) {
      expect(json(await get(`/v0/submissions?${q}`)), q).toEqual(once);
    }
    expect(list.mock.calls.map((c) => c[0])).toEqual([1, 2, 3].map(() => ({ page: 1, perPage: 100, changes: true })));
    expect(once.submissions[0].changes).toEqual([{ sheet: 'tips', path: 't1', status: 'added' }]);
    // The parser alone.
    expect([...submissionsInclude(undefined)]).toEqual([]);
    expect([...submissionsInclude(['changes', 'changes,changes'])]).toEqual(['changes']);
    expect(() => submissionsInclude([''])).toThrow(/empty name/);
  });

  it('pages as before, and computes changes only for the page returned', async () => {
    await everyKind();
    const all = json(await get('/v0/submissions?include=changes'));
    const pages = [];
    for (const page of [1, 2, 3, 4]) {
      const body = json(await get(`/v0/submissions?include=changes&perPage=2&page=${page}`));
      expect(body.total, `page ${page}`).toBe(6);
      pages.push(...body.submissions);
    }
    expect(pages).toEqual(all.submissions);
    // A fresh backend, so nothing is cached: one page of one computes that submission's changes only.
    const fresh = await makeApp();
    try {
      const diffFrom = vi.spyOn(Sheet.prototype, 'diffFrom');
      const one = json(await get('/v0/submissions?include=changes&perPage=1&page=3', fresh.app));
      expect(one.total).toBe(6);
      expect(one.submissions).toEqual([all.submissions[2]]);
      // The detail's changes run one diffFrom per sheet the submission changes.
      expect(diffFrom).toHaveBeenCalledTimes(all.submissions[2].sheets.length);
      expect(new Set(diffFrom.mock.calls.map((c) => c[0]))).toEqual(new Set([all.submissions[2].base]));
    } finally {
      fresh.backend.close();
      await fresh.app.close();
    }
  });

  it('caches by base and head: a second list computes nothing new; a commit on the branch changes its entry', async () => {
    const tip = await submit([{ op: 'upsert', sheet: 'tips', record: { id: 't1' } }], 'A tip');
    const other = await submit([{ op: 'patch', sheet: 'places', path: 'food/f1', patch: { hours: '9-5' } }], 'Hours');
    const diffFrom = vi.spyOn(Sheet.prototype, 'diffFrom');
    const first = json(await get('/v0/submissions?include=changes'));
    expect(diffFrom).toHaveBeenCalledTimes(2);
    diffFrom.mockClear();
    expect(json(await get('/v0/submissions?include=changes'))).toEqual(first);
    expect(diffFrom).not.toHaveBeenCalled();

    // A new head is a new key: that entry is computed again, the other is not.
    await fx.repo.transact({ parent: tip.ref, branch: tip.ref, message: 'And a pump', author: jane, committer: jane }, async (tx) => {
      await (await tx.sheet('places')).upsert({ slug: 'w2', kind: 'water', name: 'Pump' });
    });
    const after = json(await get('/v0/submissions?include=changes'));
    const entry = after.submissions.find((s: { id: string }) => s.id === tip.id);
    expect(entry.changes).toEqual([
      { sheet: 'places', path: 'water/w2', status: 'added' },
      { sheet: 'tips', path: 't1', status: 'added' },
    ]);
    expect(diffFrom.mock.calls).toHaveLength(2); // the two sheets of the moved submission only
    expect(after.submissions.find((s: { id: string }) => s.id === other.id).changes).toEqual([{ sheet: 'places', path: 'food/f1', status: 'modified' }]);
    expect(entry.changes).toEqual(summary(json(await get(`/v0/submissions/${tip.id}`))));
  });

  it('the OpenAPI document lists the include parameter and the optional changes member', async () => {
    const doc = json(await get('/v0/openapi.json'));
    const list = doc.paths['/v0/submissions'].get;
    expect(list.parameters).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'include', in: 'query', schema: expect.objectContaining({ type: 'array' }) })]));
    const item = list.responses['200'].content['application/json'].schema.properties.submissions.items;
    expect(item.properties.changes.anyOf).toEqual([{ type: 'null' }, expect.objectContaining({ type: 'array', items: expect.objectContaining({ required: ['sheet', 'path', 'status'] }) })]);
    expect(item.properties.changesError).toMatchObject({ type: 'object', required: expect.arrayContaining(['code', 'status']) });
    expect(item.required).not.toContain('changesError');
    expect(item.properties.changes.description).toMatch(/include=changes/);
    expect(item.required).not.toContain('changes');
    expect(item.properties).toHaveProperty('pullRequest');
  });

  it('the client passes include and returns the changes; without it, none', async () => {
    const sub = await submit([{ op: 'upsert', sheet: 'tips', record: { id: 't1' } }]);
    const urls: string[] = [];
    const viaInject: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      urls.push(url.pathname + url.search);
      const res = await app.inject({ method: (init?.method ?? 'GET') as 'GET', url: url.pathname + url.search, headers: { host: 'localhost' } });
      return new Response(res.body, { status: res.statusCode, headers: { 'content-type': String(res.headers['content-type']) } });
    };
    const api = createClient({ baseUrl: 'http://localhost', fetch: viaInject });
    const withChanges = await api.submissions({ include: ['changes'], perPage: 5 });
    expect(withChanges.submissions[0]!.changes).toEqual([{ sheet: 'tips', path: 't1', status: 'added' }]);
    expect(withChanges.submissions[0]!.id).toBe(sub.id);
    const without = await api.submissions();
    expect(without.submissions[0]).not.toHaveProperty('changes');
    await api.submissions({ include: [] });
    expect(urls).toEqual(['/v0/submissions?perPage=5&include=changes', '/v0/submissions', '/v0/submissions']);
  });
});

/** A commit outside the API that puts a record file the library cannot parse on a submission's branch. */
async function breakBranch(ref: string): Promise<void> {
  await fx.repo.transact({ parent: ref, branch: ref, message: 'A broken record', author: jane, committer: jane }, async (tx) => {
    tx.writeFile('tips/zz.toml', 'this = = not toml\n');
  });
}

describe('include=changes when one submission\'s changes cannot be read', () => {
  it('the page is 200: that submission carries changes null and the problem its detail answers with; the others are intact', async () => {
    const good = await submit([{ op: 'upsert', sheet: 'tips', record: { id: 'a' } }], 'Good');
    const other = await submit([{ op: 'patch', sheet: 'places', path: 'food/f1', patch: { hours: '9-5' } }], 'Hours');
    const bad = await submit([{ op: 'upsert', sheet: 'tips', record: { id: 'b' } }], 'Broken later');
    await breakBranch(bad.ref);

    // The plain list was never affected; the detail of the broken one is its error.
    expect((await get('/v0/submissions')).statusCode).toBe(200);
    const detail = await get(`/v0/submissions/${bad.id}`);
    expect(detail.statusCode).toBe(500);
    const detailProblem = json(detail);
    expect(detailProblem).toMatchObject({ code: 'config_invalid', status: 500, detail: GENERIC_DETAIL });

    const res = await get('/v0/submissions?include=changes');
    expect(res.statusCode, res.body).toBe(200);
    const byId = new Map<string, any>(json(res).submissions.map((s: { id: string }) => [s.id, s]));
    expect(byId.get(bad.id).changes).toBeNull();
    expect(byId.get(bad.id).changesError).toEqual(detailProblem);
    for (const sub of [good, other]) {
      expect(byId.get(sub.id).changes).toEqual(summary(json(await get(`/v0/submissions/${sub.id}`))));
      expect(byId.get(sub.id)).not.toHaveProperty('changesError');
    }
    expect(byId.get(good.id).changes).toEqual([{ sheet: 'tips', path: 'a', status: 'added' }]);

    // A failure is never cached: a second list computes the broken one again (and only it), to the same answer.
    const diffFrom = vi.spyOn(Sheet.prototype, 'diffFrom');
    expect(json(await get('/v0/submissions?include=changes'))).toEqual(json(res));
    expect(diffFrom).toHaveBeenCalled();
    const computed = new Set(diffFrom.mock.calls.map((c) => c[0]));
    expect(computed).toEqual(new Set([byId.get(bad.id).base]));
  });

  it('with exposeErrors, the problem carries the library\'s message', async () => {
    const bad = await submit([{ op: 'upsert', sheet: 'tips', record: { id: 'b' } }]);
    await breakBranch(bad.ref);
    const exposed = await makeApp({ exposeErrors: true });
    try {
      const [entry] = json(await get('/v0/submissions?include=changes', exposed.app)).submissions;
      expect(entry.changes).toBeNull();
      expect(entry.changesError.code).toBe('config_invalid');
      expect(entry.changesError.detail).not.toBe(GENERIC_DETAIL);
      expect(entry.changesError.detail).toBe(json(await get(`/v0/submissions/${bad.id}`, exposed.app)).detail);
    } finally {
      exposed.backend.close();
      await exposed.app.close();
    }
  });

  for (const [kind, error] of [
    // The core folds a failed object read into a library class: a passing fault, not a verdict.
    ['a library error (a transient read the core reports as config_invalid)', () => new ConfigError('config_invalid', 'could not open the object database')],
    ['any other error (I/O)', () => new Error('EIO: the disk went away')],
  ] as const) {
    it(`${kind} is not cached: the next list computes again and gets the changes; logged once`, async () => {
      const logs: string[] = [];
      const logged = await makeApp({ logs });
      try {
        const sub = await submit([{ op: 'upsert', sheet: 'tips', record: { id: 'a' } }]);
        const diffFrom = vi.spyOn(Sheet.prototype, 'diffFrom').mockImplementationOnce(async function* () {
          throw error();
        } as never);
        const [failed] = json(await get('/v0/submissions?include=changes', logged.app)).submissions;
        expect(failed).toMatchObject({ id: sub.id, changes: null, changesError: { status: 500, detail: GENERIC_DETAIL } });
        expect(JSON.stringify(failed)).not.toMatch(/EIO|object database/);
        expect(logs).toHaveLength(1);
        const [again] = json(await get('/v0/submissions?include=changes', logged.app)).submissions;
        expect(again.changes).toEqual([{ sheet: 'tips', path: 'a', status: 'added' }]);
        expect(again).not.toHaveProperty('changesError');
        expect(diffFrom).toHaveBeenCalledTimes(2);
        // The success is cached, and nothing more is logged.
        expect(json(await get('/v0/submissions?include=changes', logged.app)).submissions[0].changes).toEqual(again.changes);
        expect(diffFrom).toHaveBeenCalledTimes(2);
        expect(logs).toHaveLength(1);
      } finally {
        logged.backend.close();
        await logged.app.close();
      }
    });
  }

  it('concurrent lists share one computation in flight, a failing one included', async () => {
    const sub = await submit([{ op: 'upsert', sheet: 'tips', record: { id: 'a' } }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const computing = new Promise<void>((resolve) => (entered = resolve));
    const diffFrom = vi.spyOn(Sheet.prototype, 'diffFrom').mockImplementationOnce(async function* () {
      entered();
      await gate;
      throw new ConfigError('config_invalid', 'could not open the object database');
    } as never);
    // The second list's lookup of the pair, seen without timing: the cache's own get.
    const get0 = Lru.prototype.get;
    let lookups = 0;
    let joined!: () => void;
    const secondLookup = new Promise<void>((resolve) => (joined = resolve));
    vi.spyOn(Lru.prototype, 'get').mockImplementation(function (this: Lru<unknown>, key: string) {
      if (key.includes('..') && ++lookups === 2) joined();
      return get0.call(this, key);
    });
    const first = get('/v0/submissions?include=changes');
    await computing;
    const second = get('/v0/submissions?include=changes');
    await secondLookup;
    release();
    const [a, b] = (await Promise.all([first, second])).map((r) => json(r).submissions[0]);
    expect(a).toMatchObject({ id: sub.id, changes: null, changesError: { code: 'config_invalid' } });
    expect(b).toEqual(a);
    expect(diffFrom).toHaveBeenCalledTimes(1);
    // Removed once settled: the next list computes, and succeeds.
    expect(json(await get('/v0/submissions?include=changes')).submissions[0].changes).toEqual([{ sheet: 'tips', path: 'a', status: 'added' }]);
    expect(diffFrom).toHaveBeenCalledTimes(2);
  });

  it('a backend that ignores changes: true gets no silent 200: each such submission is changes null with internal_error', async () => {
    const sub = await submit([{ op: 'upsert', sheet: 'tips', record: { id: 'a' } }]);
    const ignoring = await makeApp({
      wrap: (b) => ({ ...b, submissions: (o) => b.submissions(o === undefined ? undefined : { ...(o.page === undefined ? {} : { page: o.page }), ...(o.perPage === undefined ? {} : { perPage: o.perPage }) }) }),
    });
    try {
      const res = await get('/v0/submissions?include=changes', ignoring.app);
      expect(res.statusCode).toBe(200);
      const [entry] = json(res).submissions;
      expect(entry).toMatchObject({ id: sub.id, changes: null, changesError: { code: 'internal_error', status: 500, detail: GENERIC_DETAIL } });
      // Without include, that backend's list is passed through as it is.
      expect(json(await get('/v0/submissions', ignoring.app)).submissions[0]).not.toHaveProperty('changes');
    } finally {
      ignoring.backend.close();
      await ignoring.app.close();
    }
  });
});

describe('the cache helper', () => {
  it('a rejected entry is removed only while it is still the cached one', async () => {
    const cache = new Lru<Promise<string>>(1);
    let rejectOld!: (err: Error) => void;
    const old = memo(cache, 'k', () => new Promise<string>((_resolve, reject) => (rejectOld = reject)));
    memo(cache, 'other', async () => 'evicts k');
    const newer = memo(cache, 'k', async () => 'newer');
    expect(newer).not.toBe(old);
    rejectOld(new Error('late'));
    await expect(old).rejects.toThrow('late');
    await new Promise((resolve) => setImmediate(resolve));
    expect(memo(cache, 'k', async () => 'recomputed')).toBe(newer);
    // And one still cached is removed when it rejects.
    const failing = memo(cache, 'k2', async () => Promise.reject(new Error('no')));
    await expect(failing).rejects.toThrow('no');
    await new Promise((resolve) => setImmediate(resolve));
    expect(memo(cache, 'k2', async () => 'fresh')).not.toBe(failing);
  });

  it("localBackend's per-commit caches keep a newer entry when an evicted, older one rejects", async () => {
    // openSheets held by hand for the first key; every other call has no sheets.
    let rejectFirst!: (err: Error) => void;
    const openSheets = vi
      .spyOn(Repository.prototype, 'openSheets')
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectFirst = reject)))
      .mockImplementation(async () => ({}));
    const old = backend.sheets('k');
    for (let i = 0; i < 16; i++) await backend.sheets(`evict-${i}`); // the caches hold 16 commits
    const calls = openSheets.mock.calls.length;
    expect(await backend.sheets('k')).toEqual([]);
    expect(openSheets).toHaveBeenCalledTimes(calls + 1);
    rejectFirst(new Error('late'));
    await expect(old).rejects.toThrow('late');
    await new Promise((resolve) => setImmediate(resolve));
    // Both the listing and the sheets under 'k' are still the newer ones.
    expect(await backend.sheets('k')).toEqual([]);
    await backend.records('k', 'none')[Symbol.asyncIterator]().next().catch(() => undefined);
    expect(openSheets).toHaveBeenCalledTimes(calls + 1);
  });
});
