// CLI `reconcile`, `sources`, `follow`, `usage` (specs/api/cli.md,
// specs/behaviors/sources.md, specs/behaviors/references.md).

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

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

describe('CLI sources', () => {
  it('reconciles by branch name, lists and checks the source, follows and counts references', async () => {
    const { fixture, mirror } = await seed();
    const g = ['--git-dir', fixture.gitDir];

    const r = await run([...g, 'reconcile', 'crm=mirror/crm']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^[0-9a-f]{40}\n$/);
    const msg = (await fixture.git('log', '-1', '--format=%B', 'main')).stdout;
    expect(msg).toBe(`Reconcile crm\n\nReconciled: crm=${mirror}\n\n`);

    expect((await run([...g, 'reconcile', 'crm=mirror/crm'])).stdout).toBe('no change\n');
    expect((await run([...g, 'reconcile', 'crm'])).code).toBe(2);

    const list = await run([...g, 'sources']);
    expect(list.stdout).toBe(`crm ${mirror}\n`);
    expect((await run([...g, 'sources', '--check'])).code).toBe(0);

    const up = await run([...g, 'upsert', 'deals', '{"slug":"d1","account":"a1"}']);
    expect(up.code).toBe(0);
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
    const { fixture, mirror } = await seed();
    const g = ['--git-dir', fixture.gitDir];
    expect((await run([...g, 'reconcile', `crm=${mirror}`])).code).toBe(0);
    expect((await run([...g, 'upsert', 'deals', '{"slug":"d1","account":"a1"}'])).code).toBe(0);

    await fixture.git('checkout', '-qf', 'mirror/crm');
    await fixture.git('rm', '-q', 'accounts/a1.toml');
    await fixture.git('commit', '-qm', 'a1 deleted upstream');
    await fixture.git('checkout', '-qf', 'main');

    const refused = await run([...g, 'reconcile', 'crm=mirror/crm']);
    expect(refused.code).toBe(22);
    expect(refused.stderr).toContain('reference_unresolved');
    expect(refused.stderr).toContain('[deals/d1]');

    const landed = await run([...g, 'reconcile', 'crm=mirror/crm', '--allow-unresolved']);
    expect(landed.code).toBe(0);
    expect(landed.stderr).toContain('unresolved: deals/d1: account:');
    const check = await run([...g, 'check', 'deals']);
    expect(check.code).toBe(22);
    expect(check.stdout).toContain('d1: account:');
  });

  it('reports a hand-moved pin through sources --check', async () => {
    const { fixture, mirror } = await seed();
    const g = ['--git-dir', fixture.gitDir];
    await writeAll(fixture, { '.gitsheets/sources/crm.toml': `[source]\ncommit = "${mirror}"\n` });
    await fixture.git('add', '.');
    await fixture.git('commit', '-qm', 'pin by hand');
    const r = await run([...g, 'sources', '--check']);
    expect(r.code).toBe(22);
    expect(r.stdout).toContain('crm: unrecorded:');
    expect(r.stdout).toContain('crm: unreachable:');
  });
});
