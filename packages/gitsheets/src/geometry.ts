// Where a record's geometry is, and the one GeoJSON encoder.
// See specs/behaviors/geometry.md.
//
// A schema marks its geometry with annotations on the record's top-level
// properties — OGC API Features Part 5's `x-ogc-role: primary-geometry` on a
// property holding a GeoJSON geometry (the field form), or gitsheets'
// `x-gitsheets-role: latitude` / `longitude` on two number properties (the
// pair form). Annotations never affect validation; the core reads the marks at
// sheet open and hands the effective declaration to `Sheet.geometry()`. This
// module is the host side: the one GeoJSON encoder, and a reader for a schema
// document a consumer holds in hand. Output never fails on a record: geometry
// that is absent or implausible is encoded as `null`.

import { ConfigError } from './errors.js';
import { stringifyJson } from './json.js';

/** OGC API Features Part 5's role keyword. */
export const OGC_ROLE_KEYWORD = 'x-ogc-role';
/** The OGC role value marking the property that holds the primary geometry. */
export const PRIMARY_GEOMETRY = 'primary-geometry';
/** gitsheets' role keyword, for the pair form (`latitude` / `longitude`). */
export const GITSHEETS_ROLE_KEYWORD = 'x-gitsheets-role';

/** Field form: one top-level property holding a GeoJSON geometry object. */
export interface FieldGeometryDeclaration {
  readonly form: 'field';
  readonly field: string;
  /** The property's `format` (OGC's `geometry-*` values), informational only. */
  readonly format?: string;
}

/** Pair form: a point from a latitude property and a longitude property. */
export interface PairGeometryDeclaration {
  readonly form: 'pair';
  readonly latitude: string;
  readonly longitude: string;
}

/** A sheet's effective geometry declaration (specs/behaviors/geometry.md). */
export type GeometryDeclaration = FieldGeometryDeclaration | PairGeometryDeclaration;

/** `[longitude, latitude]` or `[longitude, latitude, altitude]`, WGS 84 degrees. */
export type GeoJSONPosition = [number, number] | [number, number, number];

export type GeoJSONGeometry =
  | { type: 'Point'; coordinates: GeoJSONPosition }
  | { type: 'MultiPoint'; coordinates: GeoJSONPosition[] }
  | { type: 'LineString'; coordinates: GeoJSONPosition[] }
  | { type: 'MultiLineString'; coordinates: GeoJSONPosition[][] }
  | { type: 'Polygon'; coordinates: GeoJSONPosition[][] }
  | { type: 'MultiPolygon'; coordinates: GeoJSONPosition[][][] }
  | { type: 'GeometryCollection'; geometries: GeoJSONGeometry[] };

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
  /** Called for each record whose geometry is present but implausible (encoded as `null`). */
  readonly onInvalidGeometry?: (record: Record<string, unknown>) => void;
}

// The record path annotation `Sheet` reads set (RECORD_PATH_KEY in sheet.ts);
// spelled through the global symbol registry so this module does not import
// sheet.ts, which imports it.
const RECORD_PATH = Symbol.for('gitsheets-path');

/**
 * The geometry a schema document marks on its top-level `properties` — the
 * same reading the core does at sheet open, for a document in hand (a
 * consumer's contract, say). `null` when nothing is marked; `ConfigError`
 * (`config_invalid`, naming `source`) for a mark gitsheets cannot use
 * (specs/behaviors/geometry.md "Config errors"). Does not follow a root `$ref`.
 */
export function readGeometryDeclaration(schema: unknown, source: string): GeometryDeclaration | null {
  const fail = (why: string): never => {
    throw new ConfigError('config_invalid', `${source}: geometry: ${why}`);
  };
  const properties =
    schema !== null && typeof schema === 'object' ? (schema as Record<string, unknown>)['properties'] : undefined;
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) return null;

  const fields: Array<[string, Record<string, unknown>]> = [];
  const latitudes: Array<[string, Record<string, unknown>]> = [];
  const longitudes: Array<[string, Record<string, unknown>]> = [];
  for (const [name, property] of Object.entries(properties as Record<string, unknown>)) {
    if (property === null || typeof property !== 'object' || Array.isArray(property)) continue;
    const p = property as Record<string, unknown>;
    if (p[OGC_ROLE_KEYWORD] === PRIMARY_GEOMETRY) fields.push([name, p]);
    const role = p[GITSHEETS_ROLE_KEYWORD];
    if (role === undefined) continue;
    if (role === 'latitude') latitudes.push([name, p]);
    else if (role === 'longitude') longitudes.push([name, p]);
    else fail(`property ${JSON.stringify(name)}: ${GITSHEETS_ROLE_KEYWORD} must be 'latitude' or 'longitude'`);
  }
  if (fields.length > 1) fail(`more than one property is marked ${OGC_ROLE_KEYWORD} = '${PRIMARY_GEOMETRY}'`);
  if (latitudes.length > 1) fail(`more than one property is marked ${GITSHEETS_ROLE_KEYWORD} = 'latitude'`);
  if (longitudes.length > 1) fail(`more than one property is marked ${GITSHEETS_ROLE_KEYWORD} = 'longitude'`);
  if (fields.length > 0 && latitudes.length + longitudes.length > 0) {
    fail(`both a ${OGC_ROLE_KEYWORD} = '${PRIMARY_GEOMETRY}' property and ${GITSHEETS_ROLE_KEYWORD} properties are marked`);
  }
  if (latitudes.length !== longitudes.length) {
    fail(latitudes.length === 0 ? "none is marked 'latitude'" : "none is marked 'longitude'");
  }
  const holds = (p: Record<string, unknown>, allowed: string[]): boolean => {
    const t = p['type'];
    if (typeof t === 'string') return allowed.includes(t);
    if (Array.isArray(t)) return t.some((x) => typeof x === 'string' && allowed.includes(x));
    return true;
  };
  const field = fields[0];
  if (field !== undefined) {
    const [name, p] = field;
    if (!holds(p, ['object'])) fail(`property ${JSON.stringify(name)} cannot hold a GeoJSON geometry object`);
    const format = p['format'];
    return typeof format === 'string' ? { form: 'field', field: name, format } : { form: 'field', field: name };
  }
  const lat = latitudes[0];
  const lng = longitudes[0];
  if (lat !== undefined && lng !== undefined) {
    for (const [name, p] of [lat, lng]) {
      if (!holds(p, ['number', 'integer'])) fail(`property ${JSON.stringify(name)} cannot hold a number`);
    }
    return { form: 'pair', latitude: lat[0], longitude: lng[0] };
  }
  return null;
}

/**
 * The message for GeoJSON asked of a sheet that marks no geometry
 * (`ConfigError` `geometry_undeclared`) — one wording for every surface.
 */
export function noGeometryMessage(sheet: string): string {
  return (
    `sheet ${JSON.stringify(sheet)} marks no geometry: GeoJSON needs a top-level property marked ` +
    `${OGC_ROLE_KEYWORD} = '${PRIMARY_GEOMETRY}', or two marked ${GITSHEETS_ROLE_KEYWORD} = 'latitude' / 'longitude', ` +
    'in its [gitsheet.schema] or an implemented contract'
  );
}

// --- Geometry of one record ---------------------------------------------------

function finite(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

function inRange(n: number | null, limit: number): n is number {
  return n !== null && n >= -limit && n <= limit;
}

/** A position's structure: two or three finite numbers. Ranges are the schema's business. */
function isPosition(v: unknown): boolean {
  return Array.isArray(v) && (v.length === 2 || v.length === 3) && v.every((n) => finite(n) !== null);
}

/** Nested arrays of positions, `depth` levels deep, each level non-empty. */
function isNested(v: unknown, depth: number): boolean {
  if (depth === 0) return isPosition(v);
  return Array.isArray(v) && v.length > 0 && v.every((x) => isNested(x, depth - 1));
}

const DEPTH: Record<string, number> = {
  Point: 0,
  MultiPoint: 1,
  LineString: 1,
  MultiLineString: 2,
  Polygon: 2,
  MultiPolygon: 3,
};

/**
 * A stored value that is structurally a GeoJSON geometry — an object with a
 * geometry `type` and `coordinates` nested to match it (or a
 * `GeometryCollection` of such) — re-emitted with `type` first, or `null`.
 * Plausible, not validated: ranges, ring closure and the like are what the
 * schema the author wrote on the property checks.
 */
function plausibleGeometry(v: unknown): GeoJSONGeometry | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v) || v instanceof Date) return null;
  const obj = v as Record<string, unknown>;
  const type = obj['type'];
  if (type === 'GeometryCollection') {
    const parts = obj['geometries'];
    if (!Array.isArray(parts)) return null;
    const geometries: GeoJSONGeometry[] = [];
    for (const part of parts) {
      const g = plausibleGeometry(part);
      if (g === null) return null;
      geometries.push(g);
    }
    return { type, geometries };
  }
  if (typeof type !== 'string') return null;
  const depth = DEPTH[type];
  if (depth === undefined || !isNested(obj['coordinates'], depth)) return null;
  return { type, coordinates: obj['coordinates'] } as GeoJSONGeometry;
}

/**
 * A record's GeoJSON geometry under `declaration`, or `null`. Field form: the
 * field's value when it is a plausible GeoJSON geometry. Pair form: a `Point`
 * `[longitude, latitude]` when both are finite numbers, latitude in [-90, 90]
 * and longitude in [-180, 180].
 */
export function geometryOf(
  record: Record<string, unknown>,
  declaration: GeometryDeclaration,
): GeoJSONGeometry | null {
  if (declaration.form === 'field') return plausibleGeometry(record[declaration.field]);
  const lat = finite(record[declaration.latitude]);
  const lng = finite(record[declaration.longitude]);
  if (!inRange(lat, 90) || !inRange(lng, 180)) return null;
  return { type: 'Point', coordinates: [lng, lat] };
}

/** Whether the record holds any of the declared geometry fields. */
function holdsGeometry(record: Record<string, unknown>, declaration: GeometryDeclaration): boolean {
  if (declaration.form === 'field') return record[declaration.field] !== undefined;
  return record[declaration.latitude] !== undefined || record[declaration.longitude] !== undefined;
}

// --- Features and the collection ----------------------------------------------

/**
 * One record as an RFC 7946 `Feature`: members in the order `type`, `id`,
 * `geometry`, `properties`. `properties` is the record's string-keyed fields
 * (the field form's geometry field left out), projected by `opts.fields`.
 */
export function toGeoJSONFeature(
  record: Record<string, unknown>,
  declaration: GeometryDeclaration,
  opts: GeoJSONFeatureOptions = {},
): GeoJSONFeature {
  const path = (record as Record<symbol, unknown>)[RECORD_PATH];
  const id = opts.id ?? (typeof path === 'string' ? path : undefined);
  const omit = declaration.form === 'field' ? declaration.field : undefined;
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
 * stream it. Never throws for a record's data: an integer beyond 2^53 − 1 is
 * written exactly, as in every JSON output (`stringifyJson`).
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
      yield `${count === 0 ? '\n' : ',\n'}${stringifyJson(feature)}`;
      count++;
      if (opts.limit !== undefined && count >= opts.limit) break;
    }
  }
  yield count === 0 ? ']}' : '\n]}';
}
