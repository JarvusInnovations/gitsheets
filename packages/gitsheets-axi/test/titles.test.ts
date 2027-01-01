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

describe('a sheet with a title template', () => {
  it('query adds a _title column after path; exports stay verbatim', async () => {
    const h = await seed();
    const file = join(h.path, 'out.json');
    const { stdout } = await runCli(['query', 'staff', `--json-out=${file}`], h.path);
    expect(stdout).toContain('records[2]{slug,first,last,path,_title}:');
    expect(stdout).toContain('ines,Ines,Hollowbrook,ines,"Hollowbrook, Ines"');
    expect(stdout).toContain('temp,"","",temp,""');
    expect(await readFile(file, 'utf8')).not.toContain('_title');
  });

  it('read adds _title only when it says more than the key', async () => {
    const h = await seed();
    expect((await runCli(['read', 'staff', 'ines'], h.path)).stdout).toContain('_title: "Hollowbrook, Ines"');
    expect((await runCli(['read', 'staff', 'temp'], h.path)).stdout).not.toContain('_title');
  });

  it('diff titles each change, a deleted record by what it held', async () => {
    const h = await seed();
    await h.git('rm', '-q', 'staff/ines.toml');
    await h.git('commit', '-m', 'rm');
    const { stdout } = await runCli(['diff', 'staff', 'HEAD~1'], h.path);
    expect(stdout).toContain('{status,path,src_hash,dst_hash,title}:');
    expect(stdout).toMatch(/deleted,ines,.*"Hollowbrook, Ines"/);
  });

  it('the results of single writes name the record they wrote', async () => {
    const h = await seed();
    const data = '{"slug":"wren","first":"Wren","last":"Marsh"}';
    expect((await runCli(['upsert', 'staff', '--data', data], h.path)).stdout).toContain('title: "Marsh, Wren"');
    expect((await runCli(['patch', 'staff', '{"slug":"wren"}', '--patch', '{"last":"Pell"}'], h.path)).stdout).toContain('title: "Pell, Wren"');
    expect((await runCli(['delete', 'staff', 'wren'], h.path)).stdout).toContain('title: "Pell, Wren"');
  });

  it('check names a record by its key, then its title', async () => {
    const h = await seed(TITLE, { 'staff/ines.toml': 'extra = 1\nfirst = "Ines"\nlast = "Hollowbrook"\nslug = 5\n' });
    const { stdout } = await runCli(['check', 'staff'], h.path);
    expect(stdout).toContain('ines (Hollowbrook, Ines): slug: ');
  });

  it('sheets view shows the template and its fields', async () => {
    const h = await seed();
    expect((await runCli(['sheets', 'view', 'staff'], h.path)).stdout).toContain('title_fields: "last, first"');
  });
});

it('a sheet whose records have only their keys prints what it always did', async () => {
  const h = await seed('');
  for (const args of [['query', 'staff'], ['read', 'staff', 'ines'], ['diff', 'staff'], ['sheets', 'view', 'staff']]) {
    expect((await runCli(args, h.path)).stdout, args.join(' ')).not.toContain('title');
  }
});
