// `git sheet query --format=geojson` — specs/api/cli.md § query,
// specs/behaviors/geometry.md § GeoJSON — and a contract carrying geometry
// marks through adopt → canonical TOML → implements → verify → check.

import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { main } from './index.js';
import { testRepo, type TestRepoHandle } from '../test-helpers/test-repo.js';
import { stringifyRecord } from '../toml.js';

const exec = promisify(execFile);

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.cleanup();
  }
});

const SCHEMA = (geometry: boolean): string =>
  `[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n\n[gitsheet.schema.properties.lat]\ntype = 'number'\n${geometry ? "x-gitsheets-role = 'latitude'\n" : ''}\n[gitsheet.schema.properties.lng]\ntype = 'number'\n${geometry ? "x-gitsheets-role = 'longitude'\n" : ''}`;

const PLACES = (geometry: boolean): string =>
  `[gitsheet]\nroot = 'places'\npath = '\${{ slug }}'\n\n${SCHEMA(geometry)}`;

const RECORDS: Record<string, string> = {
  'places/alpha.toml': "lat = 39.95\nlng = -75.16\nname = 'Alpha'\nslug = 'alpha'\n",
  'places/bravo.toml': "name = 'Bravo'\nslug = 'bravo'\n",
  // Written outside gitsheets: out of range on disk.
  'places/charlie.toml': "lat = 0\nlng = 200\nname = 'Charlie'\nslug = 'charlie'\n",
};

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

function captureStreams(): { restore: () => { stdout: string; stderr: string } } {
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const out: string[] = [];
  const err: string[] = [];
  const toText = (c: string | Uint8Array): string => (typeof c === 'string' ? c : Buffer.from(c).toString('utf8'));
  process.stdout.write = ((c: string | Uint8Array): boolean => {
    out.push(toText(c));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array): boolean => {
    err.push(toText(c));
    return true;
  }) as typeof process.stderr.write;
  return {
    restore: () => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
      return { stdout: out.join(''), stderr: err.join('') };
    },
  };
}

async function cli(fixture: TestRepoHandle, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const cap = captureStreams();
  let streams: { stdout: string; stderr: string } | undefined;
  let code: number;
  try {
    code = await main(['--git-dir', fixture.gitDir, ...args]);
  } finally {
    streams = cap.restore();
  }
  return { code, ...streams };
}

const geojson = (fixture: TestRepoHandle, ...args: string[]) =>
  cli(fixture, 'query', 'places', '--format', 'geojson', ...args);

interface FC {
  type: string;
  features: Array<{ type: string; id: string; geometry: unknown; properties: Record<string, unknown> }>;
}

describe('query --format=geojson', () => {
  it('refuses a sheet with no geometry declaration: exit 64, no output', async () => {
    const fixture = await seed({ '.gitsheets/places.toml': PLACES(false), ...RECORDS });
    const { code, stdout, stderr } = await geojson(fixture);
    expect(code).toBe(64);
    expect(stdout).toBe('');
    expect(stderr).toContain('ConfigError');
    expect(stderr).toContain('geometry_undeclared');
  });

  it('writes one FeatureCollection ending in a newline, null for absent and invalid geometry', async () => {
    const fixture = await seed({ '.gitsheets/places.toml': PLACES(true), ...RECORDS });
    const { code, stdout, stderr } = await geojson(fixture);
    expect(code).toBe(0);
    expect(stdout.startsWith('{"type":"FeatureCollection","features":[\n')).toBe(true);
    expect(stdout.endsWith(']}\n')).toBe(true);
    const doc = JSON.parse(stdout) as FC;
    const byId = Object.fromEntries(doc.features.map((f) => [f.id, f]));
    expect(byId['alpha']).toEqual({
      type: 'Feature',
      id: 'alpha',
      geometry: { type: 'Point', coordinates: [-75.16, 39.95] },
      properties: { lat: 39.95, lng: -75.16, name: 'Alpha', slug: 'alpha' },
    });
    expect(byId['bravo']!.geometry).toBeNull();
    expect(byId['charlie']!.geometry).toBeNull();
    expect(stderr).toBe(
      'gitsheets: 1 record(s) with invalid geometry written with null geometry; run `git sheet check places`\n',
    );
  });

  it('honors --filter, --fields and --limit', async () => {
    const fixture = await seed({ '.gitsheets/places.toml': PLACES(true), ...RECORDS });

    const one = await geojson(fixture, '--filter', 'slug=alpha', '--fields', 'name');
    expect(JSON.parse(one.stdout)).toEqual({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 'alpha',
          geometry: { type: 'Point', coordinates: [-75.16, 39.95] },
          properties: { name: 'Alpha' },
        },
      ],
    });
    expect(one.stderr).toBe('');

    const none = await geojson(fixture, '--filter', 'slug=nobody');
    expect(none.stdout).toBe('{"type":"FeatureCollection","features":[]}\n');

    const two = await geojson(fixture, '--limit', '2');
    expect((JSON.parse(two.stdout) as FC).features).toHaveLength(2);
  });

});

describe('a contract marking geometry: adopt → canonical TOML → implements → verify', () => {
  const NAME = 'test.local/places/v1';
  const DOC = {
    $id: `https://${NAME}`,
    type: 'object',
    properties: {
      lat: { type: 'number', minimum: -90, maximum: 90, 'x-gitsheets-role': 'latitude' },
      lng: { type: 'number', minimum: -180, maximum: 180, 'x-gitsheets-role': 'longitude' },
    },
  };

  it('vendors the declaration canonically, refuses data that breaks it, then verifies and serves GeoJSON', async () => {
    const fixture = await seed({ '.gitsheets/places.toml': PLACES(false), ...RECORDS });
    const docPath = join(fixture.path, 'places-v1.schema.json');
    await writeFile(docPath, JSON.stringify(DOC));

    // Adoption is gated on existing data: charlie's longitude breaks the contract's maximum.
    const refused = await cli(fixture, 'contracts', 'adopt', docPath, '--sheet', 'places');
    expect(refused.code).toBe(67);
    expect(refused.stderr).toContain('charlie');
    expect(refused.stderr).toContain('lng');

    // Fix the record, then adopt.
    await writeFile(join(fixture.path, 'places/charlie.toml'), "lat = 0\nlng = 20\nname = 'Charlie'\nslug = 'charlie'\n");
    await fixture.git('commit', '-qam', 'fix charlie');
    const adopted = await cli(fixture, 'contracts', 'adopt', docPath, '--sheet', 'places');
    expect(adopted.code).toBe(0);

    const { stdout: vendored } = await exec('git', ['cat-file', 'blob', `HEAD:.gitsheets/contracts/${NAME}.toml`], {
      cwd: fixture.path,
    });
    expect(vendored).toBe(stringifyRecord(DOC));
    expect(vendored).toContain('x-gitsheets-role = "latitude"');
    expect(vendored).toContain('x-gitsheets-role = "longitude"');

    // The author declares it (adopt never rewrites the sheet config).
    await fixture.git('reset', '-q', '--hard', 'HEAD');
    await writeFile(
      join(fixture.path, '.gitsheets/places.toml'),
      `[gitsheet]\nroot = 'places'\npath = '\${{ slug }}'\nimplements = ['${NAME}']\n\n${SCHEMA(false)}`,
    );
    await fixture.git('commit', '-qam', 'implement places/v1');

    const verified = await cli(fixture, 'contracts', 'verify', 'places');
    expect(verified.code).toBe(0);

    const out = await geojson(fixture);
    expect(out.code).toBe(0);
    const doc = JSON.parse(out.stdout) as FC;
    expect(doc.features.filter((f) => f.geometry !== null).map((f) => f.id).sort()).toEqual(['alpha', 'charlie']);

    // Writes now enforce the contract's declaration, attributed to it.
    const bad = await cli(fixture, 'upsert', 'places', '{"slug":"delta","lat":91,"lng":0}');
    expect(bad.code).toBe(22);
    expect(bad.stderr).toContain('lat');
    expect(bad.stderr).toContain(NAME);

    // check names a stored record the contract's maximum rejects.
    await writeFile(join(fixture.path, 'places/charlie.toml'), "lat = 0\nlng = 200\nname = 'Charlie'\nslug = 'charlie'\n");
    await fixture.git('commit', '-qam', 'charlie drifts');
    const checked = await cli(fixture, 'check', 'places');
    expect(checked.code).not.toBe(0);
    expect(`${checked.stdout}${checked.stderr}`).toContain('charlie');
  });
});
