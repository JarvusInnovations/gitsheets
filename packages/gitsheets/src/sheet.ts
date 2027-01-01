// Sheet — typed handle to one declared sheet in a Repository.
// See specs/api/sheet.md and specs/concepts.md.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';

import { createPatch as rfc6902CreatePatch, type Operation as JsonPatchOp } from 'rfc6902';

import {
  addon,
  callCore,
  CoreTransaction,
  readBlobBytes,
  readTreeBlob,
  readTreeBlobText,
  treeEntryHash,
  sheetConfigCheck,
} from './core.js';
import type { ConformanceReport, OpenSheetContractOptions } from './contracts.js';
import { gitEnv } from './git-exec.js';
import {
  ConfigError,
  ContractError,
  GitsheetsError,
  IndexError,
  NotFoundError,
  PathTemplateError,
  RefError,
  TransactionError,
  ValidationError,
  type ValidationIssue,
} from './errors.js';
import { mergePatch } from './patch.js';
import { Template, type RecordLike } from './path-template/index.js';
import type { Repository } from './repository.js';
import type { RecordTitle } from './title/types.js';
import {
  EMPTY_TREE_HASH,
  makeBlobHandle,
  type BlobHandle,
} from './working-tree.js';
import { parseConfigToml } from './toml.js';
import {
  encodeGeoJSON,
  noGeometryMessage,
  type EncodeGeoJSONOptions,
  type GeometryDeclaration,
} from './geometry.js';
import { Transaction, transactionContext } from './transaction.js';

type CompiledSortPlan = InstanceType<typeof addon.CompiledSortPlan>;
import {
  coreIssueToIssue,
  validateRecordWith,
  type CoreValidationIssue,
  type JSONSchema,
  type RecordCheck,
  type StandardSchemaV1,
} from './validation.js';
import { getFormat, resolveFormatConfig, type Format, type FormatConfig } from './format/index.js';
import { extractFirstH1, rewriteLeadingH1 } from './format/markdown.js';

const exec = promisify(execFile);

export const RECORD_SHEET_KEY = Symbol.for('gitsheets-sheet');
export const RECORD_PATH_KEY = Symbol.for('gitsheets-path');
/**
 * Marks a record `generateFields` filled: a create whose path must still be
 * free when it is written (specs/behaviors/generated-ids.md "Clashes").
 */
const RECORD_GENERATED_KEY = Symbol.for('gitsheets-generated');

// --- Config types ---

export type SortRule =
  | boolean
  | readonly string[]
  | Readonly<Record<string, 'ASC' | 'DESC'>>
  | string;

export interface SheetFieldConfig {
  /** Optional sort rule for array-valued fields (canonical normalization). */
  readonly sort?: SortRule;
  /**
   * Optional reference. One target: the field's values name records of
   * `sheet` (of `source`, when given), by its key or by `field`. Several
   * targets: the values are tables `{ sheet, key, source? }` naming one of
   * `targets` (`'<sheet>'`, `'*'`, `'<source>:<sheet>'`, `'<source>:*'`).
   * Checked at commit by the core. See specs/behaviors/references.md.
   */
  readonly reference?:
    | { readonly sheet: string; readonly field?: string; readonly source?: string }
    | { readonly targets: readonly string[] };
  /**
   * The kind of id the core makes for this field when a record is created
   * without one. See specs/behaviors/generated-ids.md.
   */
  readonly generate?: 'ulid' | 'microid';
}

export interface SheetConfig {
  readonly root: string;
  readonly path: string;
  /**
   * `gitsheet.title`: what to call a record when showing it to a person, in
   * `path`'s grammar. See specs/behaviors/titles.md.
   */
  readonly title?: string;
  readonly fields: Readonly<Record<string, SheetFieldConfig>>;
  /** JSON Schema for record validation; null if no [gitsheet.schema] block. */
  readonly schema: JSONSchema | null;
  /** Storage-format config from `[gitsheet.format]` (default: `type = 'toml'`). */
  readonly format: FormatConfig;
  /**
   * `[gitsheet.rollup]`, when this is a rollup sheet: the source sheet it
   * aggregates. The core resolves and validates the rest at open.
   * @see specs/behaviors/rollups.md
   */
  readonly rollup?: RollupConfig;
  /**
   * `[gitsheet.attachments]`, when the sheet declares an attachment policy;
   * absent means no limits. The core validates the table at open and enforces
   * it on every `setAttachment(s)`.
   * @see specs/behaviors/attachments.md#attachment-policy
   */
  readonly attachments?: AttachmentPolicy;
  /**
   * `[[gitsheet.checks]]`: the sheet's own record checks, absent when it
   * declares none. The checks its contracts carry are not listed here, but
   * run with these on every write.
   * @see specs/behaviors/checks.md
   */
  readonly checks?: readonly RecordCheck[];
}

/** A sheet's `[gitsheet.attachments]` (specs/behaviors/attachments.md "Attachment policy"). */
export interface AttachmentPolicy {
  /** The largest attachment a write may place, in bytes (measured before stripping). */
  readonly maxSize: number;
  /** The MIME types a write may place (`image/jpeg`, `image/png`, `image/webp`). */
  readonly types: readonly string[];
  /** The most attachments a write that adds one may leave a record with. */
  readonly maxCount: number;
  /**
   * Whether a write strips the attachment's metadata before storing it
   * (`'strip'`, the default when the table omits the key) or stores the bytes
   * exactly as given (`'keep'`).
   * @see specs/behaviors/attachments.md#metadata-stripping
   */
  readonly metadata: 'strip' | 'keep';
}

/** A rollup sheet's `[gitsheet.rollup]` (specs/behaviors/rollups.md). */
export interface RollupConfig {
  /** The source sheet's name. */
  readonly from: string;
}

/** What {@link Sheet.materialize} recomputed and deleted, as partition paths. */
export interface MaterializeResult {
  readonly recomputed: string[];
  readonly deleted: string[];
}

/** A rollup partition that is not fresh (`git sheet rollup --check`). */
/** One reference read through by `sheet.follow` (specs/api/sheet.md). */
export interface FollowedReference {
  /** The reference's place in the record: `[field]` or `[field, index]`. */
  readonly path: string[];
  /** The reference spelled out. */
  readonly target: { readonly source: string | null; readonly sheet: string; readonly key: string };
  /** The target record, body included, or `null` when it does not resolve. */
  readonly record: Record<string, unknown> | null;
  /** Why the reference did not resolve. */
  readonly problem?: string;
}

export interface RollupStatusEntry {
  readonly path: string;
  readonly status: 'stale' | 'missing' | 'orphaned';
}

// --- Result types ---

export interface UpsertResult<T = RecordLike> {
  readonly blob: BlobHandle;
  readonly path: string;
  /**
   * The full record as written: canonical normalization applied, generated
   * ids included. Carries its path annotation, so upserting it again is an
   * update.
   */
  readonly record: T;
}

/** One record as `Sheet.generateFields` returns it. */
export interface GeneratedFields<T = RecordLike> {
  /** A copy of the input with its missing generated fields filled. */
  readonly record: T;
  /** The values made, by field; empty when the record was left alone. */
  readonly generated: Readonly<Record<string, string>>;
}

/** Options for `Sheet.checkRecords`. */
export interface CheckRecordsOptions {
  /** `false` leaves references out, so nothing outside the sheet is read. Default `true`. */
  readonly references?: boolean;
}

/**
 * Result of `Sheet.willChange` — the pre-flight idempotency check for upsert.
 *
 * `changed` is `false` when the canonical bytes for the supplied record
 * match the current blob byte-for-byte. Consumers use this to skip
 * commits that would produce empty diffs.
 */
export interface WillChangeResult {
  /** Would `upsert(record)` write different bytes than what's already at `path`? */
  readonly changed: boolean;
  /** Sheet-relative path the record renders to (per the path template). */
  readonly path: string;
  /** Hash of the existing blob at `path`. `undefined` when the record doesn't exist on disk yet. */
  readonly currentBlobHash?: string;
  /** Serialized bytes (UTF-8 text) that `upsert` would write. */
  readonly nextText: string;
}

/** `willChange`'s host-prepared input, ready for the core. */
interface WillChangePrepared {
  readonly input: RecordLike;
  readonly prevArg: string | undefined;
  readonly allowMissing: boolean;
}

/** `willChange`'s raw core outputs, before the unique-index pre-check. */
interface WillChangeCore {
  readonly candidate: { path: string; nextText: string; record: RecordLike };
  readonly wc: { changed: boolean; path: string; currentBlobHash: string | null; nextText: string };
}

/**
 * Options for `Sheet.upsert`. For content-typed (markdown) sheets only:
 * `allowMissingBody: true` permits an upsert whose record omits the body
 * field. Default `false` because upsert is a full-record replace — silently
 * erasing an on-disk body is rarely the intent. Consumers wanting a body-
 * preserving update should use `Sheet.patch(query, partial)` (which always
 * full-loads the existing record before merging).
 */
export interface UpsertOptions {
  readonly allowMissingBody?: boolean;
}

// --- Helpers ---

function joinTreePath(...parts: string[]): string {
  return parts
    .map((p) => p.replace(/^\/+/, '').replace(/\/+$/, ''))
    .filter((p) => p.length > 0 && p !== '.')
    .join('/');
}

/**
 * Throw the signal's reason. In modern Node `AbortController.abort(reason)`
 * sets `signal.reason` to whatever was passed (defaulting to a DOMException
 * with name 'AbortError'). The fallback is defensive — should never fire on
 * the Node versions gitsheets supports.
 */
function throwAborted(signal: AbortSignal): never {
  throw (signal.reason ?? new DOMException('Aborted', 'AbortError')) as Error;
}

function queryMatches(filter: RecordLike, record: RecordLike): boolean {
  for (const [key, qval] of Object.entries(filter)) {
    const rval = record[key];
    if (typeof qval === 'function') {
      const ok = (qval as (recordValue: unknown, record: RecordLike) => unknown)(rval, record);
      if (!ok) return false;
      continue;
    }
    if (qval instanceof Date) {
      // Datetime equality by value (the core compares datetimes by value, not
      // by object identity). See specs/behaviors/normalization.md + the cutover.
      if (!(rval instanceof Date) || rval.getTime() !== qval.getTime()) return false;
      continue;
    }
    if (qval !== null && typeof qval === 'object' && !Array.isArray(qval)) {
      if (isRangeFilter(qval)) {
        if (!rangeMatches(qval, rval)) return false;
        continue;
      }
      if (rval === null || typeof rval !== 'object') return false;
      if (!queryMatches(qval as RecordLike, rval as RecordLike)) return false;
      continue;
    }
    if (typeof qval === 'string' && rval instanceof Date && /^\d{4}-\d{2}-\d{2}$/.test(qval)) {
      // An ISO date string against a local-date field (which the binding
      // surfaces as a midnight-UTC Date): the core already matched it by its
      // day (specs/api/sheet.md § query); agree here.
      if (rval.getTime() !== Date.parse(`${qval}T00:00:00Z`)) return false;
      continue;
    }
    if (rval !== qval) return false;
  }
  return true;
}

// --- Range filter entries (specs/api/sheet.md § "Range filter entries") ---

const RANGE_OPERATORS = ['$gt', '$gte', '$lt', '$lte'] as const;

/** Is `v` a range object — a plain object whose keys are all range operators? */
function isRangeFilter(v: object): v is RangeFilter<unknown> {
  const keys = Object.keys(v);
  return keys.length > 0 && keys.every((k) => (RANGE_OPERATORS as readonly string[]).includes(k));
}

/**
 * Validate every `$`-keyed object in a filter up front so a malformed one
 * (`{ $in: … }`, a mix of range and ordinary keys, two bounds on one side)
 * is a `TypeError` at query start — the same rejection the core applies —
 * rather than a silently-empty nested-table match on the host-side paths.
 */
function assertWellFormedOperators(filter: RecordLike, path = ''): void {
  for (const [key, v] of Object.entries(filter)) {
    if (v === null || typeof v !== 'object' || Array.isArray(v) || v instanceof Date) continue;
    const keys = Object.keys(v);
    const at = path ? `${path}.${key}` : key;
    if (keys.some((k) => k.startsWith('$'))) {
      if (!isRangeFilter(v)) {
        throw new TypeError(
          `Sheet.query: filter on ${JSON.stringify(at)} — a $-keyed object may only carry ${RANGE_OPERATORS.join(' / ')}, got ${JSON.stringify(keys)}`,
        );
      }
      if (('$gt' in v && '$gte' in v) || ('$lt' in v && '$lte' in v)) {
        throw new TypeError(
          `Sheet.query: filter on ${JSON.stringify(at)} carries two bounds on one side — give one of $gt/$gte and one of $lt/$lte`,
        );
      }
      continue;
    }
    assertWellFormedOperators(v as RecordLike, at);
  }
}

// ISO 8601 shapes a string bound may take to compare against a Date field —
// the same shapes date buckets accept (never `Date.parse` on an offset-less
// string, which would consult the host timezone).
const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})?$/;

/** The UTC instant (ms) an ISO 8601 string bound denotes, or `undefined`. */
function isoInstantMs(s: string): number | undefined {
  const d = ISO_DATE_ONLY_RE.exec(s);
  if (d) return Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]));
  const m = ISO_DATETIME_RE.exec(s);
  if (!m) return undefined;
  const frac = m[7] ? Number(`0.${m[7]}`) * 1000 : 0;
  let ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) + frac;
  const offset = m[8];
  if (offset && offset !== 'Z' && offset !== 'z') {
    const sign = offset.startsWith('-') ? -1 : 1;
    const minutes = sign * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4, 6)));
    ms -= minutes * 60_000;
  }
  return ms;
}

/**
 * Order a record value against a bound by kind, mirroring the core's
 * `compare_values`: numbers numerically, strings lexicographically, Dates as
 * instants, a Date field against an ISO-string bound as instants. Anything
 * else is incomparable (`undefined`) and never matches.
 */
function compareForRange(rval: unknown, bound: unknown): number | undefined {
  if (typeof rval === 'number' && typeof bound === 'number') return Math.sign(rval - bound);
  if (typeof rval === 'string' && typeof bound === 'string') {
    return rval < bound ? -1 : rval > bound ? 1 : 0;
  }
  if (rval instanceof Date) {
    let b: number | undefined;
    if (bound instanceof Date) b = bound.getTime();
    else if (typeof bound === 'string') b = isoInstantMs(bound);
    if (b === undefined || Number.isNaN(b) || Number.isNaN(rval.getTime())) return undefined;
    return Math.sign(rval.getTime() - b);
  }
  return undefined;
}

function rangeMatches(range: RangeFilter<unknown>, rval: unknown): boolean {
  if (rval === undefined || rval === null) return false;
  const lower = '$gte' in range ? { v: range.$gte, inc: true } : '$gt' in range ? { v: range.$gt, inc: false } : undefined;
  const upper = '$lte' in range ? { v: range.$lte, inc: true } : '$lt' in range ? { v: range.$lt, inc: false } : undefined;
  if (lower) {
    const c = compareForRange(rval, lower.v);
    if (c === undefined || c < 0 || (c === 0 && !lower.inc)) return false;
  }
  if (upper) {
    const c = compareForRange(rval, upper.v);
    if (c === undefined || c > 0 || (c === 0 && !upper.inc)) return false;
  }
  return true;
}

/**
 * Deep copy of a query filter with every function-valued predicate removed —
 * the literal/nested-equality skeleton the core's `recordQuery` /
 * `recordQueryCandidates` can apply (functions can't cross the FFI). The full
 * filter (functions included) is re-applied host-side by {@link queryMatches}.
 */
function stripFilterFunctions(filter: RecordLike): RecordLike {
  const out: RecordLike = {};
  for (const [k, v] of Object.entries(filter)) {
    if (typeof v === 'function') continue;
    if (v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      out[k] = stripFilterFunctions(v as RecordLike);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Read a blob's UTF-8 text by `<treeRef>:<path>` via `git cat-file` — the
 * genuine git-porcelain blob read for the format-aware (markdown) query path,
 * where the core's TOML-only ref reads can't parse the record. Returns `null`
 * when the object doesn't exist.
 */
// Blob reads (`readTreeBlob` / `readTreeBlobText` / `treeEntryHash` /
// `readBlobBytes`) come from ./core.ts — the core reads the object database
// directly, so none of this file's read paths spawn `git cat-file`.

/**
 * The immediate blob children (`name → { hash, mode }`) of a tree path via
 * `git ls-tree` — the non-transactional attachment read. Returns `null` when
 * the path is not a tree (no attachment directory).
 */
async function lsTreeBlobs(
  gitDir: string,
  treeRef: string,
  dirPath: string,
): Promise<Record<string, { hash: string; mode: string }> | null> {
  let stdout: string;
  try {
    // -z NUL-terminates entries; each line: "<mode> <type> <hash>\t<name>".
    const res = await exec('git', ['ls-tree', '-z', `${treeRef}:${dirPath}`], {
      cwd: gitDir,
      env: gitEnv(gitDir),
      maxBuffer: 64 * 1024 * 1024,
    });
    stdout = res.stdout;
  } catch {
    return null; // not a tree / missing
  }
  const out: Record<string, { hash: string; mode: string }> = {};
  for (const entry of stdout.split('\0')) {
    if (!entry) continue;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx < 0) continue;
    const meta = entry.slice(0, tabIdx).split(/\s+/);
    const name = entry.slice(tabIdx + 1);
    const [mode, type, hash] = meta;
    if (type !== 'blob' || !hash || !mode) continue;
    out[name] = { hash, mode };
  }
  return out;
}

// --- Sheet config cache (process-wide by blob hash of the config file) ---

const CONFIG_CACHE = new Map<string, SheetConfig>();

/**
 * The config TOML each parsed {@link SheetConfig} came from, so
 * `normalizeRecord` can compile the core's sort plan from the exact config
 * text the write path compiles (specs/api/sheet.md `normalizeRecord`).
 */
const CONFIG_SOURCE = new WeakMap<SheetConfig, string>();

async function loadConfig(
  gitDir: string,
  treeRef: string,
  configPath: string,
): Promise<SheetConfig> {
  const entry = await readTreeBlob(gitDir, treeRef, configPath);
  if (entry === null) {
    throw new ConfigError('config_missing', `sheet config not found at ${configPath}`);
  }
  return parseConfigEntry(entry, configPath, () =>
    // The core's open-time validation on top of the host parse: contract
    // load/compile and template coherence (every static template field must
    // be schema-required, no exemptions — specs/behaviors/path-templates.md
    // "Template fields must be schema-required").
    sheetConfigCheck(gitDir, treeRef, sheetNameFromConfigPath(configPath), configPath, openRootFromConfigPath(configPath)),
  );
}

/**
 * Parse a config blob into a SheetConfig, memoized by blob hash. `coreCheck`
 * runs the core's open-time validation once per distinct blob before caching
 * (a tx-bound caller has already run it by opening the core sheet).
 */
function parseConfigEntry(
  entry: { hash: string; content: Buffer },
  configPath: string,
  coreCheck: () => void,
): SheetConfig {
  const cached = CONFIG_CACHE.get(entry.hash);
  if (cached) return cached;
  const hash = entry.hash;
  const tomlText = entry.content.toString('utf8');
  const raw = parseConfigToml(tomlText, configPath);
  const gitsheet = raw['gitsheet'];
  if (!gitsheet || typeof gitsheet !== 'object') {
    throw new ConfigError(
      'config_invalid',
      `${configPath}: missing [gitsheet] table`,
    );
  }
  const { root = '.', path, title, fields } = gitsheet as RecordLike;
  if (typeof path !== 'string' || path.length === 0) {
    throw new ConfigError('config_invalid', `${configPath}: gitsheet.path must be a non-empty string`);
  }
  if (title !== undefined && (typeof title !== 'string' || title.length === 0)) {
    throw new ConfigError('config_invalid', `${configPath}: gitsheet.title must be a non-empty string`);
  }
  if (typeof root !== 'string') {
    throw new ConfigError('config_invalid', `${configPath}: gitsheet.root must be a string`);
  }
  const fieldsClean: Record<string, SheetFieldConfig> = {};
  if (fields !== undefined && fields !== null) {
    if (typeof fields !== 'object' || Array.isArray(fields)) {
      throw new ConfigError(
        'config_invalid',
        `${configPath}: gitsheet.fields must be a table`,
      );
    }
    for (const [fname, fcfg] of Object.entries(fields as RecordLike)) {
      if (typeof fcfg !== 'object' || fcfg === null) continue;
      const entry: SheetFieldConfig = {};
      const sort = (fcfg as RecordLike)['sort'];
      if (sort !== undefined) {
        validateSortRule(sort, configPath, fname);
        Object.assign(entry, { sort: sort as SortRule });
      }
      // The core validates the shape at open; carried here for introspection.
      const reference = (fcfg as RecordLike)['reference'];
      if (reference !== undefined && typeof reference === 'object' && reference !== null) {
        const { sheet, field, source, targets } = reference as RecordLike;
        if (Array.isArray(targets) && targets.every((t) => typeof t === 'string')) {
          Object.assign(entry, { reference: { targets: [...(targets as string[])] } });
        } else if (typeof sheet === 'string') {
          Object.assign(entry, {
            reference: {
              sheet,
              ...(typeof field === 'string' ? { field } : {}),
              ...(typeof source === 'string' ? { source } : {}),
            },
          });
        }
      }
      const generate = (fcfg as RecordLike)['generate'];
      if (generate === 'ulid' || generate === 'microid') Object.assign(entry, { generate });
      fieldsClean[fname] = entry;
    }
  }
  const schemaRaw = (gitsheet as RecordLike)['schema'];
  let schema: JSONSchema | null = null;
  if (schemaRaw !== undefined && schemaRaw !== null) {
    if (typeof schemaRaw !== 'object' || Array.isArray(schemaRaw)) {
      throw new ConfigError(
        'config_invalid',
        `${configPath}: gitsheet.schema must be a table representing a JSON Schema`,
      );
    }
    schema = schemaRaw as JSONSchema;
  }

  let format: FormatConfig;
  try {
    format = resolveFormatConfig((gitsheet as RecordLike)['format']);
  } catch (err) {
    throw new ConfigError(
      'config_invalid',
      `${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  // Body-field collision: a sheet whose path template references the body
  // field would render the same key for a record regardless of body content.
  if (format.body !== undefined) {
    if (format.type !== 'markdown' && format.type !== 'mdx') {
      throw new ConfigError(
        'config_invalid',
        `${configPath}: [gitsheet.format].body only applies to markdown/mdx formats`,
      );
    }
    // Static check: the path template's getFieldNames must not include the
    // body field. Tested against the registered field name only — expressions
    // referencing body are caught lazily during render.
    const fieldNames = Template.fromString(path).getFieldNames();
    if (fieldNames.includes(format.body)) {
      throw new ConfigError(
        'config_invalid',
        `${configPath}: [gitsheet.format].body = ${JSON.stringify(format.body)} collides with the path template — the body field cannot also identify the record`,
      );
    }
  } else if (format.type === 'markdown' || format.type === 'mdx') {
    throw new ConfigError(
      'config_invalid',
      `${configPath}: [gitsheet.format].body is required when type is "markdown" or "mdx"`,
    );
  }

  coreCheck();

  const config: SheetConfig = { root, path, fields: fieldsClean, schema, format };
  if (title !== undefined) Object.assign(config, { title });
  const rollupRaw = (gitsheet as RecordLike)['rollup'];
  if (rollupRaw !== null && typeof rollupRaw === 'object' && typeof (rollupRaw as RecordLike)['from'] === 'string') {
    Object.assign(config, { rollup: { from: (rollupRaw as RecordLike)['from'] as string } });
  }
  // The core's open-time check (coreCheck, above) has validated the table.
  const attachmentsRaw = (gitsheet as RecordLike)['attachments'];
  if (attachmentsRaw !== null && typeof attachmentsRaw === 'object' && !Array.isArray(attachmentsRaw)) {
    const a = attachmentsRaw as RecordLike;
    const policy: AttachmentPolicy = {
      maxSize: Number(a['maxSize']),
      types: [...new Set((a['types'] as unknown[]).map(String))],
      maxCount: Number(a['maxCount']),
      metadata: a['metadata'] === 'keep' ? 'keep' : 'strip',
    };
    Object.assign(config, { attachments: policy });
  }
  const checksRaw = (gitsheet as RecordLike)['checks'];
  if (Array.isArray(checksRaw) && checksRaw.length > 0) {
    Object.assign(config, { checks: checksRaw.map((c: RecordLike) => ({ ...c })) });
  }
  CONFIG_CACHE.set(hash, config);
  CONFIG_SOURCE.set(config, tomlText);
  return config;
}

/** Whether any field of the sheet declares `generate`. */
function generatesFields(config: SheetConfig): boolean {
  return Object.values(config.fields).some((f) => f.generate !== undefined);
}

/** The path a record was loaded from, when a Sheet read annotated it. */
function recordPathOf(record: object): string | undefined {
  const path = (record as Record<symbol, unknown>)[RECORD_PATH_KEY];
  return typeof path === 'string' ? path : undefined;
}

/** `<openRoot>/.gitsheets/<name>.toml` → `<name>`. */
function sheetNameFromConfigPath(configPath: string): string {
  const file = configPath.slice(configPath.lastIndexOf('/') + 1);
  return file.endsWith('.toml') ? file.slice(0, -'.toml'.length) : file;
}

/** `<openRoot>/.gitsheets/<name>.toml` → `<openRoot>` (`.` at the repo root). */
function openRootFromConfigPath(configPath: string): string {
  const marker = '.gitsheets/';
  const idx = configPath.lastIndexOf(marker);
  if (idx <= 0) return '.';
  return configPath.slice(0, idx).replace(/\/+$/, '') || '.';
}

function validateSortRule(sort: unknown, configPath: string, field: string): void {
  if (typeof sort === 'boolean' || typeof sort === 'string') return;
  if (Array.isArray(sort)) {
    for (const f of sort) {
      if (typeof f !== 'string') {
        throw new ConfigError(
          'config_invalid',
          `${configPath}: gitsheet.fields.${field}.sort[] must be string field names`,
        );
      }
    }
    return;
  }
  if (sort !== null && typeof sort === 'object') {
    for (const [k, v] of Object.entries(sort as RecordLike)) {
      if (v !== 'ASC' && v !== 'DESC') {
        throw new ConfigError(
          'config_invalid',
          `${configPath}: gitsheet.fields.${field}.sort.${k} must be 'ASC' or 'DESC'`,
        );
      }
    }
    return;
  }
  throw new ConfigError(
    'config_invalid',
    `${configPath}: gitsheet.fields.${field}.sort has invalid shape`,
  );
}

// --- Filter type ---

/**
 * Filter passed to `Sheet.query` / `queryFirst` / `queryAll`. Each field's
 * value can be a literal (equality match) or a predicate function. When `T`
 * is `Record<string, unknown>` (the default), arbitrary string keys are
 * accepted; consumer-supplied `T` narrows to its own keys.
 */
export type QueryFilter<T extends RecordLike = RecordLike> = {
  [K in keyof T]?: T[K] | RangeFilter<T[K]> | ((value: T[K], record: T) => unknown);
};

/**
 * A range filter entry: an ordered comparison on one field, any combination
 * of the four bounds (at least one). Numbers compare numerically, strings
 * lexicographically, Dates as instants; a Date field also accepts an ISO 8601
 * string bound. On a date-bucket path field the range prunes the tree walk to
 * the bounded span of partitions.
 *
 * @see specs/api/sheet.md § "Range filter entries"
 * @see specs/behaviors/path-templates.md § "Range-pruned traversal"
 */
export interface RangeFilter<V = unknown> {
  $gt?: V | (V extends Date ? string : never);
  $gte?: V | (V extends Date ? string : never);
  $lt?: V | (V extends Date ? string : never);
  $lte?: V | (V extends Date ? string : never);
}

/**
 * Options for `Sheet.query` / `queryFirst` / `queryAll`.
 *
 * @see specs/api/conventions.md#cancellation
 */
export interface QueryOptions {
  /**
   * Optional AbortSignal to cancel a running query. The query checks the
   * signal before iteration starts and again before each yield. When the
   * signal aborts, the next iteration throws `signal.reason` (a DOMException
   * with name 'AbortError' by default, or whatever value the consumer passed
   * to `controller.abort(reason)`).
   */
  readonly signal?: AbortSignal;
  /**
   * For content-typed sheets (markdown/mdx), whether to load the body field
   * into yielded records. Defaults to `true`. Setting `false` reads only the
   * frontmatter — the body field is `undefined`. Saves I/O at scale for
   * bulk metadata queries. Has no effect on TOML sheets (no body concept).
   *
   * When `withBody: false`, filters that reference the body field throw
   * `TypeError` at query start (the filter would silently match zero).
   *
   * @see specs/behaviors/content-types.md#lazy-body-loading
   */
  readonly withBody?: boolean;
  /**
   * Rollup sheets only (no effect elsewhere): how a stored rollup record
   * whose `sourceTree` stamp no longer matches its partition is read.
   * `'recompute'` (default) recomputes it transiently from the source;
   * `'serve'` yields the stored records exactly as committed.
   *
   * @see specs/behaviors/rollups.md#reads-always-correct-stamps-as-the-cache
   */
  readonly stale?: 'recompute' | 'serve';
}

/**
 * {@link Sheet.queryGeoJSON} options: {@link QueryOptions} plus the encoder's
 * projection, limit, and invalid-geometry callback.
 */
export interface GeoJSONQueryOptions extends QueryOptions, EncodeGeoJSONOptions {}

// --- Aggregation (specs/behaviors/aggregation.md) ---

/** Modifiers allowed on every aggregate form. */
export interface AggregateModifiers {
  /**
   * An equality / range filter in the `query` grammar (values and ranges; no
   * functions), applied before aggregating.
   */
  readonly where?: Record<string, unknown>;
  /** Group by this field's string form; the result becomes a table keyed by group. */
  readonly groupBy?: string;
}

/**
 * One aggregate in the grammar of specs/behaviors/aggregation.md § "Aggregate
 * forms": a declarative form (`count` / `sum` / `avg` / `min` / `max` /
 * `distinct`) or the `reduce` escape hatch, whose snippets run in the core's
 * embedded engine (never host-side), so every binding gets the same answer.
 */
export type AggregateSpec = AggregateModifiers &
  (
    | { readonly count: true }
    | { readonly sum: string }
    | { readonly avg: string }
    | { readonly min: string }
    | { readonly max: string }
    | { readonly distinct: string }
    | {
        /** Body of `(acc, record) => { … }`, called per record in canonical path order. */
        readonly reduce: string;
        /** The starting accumulator — any TOML value. */
        readonly initial: unknown;
        /** Optional body of `(acc) => { … }`, run once at the end. */
        readonly finalize?: string;
      }
  );

/** An aggregates table: result name → spec. */
export type AggregatesSpec = Readonly<Record<string, AggregateSpec>>;

/** Options for `Sheet.aggregate`. */
export interface AggregateOptions {
  /**
   * Optional AbortSignal. Checked before the call starts and before the
   * result is returned; an abort throws `signal.reason`.
   */
  readonly signal?: AbortSignal;
}

/** Does a filter carry a function predicate anywhere (nested included)? */
function filterHasFunctions(filter: RecordLike): boolean {
  for (const v of Object.values(filter)) {
    if (typeof v === 'function') return true;
    if (v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      if (filterHasFunctions(v as RecordLike)) return true;
    }
  }
  return false;
}

// --- Attachments iterator (#140) ---

/**
 * The blob handle yielded by `sheet.attachments()` — the same `BlobHandle`
 * `getAttachment` returns (`hash`, `size`, `read()`, `stream()`). Kept as a
 * named alias for consumers that imported it.
 */
export type AttachmentBlobHandle = BlobHandle;

export interface AttachmentEntry {
  readonly name: string;
  readonly mimeType: string;
  readonly blob: AttachmentBlobHandle;
}

/**
 * Value accepted by `Sheet.setAttachment` / `setAttachments`: raw bytes
 * (`Buffer` / `Uint8Array`), UTF-8 `string` content, or an already-written
 * `BlobHandle` from `repo.writeBlob` (reused by hash, no re-write).
 * See specs/behaviors/attachments.md (#234).
 */
export type AttachmentContent = string | Buffer | Uint8Array | BlobHandle;

// Minimum-viable MIME map — covers the bulk of typical attachment uses
// (images, audio, video, docs). Unknown extensions get application/octet-stream.
const MIME_BY_EXT: Readonly<Record<string, string>> = {
  // Text
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  toml: 'application/toml',
  json: 'application/json',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'application/javascript',
  ts: 'application/typescript',
  svg: 'image/svg+xml',
  // Images
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/vnd.microsoft.icon',
  tiff: 'image/tiff',
  // Audio / video
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  // Documents / archives
  pdf: 'application/pdf',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed',
};

function inferMimeType(filename: string): string {
  const dot = filename.lastIndexOf('.');
  if (dot < 0 || dot === filename.length - 1) return 'application/octet-stream';
  const ext = filename.slice(dot + 1).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}


// --- diffFrom (specs/api/sheet.md) ---

export type DiffStatus = 'added' | 'modified' | 'deleted' | 'renamed';

/** Options for `Sheet.diffFrom`. */
export interface DiffOptions {
  /** Attach BlobHandle handles for the src/dst blob hashes when set. */
  readonly blobs?: boolean;
  /** Parse src/dst TOML into records when set. */
  readonly records?: boolean;
  /** Generate an RFC 6902 JSON Patch between src and dst when set. */
  readonly patches?: boolean;
}

/**
 * One change yielded by `Sheet.diffFrom`. `srcMode`/`srcHash` are null for
 * added records; `dstMode`/`dstHash` are null for deleted records.
 *
 * The optional fields populate based on the `opts` flag passed to diffFrom:
 * - `blobs: true` → `srcBlob`/`dstBlob` (gitsheets `BlobHandle` handles)
 * - `records: true` → `src`/`dst` (parsed records)
 * - `patches: true` → `patch` (RFC 6902 array; null/empty array on no-op)
 */
export interface DiffChange<T extends RecordLike = RecordLike> {
  /** Record path relative to the sheet root, without the `.toml` suffix. */
  readonly path: string;
  readonly status: DiffStatus;
  readonly srcMode: string | null;
  readonly dstMode: string | null;
  readonly srcHash: string | null;
  readonly dstHash: string | null;
  readonly srcBlob?: BlobHandle;
  readonly dstBlob?: BlobHandle;
  readonly src?: T;
  readonly dst?: T;
  readonly patch?: readonly JsonPatchOp[];
}

interface RawDiffEntry {
  readonly status: DiffStatus;
  readonly statusChar: string;
  readonly srcMode: string | null;
  readonly dstMode: string | null;
  readonly srcHash: string | null;
  readonly dstHash: string | null;
  readonly canonicalPath: string;
}

function parseDiffTreeZ(output: string): RawDiffEntry[] {
  // `git diff-tree -z -r --no-commit-id` formats each entry as:
  //   :<srcMode> <dstMode> <srcHash> <dstHash> <statusToken>\0<srcPath>\0[<dstPath>\0]
  // The `-z` flag NUL-separates the metadata line from each path, so any
  // path with special characters in it is preserved verbatim. Status R/C
  // emits two paths; everything else emits one.
  const parts = output.split('\0');
  const out: RawDiffEntry[] = [];
  let i = 0;
  while (i < parts.length) {
    const meta = parts[i];
    if (!meta || !meta.startsWith(':')) {
      i++;
      continue;
    }
    const tokens = meta.slice(1).split(' ');
    if (tokens.length < 5) {
      i++;
      continue;
    }
    const srcMode = tokens[0]!;
    const dstMode = tokens[1]!;
    const srcHash = tokens[2]!;
    const dstHash = tokens[3]!;
    const statusToken = tokens[4]!;
    const statusChar = statusToken[0] ?? '';
    const status = mapDiffStatus(statusChar);
    if (!status) {
      i++;
      continue;
    }
    i++;
    const srcPath = parts[i++] ?? '';
    let canonicalPath = srcPath;
    if (statusChar === 'R' || statusChar === 'C') {
      const dstPath = parts[i++] ?? srcPath;
      canonicalPath = dstPath;
    }
    out.push({
      status,
      statusChar,
      srcMode: srcMode === '000000' ? null : srcMode,
      dstMode: dstMode === '000000' ? null : dstMode,
      srcHash: /^0+$/.test(srcHash) ? null : srcHash,
      dstHash: /^0+$/.test(dstHash) ? null : dstHash,
      canonicalPath,
    });
  }
  return out;
}

function mapDiffStatus(ch: string): DiffStatus | null {
  switch (ch) {
    case 'A':
      return 'added';
    case 'M':
    case 'T':
      return 'modified';
    case 'D':
      return 'deleted';
    case 'R':
    case 'C':
      return 'renamed';
    default:
      return null;
  }
}

async function readBlobAsRecord(
  gitDir: string,
  hash: string,
  format: Format,
  formatConfig: FormatConfig,
): Promise<RecordLike | null> {
  try {
    const bytes = readBlobBytes(gitDir, hash);
    if (bytes === null) return null;
    return format.parse(bytes.toString('utf8'), formatConfig);
  } catch {
    // Blob unreadable or unparsable — caller treats this as "no record".
    return null;
  }
}

function stripRecordPath(rawPath: string, root: string, extension: string): string {
  let p = rawPath;
  const cleanRoot = root.replace(/^\/+|\/+$/g, '');
  if (cleanRoot && cleanRoot !== '.' && cleanRoot !== '') {
    const prefix = `${cleanRoot}/`;
    if (p.startsWith(prefix)) p = p.slice(prefix.length);
  }
  if (p.endsWith(extension)) p = p.slice(0, -extension.length);
  return p;
}

// --- Indexing ---

export type IndexKeyFn<T extends RecordLike = RecordLike> = (
  record: T,
) => string | undefined | null;

export interface DefineIndexOptions {
  readonly unique?: boolean;
  readonly eager?: boolean;
}

interface IndexState<T extends RecordLike = RecordLike> {
  readonly name: string;
  readonly unique: boolean;
  readonly eager: boolean;
  readonly keyFn: IndexKeyFn<T>;
  built: boolean;
  treeHashAtBuild: string | null;
  uniqueMap: Map<string, T>;
  multiMap: Map<string, T[]>;
  /** What the pre-write check consults. Set by a unique index's first successful build. */
  guard?: UniqueGuard;
}

/**
 * The keys a unique index's records hold, for the pre-write check
 * (specs/behaviors/indexing.md "What a unique index guards"). Separate from
 * the lookup map so that a write can update it without reading the sheet.
 */
class UniqueGuard {
  readonly #keyByPath = new Map<string, string>();
  readonly #pathsByKey = new Map<string, readonly string[]>();

  /**
   * `at` is the state of the sheet this describes: a tree hash on a standing
   * sheet, `Transaction.sheetRevision` on a transaction-bound one. The guard is
   * stale when the sheet has moved past it; `null` is always stale.
   */
  constructor(public at: string | number | null, from?: UniqueGuard) {
    if (from === undefined) return;
    this.#keyByPath = new Map(from.#keyByPath);
    this.#pathsByKey = new Map(from.#pathsByKey);
  }

  /** `path` now holds a record with this key; `undefined`: no record, or one left out of the index. */
  set(path: string, key: string | undefined): void {
    const old = this.#keyByPath.get(path);
    if (old === key) return;
    if (old !== undefined) {
      const rest = this.holders(old).filter((p) => p !== path);
      if (rest.length > 0) this.#pathsByKey.set(old, rest);
      else this.#pathsByKey.delete(old);
      this.#keyByPath.delete(path);
    }
    if (key === undefined) return;
    this.#keyByPath.set(path, key);
    this.#pathsByKey.set(key, [...this.holders(key), path]);
  }

  clear(): void {
    this.#keyByPath.clear();
    this.#pathsByKey.clear();
  }

  holders(key: string): readonly string[] {
    return this.#pathsByKey.get(key) ?? [];
  }
}

function indexKeyOf<T extends RecordLike>(state: IndexState<T>, record: T): string | undefined {
  const key = state.keyFn(record);
  return key === undefined || key === null ? undefined : String(key);
}

// --- Titles ---

type CompiledTitle = InstanceType<typeof addon.CompiledTitle>;

/** A sheet's title index (specs/behaviors/titles.md "The title index"). */
interface TitleIndex {
  /** What the titles were made with: the config object is one per config blob. */
  readonly config: SheetConfig;
  /** The read tree listed; `null` for a transaction's, which moves. */
  readonly tree: string | null;
  readonly titles: ReadonlyMap<string, RecordTitle>;
  /**
   * The title each listed record blob's content gives, `null` when it gives
   * none and the key stands in. Blobs that leave the sheet leave this map.
   */
  readonly byBlob: ReadonlyMap<string, RecordTitle | null>;
}

/** How a message names a record: `ihollow (Hollowbrook, Ines)`, or the key alone. */
export function recordLabel(key: string, title: string | undefined): string {
  return title === undefined || title === key ? key : `${key} (${title})`;
}

// --- Sheet class ---

export interface SheetConstructorOptions<T extends RecordLike = RecordLike> {
  readonly repo: Repository;
  readonly name: string;
  readonly configPath: string;
  readonly transaction?: Transaction;
  /**
   * Non-transactional snapshot: the tree hash reads (config, query, diff,
   * attachments) resolve against. Captured at open time. Absent for tx-bound
   * sheets, which read the in-progress tree through the core transaction.
   */
  readonly readRef?: string;
  /**
   * Non-transactional: the record base path relative to the repo root, sourced
   * from the `openSheet({ root })` option. Combined with `config.root`/`prefix`.
   */
  readonly dataBase?: string;
  /** Consumer-supplied Standard Schema validator; runs after JSON Schema. */
  readonly validator?: StandardSchemaV1<unknown, T>;
  /**
   * Optional sub-prefix under the sheet's `config.root`. Records read/written
   * by this Sheet live at `<config.root>/<prefix>/<rendered-path>.toml`. See
   * specs/api/cli.md and #148.
   */
  readonly prefix?: string;
  /**
   * Non-transactional: the ref this sheet is pinned to (`openSheet({ ref })`).
   * A pinned sheet is read-only, is not registered for the repository's
   * auto-refresh / `repo.refresh()`, and re-resolves this ref only on an
   * explicit `refresh()`. See specs/behaviors/freshness.md "Ref-pinned sheets".
   */
  readonly pinnedRef?: string;
}

export class Sheet<T extends RecordLike = RecordLike> {
  readonly #repo: Repository;
  readonly #name: string;
  readonly #configPath: string;
  readonly #transaction: Transaction | undefined;
  /**
   * Non-transactional read snapshot — mutable: rebound to the default
   * branch's current tree by the owning Repository's refresh/auto-refresh, or by
   * {@link refresh}. See specs/behaviors/freshness.md.
   */
  #readRef: string | undefined;
  readonly #dataBase: string;
  readonly #validator: StandardSchemaV1<unknown, T> | undefined;
  readonly #prefix: string;
  readonly #pinnedRef: string | undefined;
  readonly #indexes = new Map<string, IndexState<T>>();
  /**
   * A standing sheet's guarded unique indexes as they stand inside a
   * transaction it writes in, by index name. Shared by its writes there.
   */
  readonly #txIndexes = new WeakMap<Transaction, Map<string, IndexState<T>>>();
  // The core sort plan compiled for this sheet's current config — its own
  // engine, never shared with another Sheet (or repository).
  #sortPlan: { config: SheetConfig; plan: CompiledSortPlan } | undefined;
  #titler: { config: SheetConfig; compiled: CompiledTitle } | undefined;
  #titleIndex: TitleIndex | undefined;
  #configPromise: Promise<SheetConfig> | undefined;
  /** Set by {@link verifyContract} on a successful `openSheet({ contract })`. */
  #contractVerification: ConformanceReport | undefined;
  /** The contract options this sheet was opened with, kept for drift re-checks. */
  #contractOptions: OpenSheetContractOptions | undefined;
  /**
   * Incremented on every {@link rebindReadTree}; a lazy drift re-check
   * captures it and bails if it's stale by the time the (async) re-verify
   * settles, so a burst of rebinds can't invoke `onDrift` out of order or
   * pile up overlapping re-checks.
   */
  #driftToken = 0;

  constructor(opts: SheetConstructorOptions<T>) {
    this.#repo = opts.repo;
    this.#name = opts.name;
    this.#configPath = opts.configPath;
    this.#transaction = opts.transaction;
    this.#readRef = opts.readRef;
    this.#dataBase = (opts.dataBase ?? '').replace(/^\/+|\/+$/g, '');
    this.#validator = opts.validator;
    this.#prefix = (opts.prefix ?? '').replace(/^\/+|\/+$/g, '');
    this.#pinnedRef = opts.pinnedRef;
    if (this.#transaction === undefined && this.#pinnedRef === undefined) {
      // Participate in the freshness model: the Repository rebinds every live
      // non-tx sheet after each of its own commits, and on repo.refresh().
      // A ref-pinned sheet stays out: its snapshot moves only on its own
      // refresh() (specs/behaviors/freshness.md "Ref-pinned sheets").
      this.#repo.registerSheet(this as unknown as Sheet);
    }
  }

  /** The ref this sheet is pinned to (`openSheet({ ref })`), or `undefined` for a live sheet. */
  get pinnedRef(): string | undefined {
    return this.#pinnedRef;
  }

  /** The git dir this sheet reads/writes through. */
  get #gitDir(): string {
    return this.#repo.gitDir;
  }

  /** The tree ref config/reads resolve against (tx parent, or the open snapshot). */
  #configTreeRef(): string {
    if (this.#transaction !== undefined) {
      // No parent commit: an orphan or an unborn branch — the tx starts empty.
      return this.#transaction.parentCommitHash ?? EMPTY_TREE_HASH;
    }
    return this.#readRef ?? EMPTY_TREE_HASH;
  }

  /**
   * Every validation layer, host-side, ahead of the core's write pipeline
   * (specs/behaviors/validation.md "Order"): the persisted ones through
   * {@link #persistedIssues}, then `validator`. `persisted` carries issues
   * already computed for a batch.
   */
  async #validateHostSide(
    record: RecordLike,
    validator: StandardSchemaV1<unknown, T> | undefined,
    persisted?: readonly CoreValidationIssue[],
  ): Promise<RecordLike> {
    return (await validateRecordWith({
      record,
      persistedIssues: (r) => [...(persisted ?? this.#persistedIssues([r])[0]!)],
      validator,
    })) as RecordLike;
  }

  /**
   * The persisted layers over `records`: this sheet's effective schema
   * (contracts and schema files included), then its effective checks. They
   * run in the core sheet opened where the config was read — the
   * transaction's tree for a tx-bound sheet, the read tree otherwise.
   */
  #persistedIssues(records: readonly RecordLike[]): CoreValidationIssue[][] {
    if (this.#transaction !== undefined) {
      this.#ensureCoreSheetOpened();
      const coreTx = this.#transaction.coreTx;
      return records.map((r) => callCore(() => coreTx.validateRecord(this.#name, r)));
    }
    return callCore(() =>
      addon.validateSheetRecords(
        this.#gitDir,
        this.#configTreeRef(),
        this.#name,
        this.#configPath,
        openRootFromConfigPath(this.#configPath),
        this.#prefix,
        records as RecordLike[],
      ),
    );
  }

  /** The generated ids a create of each record would get, `{}` for one left alone. */
  #generated(
    records: readonly RecordLike[],
    previousPaths: Array<string | undefined>,
  ): Array<Record<string, string>> {
    if (this.#transaction !== undefined) {
      this.#ensureCoreSheetOpened();
      const coreTx = this.#transaction.coreTx;
      return callCore(() => coreTx.generateFields(this.#name, records as RecordLike[], previousPaths));
    }
    return callCore(() =>
      addon.generateFields(
        this.#gitDir,
        this.#configTreeRef(),
        this.#name,
        this.#configPath,
        openRootFromConfigPath(this.#configPath),
        this.#prefix,
        records as RecordLike[],
        previousPaths,
      ),
    );
  }

  /** Open this sheet in the bound core transaction (idempotent). Tx-bound only. */
  #ensureCoreSheetOpened(): void {
    this.#transaction!.openCoreSheet(this.#name, this.#configPath, this.#prefix);
  }

  /**
   * The effective tree path where this sheet's records live, formed by
   * joining `config.root` and the optional `prefix`. Normalized; never has
   * leading/trailing slashes.
   */
  #effectiveRoot(config: SheetConfig): string {
    const root = config.root.replace(/^\/+|\/+$/g, '');
    if (!this.#prefix) return root;
    return joinTreePath(root, this.#prefix);
  }

  /** Options to forward when delegating into a `tx.sheet(name, opts)` call. */
  #txDelegateOpts(): { prefix?: string } {
    return this.#prefix ? { prefix: this.#prefix } : {};
  }

  /** Resolve the active `Format` for this sheet's storage type. */
  #getFormat(config: SheetConfig): Format {
    return getFormat(config.format.type);
  }

  get name(): string {
    return this.#name;
  }

  get configPath(): string {
    return this.#configPath;
  }

  /** True if this Sheet is bound to a transaction's private tree. */
  get isTransactionBound(): boolean {
    return this.#transaction !== undefined;
  }

  /**
   * The result of consumer-side contract verification, when this sheet was
   * opened with `openSheet(name, { contract })` — `{ name, rung, tree }`, per
   * specs/api/repository.md. `undefined` when no `contract` option was given.
   * See specs/behaviors/contracts.md "Consumer verification".
   */
  get contractVerification(): ConformanceReport | undefined {
    return this.#contractVerification;
  }

  /**
   * @internal — run consumer-side contract verification (the two-rung
   * ladder) against this sheet's current read snapshot and set
   * {@link contractVerification} on success. Called by
   * `Repository.openSheet({ contract })` before the handle is returned to the
   * consumer. Throws `ContractError('contract_unsatisfied')` on failure —
   * both rungs missed (`verify` mode), or the one attempted rung missed
   * (`declared`/`structural` mode).
   */
  async verifyContract(opts: OpenSheetContractOptions): Promise<void> {
    this.#contractOptions = opts;
    const treeRef = this.#configTreeRef();
    const report = this.#runVerify(opts, treeRef);
    this.#contractVerification = { ...report, tree: treeRef };
  }

  /** Run the napi verification call once against `treeRef`. Typed errors propagate via `callCore`. */
  #runVerify(
    opts: OpenSheetContractOptions,
    treeRef: string,
  ): Omit<ConformanceReport, 'tree'> {
    const raw = callCore(() =>
      addon.verifySheetContract(
        this.#gitDir,
        treeRef,
        this.#name,
        this.#configPath,
        this.#dataBase,
        this.#prefix,
        opts.schema as never,
        opts.format,
        opts.mode,
      ),
    );
    return {
      name: raw.name,
      rung: raw.rung as 'declared' | 'structural',
      conforming: raw.conforming,
      // The generated addon type widens `source` to `string`; narrow it back
      // to the wire union `ValidationIssue` promises.
      issues: raw.issues.map((issue) => ({
        ...issue,
        source: issue.source as ValidationIssue['source'],
      })),
    };
  }

  /**
   * Advisory drift re-check (specs/behaviors/contracts.md "Consumer
   * verification": "re-verification is advisory, not blocking"): fired
   * (never awaited by the caller) after a rebind moves a rung-2
   * (structural-verified) sheet to a new tree, when the consumer registered
   * `onDrift`. Reads are never gated on this — a throw here is swallowed
   * after invoking `onDrift` with the regressed report; a success (still
   * conforming) is silently a no-op.
   */
  #checkDriftAfterRebind(tree: string): void {
    const verification = this.#contractVerification;
    const opts = this.#contractOptions;
    const onDrift = opts?.onDrift;
    if (verification === undefined || opts === undefined || onDrift === undefined) return;
    if (verification.rung !== 'structural') return; // rung-1 holds by construction, forever
    const token = ++this.#driftToken;
    void Promise.resolve().then(() => {
      if (token !== this.#driftToken) return; // superseded by a later rebind
      try {
        const report = this.#runVerify(opts, tree);
        this.#contractVerification = { ...report, tree };
        // Still conforming — not a regression, nothing to signal.
      } catch (err) {
        if (token !== this.#driftToken) return;
        if (err instanceof ContractError) {
          onDrift({
            name: verification.name,
            rung: verification.rung,
            tree,
            conforming: false,
            issues: err.issues ?? [],
          });
        }
        // A non-ContractError (e.g. a transient read failure) is not a
        // conformance signal — swallow it; drift is advisory, never fatal.
      }
    });
  }

  /**
   * Rebind this sheet's read snapshot to the current tree of the
   * repository's default branch (specs/behaviors/default-branch.md).
   * Only this sheet — the "did my row land?" primitive; use `repo.refresh()`
   * or `store.refresh()` to rebind every open sheet at once. Not needed after
   * this repository's own `repo.transact` (a successful commit
   * auto-refreshes). See specs/behaviors/freshness.md.
   *
   * Throws TypeError on a transaction-bound sheet — those read the
   * transaction's private in-progress tree and are never rebound.
   */
  async refresh(): Promise<void> {
    if (this.#transaction !== undefined) {
      throw new TypeError(
        'Sheet.refresh() is not available on a transaction-bound Sheet — it reads the transaction’s private tree',
      );
    }
    // A pinned sheet re-resolves its own ref (a branch catches up with its
    // tip; a commit/tree hash resolves to the same tree), never the default branch.
    const tree =
      this.#pinnedRef !== undefined
        ? await this.#repo.resolveTreeForRef(this.#pinnedRef)
        : await this.#repo.currentReadTree();
    this.rebindReadTree(tree);
  }

  /**
   * @internal — swap the read snapshot to `tree` and lazily re-derive
   * everything downstream: the memoized config drops (re-read from the new
   * tree on next access) and index builds invalidate via the existing
   * `treeHashAtBuild` comparison in `#ensureIndexBuilt` (a unique index's
   * guard, via its own `at`). No-op when the tree
   * hasn't moved, or on a transaction-bound sheet.
   *
   * For a rung-2 (structural) contract-verified sheet with an `onDrift`
   * callback, also schedules a lazy, advisory re-verification against the new
   * tree (specs/behaviors/contracts.md "Consumer verification") — never
   * awaited here, never blocking this call or subsequent reads.
   */
  rebindReadTree(tree: string): void {
    if (this.#transaction !== undefined) return;
    if (this.#readRef === tree) return;
    this.#readRef = tree;
    this.#configPromise = undefined;
    this.#checkDriftAfterRebind(tree);
  }

  async readConfig(): Promise<SheetConfig> {
    // A Sheet reads a stable snapshot tree ref (rebound only via
    // rebindReadTree, which resets this memo), so config is memoized to avoid
    // a `git rev-parse` per call on hot write/query loops.
    if (this.#configPromise === undefined) {
      this.#configPromise =
        this.#transaction !== undefined
          ? this.#loadTxConfig()
          : loadConfig(this.#gitDir, this.#configTreeRef(), this.#configPath);
    }
    return this.#configPromise;
  }

  /**
   * A tx-bound sheet's config comes from the transaction's private tree —
   * configs staged earlier in the same transaction included (an orphan
   * transaction has nothing else). Opening the core sheet first runs the
   * core's open-time validation on that tree and throws the typed errors
   * (config_missing, contract and template-coherence failures).
   * See specs/api/transaction.md "Read isolation".
   */
  async #loadTxConfig(): Promise<SheetConfig> {
    this.#ensureCoreSheetOpened();
    const entry = callCore(() => this.#transaction!.coreTx.readFile(this.#configPath));
    if (entry == null) {
      throw new ConfigError('config_missing', `sheet config not found at ${this.#configPath}`);
    }
    return parseConfigEntry(entry, this.#configPath, () => {});
  }

  /** Same as readConfig — config is cached by config-blob hash anyway. */
  async getCachedConfig(): Promise<SheetConfig> {
    return this.readConfig();
  }

  /** Async iterator over records matching the filter. */
  async *query(filter: QueryFilter<T> = {}, opts: QueryOptions = {}): AsyncGenerator<T> {
    if (typeof filter === 'function') {
      throw new TypeError('Sheet.query() does not accept a function — pass a filter object');
    }
    assertWellFormedOperators(filter as RecordLike);

    const { signal } = opts;
    // Aborted-before-call: throw immediately, no I/O.
    if (signal?.aborted) throwAborted(signal);

    const config = await this.readConfig();
    const format = this.#getFormat(config);
    const withBody = opts.withBody ?? true;
    const bodyField = config.format.body;
    // Guard: if the consumer asked for body-less reads but their filter
    // references the body field, we'd silently match zero records. Fail
    // loudly at query start instead.
    if (!withBody && bodyField !== undefined && bodyField in (filter as RecordLike)) {
      throw new TypeError(
        `Sheet.query: filter references body field ${JSON.stringify(bodyField)} while withBody: false — bodies aren't loaded so the filter would match nothing`,
      );
    }

    // Route the tree walk + record decode through the core. Function-valued
    // filter predicates can't cross the FFI, so they're stripped from the core
    // filter and re-applied host-side by queryMatches.
    const gitDir = this.#gitDir;
    const coreFilter = stripFilterFunctions(filter as RecordLike);

    let rows: Array<{ path: string; record: RecordLike }>;
    if (config.rollup !== undefined) {
      // A rollup sheet reads through its source (specs/behaviors/rollups.md
      // "Reads"): stamped records served, stale partitions recomputed.
      rows = this.#rollupRows(coreFilter, opts.stale);
    } else if (this.#transaction !== undefined) {
      // Tx-bound: query the in-progress private tree through the core —
      // pruned by the path template and format-aware, exactly like the
      // committed-ref path (specs/api/transaction.md "Read isolation"). The
      // full filter (including functions) is re-applied host-side below.
      this.#ensureCoreSheetOpened();
      rows = callCore(() =>
        this.#transaction!.coreTx.query(this.#name, coreFilter, withBody),
      ) as Array<{ path: string; record: RecordLike }>;
    } else {
      // Non-tx: resolve against the open-time snapshot ref.
      const treeRef = this.#readRef ?? EMPTY_TREE_HASH;
      const base = joinTreePath(this.#dataBase, this.#effectiveRoot(config));
      // The core prunes, reads, decodes (format-aware: TOML, or markdown
      // frontmatter with/without the body), and literal-filters in one call —
      // no per-candidate blob fetch host-side (specs/rust-core.md).
      rows = callCore(() =>
        addon.recordQuery(
          gitDir,
          treeRef,
          base,
          config.path,
          coreFilter,
          format.extension,
          bodyField ?? null,
          config.format.title ?? null,
          withBody,
        ),
      ) as Array<{ path: string; record: RecordLike }>;
    }

    for (const { path: recordPath, record } of rows) {
      if (signal?.aborted) throwAborted(signal);
      (record as Record<symbol, unknown>)[RECORD_SHEET_KEY] = this.#name;
      (record as Record<symbol, unknown>)[RECORD_PATH_KEY] = recordPath;
      if (!queryMatches(filter as RecordLike, record as RecordLike)) continue;
      yield record as T;
    }
  }

  async queryFirst(
    filter: QueryFilter<T> = {},
    opts: QueryOptions = {},
  ): Promise<T | undefined> {
    for await (const record of this.query(filter, opts)) {
      return record;
    }
    return undefined;
  }

  async queryAll(filter: QueryFilter<T> = {}, opts: QueryOptions = {}): Promise<T[]> {
    const results: T[] = [];
    for await (const record of this.query(filter, opts)) {
      results.push(record);
    }
    return results;
  }

  /**
   * Count records without materializing them. For the common case of counting
   * every record (an empty filter, outside a transaction), this walks the tree
   * for candidate paths and counts them — no record is parsed or decoded, so it
   * is O(records) tree entries rather than O(records) full parses. Any filter
   * (value or function predicate) or a tx-bound sheet falls back to a body-less
   * `query` scan so the count still honors the filter, just without the fast
   * path.
   */
  async count(filter: QueryFilter<T> = {}): Promise<number> {
    if (typeof filter === 'function') {
      throw new TypeError('Sheet.count() does not accept a function — pass a filter object');
    }
    // Fast path: no filter at all + not tx-bound → count candidate paths only.
    // (A rollup sheet always reads through its source.)
    const countConfig = await this.readConfig();
    if (
      Object.keys(filter as object).length === 0 &&
      this.#transaction === undefined &&
      countConfig.rollup === undefined
    ) {
      const config = countConfig;
      const format = this.#getFormat(config);
      const treeRef = this.#readRef ?? EMPTY_TREE_HASH;
      const base = joinTreePath(this.#dataBase, this.#effectiveRoot(config));
      const candidates = callCore(() =>
        addon.recordQueryCandidates(this.#gitDir, treeRef, base, config.path, {}, format.extension),
      ) as string[];
      return candidates.length;
    }
    // Filtered / tx-bound: scan body-less and count matches (honors the filter).
    let n = 0;
    for await (const _ of this.query(filter, { withBody: false })) n++;
    return n;
  }

  /**
   * Ad-hoc aggregation (specs/behaviors/aggregation.md § "Ad-hoc
   * aggregation"): one value per named aggregate, computed in the core over
   * the records matching `filter` — pruned by the path template like `query`,
   * read body-less, folded in canonical path order. Nothing is persisted.
   *
   * `filter` takes everything `query` does. Function predicates can't cross
   * the FFI, so when the filter carries any, the matching record paths are
   * collected host-side first and the core folds over its own reads of
   * exactly those records (so the fold never sees the host's lossy number
   * projection). Works on a tx-bound sheet against the private tree.
   *
   * Throws `TypeError` for a malformed spec or a body-field reference,
   * `AggregationError` (`aggregation_failed`) for a data-dependent failure.
   */
  async aggregate(
    filter: QueryFilter<T> | undefined,
    aggregates: AggregatesSpec,
    opts: AggregateOptions = {},
  ): Promise<Record<string, unknown>> {
    if (typeof filter === 'function') {
      throw new TypeError('Sheet.aggregate() does not accept a function filter — pass a filter object');
    }
    if (aggregates === null || typeof aggregates !== 'object' || Array.isArray(aggregates)) {
      throw new TypeError('Sheet.aggregate: aggregates must be an object mapping result names to specs');
    }
    const fullFilter = (filter ?? {}) as RecordLike;
    assertWellFormedOperators(fullFilter);

    const { signal } = opts;
    if (signal?.aborted) throwAborted(signal);

    const config = await this.readConfig();
    const format = this.#getFormat(config);
    const bodyField = config.format.body;
    if (bodyField !== undefined && bodyField in fullFilter) {
      throw new TypeError(
        `Sheet.aggregate: filter references body field ${JSON.stringify(bodyField)} — aggregates read records body-less`,
      );
    }

    // Host-side predicates admit records first; the core folds over exactly
    // those paths (re-read in the core).
    let paths: string[] | null = null;
    if (filterHasFunctions(fullFilter)) {
      paths = [];
      const q = signal !== undefined ? { withBody: false, signal } : { withBody: false };
      for await (const record of this.query(filter, q)) {
        paths.push((record as Record<symbol, unknown>)[RECORD_PATH_KEY] as string);
      }
    }
    const coreFilter = stripFilterFunctions(fullFilter);
    if (signal?.aborted) throwAborted(signal);

    let result: Record<string, unknown>;
    if (this.#transaction !== undefined) {
      this.#ensureCoreSheetOpened();
      result = callCore(() =>
        this.#transaction!.coreTx.aggregate(this.#name, coreFilter, aggregates, paths),
      ) as Record<string, unknown>;
    } else if (config.rollup !== undefined) {
      // A rollup sheet folds over its read-through records, not the stored
      // (possibly stale) bytes (specs/behaviors/rollups.md "Reads").
      result = callCore(() =>
        addon.rollupAggregate(
          this.#gitDir,
          this.#readRef ?? EMPTY_TREE_HASH,
          this.#name,
          this.#configPath,
          openRootFromConfigPath(this.#configPath),
          this.#prefix,
          coreFilter,
          aggregates,
          paths,
        ),
      ) as Record<string, unknown>;
    } else {
      const treeRef = this.#readRef ?? EMPTY_TREE_HASH;
      const base = joinTreePath(this.#dataBase, this.#effectiveRoot(config));
      result = callCore(() =>
        addon.recordAggregate(
          this.#gitDir,
          treeRef,
          this.#name,
          base,
          config.path,
          coreFilter,
          aggregates,
          format.extension,
          bodyField ?? null,
          config.format.title ?? null,
          paths,
        ),
      ) as Record<string, unknown>;
    }
    if (signal?.aborted) throwAborted(signal);
    return result;
  }

  /**
   * Read the one record stored at `path` — the rendered path-template result
   * (no extension), the same string `query` annotates on each record — with a
   * single blob read and no tree walk. `undefined` when nothing (or a subtree
   * / attachment file) lives there. Honors `opts.withBody` like `query`. On a
   * transaction-bound sheet reads the private tree, so a record staged
   * earlier in the same handler is visible.
   *
   * @see specs/api/sheet.md#sheetgetpath-opts
   */
  async get(path: string, opts: Pick<QueryOptions, 'withBody' | 'stale'> = {}): Promise<T | undefined> {
    const config = await this.readConfig();
    const withBody = opts.withBody ?? true;
    let record: RecordLike | undefined;
    if (config.rollup !== undefined) {
      // Read through the source (specs/behaviors/rollups.md "Reads").
      const stale = opts.stale ?? 'recompute';
      let found: RecordLike | null | undefined;
      if (this.#transaction !== undefined) {
        this.#ensureCoreSheetOpened();
        found = callCore(() =>
          this.#transaction!.coreTx.readRecord(this.#name, path, true, stale),
        ) as RecordLike | null | undefined;
      } else {
        found = callCore(() =>
          addon.rollupGet(
            this.#gitDir,
            this.#readRef ?? EMPTY_TREE_HASH,
            this.#name,
            this.#configPath,
            openRootFromConfigPath(this.#configPath),
            this.#prefix,
            path,
            stale,
          ),
        ) as RecordLike | null | undefined;
      }
      if (found === null || found === undefined) return undefined;
      record = found;
      (record as Record<symbol, unknown>)[RECORD_SHEET_KEY] = this.#name;
      (record as Record<symbol, unknown>)[RECORD_PATH_KEY] = path;
    } else if (this.#transaction !== undefined) {
      this.#ensureCoreSheetOpened();
      const found = callCore(() =>
        this.#transaction!.coreTx.readRecord(this.#name, path, withBody),
      ) as RecordLike | null | undefined;
      if (found === null || found === undefined) return undefined;
      record = found;
      (record as Record<symbol, unknown>)[RECORD_SHEET_KEY] = this.#name;
      (record as Record<symbol, unknown>)[RECORD_PATH_KEY] = path;
    } else {
      const format = this.#getFormat(config);
      const fullPath = joinTreePath(
        this.#dataBase,
        this.#effectiveRoot(config),
        `${path}${format.extension}`,
      );
      const text = await readTreeBlobText(this.#gitDir, this.#configTreeRef(), fullPath);
      if (text === null) return undefined;
      record = this.#readRecordFromText(text, path, config, { headerOnly: !withBody });
    }
    return record as T;
  }

  /**
   * Hydrate a body-less record returned by `query`/`findByIndex` with its
   * full body. Re-reads the record blob at the path annotation symbol and
   * returns a fresh record with the body field populated.
   *
   * For TOML sheets (no body concept) this returns the input record
   * unchanged after a fresh parse. For markdown/mdx sheets the body field
   * is populated from the on-disk blob.
   *
   * @see specs/behaviors/content-types.md#lazy-body-loading
   */
  async loadBody(record: T): Promise<T> {
    const recordPath = (record as Record<symbol, unknown>)[RECORD_PATH_KEY];
    if (typeof recordPath !== 'string') {
      throw new TypeError(
        `Sheet.loadBody: record is missing the path annotation (RECORD_PATH_KEY) — did it come from query()?`,
      );
    }
    const config = await this.readConfig();
    const format = this.#getFormat(config);
    const treeRef = this.#configTreeRef();
    const fullPath = joinTreePath(
      this.#dataBase,
      this.#effectiveRoot(config),
      `${recordPath}${format.extension}`,
    );
    const text = await readTreeBlobText(this.#gitDir, treeRef, fullPath);
    if (text === null) {
      throw new NotFoundError(
        'record_not_found',
        `Sheet.loadBody: no record blob at ${fullPath}`,
      );
    }
    return (await this.#readRecordFromText(text, recordPath, config)) as T;
  }

  /**
   * Async iterator of changes between `srcCommitHash` and the current tree,
   * scoped to this sheet's root. `srcCommitHash` accepts a commit hash, a
   * tree hash, or a ref name; if omitted it defaults to the empty tree
   * (every current record yields `status: 'added'`).
   *
   * Currently scoped to `*.toml` entries — attachment-blob diffs are
   * out-of-scope for v1.1.
   *
   * See specs/api/sheet.md#diffFrom and specs/behaviors/attachments.md.
   */
  async *diffFrom(
    srcCommitHash?: string | null,
    opts: DiffOptions = {},
  ): AsyncGenerator<DiffChange<T>> {
    const config = await this.readConfig();
    // TOML sheets: the core computes the whole rename-aware diff from the
    // canonical bytes — so datetime field changes and int-vs-float distinctions
    // surface in the patch (they're lost once a record is parsed into a JS
    // object, where every number is a float and Dates compare by identity).
    // Format-aware sheets fall back to the git-porcelain tree diff, since the
    // core's ref diff parses blobs as TOML.
    if (config.format.type === 'toml') {
      yield* this.#diffFromCore(config, srcCommitHash ?? EMPTY_TREE_HASH, opts);
      return;
    }
    yield* this.#diffFromGit(config, srcCommitHash, opts);
  }

  /** TOML diff computed in the core (`diffRecords`) — rename-aware, byte-faithful. */
  async *#diffFromCore(
    config: SheetConfig,
    srcRef: string,
    opts: DiffOptions,
  ): AsyncGenerator<DiffChange<T>> {
    const gitDir = this.#gitDir;
    const format = this.#getFormat(config);
    const base = joinTreePath(this.#dataBase, this.#effectiveRoot(config));
    const dstTreeHash = this.#configTreeRef();

    const diffs = callCore(() =>
      addon.diffRecords(gitDir, srcRef, dstTreeHash, base, format.extension),
    ) as unknown as Array<{
      path: string;
      status: DiffStatus;
      previousPath: string | null;
      srcHash: string | null;
      dstHash: string | null;
      src: RecordLike | null;
      dst: RecordLike | null;
      patch: JsonPatchOp[];
    }>;

    for (const d of diffs) {
      // Config blobs live under the sheet root when root = '.'; they're not records.
      if (d.path.startsWith('.gitsheets/')) continue;
      const change: Record<string, unknown> = {
        path: d.path,
        status: d.status,
        srcMode: d.srcHash ? '100644' : null,
        dstMode: d.dstHash ? '100644' : null,
        srcHash: d.srcHash,
        dstHash: d.dstHash,
      };
      if (opts.blobs) {
        if (d.srcHash) change['srcBlob'] = makeBlobHandle(gitDir, d.srcHash, '100644');
        if (d.dstHash) change['dstBlob'] = makeBlobHandle(gitDir, d.dstHash, '100644');
      }
      if (opts.records) {
        if (d.src !== null) change['src'] = d.src;
        if (d.dst !== null) change['dst'] = d.dst;
      }
      if (opts.patches) {
        change['patch'] = d.patch;
      }
      yield change as unknown as DiffChange<T>;
    }
  }

  async *#diffFromGit(
    config: SheetConfig,
    srcCommitHash: string | null | undefined,
    opts: DiffOptions,
  ): AsyncGenerator<DiffChange<T>> {
    const gitDir = this.#gitDir;
    const srcRef = srcCommitHash ?? EMPTY_TREE_HASH;
    const dstTreeHash = this.#configTreeRef();

    const args = ['diff-tree', '-z', '-r', '-M', '--no-commit-id', srcRef, dstTreeHash];
    const effectiveRoot = joinTreePath(this.#dataBase, this.#effectiveRoot(config));
    if (effectiveRoot && effectiveRoot !== '.') {
      args.push('--', effectiveRoot);
    }

    let stdout: string;
    try {
      const result = await exec('git', args, {
        cwd: gitDir,
        env: gitEnv(gitDir),
        maxBuffer: 64 * 1024 * 1024,
      });
      stdout = result.stdout;
    } catch (err) {
      throw new RefError(
        'ref_not_found',
        `Sheet.diffFrom: git diff-tree failed for src=${srcRef} dst=${dstTreeHash}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    const format = this.#getFormat(config);
    const entries = parseDiffTreeZ(stdout);
    for (const entry of entries) {
      // Scope to record files for this sheet's storage format. Attachments
      // (any extension), hidden files, and `.gitsheets/` config blobs are
      // filtered out — they're not records.
      if (!entry.canonicalPath.endsWith(format.extension)) continue;
      if (entry.canonicalPath.startsWith('.gitsheets/')) continue;

      const recordPath = stripRecordPath(
        entry.canonicalPath,
        joinTreePath(this.#dataBase, this.#effectiveRoot(config)),
        format.extension,
      );

      const change: Record<string, unknown> = {
        path: recordPath,
        status: entry.status,
        srcMode: entry.srcMode,
        dstMode: entry.dstMode,
        srcHash: entry.srcHash,
        dstHash: entry.dstHash,
      };

      if (opts.blobs) {
        if (entry.srcHash) {
          change['srcBlob'] = makeBlobHandle(gitDir, entry.srcHash, entry.srcMode ?? '100644');
        }
        if (entry.dstHash) {
          change['dstBlob'] = makeBlobHandle(gitDir, entry.dstHash, entry.dstMode ?? '100644');
        }
      }

      if (opts.records || opts.patches) {
        const src = entry.srcHash
          ? await readBlobAsRecord(gitDir, entry.srcHash, format, config.format)
          : null;
        const dst = entry.dstHash
          ? await readBlobAsRecord(gitDir, entry.dstHash, format, config.format)
          : null;
        if (opts.records) {
          if (src !== null) change['src'] = src;
          if (dst !== null) change['dst'] = dst;
        }
        if (opts.patches) {
          // rfc6902 treats undefined/null specially. For added: src is null,
          // dst is the object → patch is a single `add` op. For deleted: src
          // is the object, dst is null → patch is a single `remove` op. For
          // modified: a sequence of ops describing the diff.
          change['patch'] = rfc6902CreatePatch(src, dst);
        }
      }

      yield change as unknown as DiffChange<T>;
    }
  }

  async pathForRecord(record: T): Promise<string> {
    const config = await this.readConfig();
    return Template.fromString(config.path).render(record as RecordLike);
  }

  /**
   * What to call `record` when showing it to a person, and which source said
   * so: the sheet's `title` template, else the level-one heading a markdown
   * body opens with, else the record's key. The record need not be stored. A
   * markdown record read without its body has the body read when its title
   * may depend on it. See specs/behaviors/titles.md.
   */
  async titleOf(record: T): Promise<RecordTitle> {
    const config = await this.readConfig();
    const key = recordPathOf(record);
    const title = this.#titleSync(config, record as RecordLike, key);
    const body = config.format.body;
    if (title.source !== 'key' || body === undefined || key === undefined || body in record) return title;
    const whole = await this.get(key);
    return whole === undefined ? title : this.#titleSync(config, whole as RecordLike, key);
  }

  /**
   * The fields the sheet's `title` template names, in template order; empty
   * when it declares none. Inside an expression this is a scan for
   * identifiers, which may list a word that is no field.
   */
  async titleFields(): Promise<string[]> {
    return this.#compiledTitle(await this.readConfig()).fieldNames();
  }

  /**
   * The title index: every record's title by key, in key order. Kept like the
   * sheet's other indexes, in memory and for the tree it was read from; when
   * the tree moves, only records whose bytes changed are read again.
   * See specs/behaviors/titles.md "The title index".
   */
  async titles(): Promise<ReadonlyMap<string, RecordTitle>> {
    // Taken before the await, with the config of this same tree.
    const readRef = this.#readRef ?? EMPTY_TREE_HASH;
    const tree = this.#transaction === undefined ? readRef : null;
    const config = await this.readConfig();
    const last = this.#titleIndex?.config === config ? this.#titleIndex : undefined;
    if (last !== undefined && tree !== null && last.tree === tree) return last.titles;

    const titles = new Map<string, RecordTitle>();
    if (config.rollup !== undefined) {
      // Read through the source: a record here may be no stored blob.
      for await (const record of this.query()) {
        const key = recordPathOf(record)!;
        titles.set(key, this.#titleSync(config, record as RecordLike, key));
      }
      return titles;
    }

    const known = [...(last?.byBlob.keys() ?? [])];
    const entries = callCore(() => {
      if (this.#transaction !== undefined) {
        this.#ensureCoreSheetOpened();
        return this.#transaction.coreTx.titles(this.#name, known);
      }
      return addon.recordTitles(
        this.#gitDir,
        readRef,
        joinTreePath(this.#dataBase, this.#effectiveRoot(config)),
        config.path,
        config.title ?? null,
        this.#getFormat(config).extension,
        config.format.body ?? null,
        config.format.title ?? null,
        known,
      );
    });
    const byBlob = new Map<string, RecordTitle | null>();
    for (const { path, blob, title } of entries) {
      const made = (title as RecordTitle | null | undefined) ?? last?.byBlob.get(blob) ?? null;
      const own = made === null || made.source === 'key' ? null : made;
      byBlob.set(blob, own);
      titles.set(path, own ?? { title: path, source: 'key' });
    }
    this.#titleIndex = { config, tree, titles, byBlob };
    return titles;
  }

  #compiledTitle(config: SheetConfig): CompiledTitle {
    if (this.#titler?.config !== config) {
      this.#titler = {
        config,
        compiled: callCore(
          () => new addon.CompiledTitle(config.path, config.title ?? null, config.format.body ?? null),
        ),
      };
    }
    return this.#titler.compiled;
  }

  #titleSync(config: SheetConfig, record: RecordLike, key: string | undefined): RecordTitle {
    const compiled = this.#compiledTitle(config);
    try {
      return callCore(() => compiled.titleOf(record, key)) as RecordTitle;
    } catch (err) {
      if (err instanceof Error && !(err instanceof GitsheetsError)) {
        // A value the core cannot marshal: no record can hold it.
        throw new PathTemplateError('path_render_failed', `cannot title the record: ${err.message}`, { cause: err });
      }
      throw err;
    }
  }

  /** How a message names the record stored at `key`, which it is about to report on. */
  async #labelAt(key: string): Promise<string> {
    const record = await this.get(key).catch(() => undefined);
    const title = record && (await this.titleOf(record).catch(() => undefined));
    return recordLabel(key, title?.title);
  }

  /**
   * Apply canonical normalization (deep key sort + array-field sort rules)
   * without writing or validating.
   */
  async normalizeRecord(record: T): Promise<T> {
    const config = await this.readConfig();
    if (this.#sortPlan?.config !== config) {
      const source = CONFIG_SOURCE.get(config);
      if (source === undefined) {
        throw new ConfigError('config_invalid', `${this.#configPath}: config source unavailable`);
      }
      const configPath = this.#configPath;
      this.#sortPlan = {
        config,
        plan: callCore(() => new addon.CompiledSortPlan(source, configPath)),
      };
    }
    const plan = this.#sortPlan.plan;
    // The core's normalization — the same SortPlan the write path applies:
    // array-field sorts, then the deep key sort, over the marshalled record.
    try {
      return callCore(() => plan.normalize(record)) as T;
    } catch (err) {
      if (err instanceof Error && !(err instanceof GitsheetsError)) {
        // A value the core cannot marshal (function, symbol, null array
        // element, out-of-range integer, …): the record has no canonical form.
        throw new ValidationError('validation_failed', `cannot normalize record: ${err.message}`, {
          issues: [],
          cause: err,
        });
      }
      throw err;
    }
  }

  /**
   * Run every validation layer this sheet has over `record`, without writing:
   * the effective JSON Schema, the effective checks, then the consumer
   * validator, whose transform is what comes back. The record is taken as
   * given (no id is generated, no path rendered, no reference resolved).
   * See specs/api/sheet.md#sheetvalidaterecordrecord.
   */
  async validateRecord(record: T): Promise<T> {
    // Reading the config first surfaces a definition error as opening would.
    await this.readConfig();
    return (await this.#validateHostSide(stripSymbols(record as RecordLike), this.#validator)) as T;
  }

  /**
   * Fill each record's missing generated ids as a create would, without
   * writing. The paths are clear of this sheet's tree and of each other; a
   * later `upsert` of a filled record whose path was taken meanwhile throws
   * `TransactionError(id_generation_failed)`.
   * See specs/api/sheet.md#sheetgeneratefieldsrecords.
   */
  async generateFields(records: readonly T[]): Promise<Array<GeneratedFields<T>>> {
    const config = await this.readConfig();
    if (records.length === 0 || !generatesFields(config)) {
      return records.map((record) => ({ record: { ...record }, generated: {} }));
    }
    const generated = this.#generated(records.map((r) => stripSymbols(r as RecordLike)), records.map(recordPathOf));
    return records.map((record, i) => {
      const values = generated[i]!;
      const filled = { ...record, ...values } as T;
      if (Object.keys(values).length > 0) (filled as Record<symbol, unknown>)[RECORD_GENERATED_KEY] = true;
      return { record: filled, generated: values };
    });
  }

  async clear(): Promise<void> {
    await this.#assertWritable();
    if (this.#transaction === undefined) {
      await this.#autoTransact(`${this.#name} clear`, (sheet) => sheet.clear());
      return;
    }
    this.#ensureCoreSheetOpened();
    callCore(() => this.#transaction!.coreTx.clear(this.#name));
    this.#noteWrite((state) => state.guard!.clear());
  }

  async clone(): Promise<Sheet<T>> {
    // Config + data are immutable snapshots for a non-tx sheet; the clone reads
    // the same ref. (Kept for API compatibility; the tree is no longer mutable
    // host-side, so the clone shares the same read snapshot.)
    const opts: SheetConstructorOptions<T> = {
      repo: this.#repo,
      name: this.#name,
      configPath: this.#configPath,
    };
    if (this.#readRef !== undefined) Object.assign(opts, { readRef: this.#readRef });
    if (this.#dataBase) Object.assign(opts, { dataBase: this.#dataBase });
    if (this.#validator !== undefined) Object.assign(opts, { validator: this.#validator });
    if (this.#prefix) Object.assign(opts, { prefix: this.#prefix });
    if (this.#pinnedRef !== undefined) Object.assign(opts, { pinnedRef: this.#pinnedRef });
    return new Sheet<T>(opts);
  }

  async upsert(record: T, opts: UpsertOptions = {}): Promise<UpsertResult<T>> {
    await this.#assertWritable();
    if (this.#transaction !== undefined) {
      return this.#upsertInTx(record, opts, this.#validator);
    }
    this.#checkStrictMode();

    // The tx-bound Sheet from tx.sheet(name) doesn't carry this standalone
    // Sheet's `validator`, so hand it over: every layer then runs in the
    // transaction, in order, on the config and tree being written.
    const upsertOn = (sheet: Sheet<T>): Promise<UpsertResult<T>> =>
      sheet.#upsertInTx(record, opts, this.#validator);

    const tx = transactionContext.getStore();
    if (tx !== undefined) return upsertOn(this.#sheetIn(tx));
    return this.#autoTransact(`${this.#name} upsert`, upsertOn);
  }

  /**
   * RFC 7396 JSON Merge Patch. Reads the matching record, merges `partial`,
   * validates, and upserts the result. Returns the same shape as upsert.
   * Throws NotFoundError if the query matches no record.
   */
  async patch(query: QueryFilter<T>, partial: Partial<T>): Promise<UpsertResult<T>> {
    await this.#assertWritable();
    const existing = await this.queryFirst(query);
    if (!existing) {
      throw new NotFoundError(
        'record_not_found',
        `${this.#name}: no record matched ${JSON.stringify(query)}`,
      );
    }
    const merged = mergePatch(stripSymbols(existing as RecordLike), partial) as T;
    // Carry the record's path annotation forward so upsert's rename
    // detection deletes the old file if the new path differs.
    const existingPath = (existing as Record<symbol, unknown>)[RECORD_PATH_KEY];
    if (typeof existingPath === 'string') {
      (merged as Record<symbol, unknown>)[RECORD_PATH_KEY] = existingPath;
    }

    // Title↔body H1 reconciliation for content-typed sheets with title
    // extraction enabled. `upsert` enforces `record[title] === <body's first
    // H1>`. patch's job is to keep the invariant satisfied when the consumer
    // supplies only one side of the delta.
    //
    //   {title: 'X'} only        → rewrite body's first H1 to `# X`
    //   {body: '# Y\n...'} only  → re-derive title from new body's H1
    //   {title, body} both       → pass through; upsert validates consistency
    //   neither in partial       → invariant trivially preserved
    const config = await this.readConfig();
    const titleField = config.format.title;
    const bodyField = config.format.body;
    if (titleField !== undefined && bodyField !== undefined) {
      const partialFields = partial as Record<string, unknown>;
      const titleInPatch = titleField in partialFields;
      const bodyInPatch = bodyField in partialFields;
      const mergedAny = merged as Record<string, unknown>;

      if (titleInPatch && !bodyInPatch) {
        // Consumer set the title; rewrite the body's first H1 to match.
        const titleValue = mergedAny[titleField];
        const currentBody = typeof mergedAny[bodyField] === 'string'
          ? (mergedAny[bodyField] as string)
          : '';
        if (typeof titleValue === 'string') {
          mergedAny[bodyField] = rewriteLeadingH1(currentBody, titleValue);
        }
      } else if (bodyInPatch && !titleInPatch) {
        // Consumer set the body; re-derive the title from the new H1. If the
        // new body has no H1, the title becomes undefined (the serializer
        // will drop the frontmatter field).
        const newBody = typeof mergedAny[bodyField] === 'string'
          ? (mergedAny[bodyField] as string)
          : '';
        const derivedTitle = extractFirstH1(newBody);
        if (derivedTitle !== undefined) {
          mergedAny[titleField] = derivedTitle;
        } else {
          delete mergedAny[titleField];
        }
      }
      // Both supplied or neither — upsert handles validation / no-op.
    }

    // patch may produce a record missing the body field (e.g., `{body: null}`
    // deletes per RFC 7396). The consumer's intent is explicit at the patch
    // call site, so we don't trip the upsert allowMissingBody guard here.
    return this.upsert(merged, { allowMissingBody: true });
  }

  async delete(target: T | string): Promise<void> {
    await this.#assertWritable();
    if (this.#transaction !== undefined) {
      await this.#deleteInTx(target);
      return;
    }
    this.#checkStrictMode();
    const tx = transactionContext.getStore();
    if (tx !== undefined) {
      await this.#sheetIn(tx).delete(target);
      return;
    }
    const path = typeof target === 'string' ? target : await this.pathForRecord(target);
    await this.#autoTransact(`${this.#name} delete ${path}`, (sheet) => sheet.delete(target));
  }

  // --- Indexing (specs/behaviors/indexing.md) ---

  /**
   * Declare a secondary in-memory index on this Sheet.
   *
   * Overloads:
   *   defineIndex(name, keyFn) → void
   *   defineIndex(name, { unique?, eager?: false }, keyFn) → void
   *   defineIndex(name, { unique?, eager: true }, keyFn)   → Promise<void>
   *
   * keyFn returns a string key; returning undefined / null excludes the
   * record from the index entirely. With `eager: true`, the return value
   * resolves when the initial build completes (or rejects on conflict).
   */
  defineIndex(name: string, keyFn: IndexKeyFn<T>): void;
  defineIndex(
    name: string,
    opts: DefineIndexOptions & { eager: true },
    keyFn: IndexKeyFn<T>,
  ): Promise<void>;
  defineIndex(
    name: string,
    opts: DefineIndexOptions & { eager?: false | undefined },
    keyFn: IndexKeyFn<T>,
  ): void;
  defineIndex(
    name: string,
    optsOrFn: DefineIndexOptions | IndexKeyFn<T>,
    maybeFn?: IndexKeyFn<T>,
  ): void | Promise<void> {
    let opts: DefineIndexOptions;
    let keyFn: IndexKeyFn<T>;
    if (typeof optsOrFn === 'function') {
      opts = {};
      keyFn = optsOrFn;
    } else {
      opts = optsOrFn;
      if (typeof maybeFn !== 'function') {
        throw new TypeError(`defineIndex(${name}, opts, keyFn): keyFn must be a function`);
      }
      keyFn = maybeFn;
    }
    const state: IndexState<T> = {
      name,
      unique: opts.unique ?? false,
      eager: opts.eager ?? false,
      keyFn,
      built: false,
      treeHashAtBuild: null,
      uniqueMap: new Map<string, T>(),
      multiMap: new Map<string, T[]>(),
    };
    this.#indexes.set(name, state);
    if (state.eager) {
      // Per spec, eager defineIndex returns Promise<void> resolving when
      // the build completes (or rejecting on conflict).
      return this.#ensureIndexBuilt(state);
    }
    return;
  }

  /**
   * Look up records by an index. Unique indexes return `record | undefined`;
   * non-unique indexes return an array.
   */
  async findByIndex(name: string, key: string): Promise<T | T[] | undefined> {
    const state = this.#indexes.get(name);
    if (!state) {
      throw new IndexError('index_not_defined', `index "${name}" is not defined on sheet "${this.#name}"`);
    }
    await this.#ensureIndexBuilt(state);
    if (state.unique) return state.uniqueMap.get(key);
    return state.multiMap.get(key) ?? [];
  }

  async getAttachment(record: T | string, name: string): Promise<BlobHandle | null> {
    const config = await this.readConfig();
    const recordPath = typeof record === 'string' ? record : await this.pathForRecord(record);
    if (this.#transaction !== undefined) {
      this.#ensureCoreSheetOpened();
      const hash = callCore(() => this.#transaction!.coreTx.getAttachment(this.#name, recordPath, name));
      return hash === null ? null : makeBlobHandle(this.#gitDir, hash, '100644');
    }
    const full = joinTreePath(this.#dataBase, this.#effectiveRoot(config), recordPath, name);
    const hash = await treeEntryHash(this.#gitDir, this.#configTreeRef(), full);
    if (hash === null) return null;
    return makeBlobHandle(this.#gitDir, hash, '100644');
  }

  async getAttachments(
    record: T | string,
  ): Promise<Record<string, BlobHandle> | null> {
    const config = await this.readConfig();
    const recordPath = typeof record === 'string' ? record : await this.pathForRecord(record);
    if (this.#transaction !== undefined) {
      this.#ensureCoreSheetOpened();
      const entries = callCore(() => this.#transaction!.coreTx.getAttachments(this.#name, recordPath));
      if (entries === null) return null;
      const out: Record<string, BlobHandle> = {};
      for (const e of entries) {
        out[e.name] = makeBlobHandle(this.#gitDir, e.hash, '100644');
      }
      return out;
    }
    const dirPath = joinTreePath(this.#dataBase, this.#effectiveRoot(config), recordPath);
    const blobs = await lsTreeBlobs(this.#gitDir, this.#configTreeRef(), dirPath);
    if (blobs === null) return null;
    const out: Record<string, BlobHandle> = {};
    for (const [name, { hash, mode }] of Object.entries(blobs)) {
      out[name] = makeBlobHandle(this.#gitDir, hash, mode);
    }
    return out;
  }

  /**
   * Stream an attachment's bytes without materializing the record. Accepts a
   * record object or a rendered record path (like `getAttachment`); returns a
   * Node Readable over the blob's bytes, or `null` when the attachment is
   * absent. Resolved through the sheet's read snapshot — fresh after this
   * repository's own commits (auto-refresh) or an explicit `refresh()`.
   *
   * See specs/behaviors/attachments.md#streaming-reads-by-keypath.
   */
  async getAttachmentStream(record: T | string, name: string): Promise<Readable | null> {
    const blob = await this.getAttachment(record, name);
    if (blob === null) return null;
    return blob.stream();
  }

  /**
   * Async iterator over a record's attachments. Each yielded item carries
   * `name`, an extension-inferred `mimeType`, and a `blob` handle with
   * `.read()` (returns `Buffer`) and `.stream()` (returns a Readable).
   *
   * The iterator is the friendlier consumer surface for browsing attachments.
   * For programmatic blob-hash access, `getAttachments` remains.
   *
   * See specs/behaviors/attachments.md.
   */
  async *attachments(record: T | string): AsyncGenerator<AttachmentEntry> {
    const blobMap = await this.getAttachments(record);
    if (!blobMap) return;
    for (const name in blobMap) {
      const blob = blobMap[name];
      if (!blob) continue;
      yield { name, mimeType: inferMimeType(name), blob };
    }
  }

  /**
   * Stage one attachment. Resolves to the `BlobHandle` of the blob stored:
   * the given bytes, or on a sheet whose policy strips metadata the stripped
   * bytes when stripping changed them (specs/behaviors/attachments.md
   * "What a write stores and reports").
   */
  async setAttachment(
    record: T | string,
    name: string,
    content: AttachmentContent,
  ): Promise<BlobHandle> {
    const stored = await this.setAttachments(record, { [name]: content });
    return stored[name]!;
  }

  /**
   * Stage several attachments. Resolves to each name's stored `BlobHandle`
   * (see `setAttachment`).
   */
  async setAttachments(
    record: T | string,
    attachments: Record<string, AttachmentContent>,
  ): Promise<Record<string, BlobHandle>> {
    if (this.#transaction === undefined) {
    await this.#assertWritable();
      this.#checkStrictMode();
      const tx = transactionContext.getStore();
      if (tx !== undefined) {
        return tx.sheet(this.#name, this.#txDelegateOpts()).setAttachments(record, attachments);
      }
      let stored: Record<string, BlobHandle> = {};
      await this.#repo.transact(
        { message: `${this.#name} attachments` },
        async (innerTx) => {
          stored = await innerTx.sheet(this.#name, this.#txDelegateOpts()).setAttachments(record, attachments);
        },
      );
      return stored;
    }
    const recordPath = typeof record === 'string' ? record : await this.pathForRecord(record);
    this.#ensureCoreSheetOpened();
    const map: Record<string, string> = {};
    for (const [aName, content] of Object.entries(attachments)) {
      // Raw bytes (Buffer/Uint8Array) and strings (UTF-8 bytes) are written to
      // the object store here — the one-call attachment write (#234). A
      // BlobHandle already names an ODB blob (from repo.writeBlob or a diff),
      // so its hash is reused directly.
      map[aName] =
        typeof content === 'string'
          ? callCore(() => addon.writeBlob(this.#gitDir, Buffer.from(content, 'utf8')))
          : content instanceof Uint8Array
            ? callCore(() =>
                addon.writeBlob(
                  this.#gitDir,
                  Buffer.isBuffer(content) ? content : Buffer.from(content),
                ),
              )
            : content.hash;
    }
    const placed = callCore(() => this.#transaction!.coreTx.setAttachments(this.#name, recordPath, map));
    const stored: Record<string, BlobHandle> = {};
    for (const { name: aName, hash } of placed) {
      stored[aName] = makeBlobHandle(this.#gitDir, hash, '100644');
    }
    return stored;
  }

  /**
   * Remove a single attachment. Throws `NotFoundError` if the named attachment
   * doesn't exist (so callers can't silently miss bugs). Sibling attachments
   * are left intact. See specs/behaviors/attachments.md.
   */
  async deleteAttachment(record: T | string, name: string): Promise<void> {
    await this.#assertWritable();
    if (this.#transaction === undefined) {
      this.#checkStrictMode();
      const tx = transactionContext.getStore();
      if (tx !== undefined) {
        await tx.sheet(this.#name, this.#txDelegateOpts()).deleteAttachment(record, name);
        return;
      }
      await this.#repo.transact(
        { message: `${this.#name} deleteAttachment ${name}` },
        async (innerTx) => {
          await innerTx.sheet(this.#name, this.#txDelegateOpts()).deleteAttachment(record, name);
        },
      );
      return;
    }
    const recordPath = typeof record === 'string' ? record : await this.pathForRecord(record);
    this.#ensureCoreSheetOpened();
    // The core is strict: a missing attachment throws NotFoundError(record_not_found).
    callCore(() => this.#transaction!.coreTx.deleteAttachment(this.#name, recordPath, name));
  }

  /**
   * Remove all attachments for a record. No-op if the record has no
   * attachment directory (same idempotent shape as the cascade behavior in
   * `Sheet.delete`). See specs/behaviors/attachments.md.
   */
  async deleteAttachments(record: T | string): Promise<void> {
    await this.#assertWritable();
    if (this.#transaction === undefined) {
      this.#checkStrictMode();
      const tx = transactionContext.getStore();
      if (tx !== undefined) {
        await tx.sheet(this.#name, this.#txDelegateOpts()).deleteAttachments(record);
        return;
      }
      await this.#repo.transact(
        { message: `${this.#name} deleteAttachments` },
        async (innerTx) => {
          await innerTx.sheet(this.#name, this.#txDelegateOpts()).deleteAttachments(record);
        },
      );
      return;
    }
    const recordPath = typeof record === 'string' ? record : await this.pathForRecord(record);
    this.#ensureCoreSheetOpened();
    // No attachment dir → the core removes nothing and leaves the tx unmutated.
    callCore(() => this.#transaction!.coreTx.deleteAttachments(this.#name, recordPath));
  }

  // --- Rollup sheets (specs/behaviors/rollups.md) ---

  /**
   * Rollup sheets only: recompute every stale or missing rollup record and
   * delete orphaned ones, in one transaction (into the current one on a
   * transaction-bound sheet, or inside an enclosing `repo.transact`).
   * Resolves to the partition paths touched; no commit when everything was
   * fresh. Throws `TypeError` on a non-rollup sheet.
   *
   * @see specs/api/sheet.md#sheetmaterialize
   */
  async materialize(): Promise<MaterializeResult> {
    const config = await this.readConfig();
    if (config.rollup === undefined) {
      throw new TypeError(`Sheet.materialize: sheet ${JSON.stringify(this.#name)} is not a rollup sheet`);
    }
    if (this.#transaction !== undefined) {
      this.#ensureCoreSheetOpened();
      const out = callCore(() => this.#transaction!.coreTx.materialize(this.#name));
      return { recomputed: out.recomputed, deleted: out.deleted };
    }
    this.#checkStrictMode();
    const tx = transactionContext.getStore();
    if (tx !== undefined) {
      return tx.sheet(this.#name, this.#txDelegateOpts()).materialize();
    }
    let out: MaterializeResult = { recomputed: [], deleted: [] };
    await this.#repo.transact({ message: `${this.#name} materialize` }, async (innerTx) => {
      out = await innerTx.sheet(this.#name, this.#txDelegateOpts()).materialize();
    });
    return out;
  }

  /**
   * Rollup sheets only: the partitions that are not fresh
   * (`stale` / `missing` / `orphaned`) against this sheet's read tree,
   * writing nothing. Backs `git sheet rollup --check`. See specs/api/sheet.md.
   */
  async rollupStatus(): Promise<RollupStatusEntry[]> {
    const config = await this.readConfig();
    if (config.rollup === undefined) {
      throw new TypeError(`Sheet.rollupStatus: sheet ${JSON.stringify(this.#name)} is not a rollup sheet`);
    }
    const entries =
      this.#transaction !== undefined
        ? (this.#ensureCoreSheetOpened(), callCore(() => this.#transaction!.coreTx.rollupStatus(this.#name)))
        : callCore(() =>
            addon.rollupStatus(
              this.#gitDir,
              this.#readRef ?? EMPTY_TREE_HASH,
              this.#name,
              this.#configPath,
              openRootFromConfigPath(this.#configPath),
              this.#prefix,
            ),
          );
    return entries.map((e) => ({ path: e.path, status: e.status as RollupStatusEntry['status'] }));
  }

  /**
   * Every problem with the records this sheet holds at its read tree, without
   * writing: each record against the effective JSON Schema and checks, and
   * (unless `opts.references` is `false`) every reference against the same
   * tree. Never throws for a bad record; throws
   * for a bad definition. See specs/api/sheet.md and
   * specs/behaviors/references.md.
   */
  async checkRecords(opts: CheckRecordsOptions = {}): Promise<ValidationIssue[]> {
    const references = opts.references ?? true;
    const history = this.#transaction !== undefined || !references ? undefined : await this.#historyForRead();
    const issues =
      this.#transaction !== undefined
        ? (this.#ensureCoreSheetOpened(),
          callCore(() =>
            this.#transaction!.coreTx.checkRecords(this.#name, openRootFromConfigPath(this.#configPath), references),
          ))
        : callCore(() =>
            addon.checkRecords(
              this.#gitDir,
              this.#readRef ?? EMPTY_TREE_HASH,
              this.#name,
              this.#configPath,
              openRootFromConfigPath(this.#configPath),
              this.#prefix,
              history,
              references,
            ),
          );
    return issues.map(coreIssueToIssue);
  }

  /**
   * The commit whose history resolves sources for this sheet's read snapshot
   * (specs/behaviors/sources.md "The reconciled commit"): the commit the
   * sheet's ref (or the default branch) names, when its tree is the snapshot.
   * `undefined` otherwise — a source then cannot be resolved, and a read
   * that needs one says so.
   */
  async #historyForRead(): Promise<string | undefined> {
    const ref = await this.#repo.historyRef(this.#pinnedRef);
    if (ref === undefined) return undefined;
    const tree = await this.#repo.resolveTreeForRef(ref).catch(() => undefined);
    return tree === (this.#readRef ?? EMPTY_TREE_HASH) ? ref : undefined;
  }

  /**
   * Read through every reference the record at `path` holds in `field`,
   * local or into a named source, against the sheet's read snapshot (a
   * transaction-bound sheet: the transaction's tree). See specs/api/sheet.md
   * and specs/behaviors/references.md "Reading through a reference".
   */
  async follow(path: string, field: string): Promise<FollowedReference[]> {
    const history = this.#transaction !== undefined ? undefined : await this.#historyForRead();
    const raw =
      this.#transaction !== undefined
        ? (this.#ensureCoreSheetOpened(),
          callCore(() =>
            this.#transaction!.coreTx.followReference(this.#name, openRootFromConfigPath(this.#configPath), path, field),
          ))
        : callCore(() =>
            addon.followReference(
              this.#gitDir,
              this.#readRef ?? EMPTY_TREE_HASH,
              this.#name,
              this.#configPath,
              openRootFromConfigPath(this.#configPath),
              this.#prefix,
              path,
              field,
              history,
            ),
          );
    return raw.map((f) => {
      const out: FollowedReference = {
        path: [...f.path],
        target: { source: f.source ?? null, sheet: f.sheet, key: f.key },
        record: (f.record ?? null) as Record<string, unknown> | null,
        ...(f.problem != null ? { problem: f.problem } : {}),
      };
      return out;
    });
  }

  /**
   * Rewrite the references of every record this transaction-bound sheet
   * holds that a change to its declaration, in this transaction, left in the
   * previous declaration's canonical form (specs/behaviors/references.md
   * "Changing a declaration"). Write the new config first. Returns the record
   * paths rewritten. Throws TypeError outside a transaction.
   */
  async migrateReferences(): Promise<string[]> {
    if (this.#transaction === undefined) {
      throw new TypeError('Sheet.migrateReferences() writes: call it on a sheet opened inside repo.transact');
    }
    this.#transaction.reopenCoreSheet(this.#name, this.#configPath, this.#prefix);
    const paths = callCore(() => this.#transaction!.coreTx.migrateReferences(this.#name, this.#configPath));
    this.#transaction.touchSheet(this.#name);
    return paths;
  }

  /**
   * The sheet's effective geometry declaration (the `x-ogc-role` /
   * `x-gitsheets-role` marks on the top-level properties of its
   * `[gitsheet.schema]` or an implemented contract), or `null` when none
   * declares one — as the core resolved and checked it at open. See
   * specs/api/sheet.md and specs/behaviors/geometry.md "Effective geometry".
   */
  async geometry(): Promise<GeometryDeclaration | null> {
    // Through readConfig so config_missing and the open-time checks surface
    // exactly as on every other read.
    await this.readConfig();
    const raw =
      this.#transaction !== undefined
        ? (this.#ensureCoreSheetOpened(),
          callCore(() => this.#transaction!.coreTx.geometry(this.#name)))
        : callCore(() =>
            addon.sheetGeometry(
              this.#gitDir,
              this.#readRef ?? EMPTY_TREE_HASH,
              this.#name,
              this.#configPath,
              openRootFromConfigPath(this.#configPath),
              this.#prefix,
            ),
          );
    return (raw ?? null) as GeometryDeclaration | null;
  }

  /**
   * The records `query(filter, opts)` yields, as the text of one RFC 7946
   * `FeatureCollection` in chunks. Throws `ConfigError` (`geometry_undeclared`)
   * on the first iteration when the sheet declares no geometry. See
   * specs/api/sheet.md and specs/behaviors/geometry.md "GeoJSON".
   */
  async *queryGeoJSON(
    filter: QueryFilter<T> = {},
    opts: GeoJSONQueryOptions = {},
  ): AsyncGenerator<string> {
    const declaration = await this.geometry();
    if (declaration === null) {
      throw new ConfigError('geometry_undeclared', noGeometryMessage(this.#name));
    }
    const { fields, limit, onInvalidGeometry, ...queryOpts } = opts;
    const encodeOpts: EncodeGeoJSONOptions = {
      ...(fields !== undefined ? { fields } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(onInvalidGeometry !== undefined ? { onInvalidGeometry } : {}),
    };
    yield* encodeGeoJSON(
      this.query(filter, queryOpts) as AsyncIterable<Record<string, unknown>>,
      declaration,
      encodeOpts,
    );
  }

  /** A rollup sheet's rows, read through its source in the core. */
  #rollupRows(
    coreFilter: RecordLike,
    stale: QueryOptions['stale'],
  ): Array<{ path: string; record: RecordLike }> {
    const mode = stale ?? 'recompute';
    if (this.#transaction !== undefined) {
      this.#ensureCoreSheetOpened();
      return callCore(() =>
        this.#transaction!.coreTx.query(this.#name, coreFilter, true, mode),
      ) as Array<{ path: string; record: RecordLike }>;
    }
    return callCore(() =>
      addon.rollupQuery(
        this.#gitDir,
        this.#readRef ?? EMPTY_TREE_HASH,
        this.#name,
        this.#configPath,
        openRootFromConfigPath(this.#configPath),
        this.#prefix,
        coreFilter,
        mode,
      ),
    ) as Array<{ path: string; record: RecordLike }>;
  }

  /**
   * Refuse a write to a rollup sheet — its records are regenerated from the
   * source, never written by consumers (`TransactionError` `sheet_derived`).
   */
  async #assertWritable(): Promise<void> {
    const config = await this.readConfig();
    if (config.rollup !== undefined) {
      throw new TransactionError(
        'sheet_derived',
        `sheet ${JSON.stringify(this.#name)} is a rollup of ${JSON.stringify(config.rollup.from)}: its records are regenerated from the source at every commit gitsheets produces, and are never written directly (specs/behaviors/rollups.md)`,
      );
    }
  }

  // --- Private helpers ---

  #checkStrictMode(): void {
    if (this.#pinnedRef !== undefined) {
      const at = this.#repo.pinnedAtCommit();
      throw new TransactionError(
        'transaction_required',
        at !== null && this.#pinnedRef === at
          ? `Sheet.${this.#name} is pinned to ${at} by openRepo({ at }) and read-only — open the repository without at to write`
          : `Sheet.${this.#name} is pinned to ${this.#pinnedRef} and read-only — write through repo.transact({ parent: ${JSON.stringify(this.#pinnedRef)} }, …)`,
      );
    }
    if (this.#repo.isStrictMode()) {
      throw new TransactionError(
        'transaction_required',
        `Sheet.${this.#name} writes require an explicit repo.transact in strict mode`,
      );
    }
  }

  /** Run one write of this standing sheet in a transaction of its own. */
  async #autoTransact<R>(message: string, write: (sheet: Sheet<T>) => Promise<R>): Promise<R> {
    let parentTree: string | undefined;
    let sheet: Sheet<T> | undefined;
    const result = await this.#repo.transact({ message }, async (tx) => {
      if (this.#guardedIndexes().length > 0) {
        parentTree =
          tx.parentCommitHash === null ? EMPTY_TREE_HASH : await this.#repo.resolveTreeForRef(tx.parentCommitHash);
      }
      sheet = this.#sheetIn(tx, parentTree);
      return write(sheet);
    });
    // The guards followed the write: take them back, so that the next write
    // does not read the sheet again. No commit means the parent's tree stands.
    const tree = result.treeHash ?? parentTree;
    for (const state of this.#guardedIndexes()) {
      const written = sheet!.#indexes.get(state.name);
      if (tree === undefined || written?.keyFn !== state.keyFn || sheet!.#isStale(written)) continue;
      state.guard = new UniqueGuard(tree, written.guard);
    }
    return result.value;
  }

  /**
   * This standing sheet bound to `tx`, with its guarded unique indexes.
   * `startTree` is the tree an untouched `tx` starts from, when known: a
   * guard that already describes it carries over, any other is read from
   * the transaction at the first upsert.
   */
  #sheetIn(tx: Transaction, startTree?: string): Sheet<T> {
    const sheet = tx.sheet<T>(this.#name, this.#txDelegateOpts());
    const guarded = this.#guardedIndexes();
    if (guarded.length === 0) return sheet;
    let states = this.#txIndexes.get(tx);
    if (states === undefined) this.#txIndexes.set(tx, (states = new Map<string, IndexState<T>>()));
    for (const state of guarded) {
      let bound = states.get(state.name);
      if (bound?.keyFn !== state.keyFn) {
        const current = startTree !== undefined && state.guard!.at === startTree;
        bound = {
          ...state,
          built: false,
          treeHashAtBuild: null,
          uniqueMap: new Map<string, T>(),
          multiMap: new Map<string, T[]>(),
          guard: current ? new UniqueGuard(tx.sheetRevision(this.#name), state.guard) : new UniqueGuard(null),
        };
        states.set(state.name, bound);
      }
      sheet.#indexes.set(state.name, bound);
    }
    return sheet;
  }

  /** `upsert` on a tx-bound sheet, with the consumer validator of the sheet it was called on. */
  async #upsertInTx(
    record: T,
    opts: UpsertOptions,
    validator: StandardSchemaV1<unknown, T> | undefined,
  ): Promise<UpsertResult<T>> {
    await this.#assertWritable();
    const tx = this.#transaction!;
    this.#ensureCoreSheetOpened();
    const config = await this.readConfig();

    // Body-presence guard (markdown/mdx) — kept as a host-side TypeError shim.
    const bodyField = config.format.body;
    if (
      bodyField !== undefined &&
      !opts.allowMissingBody &&
      (record as Record<string, unknown>)[bodyField] === undefined
    ) {
      throw new TypeError(
        `Sheet.upsert: record is missing the body field ${JSON.stringify(bodyField)}. Pass { allowMissingBody: true } to opt in, or use Sheet.patch for body-preserving frontmatter updates.`,
      );
    }
    // An explicit `null` body states "no body" (specs/behaviors/content-types.md
    // "Upsert with a body-less record"): it needs no opt-in. The marshal drops
    // null-valued keys, so the core would see it as absent — pass the opt-in
    // through on the consumer's behalf.
    const allowMissing =
      (opts.allowMissingBody ?? false) ||
      (bodyField !== undefined && (record as Record<string, unknown>)[bodyField] === null);

    let input: RecordLike = stripSymbols(record as RecordLike);
    const prevArg = recordPathOf(record);
    // A record whose ids were filled ahead of its write must still be a create.
    let mustCreate = (record as Record<symbol, unknown>)[RECORD_GENERATED_KEY] === true;

    // The consumer validator runs host-side and may transform. It sees the
    // record complete and valid: ids generated, then the persisted layers
    // passed. The core's prepareUpsert re-runs those on what it returns.
    if (validator !== undefined) {
      if (generatesFields(config)) {
        const values = this.#generated([input], [prevArg])[0]!;
        if (Object.keys(values).length > 0) {
          input = { ...input, ...values };
          mustCreate = true;
        }
      }
      input = await this.#validateHostSide(input, validator);
    }

    // Nothing may be awaited between this and the write below: another write
    // in this transaction could then take the same key unseen.
    for (let stale; (stale = this.#staleIndex()) !== undefined; ) await this.#readGuard(stale);

    // Phase 1 (non-mutating), in the core: generated ids + JSON Schema +
    // checks + normalize + render.
    const candidate = callCore(() =>
      tx.coreTx.prepareUpsert(this.#name, input, prevArg, allowMissing, { mustCreate }),
    ) as unknown as { path: string; nextText: string; record: RecordLike };

    // Pre-write unique-index check — throws before staging any bytes.
    const clash = this.#uniqueIndexClash(candidate.record, candidate.path, prevArg);
    if (clash !== undefined) throw await this.#uniqueIndexError(clash, candidate.path);

    // Phase 3 (mutating): write the prepared candidate (deletes the old path on
    // rename, cascading through the core).
    const outcome = callCore(() => tx.coreTx.stageUpsert(this.#name)) as unknown as {
      blobHash: string;
      path: string;
    };
    this.#noteWrite((state) => {
      if (prevArg !== undefined) state.guard!.set(prevArg, undefined);
      state.guard!.set(outcome.path, indexKeyOf(state, candidate.record as T));
    });
    const written = candidate.record as Record<string | symbol, unknown>;
    written[RECORD_SHEET_KEY] = this.#name;
    written[RECORD_PATH_KEY] = outcome.path;
    return {
      blob: makeBlobHandle(this.#gitDir, outcome.blobHash, '100644'),
      path: outcome.path,
      record: written as T,
    };
  }

  /**
   * Pre-write unique-index check: the record that already holds a key this one
   * would take, if any. The caller throws {@link #uniqueIndexError} for it
   * before staging any bytes (specs/behaviors/indexing.md), so the tree is never
   * left contradicting a unique constraint. The caller has brought the guards
   * up to date. A record moving from `previousPath` leaves that path, so it
   * does not conflict with itself.
   */
  #uniqueIndexClash(
    normalized: RecordLike,
    recordPath: string,
    previousPath: string | undefined,
  ): { index: string; key: string; owner: string } | undefined {
    for (const state of this.#guardedIndexes()) {
      const key = indexKeyOf(state, normalized as T);
      if (key === undefined) continue;
      const owner = state.guard!.holders(key).find((p) => p !== recordPath && p !== previousPath);
      if (owner !== undefined) return { index: state.name, key, owner };
    }
    return undefined;
  }

  async #uniqueIndexError(
    { index, key, owner }: { index: string; key: string; owner: string },
    recordPath: string,
  ): Promise<IndexError> {
    return new IndexError(
      'index_unique_conflict',
      `unique index "${index}" on sheet "${this.#name}": key ${JSON.stringify(key)} is already used by ${await this.#labelAt(owner)}`,
      { conflictingPaths: [owner, recordPath] },
    );
  }

  /**
   * Pre-flight idempotency check for `upsert` — the core runs the prepare
   * pipeline (validation, normalization, serialization; no id is generated)
   * and compares the resulting bytes to the current blob, without mutating. Non-tx callers get a
   * short-lived read-only core transaction; a batch should use `willChangeAll`.
   */
  async willChange(record: T, opts: UpsertOptions = {}): Promise<WillChangeResult> {
    const prepared = await this.#willChangeHost(record, opts);
    const core = await this.#withCoreTx((coreTx) => this.#willChangeCore(coreTx, prepared));
    for (let stale; (stale = this.#staleIndex()) !== undefined; ) await this.#readGuard(stale);
    return this.#willChangeFinish(core, prepared.prevArg);
  }

  /**
   * `willChange` for a batch against one snapshot: every record gets the
   * outcome `willChange` would give it alone, settled like `Promise.allSettled`,
   * in input order. Non-tx callers resolve the default branch once and run
   * every comparison in ONE short-lived read-only core transaction, instead
   * of a `git` process and a core transaction per record (#387).
   * See specs/api/sheet.md#sheetwillchangeallrecords-opts.
   */
  async willChangeAll(
    records: readonly T[],
    opts: UpsertOptions = {},
  ): Promise<Array<PromiseSettledResult<WillChangeResult>>> {
    const out: Array<PromiseSettledResult<WillChangeResult>> = new Array(records.length);
    const reject = (i: number, reason: unknown): void => {
      out[i] = { status: 'rejected', reason };
    };

    // Phase 1 (host, async): body-presence guard + the validation layers when a
    // consumer validator follows them. The persisted ones run as one batch; if
    // that throws (one record the core cannot marshal), each runs alone below
    // and only the offender is rejected.
    let persisted: CoreValidationIssue[][] | undefined;
    if (this.#validator !== undefined && records.length > 1) {
      try {
        persisted = this.#persistedIssues(records.map((r) => stripSymbols(r as RecordLike)));
      } catch {
        persisted = undefined;
      }
    }
    const prepared: Array<WillChangePrepared | undefined> = new Array(records.length);
    for (let i = 0; i < records.length; i++) {
      try {
        prepared[i] = await this.#willChangeHost(records[i]!, opts, persisted?.[i]);
      } catch (error) {
        reject(i, error);
      }
    }

    // Phase 2 (core, sync): one transaction for every surviving record.
    const core: Array<WillChangeCore | undefined> = new Array(records.length);
    if (prepared.some((p) => p !== undefined)) {
      try {
        await this.#withCoreTx((coreTx) => {
          for (let i = 0; i < prepared.length; i++) {
            const p = prepared[i];
            if (p === undefined) continue;
            try {
              core[i] = this.#willChangeCore(coreTx, p);
            } catch (error) {
              reject(i, error);
            }
          }
        });
      } catch (error) {
        // Resolving the start or opening the sheet failed: every record still
        // pending gets the error `willChange` would have thrown for it.
        for (let i = 0; i < prepared.length; i++) {
          if (prepared[i] !== undefined && core[i] === undefined && out[i] === undefined) {
            reject(i, error);
          }
        }
      }
    }

    // Phase 3 (host): unique-index pre-check + result shape.
    try {
      for (let stale; (stale = this.#staleIndex()) !== undefined; ) await this.#readGuard(stale);
    } catch (error) {
      // The sheet could not be read: no record can be checked.
      for (let i = 0; i < records.length; i++) {
        if (core[i] !== undefined) reject(i, error);
      }
      return out;
    }
    for (let i = 0; i < records.length; i++) {
      const c = core[i];
      if (c === undefined) continue;
      try {
        out[i] = { status: 'fulfilled', value: await this.#willChangeFinish(c, prepared[i]!.prevArg) };
      } catch (error) {
        reject(i, error);
      }
    }
    return out;
  }

  /** `willChange`'s host-side steps before the core: body guard + consumer validation. */
  async #willChangeHost(
    record: T,
    opts: UpsertOptions,
    persisted?: readonly CoreValidationIssue[],
  ): Promise<WillChangePrepared> {
    const config = await this.readConfig();
    const bodyField = config.format.body;
    if (
      bodyField !== undefined &&
      !opts.allowMissingBody &&
      (record as Record<string, unknown>)[bodyField] === undefined
    ) {
      throw new TypeError(
        `Sheet.upsert: record is missing the body field ${JSON.stringify(bodyField)}. Pass { allowMissingBody: true } to opt in, or use Sheet.patch for body-preserving frontmatter updates.`,
      );
    }
    // An explicit `null` body states "no body" (specs/behaviors/content-types.md
    // "Upsert with a body-less record"): it needs no opt-in. The marshal drops
    // null-valued keys, so the core would see it as absent — pass the opt-in
    // through on the consumer's behalf.
    const allowMissing =
      (opts.allowMissingBody ?? false) ||
      (bodyField !== undefined && (record as Record<string, unknown>)[bodyField] === null);
    let input: RecordLike = stripSymbols(record as RecordLike);
    if (this.#validator !== undefined) {
      input = await this.#validateHostSide(input, this.#validator, persisted);
    }
    return { input, prevArg: recordPathOf(record), allowMissing };
  }

  /** `willChange`'s core step against an open core transaction (sync, non-mutating). */
  #willChangeCore(coreTx: CoreTransaction, p: WillChangePrepared): WillChangeCore {
    // prepareUpsert (non-mutating) yields the normalized candidate for the
    // host-side unique-index pre-check — the same pipeline `upsert` runs, per
    // specs/api/sheet.md#willChange; willChange yields the byte comparison.
    const candidate = callCore(() =>
      coreTx.prepareUpsert(this.#name, p.input, p.prevArg, p.allowMissing, { noGenerate: true }),
    ) as unknown as WillChangeCore['candidate'];
    const wc = callCore(() =>
      coreTx.willChange(this.#name, p.input, p.prevArg, p.allowMissing),
    ) as unknown as WillChangeCore['wc'];
    return { candidate, wc };
  }

  /** `willChange`'s host-side step after the core: unique-index pre-check + result. */
  async #willChangeFinish(
    { candidate, wc }: WillChangeCore,
    previousPath: string | undefined,
  ): Promise<WillChangeResult> {
    const clash = this.#uniqueIndexClash(candidate.record, candidate.path, previousPath);
    if (clash !== undefined) throw await this.#uniqueIndexError(clash, candidate.path);

    const out: WillChangeResult = { changed: wc.changed, path: wc.path, nextText: wc.nextText };
    if (wc.currentBlobHash !== null) {
      Object.assign(out, { currentBlobHash: wc.currentBlobHash });
    }
    return out;
  }

  /**
   * Run `fn` against a core transaction with this sheet opened. Tx-bound sheets
   * reuse their bound transaction; standalone sheets get a short-lived,
   * read-only core transaction (opened at the default branch) that is discarded without
   * committing — used by `willChange`'s prepare pipeline.
   */
  async #withCoreTx<R>(fn: (coreTx: CoreTransaction) => R): Promise<R> {
    if (this.#transaction !== undefined) {
      this.#ensureCoreSheetOpened();
      return fn(this.#transaction.coreTx);
    }
    const author = { name: 'gitsheets', email: 'gitsheets@local' };
    const start = await this.#repo.readTxStart();
    const coreTx = callCore(() =>
      CoreTransaction.begin(this.#gitDir, {
        ...start,
        message: 'willChange',
        author,
        committer: author,
        timeSeconds: Math.floor(Date.now() / 1000),
        offsetMinutes: -new Date().getTimezoneOffset(),
      }),
    );
    try {
      callCore(() => coreTx.openSheet(this.#name, this.#configPath, '.', this.#prefix));
      return fn(coreTx);
    } finally {
      callCore(() => coreTx.discard());
    }
  }

  async #deleteInTx(target: T | string): Promise<void> {
    this.#ensureCoreSheetOpened();
    const recordPath =
      typeof target === 'string' ? target : await this.pathForRecord(target);
    // The core deletes the record file and cascade-deletes its attachment dir;
    // a missing record throws NotFoundError(record_not_found).
    callCore(() => this.#transaction!.coreTx.delete(this.#name, recordPath));
    this.#noteWrite((state) => state.guard!.set(recordPath, undefined));
  }

  #guardedIndexes(): Array<IndexState<T>> {
    return [...this.#indexes.values()].filter((state) => state.guard !== undefined);
  }

  /** The state of the sheet's records right now, as `UniqueGuard.at` names it. */
  #position(): string | number {
    return this.#transaction?.sheetRevision(this.#name) ?? this.#readRef ?? EMPTY_TREE_HASH;
  }

  #isStale(state: IndexState<T>): boolean {
    return state.guard !== undefined && state.guard.at !== this.#position();
  }

  #staleIndex(): IndexState<T> | undefined {
    return [...this.#indexes.values()].find((state) => this.#isStale(state));
  }

  /**
   * Read a guard's keys from the sheet again. A duplicate the sheet already
   * holds is not an error here: it must not block the write that repairs it.
   */
  async #readGuard(state: IndexState<T>): Promise<void> {
    const guard = new UniqueGuard(this.#position());
    for await (const record of this.query({}, { withBody: false })) {
      guard.set(recordPathOf(record)!, indexKeyOf(state, record));
    }
    state.guard = guard;
  }

  /** Record that this tx-bound sheet staged a write, and apply it to the guards that were current. */
  #noteWrite(apply: (state: IndexState<T>) => void): void {
    const current = this.#guardedIndexes().filter((state) => !this.#isStale(state));
    this.#transaction!.touchSheet(this.#name);
    for (const state of current) {
      apply(state);
      state.guard!.at = this.#position();
    }
  }

  async #ensureIndexBuilt(state: IndexState<T>): Promise<void> {
    // Non-tx reads resolve against the stable open snapshot, so the index can be
    // cached by it; a tx-bound sheet's tree mutates, so rebuild each time.
    const currentHash: string | null =
      this.#transaction !== undefined ? null : this.#readRef ?? null;
    if (state.built && currentHash !== null && state.treeHashAtBuild === currentHash) return;
    const guard = state.unique ? new UniqueGuard(this.#position()) : undefined;

    state.uniqueMap.clear();
    state.multiMap.clear();
    // Index builds always use body-less reads. Indexing by body content is
    // not a supported use case; consumers needing the body should call
    // sheet.loadBody(record) after findByIndex returns.
    // @see specs/behaviors/content-types.md#lazy-body-loading
    for await (const record of this.query({}, { withBody: false })) {
      const rawKey = state.keyFn(record);
      if (rawKey === undefined || rawKey === null) continue;
      const key = String(rawKey);
      if (state.unique) {
        const existing = state.uniqueMap.get(key);
        if (existing) {
          const a = (existing as Record<symbol, unknown>)[RECORD_PATH_KEY];
          const b = (record as Record<symbol, unknown>)[RECORD_PATH_KEY];
          const paths = [a, b].filter((p): p is string => typeof p === 'string');
          throw new IndexError(
            'index_unique_conflict',
            `index "${state.name}" on sheet "${this.#name}": key ${JSON.stringify(key)} appears in multiple records`,
            paths.length > 0 ? { conflictingPaths: paths } : undefined,
          );
        }
        state.uniqueMap.set(key, record);
        guard!.set(recordPathOf(record)!, key);
      } else {
        let arr = state.multiMap.get(key);
        if (!arr) {
          arr = [];
          state.multiMap.set(key, arr);
        }
        arr.push(record);
      }
    }
    state.treeHashAtBuild = currentHash;
    state.built = true;
    if (guard !== undefined) state.guard = guard;
  }

  #readRecordFromText(
    text: string,
    path: string,
    config: SheetConfig,
    opts: { headerOnly?: boolean } = {},
  ): RecordLike {
    const format = this.#getFormat(config);
    let parsed: RecordLike;
    try {
      parsed = opts.headerOnly
        ? format.parseHeaderOnly(text, config.format)
        : format.parse(text, config.format);
    } catch (err) {
      throw new ConfigError(
        'config_invalid',
        `failed to parse record at ${path}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    (parsed as Record<symbol, unknown>)[RECORD_SHEET_KEY] = this.#name;
    (parsed as Record<symbol, unknown>)[RECORD_PATH_KEY] = path;
    return parsed;
  }
}

function stripSymbols(record: RecordLike): RecordLike {
  // Object spread preserves enumerable string-keyed props; Symbol-keyed props
  // (RECORD_SHEET_KEY, RECORD_PATH_KEY) are dropped — exactly what we want
  // before writing to disk.
  return { ...record };
}
