// The geometry declaration reader and the GeoJSON encoder (specs/behaviors/geometry.md).

import { describe, expect, it } from 'vitest';

import { ConfigError } from './errors.js';
import {
  GEOMETRY_KEYWORD,
  effectiveGeometry,
  encodeGeoJSON,
  geometryOf,
  readGeometryDeclaration,
  toGeoJSONFeature,
  type GeometryDeclaration,
} from './geometry.js';

const POINT: GeometryDeclaration = { latitude: 'lat', longitude: 'lng' };
const ROUTE: GeometryDeclaration = { field: 'route' };
const PATH = Symbol.for('gitsheets-path');

function withPath<T extends Record<string, unknown>>(record: T, path: string): T {
  (record as Record<symbol, unknown>)[PATH] = path;
  return record;
}

async function collect(chunks: AsyncIterable<string>): Promise<string> {
  let out = '';
  for await (const c of chunks) out += c;
  return out;
}

/**
 * RFC 7946 structure, asserted by hand: a FeatureCollection whose features
 * each have exactly type/geometry/properties (+ optional string id), a
 * geometry that is null or a typed object with coordinates, and positions of
 * 2–3 numbers with longitude first and both in range.
 */
function assertFeatureCollection(doc: unknown): asserts doc is { type: string; features: unknown[] } {
  expect(doc).toMatchObject({ type: 'FeatureCollection' });
  const fc = doc as { type: string; features: unknown };
  expect(Object.keys(fc).sort()).toEqual(['features', 'type']);
  expect(Array.isArray(fc.features)).toBe(true);
  const isPosition = (p: unknown): void => {
    expect(Array.isArray(p)).toBe(true);
    const arr = p as unknown[];
    expect([2, 3]).toContain(arr.length);
    for (const n of arr) expect(typeof n).toBe('number');
    expect(Math.abs(arr[0] as number)).toBeLessThanOrEqual(180);
    expect(Math.abs(arr[1] as number)).toBeLessThanOrEqual(90);
  };
  const depth: Record<string, number> = {
    Point: 0,
    MultiPoint: 1,
    LineString: 1,
    MultiLineString: 2,
    Polygon: 2,
    MultiPolygon: 3,
  };
  const walk = (c: unknown, d: number): void => {
    if (d === 0) return isPosition(c);
    expect(Array.isArray(c)).toBe(true);
    for (const x of c as unknown[]) walk(x, d - 1);
  };
  for (const f of fc.features as Array<Record<string, unknown>>) {
    expect(f['type']).toBe('Feature');
    const keys = Object.keys(f);
    expect(keys.filter((k) => k !== 'id')).toEqual(['type', 'geometry', 'properties']);
    if ('id' in f) expect(typeof f['id']).toBe('string');
    expect(typeof f['properties']).toBe('object');
    const g = f['geometry'] as Record<string, unknown> | null;
    if (g !== null) {
      expect(Object.keys(g)).toEqual(['type', 'coordinates']);
      const d = depth[g['type'] as string];
      expect(d).toBeDefined();
      walk(g['coordinates'], d!);
    }
  }
}

describe('readGeometryDeclaration', () => {
  it('reads both forms and returns null when absent', () => {
    expect(readGeometryDeclaration({ [GEOMETRY_KEYWORD]: { latitude: 'a', longitude: 'b' } }, 'x')).toEqual({
      latitude: 'a',
      longitude: 'b',
    });
    expect(readGeometryDeclaration({ [GEOMETRY_KEYWORD]: { field: 'shape' } }, 'x')).toEqual({ field: 'shape' });
    expect(readGeometryDeclaration({ type: 'object' }, 'x')).toBeNull();
    expect(readGeometryDeclaration(null, 'x')).toBeNull();
  });

  it.each([
    ['not a table', 'lat'],
    ['an array', ['lat', 'lng']],
    ['empty', {}],
    ['only latitude', { latitude: 'lat' }],
    ['both forms', { latitude: 'lat', longitude: 'lng', field: 'shape' }],
    ['an unknown key', { field: 'shape', crs: 'EPSG:4326' }],
    ['an empty name', { field: '' }],
    ['a non-string name', { latitude: 1, longitude: 'lng' }],
    ['the same field twice', { latitude: 'c', longitude: 'c' }],
  ])('rejects a declaration that is %s', (_label, value) => {
    let caught: unknown;
    try {
      readGeometryDeclaration({ [GEOMETRY_KEYWORD]: value }, 'places.toml [gitsheet.schema]');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).code).toBe('config_invalid');
    expect((caught as ConfigError).message).toContain('places.toml [gitsheet.schema]');
    expect((caught as ConfigError).message).toContain(GEOMETRY_KEYWORD);
  });
});

describe('effectiveGeometry', () => {
  const decl = (v: unknown) => ({ [GEOMETRY_KEYWORD]: v });

  it('is null when no document declares geometry', () => {
    expect(effectiveGeometry([{ source: 'a', schema: { type: 'object' } }, { source: 'b', schema: null }])).toBeNull();
  });

  it('takes the declaration from whichever document carries it', () => {
    expect(
      effectiveGeometry([
        { source: 'contract x/v1', schema: decl({ latitude: 'lat', longitude: 'lng' }) },
        { source: 'local', schema: { type: 'object' } },
      ]),
    ).toEqual({ latitude: 'lat', longitude: 'lng' });
  });

  it('treats equal declarations as one', () => {
    expect(
      effectiveGeometry([
        { source: 'contract x/v1', schema: decl({ longitude: 'lng', latitude: 'lat' }) },
        { source: 'local', schema: decl({ latitude: 'lat', longitude: 'lng' }) },
      ]),
    ).toEqual({ latitude: 'lat', longitude: 'lng' });
  });

  it.each([
    ['different fields', { latitude: 'lat', longitude: 'lon' }],
    ['a different form', { field: 'lat' }],
  ])('rejects %s, naming both documents', (_label, other) => {
    let caught: unknown;
    try {
      effectiveGeometry([
        { source: 'contract x/v1', schema: decl({ latitude: 'lat', longitude: 'lng' }) },
        { source: 'local', schema: decl(other) },
      ]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).code).toBe('config_invalid');
    expect((caught as ConfigError).message).toContain('contract x/v1');
    expect((caught as ConfigError).message).toContain('local');
  });
});

describe('geometryOf — point form', () => {
  it('makes a Point with longitude first', () => {
    expect(geometryOf({ lat: 39.95, lng: -75.16 }, POINT)).toEqual({ type: 'Point', coordinates: [-75.16, 39.95] });
  });

  it('accepts the range bounds and integers', () => {
    expect(geometryOf({ lat: 90, lng: -180 }, POINT)).toEqual({ type: 'Point', coordinates: [-180, 90] });
    expect(geometryOf({ lat: -90, lng: 180 }, POINT)).toEqual({ type: 'Point', coordinates: [180, -90] });
    expect(geometryOf({ lat: 0, lng: 0 }, POINT)).toEqual({ type: 'Point', coordinates: [0, 0] });
  });

  it.each([
    ['absent', {}],
    ['only latitude', { lat: 39.95 }],
    ['only longitude', { lng: -75.16 }],
    ['latitude out of range', { lat: 90.5, lng: 0 }],
    ['longitude out of range', { lat: 0, lng: -180.0001 }],
    ['non-finite', { lat: Number.NaN, lng: 0 }],
    ['infinite', { lat: 0, lng: Number.POSITIVE_INFINITY }],
    ['a string', { lat: '39.95', lng: -75.16 }],
  ])('is null when %s', (_label, record) => {
    expect(geometryOf(record, POINT)).toBeNull();
  });
});

describe('geometryOf — object form', () => {
  const ring = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 0],
  ];
  it.each([
    ['Point', [-75.16, 39.95]],
    ['Point with altitude', [-75.16, 39.95, 12]],
    ['MultiPoint', [[0, 0], [1, 1]]],
    ['LineString', [[0, 0], [1, 1]]],
    ['MultiLineString', [[[0, 0], [1, 1]], [[2, 2], [3, 3]]]],
    ['Polygon', [ring]],
    ['MultiPolygon', [[ring], [ring]]],
  ])('re-emits a valid %s as { type, coordinates }', (label, coordinates) => {
    const type = label.split(' ')[0]!;
    // Stored key order is canonical (coordinates before type); output is RFC order.
    const out = geometryOf({ route: { coordinates, type } }, ROUTE);
    expect(out).toEqual({ type, coordinates });
    expect(Object.keys(out!)).toEqual(['type', 'coordinates']);
  });

  it.each([
    ['absent', undefined],
    ['not a table', 'LINESTRING(0 0, 1 1)'],
    ['GeometryCollection', { type: 'GeometryCollection', geometries: [] }],
    ['an unknown type', { type: 'Circle', coordinates: [0, 0] }],
    ['an extra member', { type: 'Point', coordinates: [0, 0], bbox: [0, 0, 0, 0] }],
    ['a short LineString', { type: 'LineString', coordinates: [[0, 0]] }],
    ['an empty MultiPoint', { type: 'MultiPoint', coordinates: [] }],
    ['an unclosed ring', { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1]]] }],
    ['a short ring', { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [0, 0]]] }],
    ['a position out of range', { type: 'LineString', coordinates: [[0, 0], [0, 91]] }],
    ['a one-number position', { type: 'Point', coordinates: [0] }],
    ['a four-number position', { type: 'Point', coordinates: [0, 0, 0, 0] }],
  ])('is null for %s', (_label, value) => {
    expect(geometryOf({ route: value }, ROUTE)).toBeNull();
  });
});

describe('toGeoJSONFeature', () => {
  it('orders members type, id, geometry, properties and takes id from the record path', () => {
    const feature = toGeoJSONFeature(withPath({ slug: 'a', lat: 1, lng: 2 }, 'a'), POINT);
    expect(Object.keys(feature)).toEqual(['type', 'id', 'geometry', 'properties']);
    expect(feature).toEqual({
      type: 'Feature',
      id: 'a',
      geometry: { type: 'Point', coordinates: [2, 1] },
      properties: { slug: 'a', lat: 1, lng: 2 },
    });
  });

  it('omits id for a record with no path, and takes an explicit one', () => {
    expect('id' in toGeoJSONFeature({ lat: 1, lng: 2 }, POINT)).toBe(false);
    expect(toGeoJSONFeature({ lat: 1, lng: 2 }, POINT, { id: 'x' }).id).toBe('x');
  });

  it('drops the object-form field from properties, keeps point fields', () => {
    const route = { coordinates: [[0, 0], [1, 1]], type: 'LineString' };
    expect(toGeoJSONFeature({ name: 'r', route }, ROUTE).properties).toEqual({ name: 'r' });
    expect(toGeoJSONFeature({ name: 'p', lat: 1, lng: 2 }, POINT).properties).toEqual({ name: 'p', lat: 1, lng: 2 });
  });

  it('projects properties by fields, in order, skipping absent ones', () => {
    const f = toGeoJSONFeature({ a: 1, b: 2, lat: 1, lng: 2 }, POINT, { fields: ['b', 'missing', 'a'] });
    expect(Object.keys(f.properties)).toEqual(['b', 'a']);
    expect(f.geometry).toEqual({ type: 'Point', coordinates: [2, 1] });
  });

  it('never carries the path symbol into properties', () => {
    const f = toGeoJSONFeature(withPath({ lat: 1, lng: 2 }, 'p'), POINT);
    expect(Object.getOwnPropertySymbols(f.properties)).toEqual([]);
  });
});

describe('encodeGeoJSON', () => {
  const records = (): Array<Record<string, unknown>> => [
    withPath({ slug: 'a', lat: 39.95, lng: -75.16 }, 'a'),
    withPath({ slug: 'b' }, 'b'),
    withPath({ slug: 'c', lat: 95, lng: 0 }, 'c'),
  ];

  it('writes one RFC 7946 FeatureCollection, a feature per line', async () => {
    const text = await collect(encodeGeoJSON(records(), POINT));
    expect(text.split('\n')).toHaveLength(5);
    const doc = JSON.parse(text) as { features: Array<Record<string, unknown>> };
    assertFeatureCollection(doc);
    expect(doc.features.map((f) => f['id'])).toEqual(['a', 'b', 'c']);
    expect(doc.features.map((f) => f['geometry'])).toEqual([
      { type: 'Point', coordinates: [-75.16, 39.95] },
      null,
      null,
    ]);
  });

  it('writes an empty collection exactly', async () => {
    expect(await collect(encodeGeoJSON([], POINT))).toBe('{"type":"FeatureCollection","features":[]}');
    expect(await collect(encodeGeoJSON(records(), POINT, { limit: 0 }))).toBe(
      '{"type":"FeatureCollection","features":[]}',
    );
  });

  it('reports present-but-invalid geometry, not absent geometry', async () => {
    const invalid: unknown[] = [];
    await collect(encodeGeoJSON(records(), POINT, { onInvalidGeometry: (r) => invalid.push(r['slug']) }));
    expect(invalid).toEqual(['c']);
  });

  it('stops after limit and projects fields', async () => {
    const doc = JSON.parse(await collect(encodeGeoJSON(records(), POINT, { limit: 2, fields: ['slug'] }))) as {
      features: Array<{ properties: unknown }>;
    };
    expect(doc.features.map((f) => f.properties)).toEqual([{ slug: 'a' }, { slug: 'b' }]);
  });

  it('streams: yields the header and each feature before the input ends', async () => {
    let released = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function* source(): AsyncGenerator<Record<string, unknown>> {
      yield { lat: 1, lng: 2 };
      await gate;
      released = true;
      yield { lat: 3, lng: 4 };
    }
    const it = encodeGeoJSON(source(), POINT);
    expect((await it.next()).value).toBe('{"type":"FeatureCollection","features":[');
    expect((await it.next()).value).toContain('"coordinates":[2,1]');
    expect(released).toBe(false);
    release();
    const rest: string[] = [];
    for await (const c of it) rest.push(c);
    expect(rest).toHaveLength(2);
  });

  it('encodes every object-form type into a valid collection', async () => {
    const ring = [[0, 0], [1, 0], [1, 1], [0, 0]];
    const geoms = [
      { type: 'Point', coordinates: [0, 0] },
      { type: 'MultiPoint', coordinates: [[0, 0]] },
      { type: 'LineString', coordinates: [[0, 0], [1, 1]] },
      { type: 'MultiLineString', coordinates: [[[0, 0], [1, 1]]] },
      { type: 'Polygon', coordinates: [ring] },
      { type: 'MultiPolygon', coordinates: [[ring]] },
    ];
    const doc = JSON.parse(
      await collect(encodeGeoJSON(geoms.map((g, i) => withPath({ n: i, route: g }, `r${i}`)), ROUTE)),
    ) as { features: Array<{ geometry: unknown; properties: unknown }> };
    assertFeatureCollection(doc);
    expect(doc.features.map((f) => f.geometry)).toEqual(geoms);
    expect(doc.features[0]!.properties).toEqual({ n: 0 });
  });
});
