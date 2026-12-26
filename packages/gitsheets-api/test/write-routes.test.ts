// The write and submission routes through inject(), against a synthetic
// repository. See specs/api/http.md § Write semantics, § Submissions,
// § Attachments through the API, § Commit metadata, § Concurrency.

import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import Fastify, { type FastifyInstance, type FastifyRequest, type LightMyRequestResponse } from 'fastify';
import { openRepo } from 'gitsheets';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { gitsheetsApi, localAuthorize, localBackend, type Authorize, type Backend, type WriteDraft } from '../src/index.js';
import { submissionChanges } from '../src/routes/write.js';
import {
  exifJpeg,
  exifJpegStripped,
  FAKE_GPS,
  hugePngHeader,
  makeWriteFixture,
  multipart,
  PLACES,
  png,
  pngWithText,
  SECRET,
  webp,
  type WriteFixture,
} from './write-fixture.js';

let fx: WriteFixture;
let app: FastifyInstance;

const json = (res: LightMyRequestResponse): any => JSON.parse(res.body);

function expectProblem(res: LightMyRequestResponse, status: number, code: string): any {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
  expect(res.headers['cache-control']).toBe('no-store');
  const body = json(res);
  expect(body).toMatchObject({ type: `urn:gitsheets:problem:${code}`, status, code });
  return body;
}

async function makeApp(opts: { authorize?: Authorize; maxBodyBytes?: number; backend?: Backend; identity?: object } = {}): Promise<FastifyInstance> {
  const a = Fastify();
  await a.register(gitsheetsApi, { backend: opts.backend ?? localBackend({ gitDir: fx.gitDir }), authorize: localAuthorize, ...opts } as never);
  await a.ready();
  return a;
}

const post = (url: string, payload: unknown, headers: Record<string, string> = {}, on: FastifyInstance = app) =>
  on.inject({ method: 'POST', url, headers: { host: 'localhost', 'content-type': 'application/json', ...headers }, payload: JSON.stringify(payload) });

const postMultipart = (url: string, mp: { body: Buffer; contentType: string }, headers: Record<string, string> = {}, on: FastifyInstance = app) =>
  on.inject({ method: 'POST', url, headers: { host: 'localhost', 'content-type': mp.contentType, ...headers }, payload: mp.body });

const get = (url: string, on: FastifyInstance = app) => on.inject({ method: 'GET', url, headers: { host: 'localhost' } });

beforeEach(async () => {
  fx = await makeWriteFixture();
  app = await makeApp();
});

afterEach(async () => {
  await app?.close();
  await fx?.cleanup();
});

describe('POST /v0/records: direct writes', () => {
  it('one write over two direct sheets is one commit on the target, with the commit metadata', async () => {
    const res = await post(
      '/v0/records',
      {
        changes: [
          { op: 'upsert', sheet: 'areas', record: { id: 'south', label: 'South' } },
          { op: 'patch', sheet: 'notes', path: 'n1', patch: { text: 'hello again' } },
          { op: 'upsert', sheet: 'areas', record: { id: 'north', label: 'North (renamed)' } },
        ],
      },
      { 'user-agent': 'SecretAgent/1.0', 'x-forwarded-for': '203.0.113.9' },
    );
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = json(res);
    expect(body).toEqual({
      commit: expect.stringMatching(/^[0-9a-f]{40}$/),
      ref: 'refs/heads/main',
      changes: [
        { sheet: 'areas', path: 'south', action: 'create' },
        { sheet: 'notes', path: 'n1', action: 'update' },
        { sheet: 'areas', path: 'north', action: 'update' },
      ],
    });
    expect(res.headers['gitsheets-commit']).toBe(body.commit);
    expect(await fx.tip()).toBe(body.commit);

    const c = await fx.repo.readCommit(body.commit);
    expect(c!.parents).toEqual([fx.seed]);
    expect(c!.author).toMatchObject({ name: 'local', email: 'local@noreply.invalid' });
    expect(c!.committer).toMatchObject({ name: 'gitsheets-api', email: 'gitsheets-api@noreply.invalid' });
    expect(c!.subject).toBe('3 changes to areas, notes');
    expect(c!.trailers).toEqual([
      { key: 'Action', value: 'record.write' },
      { key: 'Actor-Slug', value: 'local' },
      { key: 'Subject-Type', value: 'areas' },
      { key: 'Subject-Id', value: 'south' },
      { key: 'Subject-Type', value: 'notes' },
      { key: 'Subject-Id', value: 'n1' },
      { key: 'Subject-Type', value: 'areas' },
      { key: 'Subject-Id', value: 'north' },
    ]);
    // Nothing about the request reaches the commit.
    const raw = await fx.git('cat-file', 'commit', body.commit);
    expect(raw).not.toMatch(/SecretAgent|203\.0\.113\.9|127\.0\.0\.1|localhost|User-Agent|User-Ip|Host:/);

    // Read back through the API.
    const read = json(await get('/v0/sheets/areas/records/south'));
    expect(read.record).toEqual({ id: 'south', label: 'South' });
  });

  it('a write whose changes are already true makes no commit: 200, commit null', async () => {
    const res = await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'center', label: 'Center City' } }] });
    expect(res.statusCode).toBe(200);
    expect(json(res)).toMatchObject({ commit: null, changes: [{ sheet: 'areas', path: 'center', action: 'update' }] });
    expect(res.headers['gitsheets-commit']).toBeUndefined();
    expect(await fx.tip()).toBe(fx.seed);
  });

  it('the message is the subject and body; the default subject names one change', async () => {
    const one = json(await post('/v0/records', { changes: [{ op: 'delete', sheet: 'areas', path: 'north' }] }));
    expect((await fx.repo.readCommit(one.commit))!.subject).toBe('delete areas/north');
    const two = json(
      await post('/v0/records', {
        message: 'Add the east area\n\nRequested at the meeting.\nNot-A-Trailer: kept in the body',
        changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'east' } }],
      }),
    );
    const c = (await fx.repo.readCommit(two.commit))!;
    expect(c.subject).toBe('Add the east area');
    expect(c.body).toContain('Not-A-Trailer: kept in the body');
    expect(c.trailers.map((t) => t.key)).toEqual(['Action', 'Actor-Slug', 'Subject-Type', 'Subject-Id']);
  });

  it('an agent actor carries Actor-Kind and Grant-Id; identity sets the host and committer', async () => {
    const a = await makeApp({
      authorize: async () => ({ kind: 'agent', slug: 'bot-7', grantId: 'grant.42' }),
      identity: { noreplyHost: 'example.org', committer: { name: 'Data Service', email: 'data@example.org' } },
    });
    const res = await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'east' } }] }, {}, a);
    expect(res.statusCode, res.body).toBe(201);
    const c = (await fx.repo.readCommit(json(res).commit))!;
    expect(c.author).toMatchObject({ name: 'bot-7', email: 'bot-7@example.org' });
    expect(c.committer).toMatchObject({ name: 'Data Service', email: 'data@example.org' });
    expect(c.trailers).toEqual([
      { key: 'Action', value: 'record.write' },
      { key: 'Actor-Slug', value: 'bot-7' },
      { key: 'Actor-Kind', value: 'agent' },
      { key: 'Grant-Id', value: 'grant.42' },
      { key: 'Subject-Type', value: 'areas' },
      { key: 'Subject-Id', value: 'east' },
    ]);
    await a.close();
  });

  it('policy: a submission-mode sheet, a sheet with no table, a rollup sheet, an action not allowed, an unknown sheet', async () => {
    const cases: Array<[unknown, number, string]> = [
      [{ op: 'upsert', sheet: 'places', record: { slug: 'x', kind: 'water', name: 'X' } }, 403, 'sheet_not_writable'],
      [{ op: 'upsert', sheet: 'locked', record: { id: 'l2' } }, 403, 'sheet_not_writable'],
      [{ op: 'upsert', sheet: 'area-count', record: { count: 99 } }, 403, 'sheet_not_writable'],
      [{ op: 'delete', sheet: 'notes', path: 'n1' }, 403, 'sheet_not_writable'],
      [{ op: 'upsert', sheet: 'nope', record: { id: 'x' } }, 404, 'sheet_not_found'],
    ];
    for (const [change, status, code] of cases) {
      expectProblem(await post('/v0/records', { changes: [change] }), status, code);
    }
    expect(await fx.tip()).toBe(fx.seed);
  });

  it('an anonymous actor cannot write directly', async () => {
    const a = await makeApp({ authorize: async () => ({ kind: 'anonymous' }) });
    expectProblem(await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'east' } }] }, {}, a), 403, 'not_authorized');
    expect(await fx.tip()).toBe(fx.seed);
    await a.close();
  });

  it('validation and references refuse with the library codes, and nothing is written', async () => {
    const missing = expectProblem(await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { label: 'no id' } }] }), 422, 'path_render_failed');
    expect(missing.detail).toBeTruthy();
    const typed = expectProblem(await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'x', label: 7 } }] }), 422, 'validation_failed');
    expect(typed.issues[0]).toMatchObject({ source: 'json-schema', path: ['label'], change: 0, sheet: 'areas', record: 'x' });
    expect(typed.detail).toBe('changes[0]: areas/x: label: 7 is not of type "string"');
    // Deleting an area a place references: the commit-time reference pass.
    const ref = expectProblem(await post('/v0/records', { changes: [{ op: 'delete', sheet: 'areas', path: 'center' }] }), 422, 'reference_unresolved');
    // The referring record is not one this write wrote: it names the record, not a change.
    expect(ref.issues[0]).toMatchObject({ source: 'reference', sheet: 'places', record: 'water/w1' });
    expect(ref.issues[0].change).toBeUndefined();
    expect(ref.detail).toMatch(/^places\/water\/w1: area: /);
    expect(await fx.tip()).toBe(fx.seed);
  });

  it('a reference into a named source validates through its reconciled commit, and its issue carries targetSource', async () => {
    // A mirrored source on an unrelated branch, and a working sheet that refers into it.
    await fx.repo.transact({ message: 'mirror', parent: null, branch: 'mirror/crm' }, async (tx) => {
      tx.writeFile('.gitsheets/accounts.toml', "[gitsheet]\nroot = 'accounts'\npath = '${{ id }}'\n");
      tx.writeFile('accounts/a1.toml', 'id = "a1"\n');
    });
    await fx.repo.transact({ message: 'visits', reconcile: { crm: 'refs/heads/mirror/crm' } }, async (tx) => {
      tx.writeFile(
        '.gitsheets/visits.toml',
        "[gitsheet]\nroot = 'visits'\npath = '${{ id }}'\n\n[gitsheet.fields.account]\nreference = { source = 'crm', sheet = 'accounts' }\n\n[gitsheet.submissions]\nmode = 'direct'\n",
      );
    });
    const before = await fx.tip();
    const bad = expectProblem(await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'visits', record: { id: 'v1', account: 'a9' } }] }), 422, 'reference_unresolved');
    expect(bad.issues[0]).toMatchObject({ source: 'reference', sheet: 'visits', record: 'v1', change: 0, target: 'accounts', targetSource: 'crm', value: 'a9' });
    expect(await fx.tip()).toBe(before);
    const ok = await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'visits', record: { id: 'v1', account: 'a1' } }] });
    expect(ok.statusCode, ok.body).toBeLessThan(300);
  });

  it('a write of several changes names the change, sheet and record of each issue (§ Validation issues)', async () => {
    const two = {
      changes: [
        { op: 'upsert', sheet: 'tips', record: { id: 't9' } },
        { op: 'upsert', sheet: 'places', record: { slug: 'x', kind: 'water', hours: ['9-5'] } },
      ],
    };
    const body = expectProblem(await post('/v0/submissions', two), 422, 'validation_failed');
    expect(body.issues).toHaveLength(2);
    for (const issue of body.issues) expect(issue).toMatchObject({ source: 'json-schema', change: 1, sheet: 'places', record: 'water/x' });
    // A missing required property: the object's path, the keyword in code, the name only in message.
    expect(body.issues).toContainEqual(expect.objectContaining({ path: [], code: 'required', schemaPath: '#/required' }));
    expect(body.issues).toContainEqual(expect.objectContaining({ path: ['hours'], code: 'type' }));
    expect(body.detail).toMatch(/^changes\[1\]: places\/water\/x: .+ \(and 1 more\)$/);
    // A dangling reference the write itself wrote is its change's.
    const dangling = expectProblem(
      await post('/v0/submissions', {
        changes: [
          { op: 'upsert', sheet: 'tips', record: { id: 't9' } },
          { op: 'upsert', sheet: 'places', record: { slug: 'y', kind: 'water', name: 'Y', area: 'atlantis' } },
        ],
      }),
      422,
      'reference_unresolved',
    );
    expect(dangling.issues[0]).toMatchObject({ source: 'reference', change: 1, sheet: 'places', record: 'water/y', value: 'atlantis' });
    expect(dangling.detail).toMatch(/^changes\[1\]: places\/water\/y: area: /);
    expect((await fx.refs()).filter((r) => r.includes('submissions'))).toEqual([]);
  });

  it('patch and delete: no record, a rename, an unsafe path', async () => {
    expectProblem(await post('/v0/records', { changes: [{ op: 'patch', sheet: 'areas', path: 'nowhere', patch: { label: 'x' } }] }), 404, 'record_not_found');
    expectProblem(await post('/v0/records', { changes: [{ op: 'delete', sheet: 'areas', path: 'nowhere' }] }), 404, 'record_not_found');
    expectProblem(await post('/v0/records', { changes: [{ op: 'patch', sheet: 'areas', path: 'north', patch: { id: 'moved' } }] }), 400, 'request_invalid');
    for (const path of ['../places/water/w1', 'a/../north', './north', 'north/', '/north', 'a\\b', 'x\u0000y']) {
      expectProblem(await post('/v0/records', { changes: [{ op: 'delete', sheet: 'areas', path }] }), 404, 'record_not_found');
      expectProblem(await post('/v0/records', { changes: [{ op: 'patch', sheet: 'areas', path, patch: { label: 'x' } }] }), 404, 'record_not_found');
    }
    // A record whose path would render outside its sheet's root.
    for (const id of ['..', '.', '../x', 'a/b']) {
      expectProblem(await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id } }] }), 422, 'path_invalid_chars');
    }
    expect(await fx.tip()).toBe(fx.seed);
    expect((await fx.git('ls-tree', '-r', '--name-only', 'main')).split('\n').every((p) => !p.includes('..'))).toBe(true);
  });

  it('a patch merges into the record (RFC 7396)', async () => {
    const res = await post('/v0/records', { changes: [{ op: 'patch', sheet: 'areas', path: 'north', patch: { label: null } }] });
    expect(res.statusCode, res.body).toBe(201);
    expect(json(await get('/v0/sheets/areas/records/north')).record).toEqual({ id: 'north' });
  });
});

describe('the request: shape, content type, size', () => {
  const ok = { op: 'upsert', sheet: 'areas', record: { id: 'east' } };

  it('refuses a malformed envelope with 400 request_invalid, before anything else', async () => {
    const big = 'x'.repeat(4097);
    const bodies: unknown[] = [
      [],
      'changes',
      {},
      { changes: [] },
      { changes: 'nope' },
      { changes: Array.from({ length: 101 }, (_, i) => ({ op: 'upsert', sheet: 'areas', record: { id: `a${i}` } })) },
      { changes: [ok], extra: true },
      { changes: [ok], message: 7 },
      { changes: [ok], message: big },
      { changes: [{ op: 'rename', sheet: 'areas', path: 'north' }] },
      { changes: [{ ...ok, path: 'east' }] },
      { changes: [{ op: 'upsert', sheet: 'areas' }] },
      { changes: [{ op: 'upsert', sheet: '', record: { id: 'x' } }] },
      { changes: [{ op: 'upsert', sheet: 'areas', record: 'x' }] },
      { changes: [{ op: 'patch', sheet: 'areas', path: 'north', patch: [1] }] },
      { changes: [{ op: 'delete', sheet: 'areas', path: 5 }] },
      { changes: [{ ...ok, attachments: { 'a.png': 5 } }] },
      { changes: [{ ...ok, attachments: ['a.png'] }] },
      // The same record twice, by the path given and by the path rendered.
      { changes: [ok, ok] },
      { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'north' } }, { op: 'patch', sheet: 'areas', path: 'north', patch: { label: 'n' } }] },
      // Files referenced in a JSON write were not sent.
      { changes: [{ ...ok, attachments: { 'a.png': 'file0' } }] },
      // The same part twice.
      {
        changes: [
          { op: 'upsert', sheet: 'notes', record: { id: 'n2' }, attachments: { 'a.png': 'file0' } },
          { op: 'upsert', sheet: 'notes', record: { id: 'n3' }, attachments: { 'b.png': 'file0' } },
        ],
      },
    ];
    for (const b of bodies) {
      expectProblem(await post('/v0/records', b), 400, 'request_invalid');
    }
    // A 4096-byte message is fine; 4097 bytes in multibyte characters is not.
    expect((await post('/v0/records', { changes: [ok], message: 'é'.repeat(2048) })).statusCode).toBe(201);
    expectProblem(await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'west' } }], message: `${'é'.repeat(2048)}x` }), 400, 'request_invalid');
  });

  it('refuses prototype-poisoning keys in a JSON body and in a multipart changes part', async () => {
    const poisoned = '{"changes":[{"op":"upsert","sheet":"areas","record":{"id":"p","__proto__":{"x":1}}}]}';
    const res = await app.inject({ method: 'POST', url: '/v0/records', headers: { host: 'localhost', 'content-type': 'application/json' }, payload: poisoned });
    expectProblem(res, 400, 'request_invalid');
    const boundary = 'b0undary';
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="changes"\r\n\r\n${poisoned}\r\n--${boundary}--\r\n`;
    expectProblem(
      await app.inject({ method: 'POST', url: '/v0/records', headers: { host: 'localhost', 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: body }),
      400,
      'request_invalid',
    );
    const ctor = { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'p', constructor: { prototype: { x: 1 } } } }] };
    expectProblem(await postMultipart('/v0/records', multipart(ctor, [])), 400, 'request_invalid');
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
    expect(await fx.tip()).toBe(fx.seed);
  });

  it('a body that is neither JSON nor multipart is 415 media_type_unsupported', async () => {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded']) {
      const res = await app.inject({ method: 'POST', url: '/v0/records', headers: { host: 'localhost', 'content-type': type }, payload: 'changes=1' });
      expectProblem(res, 415, 'media_type_unsupported');
    }
    expectProblem(await app.inject({ method: 'POST', url: '/v0/records', headers: { host: 'localhost' } }), 415, 'media_type_unsupported');
  });

  it('a body over maxBodyBytes is 413 request_too_large, JSON or multipart, declared or streamed', async () => {
    const small = await makeApp({ maxBodyBytes: 4096 });
    const filler = 'y'.repeat(5000);
    expectProblem(await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'z', label: filler } }] }, {}, small), 413, 'request_too_large');
    const mp = multipart({ changes: [{ op: 'upsert', sheet: 'notes', record: { id: 'n9' }, attachments: { 'a.png': 'file0' } }] }, [
      { part: 'file0', bytes: new Uint8Array(6000), type: 'image/png', filename: 'a.png' },
    ]);
    const declared = await postMultipart('/v0/records', mp, {}, small);
    expectProblem(declared, 413, 'request_too_large');
    expect(declared.headers['connection']).toBe('close');
    // Streamed with no Content-Length: counted as it arrives.
    const streamed = await small.inject({
      method: 'POST',
      url: '/v0/records',
      headers: { host: 'localhost', 'content-type': mp.contentType, 'transfer-encoding': 'chunked' },
      payload: Readable.from([mp.body.subarray(0, 1000), mp.body.subarray(1000)]),
    });
    expectProblem(streamed, 413, 'request_too_large');
    expect(await fx.tip()).toBe(fx.seed);
    await small.close();
  });

  it('multipart: changes first, one non-file part, every part referenced and sent once, at most 100 files', async () => {
    const change = { op: 'upsert', sheet: 'notes', record: { id: 'n2' }, attachments: { 'a.png': 'file0' } };
    const file = { part: 'file0', bytes: await png(), type: 'image/png', filename: 'a.png' };
    const cases: Array<{ body: Buffer; contentType: string }> = [
      multipart({ changes: [change] }, [file], { changesFirst: false }),
      multipart({ changes: [change] }, [file], { extraField: true }),
      multipart({ changes: [change] }, [file, { ...file, part: 'file9' }]),
      multipart({ changes: [change] }, []),
      multipart({ changes: [change] }, [file, file]),
      multipart({ changes: [{ ...change, attachments: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`a${i}.png`, `f${i}`])) }] }, Array.from({ length: 101 }, (_, i) => ({ ...file, part: `f${i}` }))),
    ];
    for (const mp of cases) {
      expectProblem(await postMultipart('/v0/records', mp), 400, 'request_invalid');
    }
    // A part named like an Object.prototype member.
    expectProblem(await postMultipart('/v0/records', multipart({ changes: [{ ...change, attachments: { 'a.png': 'toString' } }] }, [{ ...file, part: 'toString' }])), 400, 'request_invalid');
    // Not JSON.
    const boundary = 'xx';
    expectProblem(
      await app.inject({
        method: 'POST',
        url: '/v0/records',
        headers: { host: 'localhost', 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: `--${boundary}\r\nContent-Disposition: form-data; name="changes"\r\n\r\n{nope\r\n--${boundary}--\r\n`,
      }),
      400,
      'request_invalid',
    );
    expect(await fx.tip()).toBe(fx.seed);
  });
});

describe('attachments through a write', () => {
  const note = (attachments: Record<string, string>) => ({ changes: [{ op: 'upsert', sheet: 'notes', record: { id: 'n2' }, attachments }] });
  const place = (attachments: Record<string, string>, slug = 'p1') => ({
    changes: [{ op: 'upsert', sheet: 'places', record: { slug, kind: 'water', name: 'Spring' }, attachments }],
  });

  it('a direct write lands the record and its file in one commit', async () => {
    const bytes = await png();
    const res = await postMultipart('/v0/records', multipart(note({ 'pic.PNG': 'file0' }), [{ part: 'file0', bytes, type: 'image/png', filename: 'x.png' }]));
    expect(res.statusCode, res.body).toBe(201);
    const files = (await fx.git('ls-tree', '-r', '--name-only', 'main', 'notes')).split('\n');
    expect(files).toEqual(['notes/n1.toml', 'notes/n2.toml', 'notes/n2/pic.PNG']);
    const read = json(await get('/v0/sheets/notes/records/n2'));
    expect(read.attachments).toEqual([{ name: 'pic.PNG', mimeType: 'image/png', hash: expect.any(String), size: expect.any(Number) }]);
  });

  it('refuses a file on a sheet with no policy, a type not allowed, a Content-Type that is not the extension’s, bytes that are not the type', async () => {
    const jpg = await exifJpeg();
    const pngBytes = await png();
    const tip = { changes: [{ op: 'upsert', sheet: 'tips', record: { id: 't1' }, attachments: { 'a.jpg': 'f' } }] };
    const cases: Array<[{ body: Buffer; contentType: string }, string]> = [
      [multipart(tip, [{ part: 'f', bytes: jpg, type: 'image/jpeg' }]), 'no [gitsheet.attachments]'],
      [multipart(place({ 'a.gif': 'f' }), [{ part: 'f', bytes: jpg, type: 'image/gif' }]), 'extension'],
      [multipart(place({ 'a.txt': 'f' }), [{ part: 'f', bytes: 'hello', type: 'text/plain' }]), 'extension'],
      [multipart(place({ 'a.jpg': 'f' }), [{ part: 'f', bytes: pngBytes, type: 'image/png' }]), 'Content-Type'],
      [multipart(place({ 'a.jpg': 'f' }), [{ part: 'f', bytes: pngBytes, type: 'image/jpeg' }]), 'signature'],
      [multipart(place({ 'a.jpg': 'f' }), [{ part: 'f', bytes: '<svg xmlns="http://www.w3.org/2000/svg"/>', type: 'image/jpeg' }]), 'signature'],
    ];
    for (const [mp, why] of cases) {
      const body = expectProblem(await postMultipart('/v0/submissions', mp), 415, 'attachment_type_refused');
      expect(body.issues, why).toEqual([expect.objectContaining({ source: 'attachment', code: 'types' })]);
      expect(body.detail, why).toMatch(new RegExp(why.replace(/[[\]]/g, '\\$&')));
    }
    expect((await fx.refs()).filter((r) => r.includes('submissions'))).toEqual([]);
  });

  it('refuses a file over maxSize as sent (413) while reading only up to it, even when stripped it would fit', async () => {
    const big = await pngWithText(3000);
    expect(big.length).toBeGreaterThan(2000);
    expect((await png()).length).toBeLessThan(2000);
    const body = expectProblem(
      await postMultipart('/v0/records', multipart(note({ 'a.png': 'f' }), [{ part: 'f', bytes: new Uint8Array(big), type: 'image/png' }])),
      413,
      'attachment_too_large',
    );
    expect(body.issues).toEqual([
      expect.objectContaining({ source: 'attachment', code: 'maxSize', path: ['a.png'], record: 'n2', sheet: 'notes', change: 0 }),
    ]);
    expect(await fx.tip()).toBe(fx.seed);
  });

  it('the library counts: a write that adds a name past maxCount is refused, a replacement is not', async () => {
    const a = await png();
    const three = multipart(place({ 'a.png': 'f1', 'b.png': 'f2', 'c.png': 'f3' }), [
      { part: 'f1', bytes: a, type: 'image/png' },
      { part: 'f2', bytes: a, type: 'image/png' },
      { part: 'f3', bytes: a, type: 'image/png' },
    ]);
    const body = expectProblem(await postMultipart('/v0/submissions', three), 422, 'attachment_count_exceeded');
    expect(body.issues).toEqual([expect.objectContaining({ source: 'attachment', code: 'maxCount', change: 0, sheet: 'places', record: 'water/p1' })]);
    expect(body.detail).toMatch(/^changes\[0\]: places\/water\/p1: [a-c]\.png: /);
    const two = multipart(place({ 'a.png': 'f1', 'b.webp': 'f2' }), [
      { part: 'f1', bytes: a, type: 'image/png' },
      { part: 'f2', bytes: await webp(), type: 'image/webp' },
    ]);
    expect((await postMultipart('/v0/submissions', two)).statusCode).toBe(201);
  });

  it('refuses an attachment name that is not a simple filename (400)', async () => {
    for (const name of ['../x.png', 'a/b.png', 'a\\b.png', '.hidden.png', 'x\u0001.png', `${'n'.repeat(252)}.png`]) {
      expectProblem(await postMultipart('/v0/records', multipart(note({ [name]: 'f' }), [{ part: 'f', bytes: await png(), type: 'image/png' }])), 400, 'request_invalid');
    }
  });

  /** Git's blob id of `bytes` (the fixture's repository uses SHA-1). */
  const blobId = (bytes: Uint8Array) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

  it('the library strips the metadata: no fake GPS or comment stored, orientation kept, the stored hash and size reported', async () => {
    const original = await exifJpeg();
    const stripped = exifJpegStripped();
    expect(Buffer.from(original).includes(FAKE_GPS)).toBe(true);
    const res = await postMultipart('/v0/submissions', multipart(place({ 'photo.jpg': 'f' }), [{ part: 'f', bytes: original, type: 'image/jpeg', filename: 'IMG_1.jpg' }]));
    expect(res.statusCode, res.body).toBe(201);
    const sub = json(res).submission;
    const blob = await fx.repo.readBlob(sub.commit, 'places/water/p1/photo.jpg');
    const stored = await blob.read();
    expect(stored.includes(FAKE_GPS)).toBe(false);
    expect(stored.includes(SECRET)).toBe(false);
    // Orientation 6 survives as the minimal big-endian Exif block, and the image data is unchanged.
    expect(Buffer.from(stored).equals(Buffer.from(stripped))).toBe(true);
    expect(stored.includes(Buffer.from('4d4d002a00000008000101120003000000010006', 'hex'))).toBe(true);
    const stored_ = { hash: blobId(stripped), size: stripped.length };
    expect(stored_.hash).not.toBe(blobId(original));
    expect({ hash: blob.hash, size: blob.size }).toEqual(stored_);
    // The detail route reports the stored blob.
    const detail = json(await get(`/v0/submissions/${sub.id}`));
    expect(detail.changes[0].attachments).toEqual([{ name: 'photo.jpg', status: 'added', before: null, after: stored_ }]);
    // So do the record and the attachment read, once accepted.
    expect((await app.inject({ method: 'POST', url: `/v0/submissions/${sub.id}/accept`, headers: { host: 'localhost' } })).statusCode).toBe(200);
    const record = json(await get('/v0/sheets/places/records/water/p1'));
    expect(record.attachments).toEqual([{ name: 'photo.jpg', mimeType: 'image/jpeg', ...stored_ }]);
    const read = await get('/v0/sheets/places/records/water/p1/attachments/photo.jpg');
    expect(read.statusCode).toBe(200);
    expect(read.headers.etag).toBe(`"${stored_.hash}"`);
    expect(read.headers['content-length']).toBe(String(stored_.size));
    expect(read.rawPayload.equals(Buffer.from(stripped))).toBe(true);
  });

  it("metadata = 'keep' stores the file exactly as sent", async () => {
    // PLACES ends in its [gitsheet.attachments] table.
    await fx.repo.transact({ message: 'keep photo metadata' }, async (tx) => {
      tx.writeFile('.gitsheets/places.toml', `${PLACES}metadata = 'keep'\n`);
    });
    const sheets = json(await get('/v0/sheets'));
    expect(sheets.sheets.find((x: { name: string }) => x.name === 'places').policy.attachments).toMatchObject({ metadata: 'keep' });
    const original = await exifJpeg();
    const res = await postMultipart('/v0/submissions', multipart(place({ 'photo.jpg': 'f' }), [{ part: 'f', bytes: original, type: 'image/jpeg' }]));
    expect(res.statusCode, res.body).toBe(201);
    const blob = await fx.repo.readBlob(json(res).submission.commit, 'places/water/p1/photo.jpg');
    expect(Buffer.from(await blob.read()).equals(Buffer.from(original))).toBe(true);
    expect(blob.hash).toBe(blobId(original));
  });

  it('a file the strip rule cannot walk is 422 attachment_malformed, and nothing is written', async () => {
    const refs = await fx.refs();
    const truncated = (await exifJpeg()).subarray(0, 40);
    const cases = [
      multipart(place({ 'a.jpg': 'f' }), [{ part: 'f', bytes: truncated, type: 'image/jpeg' }]),
      multipart(place({ 'a.jpg': 'f' }), [{ part: 'f', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]), type: 'image/jpeg' }]),
    ];
    for (const mp of cases) {
      const body = expectProblem(await postMultipart('/v0/submissions', mp), 422, 'attachment_malformed');
      expect(body.title).toBe('Attachment malformed');
      expect(body.issues).toEqual([
        expect.objectContaining({ source: 'attachment', code: 'metadata', path: ['a.jpg'], change: 0, sheet: 'places', record: 'water/p1' }),
      ]);
      expect(body.detail).toMatch(/^changes\[0\]: places\/water\/p1: a\.jpg: a\.jpg: cannot strip metadata: segment at byte \d+ /);
    }
    // No commit and no branch (an unreferenced blob may stay until gc, as for any refused write).
    expect(await fx.refs()).toEqual(refs);
    expect(await fx.tip()).toBe(fx.seed);
  });

  it('the library checks a change\'s record before its files: an invalid record with a malformed file is validation_failed', async () => {
    const bad = { changes: [{ op: 'upsert', sheet: 'places', record: { slug: 'p1', kind: 'water' }, attachments: { 'a.jpg': 'f' } }] };
    const mp = multipart(bad, [{ part: 'f', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]), type: 'image/jpeg' }]);
    expectProblem(await postMultipart('/v0/submissions', mp), 422, 'validation_failed');
    // The API's own checks still come first: the same record with a part whose Content-Type is not its extension's.
    const wrongType = multipart(bad, [{ part: 'f', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]), type: 'image/png' }]);
    expectProblem(await postMultipart('/v0/submissions', wrongType), 415, 'attachment_type_refused');
  });

  it('applies no pixel bound: nothing is decoded, so a PNG whose header declares 100 megapixels is stored', async () => {
    const huge = hugePngHeader(10_000, 10_000);
    expect(huge.length).toBeLessThan(2000);
    const res = await postMultipart('/v0/records', multipart(note({ 'big.png': 'f' }), [{ part: 'f', bytes: huge, type: 'image/png' }]));
    expect(res.statusCode, res.body).toBe(201);
    const blob = await fx.repo.readBlob(json(res).commit, 'notes/n2/big.png');
    expect(Buffer.from(await blob.read()).equals(Buffer.from(huge))).toBe(true);
  });
});

describe('beforeWrite: the host\'s checks on what a request touches', () => {
  /** Every object in the repository, loose and packed: a refusal must add none. */
  const objects = async (): Promise<number> => {
    const out = await fx.git('count-objects', '-v');
    const n = (k: string) => Number(new RegExp(`^${k}: (\\d+)$`, 'm').exec(out)![1]);
    return n('count') + n('in-pack');
  };
  const state = async () => ({ refs: await fx.refs(), tip: await fx.tip(), objects: await objects() });

  /** An app whose beforeWrite records every draft and refuses when `refuse` says so. */
  const hooked = async (refuse: (draft: WriteDraft) => unknown = () => undefined, authorize?: Authorize) => {
    const seen: Array<{ draft: WriteDraft; url: string }> = [];
    const a = await makeApp({
      ...(authorize !== undefined ? { authorize } : {}),
      beforeWrite: async (request: FastifyRequest, draft: WriteDraft) => {
        seen.push({ draft, url: request.url });
        const err = refuse(draft);
        if (err !== undefined) throw err;
      },
    } as never);
    return { a, seen };
  };

  it('submit: the actor, a copy of the envelope, the files described, the key and the resolved changes; a throw is 403 not_authorized or its 4xx, and nothing is written', async () => {
    const { a, seen } = await hooked((d) => {
      const text = JSON.stringify(d.body!.changes);
      if (text.includes('casino')) return new Error('This looks like spam.');
      if (text.includes('flood')) return Object.assign(new Error('Slow down.'), { status: 429 });
      if (text.includes('weird')) return Object.assign(new Error('odd'), { status: 302 });
      (d.body!.changes[0] as { record: Record<string, unknown> }).record['name'] = 'changed by the hook';
      d.changes[0]!.path = 'elsewhere';
      return undefined;
    }, async () => ({ kind: 'anonymous' }));
    const send = (name: string, headers: Record<string, string> = {}) =>
      post('/v0/submissions', { message: 'm', changes: [{ op: 'upsert', sheet: 'places', record: { slug: 's9', kind: 'water', name } }] }, headers, a);

    const before = await state();
    expect(expectProblem(await send('Best casino'), 403, 'not_authorized').detail).toBe('This looks like spam.');
    expectProblem(await send('flood'), 429, 'not_authorized');
    expectProblem(await send('weird'), 403, 'not_authorized');
    expect(await state()).toEqual(before);

    const ok = await send('Spring', { 'idempotency-key': 'k1' });
    expect(ok.statusCode, ok.body).toBe(201);
    // The hook's changes to its copy are not written.
    const sub = json(ok).submission;
    const detail = json(await get(`/v0/submissions/${sub.id}`, a));
    expect(detail.changes.map((c: { path: string; after: { name: string } }) => [c.path, c.after.name])).toEqual([['water/s9', 'Spring']]);
    expect(seen.at(-1)).toEqual({
      url: '/v0/submissions',
      draft: {
        action: 'submit',
        actor: { kind: 'anonymous' },
        changes: [{ op: 'upsert', sheet: 'places', path: 'elsewhere', exists: false }],
        body: { message: 'm', changes: [{ op: 'upsert', sheet: 'places', record: { slug: 's9', kind: 'water', name: 'changed by the hook' } }] },
        files: [],
        idempotencyKey: 'k1',
      },
    });
    // A retry with the key returns the submission without running the hook: it writes nothing.
    const calls = seen.length;
    expect((await send('Spring', { 'idempotency-key': 'k1' })).statusCode).toBe(200);
    expect(seen).toHaveLength(calls);
    await a.close();
  });

  it('submit, multipart: the files described, never their bytes', async () => {
    const { a, seen } = await hooked();
    const bytes = await png();
    const mp = multipart(
      { changes: [{ op: 'upsert', sheet: 'places', record: { slug: 'p7', kind: 'water', name: 'P' }, attachments: { 'a.png': 'f0' } }] },
      [{ part: 'f0', bytes, type: 'image/png' }],
    );
    expect((await postMultipart('/v0/submissions', mp, {}, a)).statusCode).toBe(201);
    const { draft } = seen[0]!;
    expect(draft.files).toEqual([{ part: 'f0', contentType: 'image/png', size: bytes.length }]);
    expect(draft.changes).toEqual([{ op: 'upsert', sheet: 'places', path: 'water/p7', exists: false }]);
    expect(JSON.stringify(draft)).not.toContain(Buffer.from(bytes).toString('base64').slice(0, 16));
    await a.close();
  });

  it('write: upsert, patch and delete resolved at the tip, in request order; a refusal writes nothing', async () => {
    const { a, seen } = await hooked((d) => (d.changes.length > 1 ? new Error('one change at a time') : undefined));
    const before = await state();
    const res = await post(
      '/v0/records',
      {
        changes: [
          { op: 'upsert', sheet: 'areas', record: { id: 'south', label: 'South' } },
          { op: 'upsert', sheet: 'areas', record: { id: 'center', label: 'Centre' } },
          { op: 'patch', sheet: 'places', path: 'food/f1', patch: { hours: '9-5' } },
          { op: 'delete', sheet: 'notes', path: 'n1' },
        ],
      },
      {},
      a,
    );
    // places is a submission sheet: policy refuses before the hook runs.
    expectProblem(res, 403, 'sheet_not_writable');
    expect(seen).toEqual([]);
    const refused = await post(
      '/v0/records',
      {
        changes: [
          { op: 'upsert', sheet: 'areas', record: { id: 'south', label: 'South' } },
          { op: 'upsert', sheet: 'notes', record: { id: 'n1', text: 'hi' } },
          { op: 'patch', sheet: 'areas', path: 'north', patch: { label: 'Northern' } },
          { op: 'delete', sheet: 'areas', path: 'center' },
        ],
      },
      {},
      a,
    );
    expect(expectProblem(refused, 403, 'not_authorized').detail).toBe('one change at a time');
    expect(seen.map((x) => x.draft.action)).toEqual(['write']);
    expect(seen[0]!.draft).toMatchObject({
      action: 'write',
      actor: { kind: 'person', slug: 'local' },
      files: [],
      changes: [
        { op: 'upsert', sheet: 'areas', path: 'south', exists: false },
        { op: 'upsert', sheet: 'notes', path: 'n1', exists: true },
        { op: 'patch', sheet: 'areas', path: 'north', exists: true },
        { op: 'delete', sheet: 'areas', path: 'center', exists: true },
      ],
    });
    expect(seen[0]!.draft.idempotencyKey).toBeUndefined();
    expect(seen[0]!.draft.submission).toBeUndefined();
    expect(await state()).toEqual(before);
    const one = await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'south', label: 'South' } }] }, {}, a);
    expect(one.statusCode, one.body).toBe(201);
    await a.close();
  });

  it('accept and reject: the submission and its changes as the detail lists them; a refusal moves nothing', async () => {
    const tip0 = await fx.tip();
    const one = json(
      await post('/v0/submissions', {
        message: 'Two things',
        changes: [
          { op: 'upsert', sheet: 'tips', record: { id: 't1' } },
          { op: 'patch', sheet: 'places', path: 'food/f1', patch: { hours: '9-5' } },
        ],
      }),
    ).submission;
    const two = json(await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'tips', record: { id: 't2' } }] })).submission;
    const stewards: Record<string, string[]> = { kat: ['tips'], travis: ['tips', 'places'] };
    const { a, seen } = await hooked(
      (d) => (d.changes.every((c) => (stewards[d.actor.slug!] ?? []).includes(c.sheet)) ? undefined : new Error(`not yours to ${d.action}`)),
      async (request) => ({ kind: 'person', slug: String(request.headers['x-who']) }),
    );
    const before = await state();
    const as = (who: string, id: string, action: 'accept' | 'reject') => post(`/v0/submissions/${id}/${action}`, {}, { 'x-who': who }, a);
    expect(expectProblem(await as('kat', one.id, 'accept'), 403, 'not_authorized').detail).toBe('not yours to accept');
    expectProblem(await as('kat', one.id, 'reject'), 403, 'not_authorized');
    expect(await state()).toEqual(before);
    expect(json(await get(`/v0/submissions/${one.id}`))).toMatchObject({ status: 'open' });
    expect(seen[0]!.draft).toEqual({
      action: 'accept',
      actor: { kind: 'person', slug: 'kat' },
      changes: [
        { op: 'upsert', sheet: 'places', path: 'food/f1', exists: true },
        { op: 'upsert', sheet: 'tips', path: 't1', exists: false },
      ],
      submission: json(await get('/v0/submissions')).submissions.find((x: { id: string }) => x.id === one.id),
    });
    expect(seen[1]!.draft.action).toBe('reject');

    const acc = await as('travis', one.id, 'accept');
    expect(acc.statusCode, acc.body).toBe(200);
    expect((await fx.repo.readCommit(json(acc).commit))!.author).toMatchObject({ name: 'travis' });
    expect((await as('kat', two.id, 'reject')).statusCode).toBe(200);
    expect(await fx.tip()).not.toBe(tip0);
    await a.close();
  });

  it('maps a submission\'s detail statuses to changes', () => {
    const c = (path: string, status: 'added' | 'modified' | 'deleted' | 'renamed') => ({ sheet: 's', path, status, before: null, after: null, attachments: [] });
    expect(submissionChanges({ changes: [c('a', 'added'), c('m', 'modified'), c('d', 'deleted'), c('r', 'renamed')] } as never)).toEqual([
      { op: 'upsert', sheet: 's', path: 'a', exists: false },
      { op: 'upsert', sheet: 's', path: 'm', exists: true },
      { op: 'delete', sheet: 's', path: 'd', exists: true },
      { op: 'upsert', sheet: 's', path: 'r', exists: false },
    ]);
  });

  it('the order of checks: the hook runs after envelope, policy and resolve, and before attachments and validation', async () => {
    const refuseAll = await hooked(() => new Error('hook'));
    const allowAll = await hooked();
    const both = [refuseAll, allowAll];
    for (const { a } of both) {
      // Before the hook: the envelope (400), policy (403), resolve (404, 400), a direct write's signed-in actor.
      expectProblem(await post('/v0/submissions', { changes: [] }, {}, a), 400, 'request_invalid');
      expectProblem(await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'x' } }] }, {}, a), 403, 'sheet_not_writable');
      expectProblem(await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'nope', record: { id: 'x' } }] }, {}, a), 404, 'sheet_not_found');
      expectProblem(await post('/v0/submissions', { changes: [{ op: 'patch', sheet: 'places', path: 'food/none', patch: {} }] }, {}, a), 404, 'record_not_found');
      expectProblem(
        await post('/v0/submissions', { changes: [{ op: 'patch', sheet: 'places', path: 'food/f1', patch: { kind: 'water' } }] }, {}, a),
        400,
        'request_invalid',
      );
    }
    for (const { seen } of both) expect(seen).toEqual([]);
    const anon = await hooked(() => new Error('hook'), async () => ({ kind: 'anonymous' }));
    expectProblem(await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'x' } }] }, {}, anon.a), 403, 'not_authorized');
    expect(anon.seen).toEqual([]);
    await anon.a.close();

    // After the hook: attachments (415) and validation (422) only when the hook allows.
    const badType = multipart(
      { changes: [{ op: 'upsert', sheet: 'places', record: { slug: 'p8', kind: 'water', name: 'P' }, attachments: { 'a.png': 'f0' } }] },
      [{ part: 'f0', bytes: await png(), type: 'image/jpeg' }],
    );
    const invalid = { changes: [{ op: 'upsert', sheet: 'places', record: { slug: 'p9', kind: 'water' } }] };
    const before = await state();
    expectProblem(await postMultipart('/v0/submissions', badType, {}, refuseAll.a), 403, 'not_authorized');
    expectProblem(await post('/v0/submissions', invalid, {}, refuseAll.a), 403, 'not_authorized');
    expect(refuseAll.seen).toHaveLength(2);
    expectProblem(await postMultipart('/v0/submissions', badType, {}, allowAll.a), 415, 'attachment_type_refused');
    expectProblem(await post('/v0/submissions', invalid, {}, allowAll.a), 422, 'validation_failed');
    expect(allowAll.seen).toHaveLength(2);
    expect(await state()).toEqual(before);
    for (const { a } of both) await a.close();
  });

  it('must be a function; beforeSubmit is refused with its new name', async () => {
    const a = Fastify();
    await expect(a.register(gitsheetsApi, { backend: localBackend({ gitDir: fx.gitDir }), authorize: localAuthorize, beforeWrite: 'no' as never }).ready()).rejects.toThrow(/beforeWrite/);
    await a.close();
    const b = Fastify();
    await expect(b.register(gitsheetsApi, { backend: localBackend({ gitDir: fx.gitDir }), authorize: localAuthorize, beforeSubmit: async () => {} } as never).ready()).rejects.toThrow(/now `beforeWrite`/);
    await b.close();
  });
});

describe('POST /v0/submissions and the review routes', () => {
  const photoPlace = async () =>
    multipart(
      {
        message: 'Add the spring\n\nSeen on a walk.',
        changes: [
          { op: 'upsert', sheet: 'places', record: { slug: 's1', kind: 'water', name: 'Spring', area: 'north' }, attachments: { 'photo-1.jpg': 'file0' } },
          { op: 'patch', sheet: 'places', path: 'food/f1', patch: { hours: '9-5' } },
        ],
      },
      [{ part: 'file0', bytes: await exifJpeg(), type: 'image/jpeg', filename: 'photo.jpg' }],
    );

  it('a submission is one commit on its own branch; the target does not move (check 3)', async () => {
    const refsBefore = await fx.refs();
    const res = await postMultipart('/v0/submissions', await photoPlace());
    expect(res.statusCode, res.body).toBe(201);
    const { submission } = json(res);
    expect(submission).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{20}$/),
      ref: `refs/heads/gitsheets/submissions/main/${submission.id}`,
      target: 'refs/heads/main',
      status: 'open',
      commit: expect.stringMatching(/^[0-9a-f]{40}$/),
      base: fx.seed,
      created: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
      subject: 'Add the spring',
      actor: { kind: 'person', slug: 'local' },
      sheets: ['places'],
    });
    expect(res.headers['gitsheets-commit']).toBe(submission.commit);
    expect(await fx.tip()).toBe(fx.seed);
    // Exactly one new ref, under the submissions prefix: nothing else moved.
    expect(await fx.refs()).toEqual([...refsBefore, submission.ref].sort());
    const files = (await fx.git('ls-tree', '-r', '--name-only', submission.commit, 'places')).split('\n');
    expect(files).toEqual(['places/food/f1.toml', 'places/water/s1.toml', 'places/water/s1/photo-1.jpg', 'places/water/w1.toml']);
    const c = (await fx.repo.readCommit(submission.commit))!;
    expect(c.parents).toEqual([fx.seed]);
    expect(c.trailers).toEqual([
      { key: 'Action', value: 'submission.create' },
      { key: 'Actor-Slug', value: 'local' },
      { key: 'Subject-Type', value: 'places' },
      { key: 'Subject-Id', value: 'water/s1' },
      { key: 'Subject-Type', value: 'places' },
      { key: 'Subject-Id', value: 'food/f1' },
      { key: 'Submission-Id', value: submission.id },
    ]);
  });

  it('the same Idempotency-Key returns the same submission (200) and makes no second branch (check 4)', async () => {
    const mp = await photoPlace();
    const first = await postMultipart('/v0/submissions', mp, { 'idempotency-key': 'form-7d1c:a.b_c' });
    expect(first.statusCode, first.body).toBe(201);
    const refs = await fx.refs();
    // Whatever the retried body holds: the key names the submission.
    const retry = await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'tips', record: { id: 'other' } }] }, { 'idempotency-key': 'form-7d1c:a.b_c' });
    expect(retry.statusCode).toBe(200);
    expect(json(retry).submission).toEqual(json(first).submission);
    expect(await fx.refs()).toEqual(refs);
    // Another actor with the same key names another submission.
    const other = await makeApp({ authorize: async () => ({ kind: 'person', slug: 'jane' }) });
    const theirs = await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'tips', record: { id: 't9' } }] }, { 'idempotency-key': 'form-7d1c:a.b_c' }, other);
    expect(theirs.statusCode).toBe(201);
    expect(json(theirs).submission.id).not.toBe(json(first).submission.id);
    await other.close();
    // A key outside the alphabet, or too long, never names a branch.
    for (const key of ['../main', 'a b', 'x'.repeat(256), 'ref@{1}', 'é']) {
      expectProblem(await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'tips', record: { id: 't8' } }] }, { 'idempotency-key': key }), 400, 'request_invalid');
    }
  });

  it('a submission whose changes are already true makes no branch: 200, submission null', async () => {
    const res = await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'places', record: { slug: 'f1', kind: 'food', name: 'Pantry' } }] });
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({ submission: null });
    expect((await fx.refs()).filter((r) => r.includes('submissions'))).toEqual([]);
  });

  it('submissions are checked like direct writes: mode, allow, validation, references (check 10)', async () => {
    expectProblem(await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'x' } }] }), 403, 'sheet_not_writable');
    expectProblem(await post('/v0/submissions', { changes: [{ op: 'patch', sheet: 'tips', path: 'x', patch: {} }] }), 404, 'record_not_found');
    const missing = expectProblem(await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'places', record: { slug: 'x', kind: 'water' } }] }), 422, 'validation_failed');
    expect(missing.issues[0]).toMatchObject({ source: 'json-schema' });
    const dangling = expectProblem(
      await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'places', record: { slug: 'x', kind: 'water', name: 'X', area: 'atlantis' } }] }),
      422,
      'reference_unresolved',
    );
    expect(dangling.issues[0]).toMatchObject({ source: 'reference', value: 'atlantis' });
    // An anonymous actor may submit.
    const anon = await makeApp({ authorize: async () => ({ kind: 'anonymous' }) });
    const res = await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'tips', record: { id: 't1' } }] }, {}, anon);
    expect(res.statusCode, res.body).toBe(201);
    expect(json(res).submission.actor).toEqual({ kind: 'anonymous' });
    const c = (await fx.repo.readCommit(json(res).submission.commit))!;
    expect(c.author).toMatchObject({ name: 'Anonymous', email: 'anonymous@noreply.invalid' });
    expect(c.trailers.map((t) => t.key)).toEqual(['Action', 'Subject-Type', 'Subject-Id', 'Submission-Id']);
    await anon.close();
    expect((await fx.refs()).filter((r) => r.includes('submissions'))).toHaveLength(1);
  });

  it('lists open submissions newest first; the detail shows before and after, attachments and the check (check 5)', async () => {
    const one = json(await postMultipart('/v0/submissions', await photoPlace())).submission;
    const two = json(await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'tips', record: { id: 't1' } }] })).submission;
    const list = await get('/v0/submissions');
    expect(list.statusCode).toBe(200);
    expect(list.headers['cache-control']).toBe('no-store');
    const listed = json(list);
    expect(listed.target).toBe('refs/heads/main');
    expect(listed.total).toBe(2);
    expect(listed.submissions.map((s: { id: string }) => s.id).sort()).toEqual([one.id, two.id].sort());
    expect(json(await get('/v0/submissions?perPage=1&page=2')).submissions).toHaveLength(1);
    expectProblem(await get('/v0/submissions?perPage=0'), 400, 'request_invalid');
    // Newest first; within a second, by id: the same order on every request and across pages.
    const cmp = (a: { created: string; id: string }, b: { created: string; id: string }) =>
      a.created === b.created ? (a.id < b.id ? -1 : 1) : a.created < b.created ? 1 : -1;
    expect(listed.submissions).toEqual([...listed.submissions].sort(cmp));
    const paged = [
      ...json(await get('/v0/submissions?perPage=1&page=1')).submissions,
      ...json(await get('/v0/submissions?perPage=1&page=2')).submissions,
    ];
    expect(paged).toEqual(listed.submissions);

    const detail = json(await get(`/v0/submissions/${one.id}`));
    expect(detail).toMatchObject({ ...one, check: { target: fx.seed, ok: true, conflicts: [], issues: [] } });
    expect(detail.changes).toEqual([
      {
        sheet: 'places',
        path: 'food/f1',
        status: 'modified',
        before: { slug: 'f1', kind: 'food', name: 'Pantry' },
        after: { slug: 'f1', kind: 'food', name: 'Pantry', hours: '9-5' },
        attachments: [],
      },
      {
        sheet: 'places',
        path: 'water/s1',
        status: 'added',
        before: null,
        after: { slug: 's1', kind: 'water', name: 'Spring', area: 'north' },
        attachments: [{ name: 'photo-1.jpg', status: 'added', before: null, after: { hash: expect.stringMatching(/^[0-9a-f]{40}$/), size: expect.any(Number) } }],
      },
    ]);
    expectProblem(await get('/v0/submissions/0123456789abcdef0123'), 404, 'submission_not_found');
    for (const id of ['HEAD', 'main', '..%2F..%2Fmain', `${one.id}0`, one.id.toUpperCase()]) {
      expectProblem(await get(`/v0/submissions/${id}`), 404, 'submission_not_found');
    }
  });

  it('a write that only adds attachments to a record lists that record in the detail', async () => {
    const res = await postMultipart(
      '/v0/submissions',
      multipart({ changes: [{ op: 'patch', sheet: 'places', path: 'water/w1', patch: {}, attachments: { 'a.png': 'f' } }] }, [{ part: 'f', bytes: await png(), type: 'image/png' }]),
    );
    expect(res.statusCode, res.body).toBe(201);
    const detail = json(await get(`/v0/submissions/${json(res).submission.id}`));
    expect(detail.changes).toEqual([
      expect.objectContaining({ path: 'water/w1', status: 'modified', attachments: [expect.objectContaining({ name: 'a.png', status: 'added' })] }),
    ]);
    expect(detail.changes[0].before).toEqual(detail.changes[0].after);
  });

  it('accept: a two-parent merge commit with the accept metadata; reject: the branch is gone (check 6)', async () => {
    const one = json(await postMultipart('/v0/submissions', await photoPlace())).submission;
    const two = json(await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'tips', record: { id: 't1' } }] })).submission;

    const reviewer = await makeApp({ authorize: async () => ({ kind: 'person', slug: 'maintainer' }) });
    const acc = await reviewer.inject({ method: 'POST', url: `/v0/submissions/${one.id}/accept`, headers: { host: 'localhost' } });
    expect(acc.statusCode, acc.body).toBe(200);
    const accepted = json(acc);
    expect(accepted).toEqual({ id: one.id, status: 'accepted', commit: expect.stringMatching(/^[0-9a-f]{40}$/), target: 'refs/heads/main' });
    expect(await fx.tip()).toBe(accepted.commit);
    const m = (await fx.repo.readCommit(accepted.commit))!;
    // Also when the target had not moved since the submission's base.
    expect(m.parents).toEqual([fx.seed, one.commit]);
    expect(m.subject).toBe(`Accept submission ${one.id}: Add the spring`);
    expect(m.author).toMatchObject({ name: 'maintainer', email: 'maintainer@noreply.invalid' });
    expect(m.committer).toMatchObject({ name: 'gitsheets-api' });
    expect(m.trailers).toEqual([
      { key: 'Action', value: 'submission.accept' },
      { key: 'Actor-Slug', value: 'maintainer' },
      { key: 'Submission-Id', value: one.id },
    ]);
    // The photo is in the target now, stripped.
    const photo = json(await get('/v0/sheets/places/records/water/s1', reviewer));
    expect(photo.attachments.map((a: { name: string }) => a.name)).toEqual(['photo-1.jpg']);

    const listed = json(await get('/v0/submissions'));
    expect(listed.submissions.map((s: { id: string }) => s.id)).toEqual([two.id]);
    const detail = json(await get(`/v0/submissions/${one.id}`));
    expect(detail).toMatchObject({ status: 'accepted', check: null });
    expectProblem(await reviewer.inject({ method: 'POST', url: `/v0/submissions/${one.id}/accept`, headers: { host: 'localhost' } }), 409, 'submission_not_open');
    expectProblem(await reviewer.inject({ method: 'POST', url: `/v0/submissions/${one.id}/reject`, headers: { host: 'localhost' } }), 409, 'submission_not_open');

    const rej = await reviewer.inject({
      method: 'POST',
      url: `/v0/submissions/${two.id}/reject`,
      headers: { host: 'localhost', 'content-type': 'application/json' },
      payload: JSON.stringify({ reason: 'duplicate' }),
    });
    expect(rej.statusCode, rej.body).toBe(200);
    expect(json(rej)).toEqual({ id: two.id, status: 'rejected' });
    expect(await fx.refs()).not.toContain(two.ref);
    expectProblem(await get(`/v0/submissions/${two.id}`), 404, 'submission_not_found');
    expect(json(await get('/v0/submissions')).total).toBe(0);
    expectProblem(await reviewer.inject({ method: 'POST', url: `/v0/submissions/${two.id}/reject`, headers: { host: 'localhost' } }), 404, 'submission_not_found');
    // The target's sheets check clean after the accept (check 12).
    for (const sheet of Object.values(await (await openRepo({ gitDir: fx.gitDir })).openSheets())) {
      expect(await sheet.checkRecords()).toEqual([]);
    }
    await reviewer.close();
  });

  it('accept takes a message; malformed review bodies are refused', async () => {
    const one = json(await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'tips', record: { id: 't1' } }] })).submission;
    const bad = [
      { payload: '"text"', type: 'application/json' },
      { payload: '{"message":"x","extra":1}', type: 'application/json' },
      { payload: '{"message":5}', type: 'application/json' },
      { payload: JSON.stringify({ message: 'm'.repeat(4097) }), type: 'application/json' },
    ];
    for (const b of bad) {
      expectProblem(await app.inject({ method: 'POST', url: `/v0/submissions/${one.id}/accept`, headers: { host: 'localhost', 'content-type': b.type }, payload: b.payload }), 400, 'request_invalid');
    }
    expectProblem(
      await app.inject({ method: 'POST', url: `/v0/submissions/${one.id}/accept`, headers: { host: 'localhost', 'content-type': 'text/plain' }, payload: 'ok' }),
      415,
      'media_type_unsupported',
    );
    const res = await app.inject({
      method: 'POST',
      url: `/v0/submissions/${one.id}/accept`,
      headers: { host: 'localhost', 'content-type': 'application/json' },
      payload: JSON.stringify({ message: 'Welcome the tip' }),
    });
    expect(res.statusCode, res.body).toBe(200);
    const merged = (await fx.repo.readCommit(json(res).commit))!;
    // The reviewer's message replaces the default whole; the trailer and the second parent name the submission.
    expect(merged.subject).toBe('Welcome the tip');
    expect(merged.trailers).toContainEqual({ key: 'Submission-Id', value: one.id });
    expect(merged.parents[1]).toBe(one.commit);
  });

  it('two submissions changing the same field: the second accept is 409 merge_conflict naming the field (check 11)', async () => {
    const a = json(await post('/v0/submissions', { changes: [{ op: 'patch', sheet: 'places', path: 'food/f1', patch: { hours: '9-5' } }] })).submission;
    const b = json(await post('/v0/submissions', { changes: [{ op: 'patch', sheet: 'places', path: 'food/f1', patch: { hours: '10-6' } }] })).submission;
    expect((await app.inject({ method: 'POST', url: `/v0/submissions/${a.id}/accept`, headers: { host: 'localhost' } })).statusCode).toBe(200);
    const tip = await fx.tip();
    const detail = json(await get(`/v0/submissions/${b.id}`));
    expect(detail.check).toEqual({ target: tip, ok: false, conflicts: [{ path: 'places/food/f1.toml', kind: 'field', field: 'hours' }], issues: [] });
    const body = expectProblem(await app.inject({ method: 'POST', url: `/v0/submissions/${b.id}/accept`, headers: { host: 'localhost' } }), 409, 'merge_conflict');
    expect(body.conflicts).toEqual([{ path: 'places/food/f1.toml', kind: 'field', field: 'hours' }]);
    expect(await fx.tip()).toBe(tip);
  });

  it('an accept whose merge would dangle a reference is 422 reference_unresolved, nothing moved (check 12)', async () => {
    // Refers to the north area, which a direct write then deletes: each side
    // passed at its own commit, only the merge dangles.
    const refers = json(await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'places', record: { slug: 'r1', kind: 'water', name: 'R', area: 'north' } }] })).submission;
    expect((await post('/v0/records', { changes: [{ op: 'delete', sheet: 'areas', path: 'north' }] })).statusCode).toBe(201);
    const tip = await fx.tip();
    const detail = json(await get(`/v0/submissions/${refers.id}`));
    expect(detail.check.ok).toBe(false);
    expect(detail.check.issues).toEqual([expect.objectContaining({ source: 'reference', value: 'north' })]);
    const body = expectProblem(await app.inject({ method: 'POST', url: `/v0/submissions/${refers.id}/accept`, headers: { host: 'localhost' } }), 422, 'reference_unresolved');
    expect(body.issues).toEqual([expect.objectContaining({ source: 'reference', value: 'north' })]);
    expect(await fx.tip()).toBe(tip);
    expect(json(await get('/v0/submissions')).submissions.map((s: { id: string }) => s.id)).toEqual([refers.id]);
  });

  it('an accept whose field merge yields a record the schema refuses is 422 validation_failed, nothing moved', async () => {
    // f1 holds 3 properties and the schema allows 6. Each side adds two
    // (5, valid on its own); the field merge holds 7.
    const a = json(await post('/v0/submissions', { changes: [{ op: 'patch', sheet: 'places', path: 'food/f1', patch: { hours: '1', phone: '2' } }] })).submission;
    const b = json(await post('/v0/submissions', { changes: [{ op: 'patch', sheet: 'places', path: 'food/f1', patch: { area: 'center', note: 'x' } }] })).submission;
    expect((await app.inject({ method: 'POST', url: `/v0/submissions/${a.id}/accept`, headers: { host: 'localhost' } })).statusCode).toBe(200);
    const tip = await fx.tip();
    const detail = json(await get(`/v0/submissions/${b.id}`));
    expect(detail.check).toMatchObject({ ok: false, conflicts: [] });
    expect(detail.check.issues).toEqual([expect.objectContaining({ source: 'json-schema', sheet: 'places', record: 'food/f1' })]);
    const body = expectProblem(await app.inject({ method: 'POST', url: `/v0/submissions/${b.id}/accept`, headers: { host: 'localhost' } }), 422, 'validation_failed');
    expect(body.issues).toEqual([expect.objectContaining({ source: 'json-schema', sheet: 'places', record: 'food/f1' })]);
    expect(body.issues[0].change).toBeUndefined();
    expect(body.detail).toMatch(/^places\/food\/f1: /);
    expect(await fx.tip()).toBe(tip);
    // After every accept that landed, each sheet of the target checks clean (check 12).
    for (const sheet of Object.values(await (await openRepo({ gitDir: fx.gitDir })).openSheets())) {
      expect(await sheet.checkRecords()).toEqual([]);
    }
  });
});

describe('concurrency', () => {
  it('concurrent writes run one at a time: every commit lands, in a line', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: `c${i}` } }] })),
    );
    expect(results.map((r) => r.statusCode)).toEqual(Array(6).fill(201));
    const log = (await fx.git('rev-list', '--first-parent', 'main')).split('\n');
    expect(log).toHaveLength(7);
    for (const r of results) expect(log).toContain(json(r).commit);
    expect(json(await get('/v0/sheets/areas/records')).total).toBe(8);
  });

  it('a target moved by another writer during a write is retried once, then 409 parent_moved', async () => {
    const real = localBackend({ gitDir: fx.gitDir });
    let moves = 1;
    const outside = await openRepo({ gitDir: fx.gitDir }); // another Repository: its own lock, like another process
    const backend: Backend = {
      ...real,
      inspect: async (commit, changes) => {
        const facts = await real.inspect(commit, changes);
        if (moves > 0) {
          moves--;
          await outside.transact({ message: 'outside', parent: 'main' }, async (tx) => {
            await (await tx.sheet('areas')).upsert({ id: `outside-${Date.now()}-${moves}` });
          });
        }
        return facts;
      },
    };
    const a = await makeApp({ backend });
    const spy = vi.spyOn(backend, 'write');
    const res = await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'mine' } }] }, {}, a);
    expect(res.statusCode, res.body).toBe(201);
    expect(spy).toHaveBeenCalledTimes(2);
    const c = (await fx.repo.readCommit(json(res).commit))!;
    expect((await fx.repo.readCommit(c.parents[0]!))!.subject).toBe('outside');
    // Moved on both attempts: refused, and the outside commits stand.
    moves = 2;
    spy.mockClear();
    expectProblem(await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'mine2' } }] }, {}, a), 409, 'parent_moved');
    expect(spy).toHaveBeenCalledTimes(2);
    expect((await fx.repo.readCommit(await fx.tip()))!.subject).toBe('outside');
    await a.close();
  });
});

describe('authorization on the write routes', () => {
  it('each route asks authorize for its action; a refusal reads no body and calls no backend', async () => {
    const seen: string[] = [];
    const real = localBackend({ gitDir: fx.gitDir });
    const calls = vi.fn();
    const backend = new Proxy(real, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? (...args: unknown[]) => (calls(prop), (v as (...a: unknown[]) => unknown).apply(target, args)) : v;
      },
    });
    const a = await makeApp({
      backend,
      authorize: async (request, action) => {
        seen.push(`${request.method} ${request.url.split('?')[0]} ${action}`);
        throw Object.assign(new Error('no'), { status: 401 });
      },
    });
    const id = '0123456789abcdef0123';
    expectProblem(await post('/v0/records', { changes: [] }, {}, a), 401, 'not_authorized');
    expectProblem(await postMultipart('/v0/submissions', multipart({ changes: [] }, [{ part: 'f', bytes: new Uint8Array(1_000_000) }]), {}, a), 401, 'not_authorized');
    expectProblem(await get('/v0/submissions', a), 401, 'not_authorized');
    expectProblem(await get(`/v0/submissions/${id}`, a), 401, 'not_authorized');
    expectProblem(await a.inject({ method: 'POST', url: `/v0/submissions/${id}/accept`, headers: { host: 'localhost' } }), 401, 'not_authorized');
    expectProblem(await a.inject({ method: 'POST', url: `/v0/submissions/${id}/reject`, headers: { host: 'localhost' } }), 401, 'not_authorized');
    expect(seen).toEqual([
      'POST /v0/records write',
      'POST /v0/submissions submit',
      'GET /v0/submissions read',
      `GET /v0/submissions/${id} read`,
      `POST /v0/submissions/${id}/accept accept`,
      `POST /v0/submissions/${id}/reject reject`,
    ]);
    expect(calls).not.toHaveBeenCalled();
    await a.close();
  });

  it('the local authorize refuses a cross-origin write and a non-loopback Host', async () => {
    const write = { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'x' } }] };
    expectProblem(await post('/v0/records', write, { origin: 'http://evil.example' }), 403, 'not_authorized');
    expectProblem(await post('/v0/records', write, { host: 'evil.example' }), 403, 'not_authorized');
    expect((await post('/v0/records', write, { origin: 'http://localhost' })).statusCode).toBe(201);
  });
});

describe('what authorize is told: the target the route names', () => {
  const id = '0123456789abcdef0123';
  // Every route, by its OpenAPI path and method; a route missing here fails the coverage check below.
  const table: Array<[string, string, string, Record<string, string>]> = [
    ['GET /v0/health', 'GET', '/v0/health', {}],
    ['GET /v0/openapi.json', 'GET', '/v0/openapi.json', {}],
    ['GET /v0/refs/{ref}', 'GET', '/v0/refs/heads/data%2Dx', { ref: 'heads/data-x' }],
    ['GET /v0/sheets', 'GET', '/v0/sheets', {}],
    ['GET /v0/sheets', 'GET', '/v0/sheets?ref=v1', { ref: 'v1' }],
    ['GET /v0/sheets/{sheet}/records', 'GET', '/v0/sheets/places/records?filter=kind%3Dwater', { sheet: 'places' }],
    ['GET /v0/sheets/{sheet}/records', 'GET', '/v0/sheets/pla%20ces/records?ref=main', { sheet: 'pla ces', ref: 'main' }],
    ['GET /v0/sheets/{sheet}/records/{path}', 'GET', '/v0/sheets/places/records/water/w1', { sheet: 'places', path: 'water/w1' }],
    ['GET /v0/sheets/{sheet}/records/{path}', 'GET', '/v0/sheets/places/records/', { sheet: 'places' }],
    ['GET /v0/sheets/{sheet}/records/{path}', 'GET', '/v0/sheets/places/records/attachments/a.jpg', { sheet: 'places', path: 'attachments/a.jpg' }],
    [
      'GET /v0/sheets/{sheet}/records/{path}/attachments/{name}',
      'GET',
      '/v0/sheets/places/records/water/w%20x/attachments/photo.jpg?ref=gitsheets/submissions/main/x',
      { sheet: 'places', path: 'water/w x', attachment: 'photo.jpg', ref: 'gitsheets/submissions/main/x' },
    ],
    ['POST /v0/records', 'POST', '/v0/records', {}],
    ['POST /v0/submissions', 'POST', '/v0/submissions', {}],
    ['GET /v0/submissions', 'GET', '/v0/submissions?page=2', {}],
    ['GET /v0/submissions/{id}', 'GET', `/v0/submissions/${id}`, { submission: id }],
    ['POST /v0/submissions/{id}/accept', 'POST', `/v0/submissions/${id}/accept`, { submission: id }],
    ['POST /v0/submissions/{id}/reject', 'POST', `/v0/submissions/${id}/reject`, { submission: id }],
    ['(unmatched)', 'GET', '/v0/nothing/here', {}],
  ];

  it('is the target of every route, read from its own parameters, before the body; it is frozen', async () => {
    const seen: Array<{ action: string; target: unknown; frozen: boolean }> = [];
    const a = await makeApp({
      authorize: async (_request, action, target) => {
        seen.push({ action, target: { ...target }, frozen: Object.isFrozen(target) });
        throw new Error('look only');
      },
    });
    for (const [, method, url, target] of table) {
      seen.length = 0;
      const res = await a.inject({ method: method as 'GET', url, headers: { host: 'localhost', 'content-type': 'application/json' }, payload: method === 'POST' ? '{}' : undefined });
      expectProblem(res, 403, 'not_authorized');
      expect(seen, url).toEqual([{ action: expect.any(String), target, frozen: true }]);
    }
    await a.close();
  });

  it('covers every route the API serves', async () => {
    const doc = json(await get('/v0/openapi.json'));
    const routes = Object.entries(doc.paths as Record<string, object>).flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${path}`));
    expect(new Set(table.map(([key]) => key).filter((k) => k !== '(unmatched)'))).toEqual(new Set(routes));
  });

  it('a URL whose target does not parse is 400 without calling authorize', async () => {
    const authorize = vi.fn<Authorize>(async () => ({ kind: 'anonymous' }));
    const a = await makeApp({ authorize });
    // Fastify refuses a malformed percent-encoding itself, before routing.
    for (const url of ['/v0/sheets/places/records/water/%E0%A4%A', '/v0/refs/%ZZ', '/v0/sheets/pl%ZZ/records']) {
      expect((await get(url, a)).statusCode, url).toBe(400);
    }
    expect(authorize).not.toHaveBeenCalled();
    await a.close();
  });

  it('a two-argument authorize works unchanged', async () => {
    const twoArgs = async (_request: FastifyRequest, action: string) => (action === 'read' ? ({ kind: 'anonymous' } as const) : ({ kind: 'person', slug: 'jane' } as const));
    const a = await makeApp({ authorize: twoArgs });
    expect((await get('/v0/sheets/places/records/food/f1', a)).statusCode).toBe(200);
    expect((await post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'east' } }] }, {}, a)).statusCode).toBe(201);
    await a.close();
  });
});

describe('what authorize resolves to', () => {
  /** A backend that counts every call, over the real one. */
  const counted = (): { backend: Backend; calls: string[] } => {
    const calls: string[] = [];
    const real = localBackend({ gitDir: fx.gitDir });
    const backend = new Proxy(real, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? (...args: unknown[]) => (calls.push(String(prop)), (v as (...a: unknown[]) => unknown).apply(target, args)) : v;
      },
    });
    return { backend, calls };
  };

  /** One request per action, each with a body where the route takes one. */
  const requests = (on: FastifyInstance, id: string) => ({
    read: () => get('/v0/sheets', on),
    readSubmissions: () => get('/v0/submissions', on),
    readSubmission: () => get(`/v0/submissions/${id}`, on),
    write: () => post('/v0/records', { changes: [{ op: 'upsert', sheet: 'areas', record: { id: 'z' } }] }, {}, on),
    submit: () => post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'tips', record: { id: 'z' } }] }, {}, on),
    accept: () => post(`/v0/submissions/${id}/accept`, {}, {}, on),
    reject: () => post(`/v0/submissions/${id}/reject`, {}, {}, on),
  });

  it('anything but a well-formed actor is refused for every action: 500, the cause in the log, no backend call, nothing moved', async () => {
    const open = json(await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'tips', record: { id: 't1' } }] })).submission;
    const tip = await fx.tip();
    const refs = await fx.refs();
    const malformed: Array<[unknown, RegExp]> = [
      [undefined, /: undefined\.$/],
      [null, /: null\.$/],
      [true, /: boolean\.$/],
      ['jane', /: string\.$/],
      [[], /: an array\.$/],
      [{}, /: no kind\.$/],
      [{ kind: 'admin', slug: 'jane' }, /: an unknown kind\.$/],
      [{ kind: 'person' }, /: a person needs a valid slug\.$/],
      [{ kind: 'person', slug: '' }, /: a person needs a valid slug\.$/],
      [{ kind: 'person', slug: 'a b' }, /: a person needs a valid slug\.$/],
      [{ kind: 'person', slug: 'jane\nAction: forged' }, /: a person needs a valid slug\.$/],
      [{ kind: 'person', slug: 'jane', grantId: 'g' }, /: a person has no grantId\.$/],
      [{ kind: 'agent', slug: 'bot', grantId: 'x y' }, /: an invalid grantId\.$/],
      [{ kind: 'anonymous', slug: 'jane' }, /: an anonymous actor has no slug or grantId\.$/],
    ];
    for (const [actor, cause] of malformed) {
      const { backend, calls } = counted();
      let log = '';
      const a = Fastify({ logger: { level: 'error', stream: { write: (line: string) => void (log += line) } } });
      await a.register(gitsheetsApi, { backend, authorize: async () => actor as never, exposeErrors: true });
      await a.ready();
      for (const [action, send] of Object.entries(requests(a, open.id))) {
        const body = expectProblem(await send(), 500, 'internal_error');
        expect(body.detail, `${JSON.stringify(actor)} ${action}`).toMatch(cause);
      }
      // The log names the cause, never the value.
      expect(log).toMatch(/authorize returned an invalid actor: /);
      if (typeof actor === 'string') expect(log).not.toContain('"jane"');
      expect(calls, JSON.stringify(actor)).toEqual([]);
      await a.close();
    }
    // Without exposeErrors the detail stays generic, as for every 5xx.
    const quiet = await makeApp({ authorize: async () => undefined as never });
    expect(expectProblem(await get('/v0/sheets', quiet), 500, 'internal_error').detail).not.toMatch(/actor/);
    await quiet.close();
    expect(await fx.tip()).toBe(tip);
    expect(await fx.refs()).toEqual(refs);
  });

  it('an anonymous actor may read and submit, never accept or reject: 403 before the body is read or the backend called', async () => {
    const open = json(await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'tips', record: { id: 't1' } }] })).submission;
    const { backend, calls } = counted();
    const anon = await makeApp({ backend, authorize: async () => ({ kind: 'anonymous' }) });
    const r = requests(anon, open.id);
    const tip = await fx.tip();
    for (const action of ['accept', 'reject'] as const) {
      const body = expectProblem(await r[action](), 403, 'not_authorized');
      expect(body.detail).toBe(`An anonymous actor cannot ${action} a submission.`);
      // Refused before the body is read: a large body is never parsed.
      const big = await anon.inject({
        method: 'POST',
        url: `/v0/submissions/${open.id}/${action}`,
        headers: { host: 'localhost', 'content-type': 'application/json' },
        payload: JSON.stringify({ message: 'm'.repeat(1_000_000) }),
      });
      expectProblem(big, 403, 'not_authorized');
    }
    expect(calls).toEqual([]);
    expect(await fx.tip()).toBe(tip);
    expect(json(await get(`/v0/submissions/${open.id}`))).toMatchObject({ status: 'open' });
    // What an anonymous actor may do still works.
    expect((await r.read()).statusCode).toBe(200);
    expect((await r.readSubmissions()).statusCode).toBe(200);
    expect((await r.readSubmission()).statusCode).toBe(200);
    expect((await r.submit()).statusCode).toBe(201);
    // A direct write stays refused by policy (rule 3), after the body is read.
    expectProblem(await r.write(), 403, 'not_authorized');
    await anon.close();
  });

  it('a host authorize that answers anonymous for some requests: its reviewers still accept, under their own name', async () => {
    const open = json(await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'tips', record: { id: 't1' } }] })).submission;
    const host = await makeApp({
      authorize: async (request) => (request.headers['x-reviewer'] === 'kat' ? { kind: 'person', slug: 'kat' } : { kind: 'anonymous' }),
    });
    expectProblem(await post(`/v0/submissions/${open.id}/accept`, {}, {}, host), 403, 'not_authorized');
    const res = await post(`/v0/submissions/${open.id}/accept`, {}, { 'x-reviewer': 'kat' }, host);
    expect(res.statusCode, res.body).toBe(200);
    const merged = (await fx.repo.readCommit(json(res).commit))!;
    expect(merged.author).toMatchObject({ name: 'kat', email: 'kat@noreply.invalid' });
    expect(merged.trailers).toContainEqual({ key: 'Actor-Slug', value: 'kat' });
    await host.close();
  });
});

describe('the OpenAPI document', () => {
  it('names 403 on accept and reject', async () => {
    const doc = json(await get('/v0/openapi.json'));
    for (const action of ['accept', 'reject']) {
      const responses = doc.paths[`/v0/submissions/{id}/${action}`].post.responses;
      expect(responses['403'].description, action).toMatch(/anonymous/);
      expect(Object.keys(responses)).toEqual(expect.arrayContaining(['200', '403', '4XX', '5XX']));
    }
  });

  it('describes the write routes, with the envelope as the body', async () => {
    const doc = json(await get('/v0/openapi.json'));
    const write = doc.paths['/v0/records'].post;
    expect(write.requestBody.content['application/json'].schema).toMatchObject({ type: 'object', required: ['changes'] });
    expect(doc.paths['/v0/submissions'].post.parameters).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'idempotency-key', in: 'header' })]));
    expect(Object.keys(doc.paths['/v0/submissions/{id}/accept'])).toEqual(['post']);
  });
});


describe('a data repository per checkout (check 9)', () => {
  it('bound to a bare clone under a gitignored directory, the checkout stays clean and another checkout sees none of its submissions', async () => {
    // Two "checkouts" of an app, each with its own bare clone of the data under .data/.
    const checkouts = [`${fx.dir}/app-a`, `${fx.dir}/app-b`];
    const apps: FastifyInstance[] = [];
    for (const dir of checkouts) {
      await fx.git('init', '-q', '-b', 'main', dir);
      await fx.git('-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'app');
      await fx.git('-C', dir, 'config', 'core.hooksPath', '/dev/null');
      const { writeFile } = await import('node:fs/promises');
      await writeFile(`${dir}/.gitignore`, '.data/\n');
      await fx.git('-C', dir, 'add', '.gitignore');
      await fx.git('-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'ignore data');
      await fx.git('clone', '-q', '--bare', fx.gitDir, `${dir}/.data/app-data.git`);
      apps.push(await makeApp({ backend: localBackend({ gitDir: `${dir}/.data/app-data.git`, branch: 'main' }) }));
    }
    const res = await post('/v0/submissions', { changes: [{ op: 'upsert', sheet: 'tips', record: { id: 't1' } }] }, {}, apps[0]);
    expect(res.statusCode, res.body).toBe(201);
    expect(json(await get('/v0/submissions', apps[0])).total).toBe(1);
    expect(json(await get('/v0/submissions', apps[1])).total).toBe(0);
    for (const dir of checkouts) expect(await fx.git('-C', dir, 'status', '--porcelain')).toBe('');
    // The source repository is untouched too.
    expect((await fx.refs()).filter((r) => r.includes('submissions'))).toEqual([]);
    for (const a of apps) await a.close();
  });
});
