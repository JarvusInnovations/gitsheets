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

async function seed(): Promise<string> {
  const h = await testRepo({ withInitialCommit: true });
  handles.push(h);
  for (const [path, text] of Object.entries(FILES)) {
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

it('check names each record by its key, then its title when it has one', async () => {
  const { code, out } = await run(await seed(), 'check', 'staff');
  expect(code).toBe(22);
  expect(out.split('\n').slice(0, 2)).toEqual([
    expect.stringMatching(/^ines \(Hollowbrook, Ines\): phone: /),
    expect.stringMatching(/^temp: phone: /),
  ]);
});
