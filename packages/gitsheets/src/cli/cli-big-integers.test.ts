// JSON output holds an integer beyond 2^53 exactly (#404) — specs/api/cli.md
// "Output", specs/behaviors/geometry.md "GeoJSON".

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { main } from './index.js';
import { testRepo, type TestRepoHandle } from '../test-helpers/test-repo.js';

const BIG = '9007199254740993';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (handles.length > 0) await handles.pop()!.cleanup();
});

const FILES: Record<string, string> = {
  '.gitsheets/places.toml': `[gitsheet]
root = 'places'
path = '\${{ slug }}'

[gitsheet.fields.near]
reference = { sheet = 'places' }

[gitsheet.schema]
type = 'object'
required = ['slug']

[gitsheet.schema.properties.lat]
type = 'number'
x-gitsheets-role = 'latitude'

[gitsheet.schema.properties.lng]
type = 'number'
x-gitsheets-role = 'longitude'
`,
  'places/a.toml': `lat = 1\nlng = 2\nosmId = ${BIG}\nslug = "a"\n\n[ids]\nn = -${BIG}\n`,
  'places/b.toml': 'near = "a"\nslug = "b"\n',
};

describe('an integer beyond 2^53 in JSON output', () => {
  it.each([
    ['query', ['query', 'places', '--filter', 'slug=a'], `"osmId":${BIG}`],
    ['query --format=geojson', ['query', 'places', '--format=geojson'], `"osmId":${BIG}`],
    ['query --format=csv, nested', ['query', 'places', '--filter', 'slug=a', '--format=csv'], `{""n"":-${BIG}}`],
    ['read', ['read', 'places', 'a'], `"osmId": ${BIG}`],
    ['follow', ['follow', 'places', 'b', 'near'], `"osmId":${BIG}`],
    ['aggregate', ['aggregate', 'places', '--agg', 'top=max:osmId'], `"top":${BIG}`],
  ])('%s', async (_name, args, expected) => {
    const fixture = await testRepo({ withInitialCommit: true });
    handles.push(fixture);
    for (const [path, text] of Object.entries(FILES)) {
      await mkdir(join(fixture.path, path, '..'), { recursive: true });
      await writeFile(join(fixture.path, path), text);
    }
    await fixture.git('add', '.');
    await fixture.git('commit', '-m', 'seed');

    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: string | Uint8Array): boolean => {
      out += c.toString();
      return true;
    }) as typeof process.stdout.write);
    const code = await main(['--git-dir', fixture.gitDir, ...args]);
    expect(code).toBe(0);
    expect(out).toContain(expected);
  });
});
