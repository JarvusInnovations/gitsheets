// Titles in the agent CLI: gitsheets' specs/behaviors/titles.md "Where titles show".

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runCli } from './run-cli.js';
import { testRepo, type TestRepoHandle } from './test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.cleanup();
});

const SHEET = (title: string): string =>
  `[gitsheet]\nroot = 'staff'\npath = '\${{ slug }}'\n${title}[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n[gitsheet.schema.properties]\nslug = { type = 'string' }\nlast = { type = 'string' }\nfirst = { type = 'string' }\n`;
const TITLE = "title = '${{ last }}, ${{ first }}'\n";

const NOTES = {
  '.gitsheets/notes.toml':
    "[gitsheet]\nroot = 'notes'\npath = '${{ slug }}'\nimplements = ['example.com/noted/v1']\n[gitsheet.format]\ntype = 'markdown'\nbody = 'body'\n",
  '.gitsheets/contracts/example.com/noted/v1.toml':
    '"$id" = "https://example.com/noted/v1"\nrequired = ["slug"]\ntype = "object"\n\n[properties.n]\ntype = "string"\n',
  'notes/a.md': '+++\nn = "1"\nslug = "a"\n+++\n\n# One: two\n',
};
const BAD_NOTE = '+++\nn = 1\nslug = "a"\n+++\n\n# One: two\n';

async function seed(title = TITLE, files: Record<string, string> = {}): Promise<TestRepoHandle> {
  const h = await testRepo({ withInitialCommit: true });
  handles.push(h);
  for (const [path, text] of Object.entries({
    '.gitsheets/staff.toml': SHEET(title),
    'staff/ines.toml': 'first = "Ines"\nlast = "Hollowbrook"\nslug = "ines"\n',
    'staff/temp.toml': 'slug = "temp"\n',
    ...files,
  })) {
    await mkdir(dirname(join(h.path, path)), { recursive: true });
    await writeFile(join(h.path, path), text);
  }
  await h.git('add', '.');
  await h.git('commit', '-m', 'seed');
  return h;
}

describe('with --title', () => {
  it('query adds a _title column after path; exports stay verbatim', async () => {
    const h = await seed();
    const file = join(h.path, 'out.json');
    const { stdout } = await runCli(['query', 'staff', '--title', `--json-out=${file}`], h.path);
    expect(stdout).toContain('records[2]{slug,first,last,path,_title}:');
    expect(stdout).toContain('ines,Ines,Hollowbrook,ines,"Hollowbrook, Ines"');
    expect(stdout).toContain('temp,"","",temp,temp');
    expect(await readFile(file, 'utf8')).not.toContain('_title');
  });

  it('read adds _title', async () => {
    const h = await seed();
    expect((await runCli(['read', 'staff', 'ines', '--title'], h.path)).stdout).toContain('_title: "Hollowbrook, Ines"');
    expect((await runCli(['read', 'staff', 'temp', '--title'], h.path)).stdout).toContain('_title: temp');
  });

  it("a record's own _title field stays, and a hint says so", async () => {
    const h = await seed(TITLE, { 'staff/own.toml': '_title = "Dr."\nfirst = "O"\nlast = "P"\nslug = "own"\n' });
    const read = (await runCli(['read', 'staff', 'own', '--title'], h.path)).stdout;
    expect(read).toContain('_title: Dr.');
    expect(read).toContain('a field named _title');
    for (const extra of [[], ['--fields', '_title']]) {
      const { stdout } = await runCli(['query', 'staff', '--title', ...extra], h.path);
      expect(stdout).toMatch(/own,.*Dr\./);
      expect(stdout.match(/\{slug[^}]*\}/)![0].match(/_title/g)).toHaveLength(1);
      expect(stdout).toContain('1 record(s) have a field named _title');
    }
  });

  it('diff titles each change, a deleted record by what it held', async () => {
    const h = await seed();
    await h.git('rm', '-q', 'staff/ines.toml');
    await h.git('commit', '-m', 'rm');
    const { stdout } = await runCli(['diff', 'staff', 'HEAD~1', '--title'], h.path);
    expect(stdout).toContain('{status,path,src_hash,dst_hash,title}:');
    expect(stdout).toMatch(/deleted,ines,.*"Hollowbrook, Ines"/);
  });

  it('diff titles the rows it shows and survives a record that does not parse', async () => {
    const h = await seed('', { ...NOTES, 'notes/broken.md': '+++\nnot toml\n+++\n\n# Lost\n' });
    for (const flags of [[], ['--title'], ['--title', '--limit', '1']]) {
      const { stdout, exitCode } = await runCli(['diff', 'notes', ...flags], h.path);
      expect(exitCode, stdout).toBe(0);
      if (flags.length === 1) {
        expect(stdout).toMatch(/added,a,.*,"One: two"/);
        expect(stdout).toMatch(/added,broken,.*,broken\n/);
      }
    }
  });

  it('the results of single writes name the record they wrote', async () => {
    const h = await seed();
    const data = '{"slug":"wren","first":"Wren","last":"Marsh"}';
    expect((await runCli(['upsert', 'staff', '--title', '--data', data], h.path)).stdout).toContain('title: "Marsh, Wren"');
    expect((await runCli(['patch', 'staff', '{"slug":"wren"}', '--title', '--patch', '{"last":"Pell"}'], h.path)).stdout).toContain('title: "Pell, Wren"');
    expect((await runCli(['delete', 'staff', 'wren', '--title'], h.path)).stdout).toContain('title: "Pell, Wren"');
  });

  it('check and contracts verify give the title after the key', async () => {
    const h = await seed('', { ...NOTES, 'notes/a.md': BAD_NOTE });
    expect((await runCli(['check', 'notes', '--title'], h.path)).stdout).toContain('a (One: two): n: ');
    expect((await runCli(['contracts', 'verify', 'notes', '--title'], h.path)).stdout).toContain('notes a (One: two) n: ');
  });
});

it('sheets view shows a title template and its fields', async () => {
  const h = await seed();
  expect((await runCli(['sheets', 'view', 'staff'], h.path)).stdout).toContain('title_fields: "last, first"');
});

// Neither a title template nor an opening heading changes what a command that
// was not asked for titles prints.
it('without --title no output holds a title', async () => {
  const h = await seed(TITLE, { ...NOTES, 'notes/a.md': BAD_NOTE, 'staff/ines.toml': 'first = "Ines"\nlast = "Hollowbrook"\nslug = "ines"\n' });
  const outputs: string[] = [];
  const run = async (...args: string[]): Promise<void> => {
    outputs.push((await runCli(args, h.path)).stdout);
  };
  for (const sheet of ['staff', 'notes']) {
    for (const args of [['query', sheet], ['diff', sheet], ['check', sheet], ['contracts', 'verify', sheet]]) await run(...args);
  }
  await run('read', 'staff', 'ines');
  await run('upsert', 'staff', '--data', '{"slug":"wren","first":"Wren","last":"Marsh"}');
  await run('patch', 'staff', '{"slug":"wren"}', '--patch', '{"last":"Pell"}');
  await run('delete', 'staff', 'wren');
  for (const out of outputs) expect(out).not.toMatch(/title|One: two|Hollowbrook, Ines|, Wren/);
  expect(outputs[6]).toContain('a: n: ');
  expect(outputs[7]).toContain('notes a n: ');
});
