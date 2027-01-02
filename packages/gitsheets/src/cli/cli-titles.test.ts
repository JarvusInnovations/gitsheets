// Titles on the command line: specs/behaviors/titles.md "Where titles show".

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import { testRepo, type TestRepoHandle } from '../test-helpers/test-repo.js';
import { main } from './index.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.cleanup();
});

const FILES: Record<string, string> = {
  '.gitsheets/staff.toml':
    "[gitsheet]\nroot = 'staff'\npath = '${{ slug }}'\ntitle = '${{ name }}'\n[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n[gitsheet.schema.properties]\nslug = { type = 'string' }\nname = { type = 'string' }\nphone = { type = 'string' }\n",
  'staff/ines.toml': 'name = "Hollowbrook, Ines"\nphone = 5\nslug = "ines"\n',
  'staff/temp.toml': 'phone = 6\nslug = "temp"\n',
};

async function seed(more: Record<string, string> = {}): Promise<string> {
  const h = await testRepo({ withInitialCommit: true });
  handles.push(h);
  for (const [path, text] of Object.entries({ ...FILES, ...more })) {
    await mkdir(join(h.path, path, '..'), { recursive: true });
    await writeFile(join(h.path, path), text);
  }
  await h.git('add', '.');
  await h.git('commit', '-m', 'seed');
  return h.gitDir;
}

async function run(gitDir: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const original = [process.stdout.write, process.stderr.write] as const;
  const text = ['', ''];
  const capture = (i: 0 | 1) => ((c: string | Uint8Array) => ((text[i] += String(c)), true)) as typeof process.stdout.write;
  process.stdout.write = capture(0);
  process.stderr.write = capture(1);
  try {
    const code = await main(['--git-dir', gitDir, ...args]);
    return { code, out: text[0]!, err: text[1]! };
  } finally {
    [process.stdout.write, process.stderr.write] = original;
  }
}

it('query and read print records unchanged without --title', async () => {
  const dir = await seed();
  expect((await run(dir, 'query', 'staff')).out).toBe(
    '{"name":"Hollowbrook, Ines","phone":5,"slug":"ines"}\n{"phone":6,"slug":"temp"}\n',
  );
  expect(JSON.parse((await run(dir, 'read', 'staff', 'ines')).out)).toEqual({ name: 'Hollowbrook, Ines', phone: 5, slug: 'ines' });
});

it('--title adds _title and changes nothing else', async () => {
  const dir = await seed();
  expect((await run(dir, 'query', 'staff', '--title')).out).toBe(
    '{"name":"Hollowbrook, Ines","phone":5,"slug":"ines","_title":"Hollowbrook, Ines"}\n{"phone":6,"slug":"temp","_title":"temp"}\n',
  );
  expect((await run(dir, 'query', 'staff', '--title', '--fields', 'slug', '--format=csv')).out).toBe(
    'slug,_title\nines,"Hollowbrook, Ines"\ntemp,temp\n',
  );
  expect(JSON.parse((await run(dir, 'read', 'staff', 'ines', '--title')).out)).toMatchObject({ slug: 'ines', _title: 'Hollowbrook, Ines' });
  const geojson = await run(dir, 'query', 'staff', '--title', '--format=geojson');
  expect(geojson).toMatchObject({ code: 2, out: '' });
});

it('a record with its own _title keeps it, and stderr says so', async () => {
  const dir = await seed({ 'staff/ines.toml': '_title = "Dr."\nname = "Ines"\nslug = "ines"\n' });
  const query = await run(dir, 'query', 'staff', '--title');
  expect(query.out).toBe('{"_title":"Dr.","name":"Ines","slug":"ines"}\n{"phone":6,"slug":"temp","_title":"temp"}\n');
  expect(query.err).toContain('1 record(s) have a field named _title');
  const read = await run(dir, 'read', 'staff', 'ines', '--title');
  expect(JSON.parse(read.out)['_title']).toBe('Dr.');
  expect(read.err).toContain('a field named _title');
});

it('GITSHEETS_TITLE does not turn titles on', async () => {
  const dir = await seed();
  process.env['GITSHEETS_TITLE'] = 'true';
  try {
    expect((await run(dir, 'query', 'staff')).out).not.toContain('_title');
  } finally {
    delete process.env['GITSHEETS_TITLE'];
  }
});

const LONG = 'x'.repeat(200);
const NOTES: Record<string, string> = {
  '.gitsheets/notes.toml':
    "[gitsheet]\nroot = 'notes'\npath = '${{ slug }}'\n[gitsheet.format]\ntype = 'markdown'\nbody = 'body'\n[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n[gitsheet.schema.properties]\nn = { type = 'string' }\n[gitsheet.fields.about]\nreference = { sheet = 'staff' }\n",
  'notes/a.md': '+++\nabout = "temp"\nn = 1\nslug = "a"\n+++\n\n# One: two\n',
  'notes/b.md': `+++\nn = 1\nslug = "b"\n+++\n\n# ${LONG}\n`,
};

it('check prints titles only with --title, on a Markdown sheet as on any other', async () => {
  const dir = await seed(NOTES);
  const plain = await run(dir, 'check', 'notes');
  expect(plain.code).toBe(22);
  expect(plain.out).toMatch(/^a: n: .*\nb: n: .*\n$/);
  const titled = await run(dir, 'check', 'notes', '--title');
  expect(titled.out.split('\n')[0]).toMatch(/^a \(One: two\): n: /);
  expect(titled.out.split('\n')[1]).toMatch(/^b \(x{119}…\): n: /);
  expect((await run(dir, 'check', 'staff')).out).toMatch(/^ines: phone: .*\ntemp: phone: .*\n$/);
});

it('an error report and a merge conflict print titles only with --title', async () => {
  const dir = await seed(NOTES);
  const config = NOTES['.gitsheets/notes.toml']!;
  const h = handles.at(-1)!;
  // A config change that leaves the reference dangling, caught at the merge.
  await h.git('checkout', '-q', '-b', 'side');
  await h.git('rm', '-q', 'staff/temp.toml');
  await h.git('commit', '-qm', 'rm');
  await h.git('checkout', '-q', 'main');
  expect(config).toContain('reference');
  await writeFile(join(h.path, 'staff/ines.toml'), 'name = "Hollowbrook, Ines"\nphone = 8\nslug = "ines"\n');
  await h.git('commit', '-qam', 'main');
  const plain = await run(dir, 'merge', 'side');
  expect(plain.err).toContain('notes/a: about: ');
  expect(plain.err).toContain('[notes/a]');
  expect(plain.err).not.toContain('One: two');
  expect((await run(dir, 'merge', 'side', '--title')).err).toContain('[notes/a (One: two)]');

  await h.git('checkout', '-q', '-b', 'other', 'main~1');
  await writeFile(join(h.path, 'staff/ines.toml'), 'name = "Hollowbrook, Ines"\nphone = 9\nslug = "ines"\n');
  await h.git('commit', '-qam', 'other');
  await h.git('checkout', '-q', 'main');
  expect((await run(dir, 'merge', 'other')).err).toContain('merge conflict: staff/ines.toml (field phone)');
  expect((await run(dir, 'merge', 'other', '--title')).err).toContain('merge conflict: staff/ines.toml (Hollowbrook, Ines) (field phone)');
});

it('contracts verify and test print titles only with --title', async () => {
  const dir = await seed({
    ...NOTES,
    '.gitsheets/notes.toml': "[gitsheet]\nroot = 'notes'\npath = '${{ slug }}'\nimplements = ['example.com/c/v1']\n[gitsheet.format]\ntype = 'markdown'\nbody = 'body'\n",
    '.gitsheets/contracts/example.com/c/v1.toml': '"$id" = "https://example.com/c/v1"\nrequired = ["gone", "slug"]\ntype = "object"\n',
  });
  for (const args of [['contracts', 'verify', 'notes'], ['contracts', 'test', 'notes', '--against', 'example.com/c/v1']]) {
    const plain = (await run(dir, ...args)).err;
    expect(plain, args.join(' ')).toMatch(/ a: [^\n]*gone/);
    expect(plain).not.toContain('One: two');
    expect((await run(dir, ...args, '--title')).err).toMatch(/ a \(One: two\): [^\n]*gone/);
  }
});
