// CLI `reconcile`, `sources`, `follow`, `usage`, `migrate-references`
// (specs/api/cli.md, specs/behaviors/sources.md,
// specs/behaviors/references.md), and the CLI in a shallow clone.

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { main } from './index.js';
import { testRepo, type TestRepoHandle } from '../test-helpers/test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.cleanup();
  }
});

async function writeAll(fixture: TestRepoHandle, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(fixture.path, path, '..'), { recursive: true });
    await writeFile(join(fixture.path, path), text);
  }
}

async function seed(): Promise<{ fixture: TestRepoHandle; mirror: string }> {
  const fixture = await testRepo();
  handles.push(fixture);
  await writeAll(fixture, {
    '.gitsheets/deals.toml':
      "[gitsheet]\nroot = 'deals'\npath = '${{ slug }}'\n\n[gitsheet.fields.account]\nreference = { source = 'crm', sheet = 'accounts' }\n",
    '.gitsheets/sources/crm.toml': '[source]\nref = "refs/heads/mirror/crm"\n',
  });
  await fixture.git('add', '.');
  await fixture.git('commit', '-qm', 'seed');
  await fixture.git('checkout', '-q', '--orphan', 'mirror/crm');
  await fixture.git('rm', '-rq', '--cached', '.');
  await rm(join(fixture.path, '.gitsheets'), { recursive: true, force: true });
  await writeAll(fixture, {
    '.gitsheets/accounts.toml': "[gitsheet]\nroot = 'accounts'\npath = '${{ id }}'\n",
    'accounts/a1.toml': 'id = "a1"\nname = "Account one"\n',
    'accounts/a2.toml': 'id = "a2"\nname = "Account two"\n',
  });
  await fixture.git('add', '.');
  await fixture.git('commit', '-qm', 'mirror 1');
  const mirror = (await fixture.git('rev-parse', 'HEAD')).stdout.trim();
  await fixture.git('checkout', '-qf', 'main');
  return { fixture, mirror };
}

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const out: string[] = [];
  const err: string[] = [];
  process.stdout.write = ((c: string | Uint8Array): boolean => {
    out.push(typeof c === 'string' ? c : Buffer.from(c).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array): boolean => {
    err.push(typeof c === 'string' ? c : Buffer.from(c).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await main(args);
    return { code, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

const sh = promisify(execFile);

describe('CLI sources', () => {
  it('reconciles from the declared ref, lists and checks the source, follows and counts references', async () => {
    const { fixture, mirror } = await seed();
    const g = ['--git-dir', fixture.gitDir];

    const r = await run([...g, 'reconcile', 'crm']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^[0-9a-f]{40}\n$/);
    expect(r.stderr).toContain(`gitsheets reconcile: crm ${mirror}`);
    const msg = (await fixture.git('log', '-1', '--format=%B', 'main')).stdout;
    expect(msg).toBe(`Reconcile crm\n\nReconciled: crm=${mirror}\n\n`);

    expect((await run([...g, 'reconcile', 'crm'])).stdout).toBe('no change\n');
    expect((await run([...g, 'reconcile', `crm=${mirror}`])).stdout).toBe('no change\n');
    expect((await run([...g, 'reconcile', 'crm='])).code).toBe(2);
    expect((await run([...g, 'reconcile', 'erp'])).code).not.toBe(0);

    const list = await run([...g, 'sources']);
    expect(list.stdout).toBe(`crm refs/heads/mirror/crm ${mirror}\n`);
    expect((await run([...g, 'sources', '--no-resolve'])).stdout).toBe('crm refs/heads/mirror/crm -\n');
    expect((await run([...g, 'sources', '--check'])).code).toBe(0);

    const up = await run([...g, 'upsert', 'deals', '{"slug":"d1","account":{"source":"crm","sheet":"accounts","key":"a1"}}']);
    expect(up.code).toBe(0);
    expect((await fixture.git('show', 'main:deals/d1.toml')).stdout).toBe('account = "a1"\nslug = "d1"\n');
    const bad = await run([...g, 'upsert', 'deals', '{"slug":"d2","account":"a9"}']);
    expect(bad.code).toBe(22);
    expect(bad.stderr).toContain('matches no crm:accounts record');

    const f = await run([...g, 'follow', 'deals', 'd1', 'account']);
    expect(f.code).toBe(0);
    expect(JSON.parse(f.stdout)).toEqual({
      path: ['account'],
      target: { source: 'crm', sheet: 'accounts', key: 'a1' },
      record: { id: 'a1', name: 'Account one' },
    });
    const t = await run([...g, 'follow', 'deals', 'd1', 'account', '--format', 'toml']);
    expect(t.stdout).toBe('# crm:accounts/a1\nid = "a1"\nname = "Account one"\n');

    const u = await run([...g, 'usage', 'crm:accounts']);
    expect(u.stdout).toBe('total 2 unreferenced 1 once 1 multiple 0\nunreferenced a2\n');
    const uj = await run([...g, 'usage', 'crm:accounts', '--json']);
    expect(JSON.parse(uj.stdout).once).toEqual([{ key: 'a1', by: { sheet: 'deals', record: 'd1', path: ['account'] } }]);
  });

  it('refuses a reconcile that loses a referenced record, and lands it with --allow-unresolved', async () => {
    const { fixture } = await seed();
    const g = ['--git-dir', fixture.gitDir];
    expect((await run([...g, 'reconcile', 'crm'])).code).toBe(0);
    expect((await run([...g, 'upsert', 'deals', '{"slug":"d1","account":"a1"}'])).code).toBe(0);

    await fixture.git('checkout', '-qf', 'mirror/crm');
    await fixture.git('rm', '-q', 'accounts/a1.toml');
    await fixture.git('commit', '-qm', 'a1 deleted upstream');
    await fixture.git('checkout', '-qf', 'main');

    const refused = await run([...g, 'reconcile', 'crm']);
    expect(refused.code).toBe(22);
    expect(refused.stderr).toContain('reference_unresolved');
    expect(refused.stderr).toContain('[deals/d1]');

    const landed = await run([...g, 'reconcile', 'crm', '--allow-unresolved']);
    expect(landed.code).toBe(0);
    expect(landed.stderr).toContain('unresolved: deals/d1: account:');
    const check = await run([...g, 'check', 'deals']);
    expect(check.code).toBe(22);
    expect(check.stdout).toContain('d1: account:');
  });

  it('reports a hand-made reconcile trailer through sources --check', async () => {
    const { fixture, mirror } = await seed();
    const g = ['--git-dir', fixture.gitDir];
    await fixture.git('commit', '-q', '--allow-empty', '-m', `by hand\n\nReconciled: crm=${mirror}`);
    const r = await run([...g, 'sources', '--check']);
    expect(r.code).toBe(22);
    expect(r.stdout).toContain('crm: not-a-parent:');
  });

  it('migrate-references writes a widened config and rewrites the records in one commit', async () => {
    const { fixture } = await seed();
    const g = ['--git-dir', fixture.gitDir];
    expect((await run([...g, 'reconcile', 'crm'])).code).toBe(0);
    expect((await run([...g, 'upsert', 'deals', '{"slug":"d1","account":"a1"}'])).code).toBe(0);
    const cfg = join(fixture.path, 'deals-wide.toml');
    await writeFile(
      cfg,
      "[gitsheet]\nroot = 'deals'\npath = '${{ slug }}'\n\n[gitsheet.fields.account]\nreference = { targets = ['crm:accounts', 'deals'] }\n",
    );
    const before = (await fixture.git('rev-parse', 'main')).stdout.trim();
    const r = await run([...g, 'migrate-references', 'deals', cfg]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('rewrote deals/d1');
    expect((await fixture.git('rev-parse', 'main~1')).stdout.trim()).toBe(before);
    expect((await fixture.git('show', 'main:deals/d1.toml')).stdout).toBe(
      'slug = "d1"\n\n[account]\nkey = "a1"\nsheet = "accounts"\nsource = "crm"\n',
    );
    expect((await run([...g, 'check', 'deals'])).code).toBe(0);
  });

  it('in a shallow clone: unchanged source references write, new ones and checks say what to fetch', async () => {
    const { fixture } = await seed();
    const g0 = ['--git-dir', fixture.gitDir];
    expect((await run([...g0, 'reconcile', 'crm'])).code).toBe(0);
    expect((await run([...g0, 'upsert', 'deals', '{"slug":"d1","account":"a1"}'])).code).toBe(0);
    for (let i = 0; i < 3; i++) expect((await run([...g0, 'commit', '--allow-empty', '--message', `step ${i}`])).code).toBe(0);
    const dir = await mkdtemp(join(tmpdir(), 'gitsheets-shallow-'));
    handles.push({ cleanup: () => rm(dir, { recursive: true, force: true }) } as unknown as TestRepoHandle);
    await sh('git', ['clone', '-q', '--no-checkout', '--single-branch', '--branch', 'main', '--depth', '2', `file://${fixture.path}`, join(dir, 'c')]);
    const g = ['--git-dir', join(dir, 'c', '.git')];
    await sh('git', ['-C', join(dir, 'c'), 'config', 'user.name', 'Jane']);
    await sh('git', ['-C', join(dir, 'c'), 'config', 'user.email', 'jane@example.org']);

    const same = await run([...g, 'upsert', 'deals', '{"slug":"d1","account":"a1","stage":"won"}']);
    expect(same.stderr).toBe('');
    expect(same.code).toBe(0);
    const add = await run([...g, 'upsert', 'deals', '{"slug":"d2","account":"a2"}']);
    expect(add.code).toBe(65);
    expect(add.stderr).toContain('source_history_incomplete');
    expect(add.stderr).toContain('--deepen');
    const check = await run([...g, 'check', 'deals']);
    expect(check.code).toBe(65);
    expect(check.stderr).toContain('source_history_incomplete');
    expect((await run([...g, 'sources', '--no-resolve'])).stdout).toBe('crm refs/heads/mirror/crm -\n');
    const follow = await run([...g, 'follow', 'deals', 'd1', 'account']);
    expect(follow.code).toBe(65);
    expect(follow.stderr).toContain('source_history_incomplete');
    const usage = await run([...g, 'usage', 'crm:accounts']);
    expect(usage.code).toBe(65);
    const rec = await run([...g, 'reconcile', 'crm']);
    expect(rec.code).not.toBe(0);
    // A same-tree read and a source-free write still work.
    expect((await run([...g, 'query', 'deals'])).code).toBe(0);
  });
});
