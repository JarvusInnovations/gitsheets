// Record checks and generated ids in gitsheets-axi (specs/api/axi.md).

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { testRepo, type TestRepoHandle } from './test-repo.js';
import { runCli } from './run-cli.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.cleanup();
});

const LEDGER = `[gitsheet]
root = 'ledger'
path = '\${{ id }}'

[[gitsheet.checks]]
name = 'balanced'
expr = 'debit === credit'
message = 'debit must equal credit'
`;
const NOTES = `[gitsheet]
root = 'notes'
path = '\${{ id }}'

[gitsheet.fields.id]
generate = 'microid'

[gitsheet.schema]
type = 'object'
required = ['id', 'title']

[gitsheet.schema.properties.id]
type = 'string'
`;

async function seed(files: Record<string, string> = {}): Promise<TestRepoHandle> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  const all = { '.gitsheets/ledger.toml': LEDGER, '.gitsheets/notes.toml': NOTES, ...files };
  for (const [path, text] of Object.entries(all)) {
    await mkdir(join(fixture.path, path, '..'), { recursive: true });
    await writeFile(join(fixture.path, path), text);
  }
  await fixture.git('add', '.');
  await fixture.git('commit', '-m', 'seed');
  return fixture;
}

const ID = '[0-9a-hjkmnp-tv-z]{8}';

describe('checks', () => {
  it('a failing check is VALIDATION_FAILED on upsert, check <sheet> and check <file>', async () => {
    const fixture = await seed({ 'ledger/b.toml': 'credit = 1\ndebit = 2\nid = "b"\n' });
    for (const args of [
      ['upsert', 'ledger', '--data', '{"id":"c","debit":1,"credit":2}'],
      ['upsert', 'ledger', '--data', '[{"id":"c","debit":1,"credit":2},{"id":"d","debit":1,"credit":1}]'],
      ['check', 'ledger'],
      ['check', 'ledger', 'ledger/b.toml'],
    ]) {
      const { stdout, exitCode } = await runCli(args, fixture.path);
      expect(exitCode, args.join(' ')).toBe(1);
      expect(stdout).toContain('VALIDATION_FAILED');
      expect(stdout).toContain('debit must equal credit');
    }
  });
});

describe('generated ids', () => {
  it('a single upsert reports the id it was given', async () => {
    const fixture = await seed();
    const { stdout, exitCode } = await runCli(['upsert', 'notes', '--data', '{"title":"A"}'], fixture.path);
    expect(exitCode, stdout).toBe(0);
    const id = new RegExp(`^path: "?(${ID})"?$`, 'm').exec(stdout)?.[1];
    expect(id, stdout).toBeDefined();
    expect(stdout).toMatch(new RegExp(`generated:\\s+id: "?${id}"?`));
    const { stdout: subject } = await fixture.git('log', '-1', '--format=%s');
    expect(subject.trim()).toBe(`notes upsert ${id}`);
    // A record with its own id reports none.
    const own = await runCli(['upsert', 'notes', '--data', '{"id":"mine","title":"A"}'], fixture.path);
    expect(own.stdout).not.toContain('generated');
  });

  it('a batch reports a row per generated id and writes those paths', async () => {
    const fixture = await seed();
    const data = JSON.stringify([{ title: 'A' }, { id: 'mine', title: 'B' }, { title: 'C' }]);
    const dry = await runCli(['upsert', 'notes', '--data', data, '--dry-run'], fixture.path);
    expect(dry.stdout).toMatch(/willChange: 3/);
    expect(dry.stdout).not.toContain('generated');
    const { stdout, exitCode } = await runCli(['upsert', 'notes', '--data', data], fixture.path);
    expect(exitCode, stdout).toBe(0);
    expect(stdout).toContain('upserted: 3');
    expect(stdout).toContain('generated[2]{row,path,id}:');
    const ids = [...stdout.matchAll(new RegExp(`^\\s+[13],"?(${ID})"?,`, 'gm'))].map((m) => m[1]!);
    expect(ids).toHaveLength(2);
    const { stdout: files } = await fixture.git('ls-tree', '--name-only', 'HEAD', 'notes/');
    expect(files.trim().split('\n').sort()).toEqual([...ids, 'mine'].map((i) => `notes/${i}.toml`).sort());
  });

  it('an invalid create names the real problem, not the missing id', async () => {
    const fixture = await seed();
    const { stdout, exitCode } = await runCli(['upsert', 'notes', '--data', '{"note":"x"}'], fixture.path);
    expect(exitCode).toBe(1);
    expect(stdout).toContain('VALIDATION_FAILED');
    expect(stdout).toContain('title');
    expect(stdout).not.toMatch(/\\"id\\" is a required/);
  });
});
