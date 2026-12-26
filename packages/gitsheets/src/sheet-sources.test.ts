// Reference tables and named sources: specs/behaviors/references.md and
// specs/behaviors/sources.md. The cases are covered in the core
// (rust/gitsheets-core/src/source_tests.rs); these pin the Node surface:
// transact's reconcile / allowUnresolved and result issues, repo.reconcile,
// repo.sources / checkSources / readReference / referenceUsage, sheet.follow,
// the targetSource issue field, and the reconcile_invalid code.

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { TransactionError, ValidationError } from './errors.js';
import { openRepo } from './repository.js';
import { testRepo, type TestRepoHandle } from './test-helpers/test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.cleanup();
  }
});

const WORKING: Record<string, string> = {
  '.gitsheets/invoices.toml': "[gitsheet]\nroot = 'invoices'\npath = '${{ number }}'\n",
  '.gitsheets/estimates.toml': "[gitsheet]\nroot = 'estimates'\npath = '${{ number }}'\n",
  '.gitsheets/notes.toml':
    "[gitsheet]\nroot = 'notes'\npath = '${{ slug }}'\n\n[gitsheet.fields.subject]\nreference = { targets = ['invoices', 'estimates'] }\n",
  '.gitsheets/deals.toml':
    "[gitsheet]\nroot = 'deals'\npath = '${{ slug }}'\n\n[gitsheet.fields.account]\nreference = { source = 'crm', sheet = 'accounts' }\n\n[gitsheet.fields.links]\nreference = { targets = ['crm:*', 'invoices'] }\n",
  'invoices/2026-014.toml': 'number = "2026-014"\n',
  'estimates/E-7.toml': 'number = "E-7"\n',
};

const MIRROR: Record<string, string> = {
  '.gitsheets/accounts.toml': "[gitsheet]\nroot = 'accounts'\npath = '${{ id }}'\n",
  'accounts/a1.toml': 'id = "a1"\nname = "Account one"\n',
  'accounts/a2.toml': 'id = "a2"\nname = "Account two"\n',
};

async function writeAll(fixture: TestRepoHandle, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(fixture.path, path, '..'), { recursive: true });
    await writeFile(join(fixture.path, path), text);
  }
}

/** `main` with the working sheets; `mirror/crm` an unrelated history. */
async function seed(): Promise<{ fixture: TestRepoHandle; mirror: string }> {
  const fixture = await testRepo();
  handles.push(fixture);
  await writeAll(fixture, WORKING);
  await fixture.git('add', '.');
  await fixture.git('commit', '-m', 'seed');
  await fixture.git('checkout', '-q', '--orphan', 'mirror/crm');
  await fixture.git('rm', '-rq', '--cached', '.');
  for (const dir of ['.gitsheets', 'invoices', 'estimates']) await rm(join(fixture.path, dir), { recursive: true, force: true });
  await writeAll(fixture, MIRROR);
  await fixture.git('add', '.');
  await fixture.git('commit', '-qm', 'mirror 1');
  const mirror = (await fixture.git('rev-parse', 'HEAD')).stdout.trim();
  await fixture.git('checkout', '-qf', 'main');
  return { fixture, mirror };
}

/** Commit a change on the mirror branch; returns the new commit. */
async function mirrorCommit(fixture: TestRepoHandle, files: Record<string, string | null>): Promise<string> {
  await fixture.git('checkout', '-qf', 'mirror/crm');
  for (const [path, text] of Object.entries(files)) {
    if (text === null) await fixture.git('rm', '-q', path);
    else {
      await writeAll(fixture, { [path]: text });
      await fixture.git('add', path);
    }
  }
  await fixture.git('commit', '-qm', 'mirror next');
  const id = (await fixture.git('rev-parse', 'HEAD')).stdout.trim();
  await fixture.git('checkout', '-qf', 'main');
  return id;
}

describe('reference tables', () => {
  it('validates a { sheet, key } table against the allowed targets and stores it canonically', async () => {
    const { fixture } = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const notes = await repo.openSheet('notes');
    await notes.upsert({ slug: 'n1', subject: { sheet: 'estimates', key: 'E-7' } });
    const stored = (await fixture.git('show', 'main:notes/n1.toml')).stdout;
    expect(stored).toBe('slug = "n1"\n\n[subject]\nkey = "E-7"\nsheet = "estimates"\n');

    const err = await notes.upsert({ slug: 'n2', subject: { sheet: 'notes', key: 'n1' } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).code).toBe('reference_unresolved');
    expect((err as ValidationError).issues[0]!.message).toContain('does not allow (allowed: invoices, estimates)');
  });
});

describe('sources', () => {
  it('reconciles: extra parent, trailer and pin together; nothing of the source merged in', async () => {
    const { fixture, mirror } = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const before = (await repo.readCommit())!.hash;
    const r = await repo.reconcile({ crm: 'mirror/crm' });
    expect(r.commitHash).toMatch(/^[0-9a-f]{40}$/);
    expect(r.issues).toEqual([]);
    const c = (await repo.readCommit())!;
    expect(c.parents).toEqual([before, mirror]);
    expect(c.subject).toBe('Reconcile crm');
    expect(c.trailers).toEqual([{ key: 'Reconciled', value: `crm=${mirror}` }]);
    expect(await repo.sources()).toEqual([{ name: 'crm', description: null, commit: mirror }]);
    expect((await fixture.git('show', 'main:.gitsheets/sources/crm.toml')).stdout).toBe(`[source]\ncommit = "${mirror}"\n`);
    expect((await repo.listTree('main', 'accounts'))).toBeNull();
    const report = await repo.checkSources();
    expect(report.commit).toBe(c.hash);
    expect(report.problems).toEqual([]);
  });

  it('validates a source-qualified reference through the pin, with the record change in the reconcile commit', async () => {
    const { fixture, mirror } = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const deals = await repo.openSheet('deals');
    const before = await deals.upsert({ slug: 'd0', account: 'a1' }).catch((e: unknown) => e);
    expect(before).toBeInstanceOf(ValidationError);
    expect((before as ValidationError).issues[0]).toMatchObject({ target: 'accounts', targetSource: 'crm' });

    await repo.transact({ message: 'Reconcile crm, add d1', reconcile: { crm: mirror } }, async (tx) => {
      await tx.sheet('deals').upsert({ slug: 'd1', account: 'a1', links: [{ source: 'crm', sheet: 'accounts', key: 'a2' }] });
    });
    expect((await repo.readCommit())!.parents[1]).toBe(mirror);

    // A record added upstream after the pin does not resolve until reconciled.
    const next = await mirrorCommit(fixture, { 'accounts/a3.toml': 'id = "a3"\nname = "Account three"\n' });
    const early = await deals.upsert({ slug: 'd3', account: 'a3' }).catch((e: unknown) => e);
    expect((early as ValidationError).issues[0]!.message).toContain('at the pinned commit');
    await repo.reconcile({ crm: next });
    await deals.upsert({ slug: 'd3', account: 'a3' });
  });

  it('refuses a reconcile that loses a referenced record, unless allowUnresolved; history checks against the old pin', async () => {
    const { fixture, mirror } = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    await repo.transact({ message: 'r1', reconcile: { crm: mirror } }, async (tx) => {
      await tx.sheet('deals').upsert({ slug: 'd1', account: 'a1' });
    });
    const pinnedAtOne = (await repo.readCommit())!.hash;
    const next = await mirrorCommit(fixture, { 'accounts/a1.toml': null });

    const err = await repo.reconcile({ crm: next }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).issues).toEqual([
      expect.objectContaining({ record: 'd1', sheet: 'deals', target: 'accounts', targetSource: 'crm', value: 'a1' }),
    ]);
    expect((await repo.readCommit())!.hash).toBe(pinnedAtOne);

    const r = await repo.reconcile({ crm: next }, { allowUnresolved: true });
    expect(r.commitHash).not.toBeNull();
    expect(r.issues.map((i) => i.record)).toEqual(['d1']);

    const now = await (await repo.openSheet('deals')).checkRecords();
    expect(now.map((i) => i.record)).toEqual(['d1']);
    const then = await (await repo.openSheet('deals', { ref: pinnedAtOne })).checkRecords();
    expect(then).toEqual([]);
  });

  it('refuses a malformed reconcile and a pin moved by hand with reconcile_invalid', async () => {
    const { fixture, mirror } = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const bad = await repo.reconcile({ 'no good': mirror }).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(TransactionError);
    expect((bad as TransactionError).code).toBe('reconcile_invalid');
    expect((bad as TransactionError).status).toBe(422);

    const hand = await repo
      .transact({ message: 'hand' }, async (tx) => {
        await tx.writeFile('.gitsheets/sources/crm.toml', `[source]\ncommit = "${mirror}"\n`);
      })
      .catch((e: unknown) => e);
    expect((hand as TransactionError).code).toBe('reconcile_invalid');
  });

  it('reads through references and reports who refers to each source record', async () => {
    const { fixture, mirror } = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    await repo.transact({ message: 'r', reconcile: { crm: mirror } }, async (tx) => {
      await tx.sheet('deals').upsert({
        slug: 'd1',
        account: 'a1',
        links: [
          { sheet: 'invoices', key: '2026-014' },
          { source: 'crm', sheet: 'accounts', key: 'a1' },
        ],
      });
    });
    const deals = await repo.openSheet('deals');
    const account = await deals.follow('d1', 'account');
    expect(account).toEqual([
      {
        path: ['account'],
        target: { source: 'crm', sheet: 'accounts', key: 'a1' },
        record: { id: 'a1', name: 'Account one' },
      },
    ]);
    const links = await deals.follow('d1', 'links');
    expect(links.map((l) => [l.target.source, l.target.sheet, l.record !== null])).toEqual([
      [null, 'invoices', true],
      ['crm', 'accounts', true],
    ]);
    // Inside a transaction, against its tree.
    await repo.transact({ message: 'noop' }, async (tx) => {
      expect((await tx.sheet('deals').follow('d1', 'account'))[0]!.record).toEqual({ id: 'a1', name: 'Account one' });
    });

    expect(await repo.readReference({ source: 'crm', sheet: 'accounts', key: 'a2' })).toEqual({
      source: 'crm',
      sheet: 'accounts',
      key: 'a2',
      record: { id: 'a2', name: 'Account two' },
    });
    expect(await repo.readReference({ source: 'crm', sheet: 'accounts', key: 'zz' })).toBeNull();
    expect(await repo.readReference({ sheet: 'estimates', key: 'E-7' })).toMatchObject({ source: null, record: { number: 'E-7' } });

    const usage = await repo.referenceUsage({ source: 'crm', sheet: 'accounts' });
    expect(usage).toEqual({
      target: { source: 'crm', sheet: 'accounts' },
      total: 2,
      unreferenced: ['a2'],
      once: [],
      multiple: [
        {
          key: 'a1',
          by: [
            { sheet: 'deals', record: 'd1', path: ['account'] },
            { sheet: 'deals', record: 'd1', path: ['links', '1'] },
          ],
        },
      ],
    });
  });
});
