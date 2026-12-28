// Reference tables and named sources: specs/behaviors/references.md and
// specs/behaviors/sources.md. The cases are covered in the core
// (rust/gitsheets-core/src/source_tests.rs); these pin the Node surface:
// transact's reconcile / allowUnresolved and result issues and reconciled,
// repo.reconcile from the declared ref, repo.sources / checkSources /
// readReference / referenceUsage, sheet.follow and migrateReferences, the
// canonical forms, the targetSource issue field, the reconcile_invalid code,
// and what a shallow clone can and cannot do.

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { RefError, TransactionError, ValidationError } from './errors.js';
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
  '.gitsheets/sources/crm.toml': '[source]\nref = "refs/heads/mirror/crm"\n',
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

const run = promisify(execFile);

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

  it('stores only what each declaration leaves open, and reads back the full target', async () => {
    const { fixture } = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    await repo.reconcile(['crm']);
    const deals = await repo.openSheet('deals');
    await deals.upsert({
      slug: 'd1',
      account: { source: 'crm', sheet: 'accounts', key: 'a1' },
      links: [
        { source: 'crm', sheet: 'accounts', key: 'a2' },
        { sheet: 'invoices', key: '2026-014' },
      ],
    });
    expect((await fixture.git('show', 'main:deals/d1.toml')).stdout).toBe(
      'account = "a1"\nslug = "d1"\n\n[[links]]\nkey = "a2"\nsheet = "accounts"\nsource = "crm"\n\n[[links]]\nkey = "2026-014"\nsheet = "invoices"\n',
    );
    const followed = await deals.follow('d1', 'account');
    expect(followed[0]!.target).toEqual({ source: 'crm', sheet: 'accounts', key: 'a1' });
    const bad = await deals.upsert({ slug: 'd2', account: { source: 'erp', sheet: 'accounts', key: 'a1' } }).catch((e: unknown) => e);
    expect((bad as ValidationError).issues[0]!.message).toContain('names one fixed target (crm:accounts)');
  });

  it('refuses a widened declaration that strands records, and migrates them in one commit', async () => {
    const { fixture } = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    await repo.reconcile(['crm']);
    await (await repo.openSheet('deals')).upsert({ slug: 'd1', account: 'a1' });
    const wide = WORKING['.gitsheets/deals.toml']!.replace(
      "reference = { source = 'crm', sheet = 'accounts' }",
      "reference = { targets = ['crm:accounts', 'invoices'] }",
    );
    const err = await repo
      .transact({ message: 'widen' }, async (tx) => {
        tx.writeFile('.gitsheets/deals.toml', wide);
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).issues.map((i) => i.record)).toEqual(['d1']);
    expect((err as ValidationError).issues[0]!.message).toContain('previous declaration');

    let rewritten: string[] = [];
    await repo.transact({ message: 'widen and migrate' }, async (tx) => {
      tx.writeFile('.gitsheets/deals.toml', wide);
      rewritten = await tx.sheet('deals').migrateReferences();
    });
    expect(rewritten).toEqual(['d1']);
    expect((await fixture.git('show', 'main:deals/d1.toml')).stdout).toBe(
      'slug = "d1"\n\n[account]\nkey = "a1"\nsheet = "accounts"\nsource = "crm"\n',
    );
    expect(await (await repo.openSheet('deals')).checkRecords()).toEqual([]);
  });
});

describe('sources', () => {
  it('reconciles from the declared ref: extra parent and trailer, the source file untouched', async () => {
    const { fixture, mirror } = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const before = (await repo.readCommit())!.hash;
    const r = await repo.reconcile(['crm']);
    expect(r.commitHash).toMatch(/^[0-9a-f]{40}$/);
    expect(r.issues).toEqual([]);
    expect(r.reconciled).toEqual([{ source: 'crm', commit: mirror }]);
    const c = (await repo.readCommit())!;
    expect(c.parents).toEqual([before, mirror]);
    expect(c.subject).toBe('Reconcile crm');
    expect(c.trailers).toEqual([{ key: 'Reconciled', value: `crm=${mirror}` }]);
    expect(await repo.sources()).toEqual([{ name: 'crm', description: null, ref: 'refs/heads/mirror/crm', commit: mirror }]);
    expect(await repo.sources({ resolve: false })).toEqual([
      { name: 'crm', description: null, ref: 'refs/heads/mirror/crm', commit: null },
    ]);
    expect((await fixture.git('show', 'main:.gitsheets/sources/crm.toml')).stdout).toBe('[source]\nref = "refs/heads/mirror/crm"\n');
    expect(await repo.listTree('main', 'accounts')).toBeNull();
    const report = await repo.checkSources();
    expect(report.commit).toBe(c.hash);
    expect(report.problems).toEqual([]);
    // Already there: nothing to commit.
    expect((await repo.reconcile(['crm'])).commitHash).toBeNull();
  });

  it('declares a source by its first reconcile with a full ref', async () => {
    const { fixture, mirror } = await seed();
    await fixture.git('rm', '-q', '.gitsheets/sources/crm.toml');
    await fixture.git('commit', '-qm', 'undeclare');
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const bare = await repo.reconcile(['crm']).catch((e: unknown) => e);
    expect((bare as TransactionError).code).toBe('reconcile_invalid');
    await repo.reconcile({ crm: 'refs/heads/mirror/crm' });
    expect((await fixture.git('show', 'main:.gitsheets/sources/crm.toml')).stdout).toBe('[source]\nref = "refs/heads/mirror/crm"\n');
    expect((await repo.readCommit())!.parents[1]).toBe(mirror);
  });

  it('validates a source-qualified reference through the reconciled commit', async () => {
    const { fixture } = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const deals = await repo.openSheet('deals');
    const before = await deals.upsert({ slug: 'd0', account: 'a1' }).catch((e: unknown) => e);
    expect(before).toBeInstanceOf(ValidationError);
    expect((before as ValidationError).issues[0]).toMatchObject({ target: 'accounts', targetSource: 'crm' });
    expect((before as ValidationError).issues[0]!.message).toContain('has not been reconciled');

    await repo.transact({ message: 'Reconcile crm, add d1', reconcile: ['crm'] }, async (tx) => {
      await tx.sheet('deals').upsert({ slug: 'd1', account: 'a1', links: [{ source: 'crm', sheet: 'accounts', key: 'a2' }] });
    });

    // A record added upstream does not resolve until reconciled.
    await mirrorCommit(fixture, { 'accounts/a3.toml': 'id = "a3"\nname = "Account three"\n' });
    const early = await deals.upsert({ slug: 'd3', account: 'a3' }).catch((e: unknown) => e);
    expect((early as ValidationError).issues[0]!.message).toContain('at the reconciled commit');
    await repo.reconcile(['crm']);
    await deals.upsert({ slug: 'd3', account: 'a3' });
  });

  it('refuses a reconcile that loses a referenced record, unless allowUnresolved; history checks against its own reconcile', async () => {
    const { fixture } = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    await repo.transact({ message: 'r1', reconcile: ['crm'] }, async (tx) => {
      await tx.sheet('deals').upsert({ slug: 'd1', account: 'a1' });
    });
    const atOne = (await repo.readCommit())!.hash;
    await mirrorCommit(fixture, { 'accounts/a1.toml': null });

    const err = await repo.reconcile(['crm']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).issues).toEqual([
      expect.objectContaining({ record: 'd1', sheet: 'deals', target: 'accounts', targetSource: 'crm', value: 'a1' }),
    ]);
    expect((await repo.readCommit())!.hash).toBe(atOne);

    const r = await repo.reconcile(['crm'], { allowUnresolved: true });
    expect(r.commitHash).not.toBeNull();
    expect(r.issues.map((i) => i.record)).toEqual(['d1']);

    const now = await (await repo.openSheet('deals')).checkRecords();
    expect(now.map((i) => i.record)).toEqual(['d1']);
    const then = await (await repo.openSheet('deals', { ref: atOne })).checkRecords();
    expect(then).toEqual([]);
  });

  it('refuses a malformed or off-channel reconcile and a hand-written trailer with reconcile_invalid', async () => {
    const { fixture, mirror } = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const bad = await repo.reconcile({ 'no good': mirror }).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(TransactionError);
    expect((bad as TransactionError).code).toBe('reconcile_invalid');
    expect((bad as TransactionError).status).toBe(422);

    const stray = (await fixture.git('commit-tree', '-m', 'stray', (await fixture.git('rev-parse', 'main^{tree}')).stdout.trim())).stdout.trim();
    const off = await repo.reconcile({ crm: stray }).catch((e: unknown) => e);
    expect((off as TransactionError).code).toBe('reconcile_invalid');
    expect((off as TransactionError).message).toContain('not reachable from the source');

    const hand = await repo
      .transact({ message: 'hand', trailers: { Reconciled: `crm=${mirror}` } }, async () => undefined)
      .catch((e: unknown) => e);
    expect((hand as TransactionError).code).toBe('reconcile_invalid');
  });

  it('reads through references and reports who refers to each source record', async () => {
    const { fixture } = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    await repo.transact({ message: 'r', reconcile: ['crm'] }, async (tx) => {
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
    expect(await deals.follow('d1', 'account')).toEqual([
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

describe('a shallow clone', () => {
  /** main: a reconcile with d1 (crm a1) and n1 (invoice), then `after` ordinary commits; cloned at `depth`. */
  async function shallow(after: number, depth: number): Promise<{ gitDir: string; dir: string; mirror: string }> {
    const { fixture, mirror } = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    await repo.transact({ message: 'r', reconcile: ['crm'] }, async (tx) => {
      await tx.sheet('deals').upsert({ slug: 'd1', account: 'a1' });
      await tx.sheet('notes').upsert({ slug: 'n1', subject: { sheet: 'invoices', key: '2026-014' } });
    });
    for (let i = 0; i < after; i++) {
      await repo.transact({ message: `step ${i}` }, async (tx) => {
        tx.writeFile(`misc/${i}.txt`, 'x');
      });
    }
    const dir = await mkdtemp(join(tmpdir(), 'gitsheets-shallow-'));
    await run('git', ['clone', '-q', '--no-checkout', '--single-branch', '--branch', 'main', '--depth', String(depth), `file://${fixture.path}`, join(dir, 'c')]);
    handles.push({ cleanup: () => rm(dir, { recursive: true, force: true }) } as unknown as TestRepoHandle);
    return { gitDir: join(dir, 'c', '.git'), dir: join(dir, 'c'), mirror };
  }

  it('cut between the working commit and its reconcile: works until a source is needed, then says to deepen', async () => {
    const { gitDir, dir } = await shallow(4, 3);
    const repo = await openRepo({ gitDir });
    // Reads and queries.
    expect(await (await repo.openSheet('deals')).get('d1')).toMatchObject({ account: 'a1' });
    expect((await (await repo.openSheet('deals')).queryAll({})).length).toBe(1);
    // Writes that need no source.
    await (await repo.openSheet('estimates')).upsert({ number: 'E-8' });
    await (await repo.openSheet('notes')).upsert({ slug: 'n2', subject: { sheet: 'estimates', key: 'E-8' } });
    // An unchanged source reference, in place and under a new path.
    await (await repo.openSheet('deals')).upsert({ slug: 'd1', account: 'a1', stage: 'won' });
    await repo.transact({ message: 'rename' }, async (tx) => {
      await tx.sheet('deals').delete('d1');
      await tx.sheet('deals').upsert({ slug: 'd1-renamed', account: 'a1', stage: 'won' });
    });
    // A same-tree target in use is still guarded.
    const del = await (await repo.openSheet('invoices')).delete('2026-014').catch((e: unknown) => e);
    expect((del as ValidationError).issues[0]!.record).toBe('n1');

    // What needs the source fails with the specific error.
    const add = await (await repo.openSheet('deals')).upsert({ slug: 'd5', account: 'a2' }).catch((e: unknown) => e);
    expect(add).toBeInstanceOf(RefError);
    expect((add as RefError).code).toBe('source_history_incomplete');
    expect((add as RefError).status).toBe(409);
    expect((add as RefError).message).toMatch(/source "crm".*--deepen/);
    for (const call of [
      async () => (await repo.openSheet('deals')).checkRecords(),
      async () => (await repo.openSheet('deals')).follow('d1-renamed', 'account'),
      async () => repo.referenceUsage({ source: 'crm', sheet: 'accounts' }),
      async () => repo.readReference({ source: 'crm', sheet: 'accounts', key: 'a1' }),
      async () => repo.sources(),
    ]) {
      expect(((await call().catch((e: unknown) => e)) as RefError).code).toBe('source_history_incomplete');
    }
    expect(await (await repo.openSheet('notes')).checkRecords()).toEqual([]);
    expect((await repo.sources({ resolve: false }))[0]!.commit).toBeNull();
    // A config change to the referring sheet rechecks it whole, so it needs the source.
    const reconfig = await repo
      .transact({ message: 'reconfig' }, async (tx) => {
        tx.writeFile('.gitsheets/deals.toml', `${WORKING['.gitsheets/deals.toml']!}\n# reviewed\n`);
      })
      .catch((e: unknown) => e);
    expect((reconfig as RefError).code).toBe('source_history_incomplete');

    // Reconcile: the declared ref must be fetched; then the walk is cut short; a deepen fixes both.
    expect(((await repo.reconcile(['crm']).catch((e: unknown) => e)) as TransactionError).code).toBe('reconcile_invalid');
    await run('git', ['-C', dir, 'fetch', '-q', '--depth', '1', 'origin', '+refs/heads/mirror/crm:refs/remotes/origin/mirror/crm']);
    expect(((await repo.reconcile(['crm']).catch((e: unknown) => e)) as RefError).code).toBe('source_history_incomplete');
    await run('git', ['-C', dir, 'fetch', '-q', '--deepen', '20', 'origin', 'main']);
    expect((await (await repo.openSheet('deals')).checkRecords()).map((i) => i.record)).toEqual([]);
  });

  it('depth 1: the reconcile is there but not the source commit, and the error names the commit to fetch', async () => {
    const { gitDir, mirror } = await shallow(0, 1);
    const repo = await openRepo({ gitDir });
    await (await repo.openSheet('deals')).upsert({ slug: 'd1', account: 'a1', stage: 'lost' });
    const err = await (await repo.openSheet('deals')).checkRecords().catch((e: unknown) => e);
    expect((err as RefError).code).toBe('source_objects_missing');
    expect((err as RefError).message).toContain(mirror);
    expect((err as RefError).message).toContain('git fetch');
    const add = await (await repo.openSheet('deals')).upsert({ slug: 'd5', account: 'a2' }).catch((e: unknown) => e);
    expect((add as RefError).code).toBe('source_objects_missing');
  });
});
