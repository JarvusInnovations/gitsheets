// The geometry mark reader and the GeoJSON encoder (specs/behaviors/geometry.md).

import { describe, expect, it } from 'vitest';

import { ConfigError } from './errors.js';
import {
  encodeGeoJSON,
  geometryOf,
  noGeometryMessage,
  readGeometryDeclaration,
  toGeoJSONFeature,
  type GeometryDeclaration,
} from './geometry.js';

const PAIR: GeometryDeclaration = { form: 'pair', latitude: 'lat', longitude: 'lng' };
const ROUTE: GeometryDeclaration = { form: 'field', field: 'route' };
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
 * geometry that is null or a typed object with coordinates (or geometries),
 * and positions of 2–3 numbers.
 */
function assertFeatureCollection(doc: unknown): asserts doc is { type: string; features: unknown[] } {
  expect(doc).toMatchObject({ type: 'FeatureCollection' });
  const fc = doc as { type: string; features: unknown };
  expect(Object.keys(fc).sort()).toEqual(['features', 'type']);
  expect(Array.isArray(fc.features)).toBe(true);
  const depth: Record<string, number> = {
    Point: 0,
    MultiPoint: 1,
    LineString: 1,
    MultiLineString: 2,
    Polygon: 2,
    MultiPolygon: 3,
  };
  const walk = (c: unknown, d: number): void => {
    expect(Array.isArray(c)).toBe(true);
    if (d === 0) {
      expect([2, 3]).toContain((c as unknown[]).length);
      for (const n of c as unknown[]) expect(typeof n).toBe('number');
      return;
    }
    for (const x of c as unknown[]) walk(x, d - 1);
  };
  const geometry = (g: Record<string, unknown>): void => {
    if (g['type'] === 'GeometryCollection') {
      expect(Object.keys(g)).toEqual(['type', 'geometries']);
      for (const part of g['geometries'] as Array<Record<string, unknown>>) geometry(part);
      return;
    }
    expect(Object.keys(g)).toEqual(['type', 'coordinates']);
    const d = depth[g['type'] as string];
    expect(d).toBeDefined();
    walk(g['coordinates'], d!);
  };
  for (const f of fc.features as Array<Record<string, unknown>>) {
    expect(f['type']).toBe('Feature');
    expect(Object.keys(f).filter((k) => k !== 'id')).toEqual(['type', 'geometry', 'properties']);
    if ('id' in f) expect(typeof f['id']).toBe('string');
    expect(typeof f['properties']).toBe('object');
    if (f['geometry'] !== null) geometry(f['geometry'] as Record<string, unknown>);
  }
}

describe('readGeometryDeclaration', () => {
  const doc = (properties: Record<string, unknown>) => ({ type: 'object', properties });

  it('reads both forms, with the field form’s format, and null when nothing is marked', () => {
    expect(
      readGeometryDeclaration(
        doc({ lat: { type: 'number', 'x-gitsheets-role': 'latitude' }, lng: { 'x-gitsheets-role': 'longitude' } }),
        'x',
      ),
    ).toEqual({ form: 'pair', latitude: 'lat', longitude: 'lng' });
    expect(
      readGeometryDeclaration(
        doc({ footprint: { 'x-ogc-role': 'primary-geometry', format: 'geometry-multipolygon' } }),
        'x',
      ),
    ).toEqual({ form: 'field', field: 'footprint', format: 'geometry-multipolygon' });
    expect(readGeometryDeclaration(doc({ shape: { 'x-ogc-role': 'primary-geometry' } }), 'x')).toEqual({
      form: 'field',
      field: 'shape',
    });
    expect(readGeometryDeclaration(doc({ a: { type: 'string', 'x-ogc-role': 'id' } }), 'x')).toBeNull();
    expect(readGeometryDeclaration({ type: 'object' }, 'x')).toBeNull();
    expect(readGeometryDeclaration(null, 'x')).toBeNull();
  });

  it.each([
    ['two primary geometries', { a: { 'x-ogc-role': 'primary-geometry' }, b: { 'x-ogc-role': 'primary-geometry' } }],
    ['a latitude alone', { lat: { 'x-gitsheets-role': 'latitude' } }],
    [
      'two latitudes',
      {
        lat: { 'x-gitsheets-role': 'latitude' },
        lat2: { 'x-gitsheets-role': 'latitude' },
        lng: { 'x-gitsheets-role': 'longitude' },
      },
    ],
    [
      'both forms',
      {
        lat: { 'x-gitsheets-role': 'latitude' },
        lng: { 'x-gitsheets-role': 'longitude' },
        shape: { 'x-ogc-role': 'primary-geometry' },
      },
    ],
    ['an unknown gitsheets role', { lat: { 'x-gitsheets-role': 'lattitude' } }],
    ['a field role on a string', { shape: { type: 'string', 'x-ogc-role': 'primary-geometry' } }],
    [
      'a pair role on a string',
      { lat: { type: 'string', 'x-gitsheets-role': 'latitude' }, lng: { 'x-gitsheets-role': 'longitude' } },
    ],
  ])('refuses %s', (_label, properties) => {
    let caught: unknown;
    try {
      readGeometryDeclaration(doc(properties), 'places-v1');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).code).toBe('config_invalid');
    expect((caught as ConfigError).message).toContain('places-v1: geometry:');
  });

  it('names the marks in the no-geometry message', () => {
    expect(noGeometryMessage('places')).toContain("x-ogc-role = 'primary-geometry'");
    expect(noGeometryMessage('places')).toContain("x-gitsheets-role = 'latitude'");
  });
});

describe('geometryOf — pair form', () => {
  it('makes a Point with longitude first', () => {
    expect(geometryOf({ lat: 39.95, lng: -75.16 }, PAIR)).toEqual({ type: 'Point', coordinates: [-75.16, 39.95] });
  });

  it('accepts the range bounds and integers', () => {
    expect(geometryOf({ lat: 90, lng: -180 }, PAIR)).toEqual({ type: 'Point', coordinates: [-180, 90] });
    expect(geometryOf({ lat: 0, lng: 0 }, PAIR)).toEqual({ type: 'Point', coordinates: [0, 0] });
  });

  it.each([
    ['absent', {}],
    ['only latitude', { lat: 39.95 }],
    ['latitude out of range', { lat: 90.5, lng: 0 }],
    ['longitude out of range', { lat: 0, lng: -180.0001 }],
    ['non-finite', { lat: Number.NaN, lng: 0 }],
    ['a string', { lat: '39.95', lng: -75.16 }],
  ])('is null when %s', (_label, record) => {
    expect(geometryOf(record, PAIR)).toBeNull();
  });
});

describe('geometryOf — field form', () => {
  const ring = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 0],
  ];
  it.each([
    ['Point', [-75.16, 39.95]],
    ['Point', [-75.16, 39.95, 12]],
    ['MultiPoint', [[0, 0], [1, 1]]],
    ['LineString', [[0, 0], [1, 1]]],
    ['MultiLineString', [[[0, 0], [1, 1]], [[2, 2], [3, 3]]]],
    ['Polygon', [ring]],
    ['MultiPolygon', [[ring], [ring]]],
  ])('re-emits a plausible %s as { type, coordinates }', (type, coordinates) => {
    const out = geometryOf({ route: { coordinates, type } }, ROUTE);
    expect(out).toEqual({ type, coordinates });
    expect(Object.keys(out!)).toEqual(['type', 'coordinates']);
  });

  it('re-emits a GeometryCollection of plausible parts', () => {
    const value = {
      geometries: [{ coordinates: [0, 0], type: 'Point' }],
      type: 'GeometryCollection',
    };
    expect(geometryOf({ route: value }, ROUTE)).toEqual({
      type: 'GeometryCollection',
      geometries: [{ type: 'Point', coordinates: [0, 0] }],
    });
  });

  it('does not check ranges or ring closure: that is the schema the author wrote', () => {
    expect(geometryOf({ route: { type: 'Point', coordinates: [500, 500] } }, ROUTE)).not.toBeNull();
    expect(
      geometryOf({ route: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1]]] } }, ROUTE),
    ).not.toBeNull();
  });

  it.each([
    ['absent', undefined],
    ['not an object', 'LINESTRING(0 0, 1 1)'],
    ['an unknown type', { type: 'Circle', coordinates: [0, 0] }],
    ['no coordinates', { type: 'Point' }],
    ['coordinates too shallow', { type: 'LineString', coordinates: [0, 0] }],
    ['an empty line', { type: 'LineString', coordinates: [] }],
    ['a one-number position', { type: 'Point', coordinates: [0] }],
    ['a string in a position', { type: 'Point', coordinates: ['0', 0] }],
    ['a collection with a bad part', { type: 'GeometryCollection', geometries: [{ type: 'Point' }] }],
  ])('is null for %s', (_label, value) => {
    expect(geometryOf({ route: value }, ROUTE)).toBeNull();
  });
});

describe('toGeoJSONFeature', () => {
  it('orders members type, id, geometry, properties and takes id from the record path', () => {
    const feature = toGeoJSONFeature(withPath({ slug: 'a', lat: 1, lng: 2 }, 'a'), PAIR);
    expect(Object.keys(feature)).toEqual(['type', 'id', 'geometry', 'properties']);
    expect(feature).toEqual({
      type: 'Feature',
      id: 'a',
      geometry: { type: 'Point', coordinates: [2, 1] },
      properties: { slug: 'a', lat: 1, lng: 2 },
    });
  });

  it('omits id for a record with no path, and takes an explicit one', () => {
    expect('id' in toGeoJSONFeature({ lat: 1, lng: 2 }, PAIR)).toBe(false);
    expect(toGeoJSONFeature({ lat: 1, lng: 2 }, PAIR, { id: 'x' }).id).toBe('x');
  });

  it('drops the field form’s geometry field from properties, keeps the pair fields', () => {
    const route = { coordinates: [[0, 0], [1, 1]], type: 'LineString' };
    expect(toGeoJSONFeature({ name: 'r', route }, ROUTE).properties).toEqual({ name: 'r' });
    expect(toGeoJSONFeature({ name: 'p', lat: 1, lng: 2 }, PAIR).properties).toEqual({ name: 'p', lat: 1, lng: 2 });
  });

  it('projects properties by fields, in order, skipping absent ones', () => {
    const f = toGeoJSONFeature({ a: 1, b: 2, lat: 1, lng: 2 }, PAIR, { fields: ['b', 'missing', 'a'] });
    expect(Object.keys(f.properties)).toEqual(['b', 'a']);
  });

  it('never carries the path symbol into properties', () => {
    const f = toGeoJSONFeature(withPath({ lat: 1, lng: 2 }, 'p'), PAIR);
    expect(Object.getOwnPropertySymbols(f.properties)).toEqual([]);
  });
});

describe('encodeGeoJSON', () => {
  // specs/behaviors/geometry.md "GeoJSON": output never fails on stored data (#404).
  it('writes an integer beyond 2^53 exactly, in properties and coordinates', async () => {
    const big = 9_007_199_254_740_993n;
    const text = await collect(encodeGeoJSON([{ lat: 1, lng: 2, ids: [big, { n: -big }] }], PAIR));
    expect(text).toContain(`"properties":{"lat":1,"lng":2,"ids":[${big},{"n":-${big}}]}`);
    const field = await collect(encodeGeoJSON([{ route: { type: 'Point', coordinates: [big, 1] } }], ROUTE));
    expect(field).toContain(`"coordinates":[${big},1]`);
  });

  const records = (): Array<Record<string, unknown>> => [
    withPath({ slug: 'a', lat: 39.95, lng: -75.16 }, 'a'),
    withPath({ slug: 'b' }, 'b'),
    withPath({ slug: 'c', lat: 95, lng: 0 }, 'c'),
  ];

  it('writes one RFC 7946 FeatureCollection, a feature per line', async () => {
    const text = await collect(encodeGeoJSON(records(), PAIR));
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
    expect(await collect(encodeGeoJSON([], PAIR))).toBe('{"type":"FeatureCollection","features":[]}');
    expect(await collect(encodeGeoJSON(records(), PAIR, { limit: 0 }))).toBe(
      '{"type":"FeatureCollection","features":[]}',
    );
  });

  it('reports present-but-invalid geometry, not absent geometry', async () => {
    const invalid: unknown[] = [];
    await collect(encodeGeoJSON(records(), PAIR, { onInvalidGeometry: (r) => invalid.push(r['slug']) }));
    expect(invalid).toEqual(['c']);
  });

  it('stops after limit and projects fields', async () => {
    const doc = JSON.parse(await collect(encodeGeoJSON(records(), PAIR, { limit: 2, fields: ['slug'] }))) as {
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
    const it = encodeGeoJSON(source(), PAIR);
    expect((await it.next()).value).toBe('{"type":"FeatureCollection","features":[');
    expect((await it.next()).value).toContain('"coordinates":[2,1]');
    expect(released).toBe(false);
    release();
    const rest: string[] = [];
    for await (const c of it) rest.push(c);
    expect(rest).toHaveLength(2);
  });

  it('encodes every field-form type into a valid collection', async () => {
    const ring = [[0, 0], [1, 0], [1, 1], [0, 0]];
    const geoms = [
      { type: 'Point', coordinates: [0, 0] },
      { type: 'MultiPoint', coordinates: [[0, 0]] },
      { type: 'LineString', coordinates: [[0, 0], [1, 1]] },
      { type: 'MultiLineString', coordinates: [[[0, 0], [1, 1]]] },
      { type: 'Polygon', coordinates: [ring] },
      { type: 'MultiPolygon', coordinates: [[ring]] },
      { type: 'GeometryCollection', geometries: [{ type: 'Point', coordinates: [0, 0] }] },
    ];
    const doc = JSON.parse(
      await collect(encodeGeoJSON(geoms.map((g, i) => withPath({ n: i, route: g }, `r${i}`)), ROUTE)),
    ) as { features: Array<{ geometry: unknown; properties: unknown }> };
    assertFeatureCollection(doc);
    expect(doc.features.map((f) => f.geometry)).toEqual(geoms);
    expect(doc.features[0]!.properties).toEqual({ n: 0 });
  });
});
