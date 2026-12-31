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
  /** Whether the library strips each file's metadata before storing it ('strip', the default) or stores it as sent. */
  metadata: 'strip' | 'keep';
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
  /** With the GitHub mirror only: the submission's pull request, when one is known. */
  pullRequest?: PullRequestLink | null;
  /** With the GitHub mirror only: whether GitHub has everything this submission has locally. */
  mirror?: MirrorStatus;
}

/**
 * One record a submission changes: the members of the same name of its
 * detail's `changes` entry (`GET /v0/submissions?include=changes`).
 */
export interface ChangeSummary {
  sheet: string;
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
}

/**
 * A listed submission with `include=changes`: every record it changes, in
 * the detail's order, or `null` when they could not be read, with the
 * problem its detail answers with as `changesError`.
 */
export interface SubmissionWithChanges extends Submission {
  changes: ChangeSummary[] | null;
  /** Only beside `changes: null`. */
  changesError?: ProblemDocument;
}

/** A submission's pull request on GitHub, as last seen (specs/api/http.md § The submission object, mirrored). */
export interface PullRequestLink {
  number: number;
  url: string;
  state: 'open' | 'closed' | 'merged';
}

export type MirrorState = 'ok' | 'pending' | 'deferred' | 'diverged';

export interface MirrorStatus {
  state: MirrorState;
  /** The last attempt's error, redacted, or `null`. */
  error: string | null;
}

/** `GET /v0/submissions/{id}`; `R` types each change's records. */
export interface SubmissionDetail<R = Record<string, unknown>> extends Submission {
  changes: Array<{
    sheet: string;
    path: string;
    status: 'added' | 'modified' | 'deleted' | 'renamed';
    before: R | null;
    after: R | null;
    attachments: Array<{
      name: string;
      status: 'added' | 'modified' | 'deleted';
      before: { hash: string; size: number } | null;
      after: { hash: string; size: number } | null;
    }>;
  }>;
  /** Paths the submission changes that are no record or attachment of a sheet. */
  outside: string[];
  /** How many commits the branch carries from its base to its head. */
  commits: number;
  /** Those commits' author names, each once, oldest first. */
  authors: string[];
  check: {
    target: string;
    ok: boolean;
    conflicts: MergeConflict[];
    issues: ValidationIssue[];
  } | null;
}

/** The body of `POST /v0/records` and `POST /v0/submissions` (specs/api/http.md § The request). */
export interface WriteBody {
  /** At most 4096 bytes; its first line is the commit subject. */
  message?: string;
  /** 1 to 100 changes, each naming a different record. */
  changes: Change[];
}

/** `POST /v0/records` */
export interface WriteResult {
  /** The commit, or `null` when every change was already true. */
  commit: string | null;
  ref: string;
  /** `generated`: the generated ids a created record was given, by field, when any. */
  changes: Array<{ sheet: string; path: string; action: 'create' | 'update' | 'delete'; generated?: Record<string, string> }>;
}

/** `POST /v0/submissions`: `null` when every change was already true. */
export interface SubmitResult {
  submission: Submission | null;
}

/** `GET /v0/submissions`; with `include=changes`, `SubmissionsBody<SubmissionWithChanges>`. */
export interface SubmissionsBody<S extends Submission = Submission> {
  target: string;
  total: number;
  submissions: S[];
}

/** `POST /v0/submissions/{id}/accept` */
export interface AcceptResult {
  id: string;
  status: 'accepted';
  commit: string;
  target: string;
}

/** `POST /v0/submissions/{id}/reject` */
export interface RejectResult {
  id: string;
  status: 'rejected';
}

/**
 * One validation issue: the library's `ValidationIssue` as JSON, plus
 * `change` (specs/api/http.md § Validation issues).
 */
export interface ValidationIssue {
  /**
   * Where in the record: JSON Pointer segments, every one a string (an array
   * index is `"0"`); `[]` is the record itself. For `required`,
   * `additionalProperties` and `dependencies`, the object that lacks (or
   * has) the property: the property is named only in `message` today.
   */
  path: string[];
  /** Human-readable. Never parse it. */
  message: string;
  source: 'json-schema' | 'check' | 'standard-schema' | 'reference' | 'attachment' | 'unique';
  /** `json-schema`: the failing keyword's location in the schema (`#/required`). */
  schemaPath?: string;
  /** `json-schema`: the keyword (`required`, `type`, …); `reference`; or the attachment policy key. */
  code?: string;
  /** The declared contract whose branch failed. */
  contract?: string;
  /** The sheet of the record the issue is about. */
  sheet?: string;
  /** That record's path. */
  record?: string;
  /** Reference issues: the sheet referred to. */
  target?: string;
  /** Reference issues: the target's source, for a reference into a named source. */
  targetSource?: string;
  /** Reference issues: the unresolved value, as a string. A duplicate: the shared value. */
  value?: string;
  /** A duplicate in a unique field: the paths of every record that holds `value`. */
  records?: readonly string[];
  /** A write's issues: the index in `changes` of the change the issue belongs to. */
  change?: number;
}

/** One conflict a record-level merge reports (`merge_conflict`, `check.conflicts`). */
export interface MergeConflict {
  /** The record file's path in the repository. */
  path: string;
  kind: string;
  /** The field, for a field conflict. */
  field?: string;
}

/**
 * An RFC 9457 problem document (specs/api/http.md § Errors). Switch on
 * `code`; `issues` and `conflicts` appear when the error carries them.
 */
export interface ProblemDocument {
  /** `urn:gitsheets:problem:<code>` (`about:blank` for a response that was not a problem document). */
  type: string;
  title: string;
  status: number;
  /** The stable switch. */
  code: string;
  /** For people; never switch on it. */
  detail: string;
  issues?: ValidationIssue[];
  conflicts?: MergeConflict[];
  [member: string]: unknown;
}

/** The earlier name of {@link ProblemDocument}. */
export type Problem = ProblemDocument;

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
