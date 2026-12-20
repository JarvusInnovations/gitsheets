// Geometry declared with the schema, and the one GeoJSON encoder.
// See specs/behaviors/geometry.md.
//
// The core compiles and enforces the `x-gitsheets-geometry` keyword (strict
// mode, the compile-time rules, the write-time assertion). This module is the
// host side: it reads the declaration out of documents the binding already
// holds (as the config parse carries a field's `reference` for introspection)
// and turns records into RFC 7946 GeoJSON. Output never fails on a record:
// geometry that is present but invalid is encoded as `null`.

import { ConfigError } from './errors.js';

/**
 * The schema keyword that declares a record's geometry. The one place its
 * name is spelled on the Node side (the core has its twin beside the strict
 * keyword table).
 */
export const GEOMETRY_KEYWORD = 'x-gitsheets-geometry';

/** Point form: two top-level number fields. */
export interface PointGeometryDeclaration {
  readonly latitude: string;
  readonly longitude: string;
}

/** Object form: one top-level field holding a GeoJSON geometry object. */
export interface ObjectGeometryDeclaration {
  readonly field: string;
}

/** The value of `x-gitsheets-geometry` (specs/behaviors/geometry.md "Declaration"). */
export type GeometryDeclaration = PointGeometryDeclaration | ObjectGeometryDeclaration;

/** `[longitude, latitude]` or `[longitude, latitude, altitude]`, WGS 84 degrees. */
export type GeoJSONPosition = [number, number] | [number, number, number];

export type GeoJSONGeometry =
  | { type: 'Point'; coordinates: GeoJSONPosition }
  | { type: 'MultiPoint'; coordinates: GeoJSONPosition[] }
  | { type: 'LineString'; coordinates: GeoJSONPosition[] }
  | { type: 'MultiLineString'; coordinates: GeoJSONPosition[][] }
  | { type: 'Polygon'; coordinates: GeoJSONPosition[][] }
  | { type: 'MultiPolygon'; coordinates: GeoJSONPosition[][][] };

export interface GeoJSONFeature {
  type: 'Feature';
  /** The record's path; omitted when the record carries none and no `id` was given. */
  id?: string;
  geometry: GeoJSONGeometry | null;
  properties: Record<string, unknown>;
}

export interface GeoJSONFeatureOptions {
  /** Project `properties` to these fields, in this order (absent fields are skipped). */
  readonly fields?: readonly string[];
  /** The feature's `id`. Default: the record's path annotation (`RECORD_PATH_KEY`). */
  readonly id?: string;
}

export interface EncodeGeoJSONOptions {
  /** Project each feature's `properties` to these fields, in this order. */
  readonly fields?: readonly string[];
  /** Stop after this many features. */
  readonly limit?: number;
  /** Called for each record whose geometry is present but invalid (encoded as `null`). */
  readonly onInvalidGeometry?: (record: Record<string, unknown>) => void;
}

// The record path annotation `Sheet` reads set (RECORD_PATH_KEY in sheet.ts);
// spelled through the global symbol registry so this module does not import
// sheet.ts, which imports it.
const RECORD_PATH = Symbol.for('gitsheets-path');

const POINT_KEYS = ['latitude', 'longitude'] as const;

/**
 * The geometry declaration at the root of one schema document, or `null` when
 * it declares none. Checks the declaration's shape (one form, known keys,
 * non-empty field names); the core checks the rest at compile. `source` names
 * the document in the error.
 */
export function readGeometryDeclaration(
  schema: unknown,
  source: string,
): GeometryDeclaration | null {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return null;
  if (!Object.prototype.hasOwnProperty.call(schema, GEOMETRY_KEYWORD)) return null;
  const raw = (schema as Record<string, unknown>)[GEOMETRY_KEYWORD];
  const fail = (why: string): never => {
    throw new ConfigError('config_invalid', `${source}: ${GEOMETRY_KEYWORD} ${why}`);
  };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail('must be a table: { latitude, longitude } or { field }');
  }
  const keys = Object.keys(raw);
  const value = raw as Record<string, unknown>;
  const named = (key: string): string => {
    const v = value[key];
    if (typeof v !== 'string' || v.length === 0) fail(`${key} must be a non-empty field name`);
    return v as string;
  };
  if (keys.length === 1 && keys[0] === 'field') {
    return { field: named('field') };
  }
  if (keys.length === 2 && POINT_KEYS.every((k) => keys.includes(k))) {
    const latitude = named('latitude');
    const longitude = named('longitude');
    if (latitude === longitude) fail('latitude and longitude must name different fields');
    return { latitude, longitude };
  }
  return fail(
    `must have exactly latitude and longitude, or exactly field (got ${keys.length === 0 ? 'no keys' : keys.join(', ')})`,
  );
}

/** One document of a sheet's effective schema, named for error messages. */
export interface GeometrySourceDocument {
  readonly source: string;
  readonly schema: unknown;
}

/**
 * The effective declaration across a sheet's documents (implemented contracts
 * and its `[gitsheet.schema]`): `null` when none declares one; the shared
 * declaration when all that declare one agree; `ConfigError` (`config_invalid`)
 * naming two that differ (specs/behaviors/geometry.md rule 4).
 */
export function effectiveGeometry(
  documents: readonly GeometrySourceDocument[],
): GeometryDeclaration | null {
  let found: { declaration: GeometryDeclaration; source: string } | null = null;
  for (const doc of documents) {
    const declaration = readGeometryDeclaration(doc.schema, doc.source);
    if (declaration === null) continue;
    if (found === null) {
      found = { declaration, source: doc.source };
    } else if (!sameDeclaration(found.declaration, declaration)) {
      throw new ConfigError(
        'config_invalid',
        `${GEOMETRY_KEYWORD} differs between ${found.source} (${describe(found.declaration)}) and ${doc.source} (${describe(declaration)}); a sheet's documents must declare the same geometry`,
      );
    }
  }
  return found?.declaration ?? null;
}

function sameDeclaration(a: GeometryDeclaration, b: GeometryDeclaration): boolean {
  if ('field' in a || 'field' in b) {
    return 'field' in a && 'field' in b && a.field === b.field;
  }
  return a.latitude === b.latitude && a.longitude === b.longitude;
}

function describe(d: GeometryDeclaration): string {
  return 'field' in d ? `field = '${d.field}'` : `latitude = '${d.latitude}', longitude = '${d.longitude}'`;
}

// --- Geometry of one record ---------------------------------------------------

function finite(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

function inRange(n: number | null, limit: number): n is number {
  return n !== null && n >= -limit && n <= limit;
}

function position(v: unknown): GeoJSONPosition | null {
  if (!Array.isArray(v) || (v.length !== 2 && v.length !== 3)) return null;
  const nums = v.map(finite);
  if (nums.some((n) => n === null)) return null;
  const [lng, lat, alt] = nums as number[];
  if (!inRange(lng!, 180) || !inRange(lat!, 90)) return null;
  return alt === undefined ? [lng!, lat!] : [lng!, lat!, alt];
}

function positions(v: unknown, min: number): GeoJSONPosition[] | null {
  if (!Array.isArray(v) || v.length < min) return null;
  const out: GeoJSONPosition[] = [];
  for (const p of v) {
    const pos = position(p);
    if (pos === null) return null;
    out.push(pos);
  }
  return out;
}

function ring(v: unknown): GeoJSONPosition[] | null {
  const ps = positions(v, 4);
  if (ps === null) return null;
  const first = ps[0]!;
  const last = ps[ps.length - 1]!;
  if (first.length !== last.length || first.some((n, i) => n !== last[i])) return null;
  return ps;
}

function each<T>(v: unknown, min: number, item: (x: unknown) => T | null): T[] | null {
  if (!Array.isArray(v) || v.length < min) return null;
  const out: T[] = [];
  for (const x of v) {
    const r = item(x);
    if (r === null) return null;
    out.push(r);
  }
  return out;
}

const polygon = (v: unknown): GeoJSONPosition[][] | null => each(v, 1, ring);
const lineString = (v: unknown): GeoJSONPosition[] | null => positions(v, 2);

/**
 * A stored GeoJSON geometry object, re-emitted as `{ type, coordinates }`, or
 * `null` when it is not a valid one under specs/behaviors/geometry.md
 * "Object form" (exactly `type` and `coordinates`; one of the six types;
 * positions in range; minimum lengths; closed rings).
 */
function geometryObject(v: unknown): GeoJSONGeometry | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v) || v instanceof Date) return null;
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 2 || !keys.includes('type') || !keys.includes('coordinates')) return null;
  const c = obj['coordinates'];
  switch (obj['type']) {
    case 'Point': {
      const coordinates = position(c);
      return coordinates && { type: 'Point', coordinates };
    }
    case 'MultiPoint': {
      const coordinates = positions(c, 1);
      return coordinates && { type: 'MultiPoint', coordinates };
    }
    case 'LineString': {
      const coordinates = lineString(c);
      return coordinates && { type: 'LineString', coordinates };
    }
    case 'MultiLineString': {
      const coordinates = each(c, 1, lineString);
      return coordinates && { type: 'MultiLineString', coordinates };
    }
    case 'Polygon': {
      const coordinates = polygon(c);
      return coordinates && { type: 'Polygon', coordinates };
    }
    case 'MultiPolygon': {
      const coordinates = each(c, 1, polygon);
      return coordinates && { type: 'MultiPolygon', coordinates };
    }
    default:
      return null;
  }
}

/**
 * A record's GeoJSON geometry under `declaration`, or `null` when it has none
 * or what it holds is not a valid geometry. Point form: both fields finite
 * numbers, latitude in [-90, 90], longitude in [-180, 180], emitted as
 * `[longitude, latitude]`.
 */
export function geometryOf(
  record: Record<string, unknown>,
  declaration: GeometryDeclaration,
): GeoJSONGeometry | null {
  if ('field' in declaration) return geometryObject(record[declaration.field]);
  const lat = finite(record[declaration.latitude]);
  const lng = finite(record[declaration.longitude]);
  if (!inRange(lat, 90) || !inRange(lng, 180)) return null;
  return { type: 'Point', coordinates: [lng, lat] };
}

/** Whether the record holds any of the declared geometry fields. */
function holdsGeometry(record: Record<string, unknown>, declaration: GeometryDeclaration): boolean {
  if ('field' in declaration) return record[declaration.field] !== undefined;
  return record[declaration.latitude] !== undefined || record[declaration.longitude] !== undefined;
}

// --- Features and the collection ----------------------------------------------

/**
 * One record as an RFC 7946 `Feature`: members in the order `type`, `id`,
 * `geometry`, `properties`. `properties` is the record's string-keyed fields
 * (the object form's geometry field left out), projected by `opts.fields`.
 */
export function toGeoJSONFeature(
  record: Record<string, unknown>,
  declaration: GeometryDeclaration,
  opts: GeoJSONFeatureOptions = {},
): GeoJSONFeature {
  const path = (record as Record<symbol, unknown>)[RECORD_PATH];
  const id = opts.id ?? (typeof path === 'string' ? path : undefined);
  const omit = 'field' in declaration ? declaration.field : undefined;
  const properties: Record<string, unknown> = {};
  const keys = opts.fields ?? Object.keys(record);
  for (const key of keys) {
    if (key === omit || !Object.prototype.hasOwnProperty.call(record, key)) continue;
    properties[key] = record[key];
  }
  const geometry = geometryOf(record, declaration);
  return id === undefined
    ? { type: 'Feature', geometry, properties }
    : { type: 'Feature', id, geometry, properties };
}

/**
 * The one GeoJSON encoder: an RFC 7946 `FeatureCollection` over `records`, as
 * text chunks (the header, one per feature, the footer). Joined, the chunks
 * are one JSON document with one feature per line; written as they come they
 * stream it. Never throws for a record's data.
 */
export async function* encodeGeoJSON(
  records: Iterable<Record<string, unknown>> | AsyncIterable<Record<string, unknown>>,
  declaration: GeometryDeclaration,
  opts: EncodeGeoJSONOptions = {},
): AsyncGenerator<string> {
  const featureOpts: GeoJSONFeatureOptions = opts.fields !== undefined ? { fields: opts.fields } : {};
  yield '{"type":"FeatureCollection","features":[';
  let count = 0;
  if (opts.limit === undefined || opts.limit > 0) {
    for await (const record of records) {
      const feature = toGeoJSONFeature(record, declaration, featureOpts);
      if (feature.geometry === null && holdsGeometry(record, declaration)) {
        opts.onInvalidGeometry?.(record);
      }
      yield `${count === 0 ? '\n' : ',\n'}${JSON.stringify(feature)}`;
      count++;
      if (opts.limit !== undefined && count >= opts.limit) break;
    }
  }
  yield count === 0 ? ']}' : '\n]}';
}
