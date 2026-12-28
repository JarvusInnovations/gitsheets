// query --geojson-out — specs/api/axi.md § query, specs/behaviors/geometry.md § GeoJSON.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runCli } from './run-cli.js';
import { testRepo, type TestRepoHandle } from './test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.cleanup();
  }
});

const config = (geometry: boolean): string =>
  `[gitsheet]\nroot = 'places'\npath = '\${{ slug }}'\n\n[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n\n[gitsheet.schema.properties.lat]\ntype = 'number'\n${geometry ? "x-gitsheets-role = 'latitude'\n" : ''}\n[gitsheet.schema.properties.lng]\ntype = 'number'\n${geometry ? "x-gitsheets-role = 'longitude'\n" : ''}`;

const RECORDS: Record<string, string> = {
  'places/alpha.toml': "lat = 39.95\nlng = -75.16\nname = 'Alpha'\nslug = 'alpha'\n",
  'places/bravo.toml': "name = 'Bravo'\nslug = 'bravo'\n",
  'places/charlie.toml': "lat = -91\nlng = 0\nname = 'Charlie'\nslug = 'charlie'\n",
};

async function seed(geometry = true): Promise<TestRepoHandle> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  for (const [path, text] of Object.entries({ '.gitsheets/places.toml': config(geometry), ...RECORDS })) {
    await mkdir(join(fixture.path, path, '..'), { recursive: true });
    await writeFile(join(fixture.path, path), text);
  }
  await fixture.git('add', '.');
  await fixture.git('commit', '-m', 'seed places');
  return fixture;
}

describe('query --geojson-out', () => {
  it('is GEOMETRY_UNDECLARED on a sheet that declares no geometry, and writes nothing', async () => {
    const fixture = await seed(false);
    const out = join(fixture.path, 'out', 'places.geojson');
    const { stdout, exitCode } = await runCli(['query', 'places', `--geojson-out=${out}`], fixture.path);
    expect(exitCode).not.toBe(0);
    expect(stdout).toContain('code: GEOMETRY_UNDECLARED');
    expect(stdout).toContain('x-ogc-role');
    await expect(readFile(out, 'utf-8')).rejects.toThrow();
  });

  it('writes every matched record as one FeatureCollection and reports the counts', async () => {
    const fixture = await seed();
    const out = join(fixture.path, 'out', 'places.geojson');
    const { stdout, exitCode } = await runCli(
      ['query', 'places', '--limit', '1', '--sort', 'slug', `--geojson-out=${out}`],
      fixture.path,
    );
    expect(exitCode).toBe(0);
    expect(stdout).toContain('count: 1 of 3 total');
    expect(stdout).toContain(`wrote: ${out}`);
    expect(stdout).toContain('rows: 3');
    expect(stdout).toContain('with_geometry: 1');
    expect(stdout).toContain('invalid_geometry: 1');
    expect(stdout).toContain('gitsheets-axi check places');

    const text = await readFile(out, 'utf-8');
    expect(text.endsWith(']}\n')).toBe(true);
    const doc = JSON.parse(text) as {
      type: string;
      features: Array<{ type: string; id: string; geometry: unknown; properties: Record<string, unknown> }>;
    };
    expect(doc.type).toBe('FeatureCollection');
    // --sort orders the export; --limit does not cap it.
    expect(doc.features.map((f) => f.id)).toEqual(['alpha', 'bravo', 'charlie']);
    expect(doc.features[0]).toEqual({
      type: 'Feature',
      id: 'alpha',
      geometry: { type: 'Point', coordinates: [-75.16, 39.95] },
      properties: { lat: 39.95, lng: -75.16, name: 'Alpha', slug: 'alpha' },
    });
    expect(doc.features[1]!.geometry).toBeNull();
    expect(doc.features[2]!.geometry).toBeNull();
  });

  // specs/api/conventions.md "JSON output" (#404).
  it('every export and diff --patches write an integer beyond 2^53 exactly', async () => {
    const big = '9007199254740993';
    const fixture = await seed();
    await writeFile(join(fixture.path, 'places/delta.toml'), `osmId = ${big}\nslug = "delta"\n\n[ids]\nn = ${big}\n`);
    await fixture.git('add', '.');
    await fixture.git('commit', '-m', 'big');
    for (const [flag, expected] of [
      ['json', `"osmId":${big}`],
      ['ndjson', `"osmId":${big}`],
      ['geojson', `"osmId":${big}`],
      ['csv', `{""n"":${big}}`],
    ] as const) {
      const out = join(fixture.path, 'out', `places.${flag}`);
      const { stdout, exitCode } = await runCli(['query', 'places', `--${flag}-out=${out}`], fixture.path);
      expect(exitCode, stdout).toBe(0);
      expect(await readFile(out, 'utf-8'), flag).toContain(expected);
    }
    const { stdout, exitCode } = await runCli(['diff', 'places', 'HEAD~1', '--patches'], fixture.path);
    expect(exitCode, stdout).toBe(0);
    expect(stdout).toContain(`:${big}`);
  });

  it('cannot be combined with another export flag', async () => {
    const fixture = await seed();
    const { stdout, exitCode } = await runCli(['query', 'places', '--json-out', '--geojson-out'], fixture.path);
    expect(exitCode).not.toBe(0);
    expect(stdout).toMatch(/one export flag/i);
  });
});
