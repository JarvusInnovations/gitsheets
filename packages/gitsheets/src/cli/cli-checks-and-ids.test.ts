// Record checks and generated ids through the CLI: `check` (file and whole
// sheet), `contracts` (adopt / verify / test / export) and `upsert`.
// See specs/api/cli.md, specs/behaviors/checks.md, generated-ids.md.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { main } from './index.js';
import { stringifyRecord } from '../toml.js';
import { testRepo, type TestRepoHandle } from '../test-helpers/test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.cleanup();
});

const CONTRACT = 'example.com/ledger/v1';
const DOCUMENT = {
  $id: `https://${CONTRACT}`,
  type: 'object',
  required: ['id'],
  checks: [{ name: 'balanced', expr: 'debit === credit', message: 'debit must equal credit' }],
};
const PLAIN = "[gitsheet]\nroot = 'ledger'\npath = '${{ id }}'\n";
const DECLARING = `${PLAIN}implements = ['${CONTRACT}']\n`;
const GOOD = 'credit = 5\ndebit = 5\nid = "a"\n';
const BAD = 'credit = 4\ndebit = 5\nid = "b"\n';

async function seed(files: Record<string, string>): Promise<TestRepoHandle> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(fixture.path, path, '..'), { recursive: true });
    await writeFile(join(fixture.path, path), text);
  }
  await fixture.git('add', '.');
  await fixture.git('commit', '-m', 'seed');
  return fixture;
}

async function run(fixture: TestRepoHandle, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const chunks = { stdout: '', stderr: '' };
  const original = { stdout: process.stdout.write, stderr: process.stderr.write };
  const cwd = process.cwd();
  for (const name of ['stdout', 'stderr'] as const) {
    process[name].write = ((c: string | Uint8Array): boolean => {
      chunks[name] += typeof c === 'string' ? c : Buffer.from(c).toString('utf8');
      return true;
    }) as typeof process.stdout.write;
  }
  try {
    process.chdir(fixture.path);
    return { code: await main(['--git-dir', fixture.gitDir, ...args]), ...chunks };
  } finally {
    process.chdir(cwd);
    process.stdout.write = original.stdout;
    process.stderr.write = original.stderr;
  }
}

describe('checks in the CLI', () => {
  it('check <sheet> and check <sheet> <file> both run a contract’s checks', async () => {
    const fixture = await seed({
      '.gitsheets/ledger.toml': DECLARING,
      [`.gitsheets/contracts/${CONTRACT}.toml`]: stringifyRecord(DOCUMENT),
      'ledger/a.toml': GOOD,
      'ledger/b.toml': BAD,
    });
    const sheet = await run(fixture, 'check', 'ledger');
    expect(sheet.code).toBe(22);
    expect(sheet.stdout).toBe('b: <root>: debit must equal credit\n');
    expect(await run(fixture, 'check', 'ledger', 'ledger/a.toml')).toMatchObject({ code: 0, stdout: 'ok ledger/a.toml\n' });
    const file = await run(fixture, 'check', 'ledger', 'ledger/b.toml');
    expect(file.code).toBe(22);
    expect(file.stderr).toContain('debit must equal credit');
    const upsert = await run(fixture, 'upsert', 'ledger', '{"id":"c","debit":1,"credit":2}');
    expect(upsert.code).toBe(22);
    expect(upsert.stderr).toContain('debit must equal credit');
  });

  it('contracts adopt --sheet, verify, test and export carry checks', async () => {
    const fixture = await seed({
      '.gitsheets/ledger.toml': PLAIN,
      'ledger/a.toml': GOOD,
      'ledger/b.toml': BAD,
      'doc.json': JSON.stringify(DOCUMENT),
    });
    const tested = await run(fixture, 'contracts', 'test', 'ledger', '--against', 'doc.json');
    expect(tested.code).not.toBe(0);
    expect(tested.stdout).toBe('ok a\n');
    expect(tested.stderr).toContain('contracts test: b: <root>: debit must equal credit');

    const refused = await run(fixture, 'contracts', 'adopt', 'doc.json', '--sheet', 'ledger');
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain(`contracts adopt: ledger b: <root>: debit must equal credit [${CONTRACT}]`);

    await fixture.git('rm', '-q', 'ledger/b.toml');
    await fixture.git('commit', '-m', 'drop b');
    expect((await run(fixture, 'contracts', 'adopt', 'doc.json', '--sheet', 'ledger')).code).toBe(0);
    const exported = await run(fixture, 'contracts', 'export', CONTRACT);
    expect(JSON.parse(exported.stdout)).toEqual(DOCUMENT);

    // Declare it, then slip a bad record in with plain git.
    await fixture.git('checkout', 'HEAD', '--', '.');
    await writeFile(join(fixture.path, '.gitsheets/ledger.toml'), DECLARING);
    await fixture.git('commit', '-am', 'declare');
    expect(await run(fixture, 'contracts', 'verify')).toMatchObject({ code: 0, stdout: 'contracts verify: ok\n' });
    await writeFile(join(fixture.path, 'ledger/b.toml'), BAD);
    await fixture.git('add', '.');
    await fixture.git('commit', '-m', 'by hand');
    const verified = await run(fixture, 'contracts', 'verify');
    expect(verified.code).not.toBe(0);
    expect(verified.stderr).toContain(`contracts verify: ledger b: <root>: debit must equal credit [${CONTRACT}]`);
  });

  it('contracts adopt refuses a document whose check does not compile', async () => {
    const fixture = await seed({ 'doc.json': JSON.stringify({ ...DOCUMENT, checks: [{ name: 'broken', expr: '(' }] }) });
    const r = await run(fixture, 'contracts', 'adopt', 'doc.json');
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('check "broken" failed to compile');
  });
});

describe('generated ids in the CLI', () => {
  it('upsert prints the generated path of each record', async () => {
    const fixture = await seed({
      '.gitsheets/notes.toml': `[gitsheet]\nroot = 'notes'\npath = '\${{ id }}'\n[gitsheet.fields.id]\ngenerate = 'microid'\n`,
    });
    const r = await run(fixture, 'upsert', 'notes', '[{"title":"A"},{"title":"B"}]');
    expect(r.code).toBe(0);
    const paths = r.stdout.trim().split('\n').map((l) => l.split(' ')[1]!);
    expect(new Set(paths).size).toBe(2);
    for (const p of paths) expect(p).toMatch(/^[0-9a-hjkmnp-tv-z]{8}$/);
  });
});
