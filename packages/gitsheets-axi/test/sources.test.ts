// AXI reconcile / sources / follow / usage / migrate-references
// (specs/api/axi.md, specs/behaviors/sources.md,
// specs/behaviors/references.md).

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { testRepo, type TestRepoHandle } from './test-repo.js';
import { runCli } from './run-cli.js';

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
  const fixture = await testRepo({ withInitialCommit: true });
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

describe('sources', () => {
  it('reconciles from the declared ref, lists, checks, follows and counts', async () => {
    const { fixture, mirror } = await seed();
    const r = await runCli(['reconcile', 'crm'], fixture.path);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('result: reconciled');
    expect(r.stdout).toContain(`crm,${mirror}`);
    expect((await runCli(['reconcile', 'crm'], fixture.path)).stdout).toContain('result: unchanged');

    const list = await runCli(['sources'], fixture.path);
    expect(list.stdout).toContain(`crm,refs/heads/mirror/crm,${mirror}`);
    expect((await runCli(['sources', '--no-resolve'], fixture.path)).stdout).toContain('crm,refs/heads/mirror/crm,"-"');
    const check = await runCli(['sources', '--check'], fixture.path);
    expect(check.exitCode).toBe(0);
    expect(check.stdout).toContain('result: ok');

    expect((await runCli(['upsert', 'deals', '--data', '{"slug":"d1","account":"a1"}'], fixture.path)).exitCode).toBe(0);
    const f = await runCli(['follow', 'deals', 'd1', 'account'], fixture.path);
    expect(f.exitCode).toBe(0);
    expect(f.stdout).toContain('source: crm');
    expect(f.stdout).toContain('name: Account one');

    const u = await runCli(['usage', 'crm:accounts'], fixture.path);
    expect(u.exitCode).toBe(0);
    expect(u.stdout).toContain('total: 2');
    expect(u.stdout).toContain('unreferenced: 1');
    expect(u.stdout).toContain('once: 1');
  });

  it('maps a bad source name to RECONCILE_INVALID and a hand-made trailer to SOURCES_INVALID', async () => {
    const { fixture, mirror } = await seed();
    const bad = await runCli(['reconcile', `bad!name=${mirror}`], fixture.path);
    expect(bad.exitCode).toBe(1);
    expect(bad.stdout).toContain('code: RECONCILE_INVALID');

    await fixture.git('commit', '-q', '--allow-empty', '-m', `by hand\n\nReconciled: crm=${mirror}`);
    const check = await runCli(['sources', '--check'], fixture.path);
    expect(check.exitCode).toBe(1);
    expect(check.stdout).toContain('code: SOURCES_INVALID');
    expect(check.stdout).toContain('crm: not-a-parent:');
  });

  it('refuses a reconcile that loses a referenced record, and lists the tolerated ones with --allow-unresolved', async () => {
    const { fixture } = await seed();
    expect((await runCli(['reconcile', 'crm'], fixture.path)).exitCode).toBe(0);
    expect((await runCli(['upsert', 'deals', '--data', '{"slug":"d1","account":"a1"}'], fixture.path)).exitCode).toBe(0);
    await fixture.git('checkout', '-qf', 'mirror/crm');
    await fixture.git('rm', '-q', 'accounts/a1.toml');
    await fixture.git('commit', '-qm', 'gone');
    await fixture.git('checkout', '-qf', 'main');

    const refused = await runCli(['reconcile', 'crm'], fixture.path);
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout).toContain('code: VALIDATION_FAILED');
    const landed = await runCli(['reconcile', 'crm', '--allow-unresolved'], fixture.path);
    expect(landed.exitCode).toBe(0);
    expect(landed.stdout).toContain('unresolved[1]');
    const follow = await runCli(['follow', 'deals', 'd1', 'account'], fixture.path);
    expect(follow.exitCode).toBe(1);
    expect(follow.stdout).toContain('code: REFERENCE_UNRESOLVED');
  });

  it('migrate-references writes a widened config and rewrites the records in one commit', async () => {
    const { fixture } = await seed();
    expect((await runCli(['reconcile', 'crm'], fixture.path)).exitCode).toBe(0);
    expect((await runCli(['upsert', 'deals', '--data', '{"slug":"d1","account":"a1"}'], fixture.path)).exitCode).toBe(0);
    const cfg = join(fixture.path, 'deals-wide.toml');
    await writeFile(
      cfg,
      "[gitsheet]\nroot = 'deals'\npath = '${{ slug }}'\n\n[gitsheet.fields.account]\nreference = { targets = ['crm:accounts', 'deals'] }\n",
    );
    const r = await runCli(['migrate-references', 'deals', cfg], fixture.path);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('result: migrated');
    expect(r.stdout).toContain('rewritten[1]');
    expect((await fixture.git('show', 'main:deals/d1.toml')).stdout).toBe(
      'slug = "d1"\n\n[account]\nkey = "a1"\nsheet = "accounts"\nsource = "crm"\n',
    );
  });

  it('maps a shallow history to SOURCE_HISTORY_INCOMPLETE', async () => {
    const { fixture } = await seed();
    expect((await runCli(['reconcile', 'crm'], fixture.path)).exitCode).toBe(0);
    await fixture.git('reset', '-q', '--hard', 'main');
    await fixture.git('commit', '-q', '--allow-empty', '-m', 'step');
    const tip = (await fixture.git('rev-parse', 'main')).stdout.trim();
    await writeFile(join(fixture.gitDir, 'shallow'), `${tip}\n`);
    const r = await runCli(['upsert', 'deals', '--data', '{"slug":"d1","account":"a1"}'], fixture.path);
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toContain('code: SOURCE_HISTORY_INCOMPLETE');
    expect(r.stdout).toContain('--deepen');
  });
});
