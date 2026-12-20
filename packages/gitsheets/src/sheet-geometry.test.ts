// sheet.geometry() and sheet.queryGeoJSON(), and geometry validation through
// the Node surface — specs/api/sheet.md, specs/behaviors/geometry.md. The rules
// and their cases are covered in the core
// (rust/gitsheets-core/src/geometry_tests.rs); these pin what Node sees.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfigError, ContractError, ValidationError } from './errors.js';
import { GEOMETRY_KEYWORD } from './geometry.js';
import { openRepo } from './repository.js';
import { testRepo, type TestRepoHandle } from './test-helpers/test-repo.js';
import { stringifyRecord } from './toml.js';
import { validateRecord } from './validation.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.cleanup();
  }
});

const CONTRACT = 'example.org/places/v1';
const AUTHOR = { name: 'Test', email: 'test@gitsheets.local' };

const POINT_PROPERTIES = `
[gitsheet.schema.properties.lat]
type = 'number'

[gitsheet.schema.properties.lng]
type = 'number'
`;

/** The sheet config: `geometry` goes at the schema root when given. */
function placesConfig(opts: { implementsContract?: boolean; geometry?: string } = {}): string {
  return `[gitsheet]
root = 'places'
path = '\${{ slug }}'
${opts.implementsContract ? `implements = ['${CONTRACT}']\n` : ''}
[gitsheet.schema]
type = 'object'
required = ['slug']
${opts.geometry !== undefined ? `x-gitsheets-geometry = ${opts.geometry}\n` : ''}${POINT_PROPERTIES}`;
}

function contractToml(geometry?: Record<string, string>): string {
  return stringifyRecord({
    $id: `https://${CONTRACT}`,
    type: 'object',
    required: ['name'],
    properties: { name: { type: 'string' }, lat: { type: 'number' }, lng: { type: 'number' } },
    ...(geometry !== undefined ? { [GEOMETRY_KEYWORD]: geometry } : {}),
  });
}

const RECORDS: Record<string, string> = {
  'places/alpha.toml': "lat = 39.95\nlng = -75.16\nname = 'Alpha'\nslug = 'alpha'\n",
  'places/bravo.toml': "name = 'Bravo'\nslug = 'bravo'\n",
  // Stored outside gitsheets, out of range on disk.
  'places/charlie.toml': "lat = 95\nlng = 0\nname = 'Charlie'\nslug = 'charlie'\n",
};

async function seed(files: Record<string, string>): Promise<TestRepoHandle> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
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

const POINT = { latitude: 'lat', longitude: 'lng' };
const POINT_TOML = "{ latitude = 'lat', longitude = 'lng' }";

describe('sheet.geometry()', () => {
  it('reads the declaration from the sheet schema', async () => {
    const fixture = await seed({ '.gitsheets/places.toml': placesConfig({ geometry: POINT_TOML }) });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    expect(await (await repo.openSheet('places')).geometry()).toEqual(POINT);
  });

  it('reads it from an implemented contract, and in a transaction', async () => {
    const fixture = await seed({
      '.gitsheets/places.toml': placesConfig({ implementsContract: true }),
      [`.gitsheets/contracts/${CONTRACT}.toml`]: contractToml(POINT),
    });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    expect(await (await repo.openSheet('places')).geometry()).toEqual(POINT);
    let inTx: unknown;
    await repo.transact({ message: 'peek', author: AUTHOR }, async (tx) => {
      inTx = await tx.sheet('places').geometry();
    });
    expect(inTx).toEqual(POINT);
  });

  it('is null when neither the schema nor a contract declares one', async () => {
    const fixture = await seed({
      '.gitsheets/places.toml': placesConfig({ implementsContract: true }),
      [`.gitsheets/contracts/${CONTRACT}.toml`]: contractToml(),
    });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    expect(await (await repo.openSheet('places')).geometry()).toBeNull();
  });

  it('refuses a malformed declaration and a conflicting one (config_invalid)', async () => {
    const bad = await seed({ '.gitsheets/places.toml': placesConfig({ geometry: "{ latitude = 'lat' }" }) });
    const badRepo = await openRepo({ gitDir: bad.gitDir });
    await expect(badRepo.openSheet('places')).rejects.toMatchObject({ code: 'config_invalid' });

    const conflict = await seed({
      '.gitsheets/places.toml': placesConfig({
        implementsContract: true,
        geometry: "{ latitude = 'lng', longitude = 'lat' }",
      }),
      [`.gitsheets/contracts/${CONTRACT}.toml`]: contractToml(POINT),
    });
    const conflictRepo = await openRepo({ gitDir: conflict.gitDir });
    const err = await conflictRepo.openSheet('places').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).message).toContain(CONTRACT);
    expect((err as ConfigError).message).toContain('[gitsheet.schema]');
  });

  it('refuses a contract whose declaration names fields it does not define (contract_invalid)', async () => {
    // Distinct config bytes: the process-wide config cache is keyed by the
    // config blob, so a byte-identical config opened earlier against a valid
    // contract would skip the open-time check here.
    const fixture = await seed({
      '.gitsheets/places.toml': `# contract with a bad declaration\n${placesConfig({ implementsContract: true })}`,
      [`.gitsheets/contracts/${CONTRACT}.toml`]: contractToml({ field: 'shape' }),
    });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const err = await repo.openSheet('places').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ContractError);
    expect((err as ContractError).code).toBe('contract_invalid');
  });
});

describe('geometry validation through Node', () => {
  it('rejects an out-of-range write with the specified issue, naming the contract', async () => {
    const fixture = await seed({
      '.gitsheets/places.toml': placesConfig({ implementsContract: true }),
      [`.gitsheets/contracts/${CONTRACT}.toml`]: contractToml(POINT),
    });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const err = await repo
      .transact({ message: 'bad place', author: AUTHOR }, async (tx) =>
        tx.sheet('places').upsert({ slug: 'x', name: 'X', lat: 39.9, lng: 200 }),
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).issues).toEqual([
      expect.objectContaining({
        path: ['lng'],
        message: 'longitude must be between -180 and 180',
        source: 'json-schema',
        schemaPath: '#/allOf/0/x-gitsheets-geometry',
        code: GEOMETRY_KEYWORD,
        contract: CONTRACT,
      }),
    ]);
  });

  it('accepts a placed record and an unplaced one', async () => {
    const fixture = await seed({ '.gitsheets/places.toml': placesConfig({ geometry: POINT_TOML }) });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    await repo.transact({ message: 'places', author: AUTHOR }, async (tx) => {
      await tx.sheet('places').upsert({ slug: 'a', lat: 1, lng: 2 });
      await tx.sheet('places').upsert({ slug: 'b' });
    });
    expect(await (await repo.openSheet('places')).count()).toBe(2);
  });

  it('checkRecords reports stored records the declaration rejects', async () => {
    const fixture = await seed({ '.gitsheets/places.toml': placesConfig({ geometry: POINT_TOML }), ...RECORDS });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const issues = await (await repo.openSheet('places')).checkRecords();
    expect(issues).toEqual([
      expect.objectContaining({
        record: 'charlie',
        path: ['lat'],
        code: GEOMETRY_KEYWORD,
        message: 'latitude must be between -90 and 90',
      }),
    ]);
  });

  it('validateRecord asserts a standalone schema carrying the keyword', async () => {
    const err = await validateRecord({
      record: { lat: 39.9 },
      schema: {
        type: 'object',
        [GEOMETRY_KEYWORD]: POINT,
        properties: { lat: { type: 'number' }, lng: { type: 'number' } },
      },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).issues).toEqual([
      expect.objectContaining({ path: ['lng'], code: GEOMETRY_KEYWORD }),
    ]);
  });
});

describe('sheet.queryGeoJSON()', () => {
  it('refuses a sheet with no geometry before reading any record', async () => {
    const fixture = await seed({ '.gitsheets/places.toml': placesConfig(), ...RECORDS });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const places = await repo.openSheet('places');
    const query = vi.spyOn(places, 'query');
    const err = await collect(places.queryGeoJSON()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).code).toBe('geometry_undeclared');
    expect((err as ConfigError).status).toBe(400);
    expect((err as ConfigError).message).toContain(GEOMETRY_KEYWORD);
    expect(query).not.toHaveBeenCalled();
  });

  it('encodes the records, one feature each, id the record path, null for absent and invalid geometry', async () => {
    const fixture = await seed({
      '.gitsheets/places.toml': placesConfig({ implementsContract: true }),
      [`.gitsheets/contracts/${CONTRACT}.toml`]: contractToml(POINT),
      ...RECORDS,
    });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const places = await repo.openSheet('places');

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
    const fixture = await seed({ '.gitsheets/places.toml': placesConfig({ geometry: POINT_TOML }), ...RECORDS });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const places = await repo.openSheet('places');

    const one = JSON.parse(await collect(places.queryGeoJSON({ slug: 'alpha' }, { fields: ['name'] }))) as {
      features: Array<Record<string, unknown>>;
    };
    expect(one.features).toEqual([
      {
        type: 'Feature',
        id: 'alpha',
        geometry: { type: 'Point', coordinates: [-75.16, 39.95] },
        properties: { name: 'Alpha' },
      },
    ]);

    const limited = JSON.parse(await collect(places.queryGeoJSON({}, { limit: 2 }))) as { features: unknown[] };
    expect(limited.features).toHaveLength(2);
  });

  it('encodes the object form, leaving the geometry field out of properties', async () => {
    const config = `[gitsheet]\nroot = 'routes'\npath = '\${{ slug }}'\n\n[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\nx-gitsheets-geometry = { field = 'route' }\n\n[gitsheet.schema.properties.route]\ntype = 'object'\n`;
    const fixture = await seed({ '.gitsheets/routes.toml': config });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const line = { type: 'LineString', coordinates: [[-75.16, 39.95], [-75.15, 39.96]] };
    await repo.transact({ message: 'route', author: AUTHOR }, async (tx) =>
      tx.sheet('routes').upsert({ slug: 'loop', route: line }),
    );
    const routes = await repo.openSheet('routes');
    expect(await routes.geometry()).toEqual({ field: 'route' });
    const doc = JSON.parse(await collect(routes.queryGeoJSON())) as { features: unknown[] };
    expect(doc.features).toEqual([{ type: 'Feature', id: 'loop', geometry: line, properties: { slug: 'loop' } }]);

    const err = await repo
      .transact({ message: 'bad route', author: AUTHOR }, async (tx) =>
        tx.sheet('routes').upsert({ slug: 'bad', route: { type: 'LineString', coordinates: [[0, 0]] } }),
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).issues[0]).toMatchObject({
      path: ['route'],
      message: 'route: LineString needs at least 2 positions',
      code: GEOMETRY_KEYWORD,
    });
  });
});
