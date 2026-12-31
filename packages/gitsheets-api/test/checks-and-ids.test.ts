// Record checks and generated ids over HTTP. See specs/api/http.md § Write
// semantics, § Validation issues, specs/behaviors/checks.md, generated-ids.md.

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { gitsheetsApi, localAuthorize, localBackend } from '../src/index.js';
import { makeWriteFixture, type WriteFixture } from './write-fixture.js';

const CHECKED = (mode: string): string => `[gitsheet]
root = '${mode}-ledger'
path = '\${{ id }}'

[gitsheet.fields.id]
generate = 'microid'

[[gitsheet.checks]]
name = 'balanced'
expr = 'debit === credit'
message = 'debit must equal credit'

[[gitsheet.checks]]
name = 'positive'
expr = 'debit > 0'

[gitsheet.schema]
type = 'object'
required = ['id', 'debit', 'credit']

[gitsheet.schema.properties.id]
type = 'string'

[gitsheet.submissions]
mode = '${mode}'
allow = ['create', 'update']
`;
const MICROID = /^[0-9a-hjkmnp-tv-z]{8}$/;

let fx: WriteFixture;
let app: FastifyInstance;

const json = (res: LightMyRequestResponse): any => JSON.parse(res.body);
const post = (url: string, payload: unknown) =>
  app.inject({ method: 'POST', url, headers: { host: 'localhost', 'content-type': 'application/json' }, payload: JSON.stringify(payload) });
const get = (url: string) => app.inject({ method: 'GET', url, headers: { host: 'localhost' } });
const upsert = (sheet: string, record: object) => ({ op: 'upsert', sheet, record });

beforeEach(async () => {
  fx = await makeWriteFixture();
  await fx.repo.transact({ message: 'ledgers' }, async (tx) => {
    for (const mode of ['direct', 'submission']) tx.writeFile(`.gitsheets/${mode}-ledger.toml`, CHECKED(mode));
  });
  app = Fastify();
  await app.register(gitsheetsApi, { backend: localBackend({ gitDir: fx.gitDir }), authorize: localAuthorize } as never);
  await app.ready();
});

afterEach(async () => {
  await app?.close();
  await fx?.cleanup();
});

describe('record checks over HTTP', () => {
  it('a failing check is a 422 with one issue per check, on both write routes', async () => {
    for (const [url, sheet] of [['/v0/records', 'direct-ledger'], ['/v0/submissions', 'submission-ledger']] as const) {
      const before = await fx.refs();
      const res = await post(url, { changes: [upsert(sheet, { id: 'a', debit: -1, credit: 2 })] });
      expect(res.statusCode, res.body).toBe(422);
      const body = json(res);
      expect(body.code).toBe('validation_failed');
      expect(body.issues).toEqual([
        expect.objectContaining({ source: 'check', code: 'balanced', path: [], message: 'debit must equal credit', change: 0, sheet, record: 'a' }),
        expect.objectContaining({ source: 'check', code: 'positive', path: [], message: 'check "positive" failed', change: 0, sheet, record: 'a' }),
      ]);
      expect(await fx.refs()).toEqual(before);
    }
  });
});

describe('accept re-checks the merged record', () => {
  it('a check the merge newly breaks refuses, told apart from one the target already failed', async () => {
    await fx.repo.transact({ message: 'pairs' }, async (tx) => {
      tx.writeFile(
        '.gitsheets/pairs.toml',
        `[gitsheet]
root = 'pairs'
path = '\${{ id }}'

[[gitsheet.checks]]
name = 'x-not-one'
expr = 'x !== 1'

[[gitsheet.checks]]
name = 'small-sum'
expr = 'x + y < 10'

[gitsheet.submissions]
mode = 'submission'
`,
      );
      tx.writeFile('pairs/a.toml', 'id = "a"\nx = 0\ny = 0\n');
    });
    const sent = await post('/v0/submissions', { changes: [{ op: 'patch', sheet: 'pairs', path: 'a', patch: { y: 9 } }] });
    expect(sent.statusCode, sent.body).toBe(201);
    // By hand, so nothing validates it: `x-not-one` now fails on the target.
    await fx.repo.transact({ message: 'by hand' }, (tx) => {
      tx.writeFile('pairs/a.toml', 'id = "a"\nx = 1\ny = 0\n');
    });
    const tip = await fx.tip();
    const url = `/v0/submissions/${json(sent).submission.id}/accept`;
    const res = await app.inject({ method: 'POST', url, headers: { host: 'localhost' } });
    expect(res.statusCode, res.body).toBe(422);
    expect(json(res).issues.map((x: any) => [x.source, x.code, x.record])).toEqual([['check', 'small-sum', 'a']]);
    expect(await fx.tip()).toBe(tip);
  });
});

describe('generated ids over HTTP', () => {
  it('a direct write reports each generated id and writes the record at its path', async () => {
    const res = await post('/v0/records', {
      changes: [
        upsert('direct-ledger', { debit: 1, credit: 1 }),
        upsert('direct-ledger', { id: 'mine', debit: 2, credit: 2 }),
        upsert('direct-ledger', { debit: 3, credit: 3 }),
      ],
    });
    expect(res.statusCode, res.body).toBe(201);
    const { commit, changes } = json(res);
    expect(changes[1]).toEqual({ sheet: 'direct-ledger', path: 'mine', action: 'create' });
    for (const [i, debit] of [[0, 1], [2, 3]] as const) {
      const { path } = changes[i];
      expect(path).toMatch(MICROID);
      expect(changes[i]).toEqual({ sheet: 'direct-ledger', path, action: 'create', generated: { id: path } });
      expect(await fx.git('show', `${commit}:direct-ledger/${path}.toml`)).toBe(`credit = ${debit}\ndebit = ${debit}\nid = "${path}"`);
    }
    expect(changes[0].path).not.toBe(changes[2].path);
  });

  it('a submission carries the id it was given, through to its accept', async () => {
    const res = await post('/v0/submissions', { changes: [upsert('submission-ledger', { debit: 1, credit: 1 })] });
    expect(res.statusCode, res.body).toBe(201);
    const { id } = json(res).submission;
    const detail = json(await get(`/v0/submissions/${id}`));
    const [change] = detail.changes;
    expect(change.path).toMatch(MICROID);
    const accepted = await app.inject({ method: 'POST', url: `/v0/submissions/${id}/accept`, headers: { host: 'localhost' } });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(await fx.git('show', `main:submission-ledger/${change.path}.toml`)).toContain(`id = "${change.path}"`);
  });
});

describe('unique fields over HTTP', () => {
  it('a submission that makes a duplicate is refused at accept; one the target already holds does not block', async () => {
    const config = (await fx.repo.readFile('.gitsheets/submission-ledger.toml'))!.toString();
    await fx.repo.transact({ message: 'unique ref' }, async (tx) => {
      tx.writeFile('.gitsheets/submission-ledger.toml', `${config}\n[gitsheet.fields.ref]\nunique = true\n`);
    });
    const entry = (id: string, ref: string) => ({ id, ref, debit: 1, credit: 1 });
    await fx.repo.transact({ message: 'seed' }, async (tx) => {
      for (const [id, ref] of [['a', 'r1'], ['b', 'r2'], ['c', 'r2']] as const) await tx.sheet('submission-ledger').upsert(entry(id, ref));
    });
    const submit = async (record: object) => json(await post('/v0/submissions', { changes: [upsert('submission-ledger', record)] })).submission.id as string;

    const dup = await submit(entry('z', 'r1'));
    const want = [expect.objectContaining({ source: 'unique', code: 'unique', path: ['ref'], value: 'r1', records: ['a', 'z'], sheet: 'submission-ledger' })];
    expect(json(await get(`/v0/submissions/${dup}`)).check).toMatchObject({ ok: false, issues: want });
    const refused = await post(`/v0/submissions/${dup}/accept`, {});
    expect(refused.statusCode, refused.body).toBe(422);
    expect(json(refused)).toMatchObject({ code: 'validation_failed', issues: want });

    for (const record of [entry('d', 'r3'), entry('0', 'r2')]) {
      const res = await post(`/v0/submissions/${await submit(record)}/accept`, {});
      expect(res.statusCode, res.body).toBe(200);
    }
  });
});
