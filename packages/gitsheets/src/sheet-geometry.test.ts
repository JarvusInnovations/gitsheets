// sheet.geometry() and sheet.queryGeoJSON() through the Node surface —
// specs/api/sheet.md, specs/behaviors/geometry.md. The rules are covered in
// the core (rust/gitsheets-core/src/geometry_tests.rs); these pin what Node
// sees, on sheets and contracts carrying real marks.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfigError, ContractError, ValidationError } from './errors.js';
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

/** The places sheet: `roles` marks lat/lng with the pair roles; `tag` makes the config bytes distinct. */
function placesConfig(opts: { implementsContract?: boolean; roles?: boolean; tag?: string } = {}): string {
  const role = (r: string) => (opts.roles ? `x-gitsheets-role = '${r}'\n` : '');
  return `${opts.tag !== undefined ? `# ${opts.tag}\n` : ''}[gitsheet]
root = 'places'
path = '\${{ slug }}'
${opts.implementsContract ? `implements = ['${CONTRACT}']\n` : ''}
[gitsheet.schema]
type = 'object'
required = ['slug']

[gitsheet.schema.properties.lat]
type = 'number'
minimum = -90
maximum = 90
${role('latitude')}
[gitsheet.schema.properties.lng]
type = 'number'
minimum = -180
maximum = 180
${role('longitude')}`;
}

function contractToml(roles: Record<string, string> = {}): string {
  const prop = (name: string, extra: Record<string, unknown>) => ({
    type: 'number',
    ...extra,
    ...(roles[name] !== undefined ? { 'x-gitsheets-role': roles[name] } : {}),
  });
  return stringifyRecord({
    $id: `https://${CONTRACT}`,
    type: 'object',
    required: ['name'],
    properties: {
      name: { type: 'string' },
      lat: prop('lat', { minimum: -90, maximum: 90 }),
      lng: prop('lng', { minimum: -180, maximum: 180 }),
    },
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

const PAIR = { form: 'pair', latitude: 'lat', longitude: 'lng' };
const ROLES = { lat: 'latitude', lng: 'longitude' };

describe('sheet.geometry()', () => {
  it('reads the pair marks from the sheet schema', async () => {
    const fixture = await seed({ '.gitsheets/places.toml': placesConfig({ roles: true }) });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    expect(await (await repo.openSheet('places')).geometry()).toEqual(PAIR);
  });

  it('reads them from an implemented contract, and in a transaction', async () => {
    const fixture = await seed({
      '.gitsheets/places.toml': placesConfig({ implementsContract: true }),
      [`.gitsheets/contracts/${CONTRACT}.toml`]: contractToml(ROLES),
    });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    expect(await (await repo.openSheet('places')).geometry()).toEqual(PAIR);
    let inTx: unknown;
    await repo.transact({ message: 'peek', author: AUTHOR }, async (tx) => {
      inTx = await tx.sheet('places').geometry();
    });
    expect(inTx).toEqual(PAIR);
  });

  it('is null when neither the schema nor a contract marks one', async () => {
    const fixture = await seed({
      '.gitsheets/places.toml': placesConfig({ implementsContract: true, tag: 'no marks' }),
      [`.gitsheets/contracts/${CONTRACT}.toml`]: contractToml(),
    });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    expect(await (await repo.openSheet('places')).geometry()).toBeNull();
  });

  it('reads the field form, OGC’s own example with no type included', async () => {
    const config = `[gitsheet]\nroot = 'parcels'\npath = '\${{ slug }}'\n\n[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n\n[gitsheet.schema.properties.footprint]\nx-ogc-role = 'primary-geometry'\nformat = 'geometry-multipolygon'\n`;
    const fixture = await seed({ '.gitsheets/parcels.toml': config });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    expect(await (await repo.openSheet('parcels')).geometry()).toEqual({
      form: 'field',
      field: 'footprint',
      format: 'geometry-multipolygon',
    });
  });

  it('refuses an unusable mark and one that disagrees with a contract (config_invalid)', async () => {
    const half = await seed({
      '.gitsheets/places.toml': placesConfig({ roles: true }).replace("x-gitsheets-role = 'longitude'\n", ''),
    });
    await expect((await openRepo({ gitDir: half.gitDir })).openSheet('places')).rejects.toMatchObject({
      code: 'config_invalid',
    });

    const conflict = await seed({
      '.gitsheets/places.toml': placesConfig({ implementsContract: true, tag: 'conflict' })
        .replace("maximum = 90\n", "maximum = 90\nx-gitsheets-role = 'longitude'\n")
        .replace("maximum = 180\n", "maximum = 180\nx-gitsheets-role = 'latitude'\n"),
      [`.gitsheets/contracts/${CONTRACT}.toml`]: contractToml(ROLES),
    });
    const err = await (await openRepo({ gitDir: conflict.gitDir })).openSheet('places').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).message).toContain(CONTRACT);
    expect((err as ConfigError).message).toContain('[gitsheet.schema]');
  });

  it('refuses a contract whose mark gitsheets cannot use (contract_invalid)', async () => {
    // Distinct config bytes: the process-wide config cache is keyed by the
    // config blob, so a byte-identical config opened earlier against a valid
    // contract would skip the open-time check here.
    const fixture = await seed({
      '.gitsheets/places.toml': placesConfig({ implementsContract: true, tag: 'bad contract mark' }),
      [`.gitsheets/contracts/${CONTRACT}.toml`]: contractToml({ lat: 'latitude' }),
    });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const err = await repo.openSheet('places').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ContractError);
    expect((err as ContractError).code).toBe('contract_invalid');
  });
});

describe('validation stays ordinary schema', () => {
  it('ranges come from the contract’s minimum/maximum, attributed to it', async () => {
    const fixture = await seed({
      '.gitsheets/places.toml': placesConfig({ implementsContract: true, tag: 'ranges' }),
      [`.gitsheets/contracts/${CONTRACT}.toml`]: contractToml(ROLES),
    });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const err = await repo
      .transact({ message: 'bad place', author: AUTHOR }, async (tx) =>
        tx.sheet('places').upsert({ slug: 'x', name: 'X', lat: 39.9, lng: 200 }),
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    const issues = (err as ValidationError).issues;
    expect(issues.map((i) => [i.path, i.code, i.contract ?? null])).toEqual(
      expect.arrayContaining([[['lng'], 'maximum', CONTRACT]]),
    );
  });

  it('checkRecords reports a stored out-of-range record through maximum', async () => {
    const fixture = await seed({ '.gitsheets/places.toml': placesConfig({ roles: true }), ...RECORDS });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const issues = await (await repo.openSheet('places')).checkRecords();
    expect(issues).toEqual([expect.objectContaining({ record: 'charlie', path: ['lat'], code: 'maximum' })]);
  });

  it('x- annotations change no validateRecord result', async () => {
    const plain = { type: 'object', properties: { lat: { type: 'number', maximum: 90 } } };
    const annotated = {
      type: 'object',
      'x-note': { type: 'bogus' },
      properties: { lat: { type: 'number', maximum: 90, 'x-gitsheets-role': 'latitude', 'x-unit': 'degree' } },
    };
    for (const record of [{ lat: 1 }, { lat: 95 }, { lat: 'x' }]) {
      const codes = async (schema: Record<string, unknown>) =>
        validateRecord({ record, schema }).then(
          () => [],
          (e: unknown) => (e as ValidationError).issues.map((i) => i.code),
        );
      expect(await codes(annotated)).toEqual(await codes(plain));
    }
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
    expect((err as ConfigError).message).toContain('x-ogc-role');
    expect(query).not.toHaveBeenCalled();
  });

  it('encodes the records, one feature each, id the record path, null for absent and invalid geometry', async () => {
    const fixture = await seed({
      '.gitsheets/places.toml': placesConfig({ implementsContract: true, tag: 'encode' }),
      [`.gitsheets/contracts/${CONTRACT}.toml`]: contractToml(ROLES),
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
    const fixture = await seed({ '.gitsheets/places.toml': placesConfig({ roles: true }), ...RECORDS });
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

  it('encodes the field form, leaving the geometry field out of properties; the Point subschema validates', async () => {
    const config = `[gitsheet]
root = 'stops'
path = '\${{ slug }}'

[gitsheet.schema]
type = 'object'
required = ['slug']

[gitsheet.schema.properties.location]
type = 'object'
required = ['type', 'coordinates']
format = 'geometry-point'
x-ogc-role = 'primary-geometry'

[gitsheet.schema.properties.location.properties.type]
const = 'Point'

[gitsheet.schema.properties.location.properties.coordinates]
type = 'array'
minItems = 2
maxItems = 2
items = [ { type = 'number', minimum = -180, maximum = 180 }, { type = 'number', minimum = -90, maximum = 90 } ]
`;
    const fixture = await seed({ '.gitsheets/stops.toml': config });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const point = { type: 'Point', coordinates: [-75.16, 39.95] };
    await repo.transact({ message: 'stop', author: AUTHOR }, async (tx) =>
      tx.sheet('stops').upsert({ slug: 'market', location: point }),
    );
    const stops = await repo.openSheet('stops');
    expect(await stops.geometry()).toEqual({ form: 'field', field: 'location', format: 'geometry-point' });
    const doc = JSON.parse(await collect(stops.queryGeoJSON())) as { features: unknown[] };
    expect(doc.features).toEqual([{ type: 'Feature', id: 'market', geometry: point, properties: { slug: 'market' } }]);

    const err = await repo
      .transact({ message: 'bad stop', author: AUTHOR }, async (tx) =>
        tx.sheet('stops').upsert({ slug: 'bad', location: { type: 'Point', coordinates: [0, 91] } }),
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).issues[0]).toMatchObject({ path: ['location', 'coordinates', '1'], code: 'maximum' });
  });
});
