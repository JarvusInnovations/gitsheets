// sheet.geometry() and sheet.queryGeoJSON() — specs/api/sheet.md,
// specs/behaviors/geometry.md.
//
// The core compiles and enforces `x-gitsheets-geometry`; until a core that
// knows the keyword is the one these tests run against, a sheet carrying it
// cannot open. So these tests pin the Node side on sheets without the
// keyword: geometry() reads null through the config and through contracts,
// queryGeoJSON refuses an undeclared sheet before reading, and — with
// geometry() stubbed to a declaration — queryGeoJSON encodes real records
// read through the core.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfigError } from './errors.js';
import { GEOMETRY_KEYWORD } from './geometry.js';
import { openRepo } from './repository.js';
import type { Sheet } from './sheet.js';
import { testRepo, type TestRepoHandle } from './test-helpers/test-repo.js';
import { stringifyRecord } from './toml.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.cleanup();
  }
});

const CONTRACT = 'example.org/places/v1';

const PLACES_CONFIG = `[gitsheet]
root = 'places'
path = '\${{ slug }}'
implements = ['${CONTRACT}']

[gitsheet.schema]
type = 'object'
required = ['slug']

[gitsheet.schema.properties.lat]
type = 'number'

[gitsheet.schema.properties.lng]
type = 'number'
`;

const RECORDS: Record<string, string> = {
  'places/alpha.toml': "lat = 39.95\nlng = -75.16\nname = 'Alpha'\nslug = 'alpha'\n",
  'places/bravo.toml': "name = 'Bravo'\nslug = 'bravo'\n",
  'places/charlie.toml': "lat = 95\nlng = 0\nname = 'Charlie'\nslug = 'charlie'\n",
};

async function seed(): Promise<TestRepoHandle> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  const files: Record<string, string> = {
    '.gitsheets/places.toml': PLACES_CONFIG,
    [`.gitsheets/contracts/${CONTRACT}.toml`]: stringifyRecord({
      $id: `https://${CONTRACT}`,
      type: 'object',
      required: ['name'],
      properties: { name: { type: 'string' } },
    }),
    ...RECORDS,
  };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(fixture.path, path, '..'), { recursive: true });
    await writeFile(join(fixture.path, path), text);
  }
  await fixture.git('add', '.');
  await fixture.git('commit', '-m', 'seed places');
  return fixture;
}

async function collect(chunks: AsyncIterable<string>): Promise<string> {
  let out = '';
  for await (const c of chunks) out += c;
  return out;
}

function stubPoint(sheet: Sheet): void {
  vi.spyOn(sheet, 'geometry').mockResolvedValue({ latitude: 'lat', longitude: 'lng' });
}

describe('sheet.geometry()', () => {
  it('is null for a sheet whose schema and contracts declare none', async () => {
    const fixture = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const places = await repo.openSheet('places');
    expect(await places.geometry()).toBeNull();
  });

  it('is null on a transaction-bound sheet too (contracts read from the transaction tree)', async () => {
    const fixture = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    let seen: unknown = 'unset';
    await repo.transact({ message: 'peek' }, async (tx) => {
      seen = await tx.sheet('places').geometry();
    });
    expect(seen).toBeNull();
  });
});

describe('sheet.queryGeoJSON()', () => {
  it('refuses a sheet with no geometry before reading any record', async () => {
    const fixture = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const places = await repo.openSheet('places');
    const query = vi.spyOn(places, 'query');
    let caught: unknown;
    try {
      await collect(places.queryGeoJSON());
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).code).toBe('geometry_undeclared');
    expect((caught as ConfigError).status).toBe(400);
    expect((caught as ConfigError).message).toContain(GEOMETRY_KEYWORD);
    expect(query).not.toHaveBeenCalled();
  });

  it('encodes the records the query yields, one feature each, id the record path', async () => {
    const fixture = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const places = await repo.openSheet('places');
    stubPoint(places);

    const invalid: string[] = [];
    const doc = JSON.parse(
      await collect(places.queryGeoJSON({}, { onInvalidGeometry: (r) => invalid.push(String(r['slug'])) })),
    ) as { type: string; features: Array<Record<string, unknown>> };

    expect(doc.type).toBe('FeatureCollection');
    const byId = Object.fromEntries(doc.features.map((f) => [f['id'], f]));
    expect(Object.keys(byId).sort()).toEqual(['alpha', 'bravo', 'charlie']);
    expect(byId['alpha']).toEqual({
      type: 'Feature',
      id: 'alpha',
      geometry: { type: 'Point', coordinates: [-75.16, 39.95] },
      properties: { lat: 39.95, lng: -75.16, name: 'Alpha', slug: 'alpha' },
    });
    expect(byId['bravo']!['geometry']).toBeNull();
    expect(byId['charlie']!['geometry']).toBeNull();
    expect(invalid).toEqual(['charlie']);
  });

  it('honors the filter, limit and fields', async () => {
    const fixture = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const places = await repo.openSheet('places');
    stubPoint(places);

    const one = JSON.parse(await collect(places.queryGeoJSON({ slug: 'alpha' }, { fields: ['name'] }))) as {
      features: Array<Record<string, unknown>>;
    };
    expect(one.features).toEqual([
      { type: 'Feature', id: 'alpha', geometry: { type: 'Point', coordinates: [-75.16, 39.95] }, properties: { name: 'Alpha' } },
    ]);

    const limited = JSON.parse(await collect(places.queryGeoJSON({}, { limit: 2 }))) as { features: unknown[] };
    expect(limited.features).toHaveLength(2);
  });
});
