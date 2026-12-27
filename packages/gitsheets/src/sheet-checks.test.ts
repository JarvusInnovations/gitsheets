// Record checks: specs/behaviors/checks.md. Evaluation and the contract rules
// are covered in the core (rust/gitsheets-core/src/checks_and_ids_tests.rs);
// these pin the Node surface: the issue shape, the order against the consumer
// validator on every write path, and the standalone helpers.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ConfigError, ValidationError } from './errors.js';
import { openRepo, type Repository } from './repository.js';
import { openStore } from './store.js';
import { stringifyRecord } from './toml.js';
import { testRepo, type TestRepoHandle } from './test-helpers/test-repo.js';
import { validateRecord } from './validation.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.cleanup();
});

const BALANCED = {
  name: 'balanced',
  expr: 'lines.reduce((s, l) => s + l.amount, 0) === 0',
  message: 'lines must sum to zero',
};
const CONTRACT = 'example.com/ledger/v1';
const VENDORED = stringifyRecord({
  $id: `https://${CONTRACT}`,
  type: 'object',
  required: ['id', 'lines'],
  checks: [{ name: 'two-lines', expr: 'lines.length >= 2' }],
});

const LEDGER = `[gitsheet]
root = 'ledger'
path = '\${{ id }}'
implements = ['${CONTRACT}']

[[gitsheet.checks]]
name = 'balanced'
expr = '${BALANCED.expr}'
message = '${BALANCED.message}'

[gitsheet.schema]
type = 'object'

[gitsheet.schema.properties.lines]
type = 'array'
`;

async function seed(files: Record<string, string> = {}): Promise<Repository> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  const all = {
    '.gitsheets/ledger.toml': LEDGER,
    [`.gitsheets/contracts/${CONTRACT}.toml`]: VENDORED,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    await mkdir(join(fixture.path, path, '..'), { recursive: true });
    await writeFile(join(fixture.path, path), text);
  }
  await fixture.git('add', '.');
  await fixture.git('commit', '-m', 'seed');
  return openRepo({ gitDir: fixture.gitDir });
}

const good = { id: 'a', lines: [{ amount: 5 }, { amount: -5 }] };
const short = { id: 'b', lines: [{ amount: 5 }] };
const SHORT_ISSUES = [
  { path: [], source: 'check', code: 'two-lines', contract: CONTRACT, message: 'check "two-lines" failed' },
  { path: [], source: 'check', code: 'balanced', message: 'lines must sum to zero' },
];

async function refused(write: Promise<unknown>): Promise<ValidationError> {
  const err = await write.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ValidationError);
  expect((err as ValidationError).code).toBe('validation_failed');
  return err as ValidationError;
}

describe('record checks', () => {
  it('every write path reports every failing check, the contract’s and the sheet’s own', async () => {
    const repo = await seed();
    const ledger = await repo.openSheet('ledger');
    await ledger.upsert(good);
    expect((await ledger.readConfig()).checks).toEqual([BALANCED]);

    for (const attempt of [
      () => ledger.upsert(short),
      () => repo.transact({ message: 'x' }, (tx) => tx.sheet('ledger').upsert(short)),
      () => ledger.patch({ id: 'a' }, { lines: short.lines }),
      () => ledger.willChange(short),
      () => ledger.validateRecord(short),
    ]) {
      const err = await refused(attempt());
      expect(err.message).toBe('record failed its checks');
      expect(err.issues).toEqual(SHORT_ISSUES);
    }
    const [bad, ok] = await ledger.willChangeAll([short, { ...good, id: 'c' }]);
    expect(bad).toMatchObject({ status: 'rejected', reason: { issues: SHORT_ISSUES } });
    expect(ok).toMatchObject({ status: 'fulfilled', value: { changed: true } });
    expect((await ledger.queryAll()).map((r) => r['id'])).toEqual(['a']);
  });

  it('runs between the schema and the consumer validator, and again on what the validator returns', async () => {
    const repo = await seed();
    const seen: string[] = [];
    const validator = z.any().transform((r: typeof good) => {
      seen.push(r.id);
      return r.id === 'flip' ? { ...r, lines: [{ amount: 1 }, { amount: 1 }] } : r;
    });
    const store = await openStore(repo, { validators: { ledger: validator } });
    const sheet = await repo.openSheet<typeof good>('ledger', { validator });
    const writes: Array<(r: typeof good) => Promise<unknown>> = [
      (r) => sheet.upsert(r),
      (r) => sheet.willChange(r),
      async (r) => {
        const [res] = await sheet.willChangeAll([r, good]);
        if (res!.status === 'rejected') throw res!.reason;
      },
      (r) => repo.transact({ message: 'x' }, () => sheet.upsert(r)),
      (r) => store.transact({ message: 'x' }, (tx) => tx.ledger!.upsert(r)),
    ];
    for (const write of writes) {
      seen.length = 0;
      expect((await refused(write({ ...short, lines: 3 as never }))).issues[0]!.source).toBe('json-schema');
      expect((await refused(write(short))).issues).toEqual(SHORT_ISSUES);
      expect(seen, 'the validator never saw an invalid record').not.toContain('b');
      // Valid as given, unbalanced once transformed: the core has the last word.
      const err = await refused(write({ ...good, id: 'flip' }));
      expect(err.issues.map((i) => i.code)).toEqual(['balanced']);
      expect(seen).toContain('flip');
    }
  });

  it('checkRecords reports existing records; references can be left out', async () => {
    const repo = await seed({ 'ledger/old.toml': 'id = "old"\n\n[[lines]]\namount = 1\n' });
    const ledger = await repo.openSheet('ledger');
    const want = SHORT_ISSUES.map((i) => ({ ...i, record: 'old' }));
    expect(await ledger.checkRecords()).toEqual(want);
    expect(await ledger.checkRecords({ references: false })).toEqual(want);
    // Readable all the same.
    expect(await ledger.get('old')).toMatchObject({ id: 'old' });
  });

  it('a check that does not compile fails the open', async () => {
    const repo = await seed({
      '.gitsheets/bad.toml': "[gitsheet]\npath = '${{ id }}'\n[[gitsheet.checks]]\nname = 'broken'\nexpr = 'a ==='\n",
    });
    const err = await repo.openSheet('bad').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).message).toMatch(/^\.gitsheets\/bad\.toml: gitsheet\.checks: check "broken" failed to compile/);
  });

  it('validateRecord takes checks with or without a schema', async () => {
    const schema = { type: 'object', required: ['lines'] };
    await validateRecord({ record: good, schema, checks: [BALANCED] });
    expect((await refused(validateRecord({ record: short, schema: null, checks: [BALANCED] }))).issues).toEqual([
      SHORT_ISSUES[1],
    ]);
    expect((await refused(validateRecord({ record: {}, schema, checks: [BALANCED] }))).issues[0]!.source).toBe('json-schema');
    await expect(validateRecord({ record: good, schema, checks: [{ name: 'x', expr: '(' }] })).rejects.toThrow(ConfigError);
  });

  it('sheet.validateRecord returns the validator’s result and writes nothing', async () => {
    const repo = await seed();
    const sheet = await repo.openSheet<typeof good>('ledger', {
      validator: z.any().transform((r: typeof good) => ({ ...r, id: r.id.toUpperCase() })),
    });
    expect((await sheet.validateRecord(good)).id).toBe('A');
    expect(await sheet.count()).toBe(0);
  });
});
