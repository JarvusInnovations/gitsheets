// The JSON shapes gitsheets-api sends and receives. Free of Fastify and Node
// imports, so the browser client (`gitsheets-api/client`) can share them.
// See specs/api/http.md.

/** Who a request acts as, resolved by `authorize` (specs/api/http.md § Authorize and Actor). */
export interface Actor {
  kind: 'person' | 'agent' | 'anonymous';
  /** Required for person and agent; absent for anonymous. */
  slug?: string;
  /** Agent only: the grant the agent acts under. */
  grantId?: string;
}

export type Action = 'read' | 'write' | 'submit' | 'accept' | 'reject';

export interface SubmissionsPolicy {
  mode: 'submission' | 'direct';
  allow: Array<'create' | 'update' | 'delete'>;
}

export interface AttachmentsPolicy {
  maxSize: number;
  types: string[];
  maxCount: number;
}

/** The policy tables under `[gitsheet]`, each `null` when absent (§ Sheet policy config). */
export interface SheetPolicy {
  submissions: SubmissionsPolicy | null;
  attachments: AttachmentsPolicy | null;
}

/**
 * A sheet's effective geometry, as the library's `sheet.geometry()` reports
 * it (specs/behaviors/geometry.md § Effective geometry). The same shape as
 * the library's `GeometryDeclaration`, spelled here so the browser client
 * does not import the library's types.
 */
export type SheetGeometry =
  | { form: 'field'; field: string; format?: string }
  | { form: 'pair'; latitude: string; longitude: string };

/** `[longitude, latitude]` or `[longitude, latitude, altitude]`, WGS 84 degrees. */
export type GeoJSONPosition = [number, number] | [number, number, number];

/** An RFC 7946 geometry, as the library's encoder writes it (`type` first). */
export type GeoJSONGeometry =
  | { type: 'Point'; coordinates: GeoJSONPosition }
  | { type: 'MultiPoint'; coordinates: GeoJSONPosition[] }
  | { type: 'LineString'; coordinates: GeoJSONPosition[] }
  | { type: 'MultiLineString'; coordinates: GeoJSONPosition[][] }
  | { type: 'Polygon'; coordinates: GeoJSONPosition[][] }
  | { type: 'MultiPolygon'; coordinates: GeoJSONPosition[][][] }
  | { type: 'GeometryCollection'; geometries: GeoJSONGeometry[] };

/**
 * One sheet at a commit, as `GET /v0/sheets` lists it.
 *
 * A sheet whose config fails to open carries `error` in place of `schema`,
 * `geometry` and `policy`, with whatever of `root`, `path`, `format` and
 * `implements` its raw config gave. A sheet whose config opens but one of
 * whose policy tables is malformed carries `error` in place of `policy` only.
 */
export interface SheetInfo {
  name: string;
  /** `[gitsheet].root` */
  root: string;
  /** The path template. */
  path: string;
  format: 'toml' | 'markdown' | 'mdx';
  /**
   * The sheet's effective JSON Schema: `[gitsheet.schema]` composed with its
   * declared contracts, schema files and contract documents bundled into one
   * self-contained document. `null` when it has neither.
   */
  schema: object | null;
  /** Declared contract names (behaviors/contracts.md). */
  implements: string[];
  /** The library's effective geometry (`sheet.geometry()`); `null` when nothing is marked. */
  geometry: SheetGeometry | null;
  policy: SheetPolicy;
  error?: never;
}

export interface SheetError {
  name: string;
  root?: string;
  path?: string;
  format?: string;
  implements?: string[];
  /** Present when the config itself opened and only a policy table failed. */
  schema?: object | null;
  /** Present when the config itself opened and only a policy table failed. */
  geometry?: SheetGeometry | null;
  error: { code: string; message: string };
}

export type SheetListing = SheetInfo | SheetError;

export interface AttachmentInfo {
  name: string;
  mimeType: string;
  hash: string;
  size: number;
}

export interface RecordEntry {
  sheet: string;
  path: string;
  record: Record<string, unknown>;
  attachments?: AttachmentInfo[];
}

/** One change of a write (specs/api/http.md § Write semantics). */
export type Change =
  | { op: 'upsert'; sheet: string; record: Record<string, unknown>; attachments?: Record<string, string> }
  | { op: 'patch'; sheet: string; path: string; patch: Record<string, unknown>; attachments?: Record<string, string> }
  | { op: 'delete'; sheet: string; path: string };

/** specs/api/http.md § The submission object. */
export interface Submission {
  id: string;
  ref: string;
  target: string;
  status: 'open' | 'accepted';
  commit: string;
  base: string;
  created: string;
  subject: string;
  actor: Actor;
  sheets: string[];
}

export interface SubmissionDetail extends Submission {
  changes: Array<{
    sheet: string;
    path: string;
    status: 'added' | 'modified' | 'deleted' | 'renamed';
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
    attachments: Array<{
      name: string;
      status: 'added' | 'modified' | 'deleted';
      before: { hash: string; size: number } | null;
      after: { hash: string; size: number } | null;
    }>;
  }>;
  check: {
    target: string;
    ok: boolean;
    conflicts: Array<{ path: string; kind: string; field?: string }>;
    issues: unknown[];
  } | null;
}

/** An RFC 9457 problem document (specs/api/http.md § Errors). */
export interface Problem {
  type: string;
  title: string;
  status: number;
  code: string;
  detail: string;
  [member: string]: unknown;
}

/** `GET /v0/health` */
export interface HealthBody {
  status: 'ok';
  api: 'v0';
  version: string;
  backend: string;
  branch: string | null;
  submodule: string | null;
  commit: string | null;
}

/** `GET /v0/refs/{ref}` */
export interface RefBody {
  ref: string;
  commit: string;
}

/** `GET /v0/sheets` */
export interface SheetsBody {
  commit: string;
  sheets: SheetListing[];
}

/** `GET /v0/sheets/{sheet}/records?format=json` */
export interface RecordsBody<R = Record<string, unknown>> {
  commit: string;
  sheet: string;
  page: number;
  perPage: number;
  total: number;
  records: Array<{ path: string; record: R }>;
}

/** `GET /v0/sheets/{sheet}/records/{path}` */
export interface RecordBody<R = Record<string, unknown>> {
  commit: string;
  sheet: string;
  path: string;
  record: R;
  attachments: AttachmentInfo[];
}

export type RecordsFormat = 'json' | 'ndjson' | 'csv' | 'geojson';
