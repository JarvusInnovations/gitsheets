// CLI entry. See specs/api/cli.md.

import { Template } from '../path-template/index.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import process from 'node:process';

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';

import {
  AggregationError,
  ConfigError,
  ContractError,
  GitsheetsError,
  IndexError,
  NotFoundError,
  RefError,
  TransactionError,
  ValidationError,
} from '../errors.js';
import { readTreeBlobText, mergeRecordTexts,
} from '../core.js';
import { assertNotRemoteOnly, openRepo } from '../repository.js';
import type { AggregateSpec, Sheet, UpsertResult } from '../sheet.js';
import type { RecordLike } from '../path-template/index.js';
import { RECORD_PATH_KEY } from '../sheet.js';
import { parseToml, stringifyRecord } from '../toml.js';
import {
  csvHeader,
  inferInputFormat,
  parseRecords,
  stringifyRecord_text,
  validateInputFormat,
  validateOutputFormat,
  type InputFormat,
  type OutputFormat,
} from './formats.js';
import { registerContractsCommands } from './contracts.js';
import { buildTxOpts, CliExit, CliUsageError, openCliRepo, parseTrailerFlag, readRef, recordLabel, type GlobalArgs } from './shared.js';
import { registerSubmoduleCommands } from './submodule.js';

export type { GlobalArgs } from './shared.js';
export { dropOutputOnClosedPipe } from './stdio.js';

interface UpsertArgs extends GlobalArgs {
  sheet: string;
  input?: string;
  format?: string;
  encoding?: string;
  deleteMissing?: boolean;
  attachment?: Record<string, string>;
  patch?: boolean;
}

interface QueryArgs extends GlobalArgs {
  sheet: string;
  filter?: Record<string, string>;
  fields?: string[];
  limit?: number;
  format?: string;
  headers?: boolean;
  body?: boolean;
}

interface AggregateArgs extends GlobalArgs {
  sheet: string;
  filter?: Record<string, string>;
  agg: Array<[string, AggregateSpec]>;
  groupBy?: string;
  format?: string;
}

interface CommitArgs extends GlobalArgs {
  allowEmpty: boolean;
}

type HeadArgs = GlobalArgs;

interface ReconcileArgs extends GlobalArgs {
  sources: string[];
  allowUnresolved: boolean;
}

interface SourcesArgs extends GlobalArgs {
  check: boolean;
  resolve: boolean;
}

interface MigrateReferencesArgs extends GlobalArgs {
  sheet: string;
  config: string;
}

interface FollowArgs extends GlobalArgs {
  sheet: string;
  path: string;
  field: string;
  format?: string;
}

interface UsageArgs extends GlobalArgs {
  target: string;
  json: boolean;
}

interface PushArgs extends GlobalArgs {
  remote: string;
  to?: string;
}

interface RollupArgs extends GlobalArgs {
  sheet: string;
  check: boolean;
}

interface ReadArgs extends GlobalArgs {
  sheet: string;
  path: string;
  format?: string;
}

interface NormalizeArgs extends GlobalArgs {
  sheet: string;
}

interface EditArgs extends GlobalArgs {
  sheet: string;
  path: string;
}

interface InferArgs extends GlobalArgs {
  sheet: string;
}

interface MigrateConfigArgs extends GlobalArgs {
  sheet: string;
}

interface InitArgs extends GlobalArgs {
  sheet: string;
  path?: string;
  schema?: string;
  force?: boolean;
  /** Explicit spelling of what init does — commit the config (specs/behaviors/default-branch.md#bootstrapping). */
  commit?: boolean;
}

interface MergeArgs extends GlobalArgs {
  theirs?: string;
  into?: string;
  prefer?: string;
  /** `--no-ff` sets it false: write a merge commit even when a fast-forward is possible. */
  ff?: boolean;
  dryRun: boolean;
  installDriver: boolean;
}

interface MergeDriverArgs extends GlobalArgs {
  base: string;
  ours: string;
  theirs: string;
  path: string;
}

interface CheckArgs extends GlobalArgs {
  sheet: string;
  file?: string;
  fix?: boolean;
}

// Exit codes per specs/api/cli.md
function exitCodeForError(err: unknown): number {
  if (err instanceof CliExit) return err.exitCode;
  if (err instanceof CliUsageError) return 2;
  if (err instanceof ValidationError) return 22;
  if (err instanceof AggregationError) return 23;
  if (err instanceof ConfigError) return 64;
  if (err instanceof RefError) return 65;
  if (err instanceof NotFoundError) return 66;
  if (err instanceof ContractError) return 67;
  if (err instanceof TransactionError) return 69;
  if (err instanceof IndexError) return 70;
  if (err instanceof GitsheetsError) return 1;
  return 1;
}

function reportError(err: unknown, titles: boolean): void {
  const out = process.stderr;
  if (err instanceof CliExit) return; // the command printed its own message
  if (err instanceof CliUsageError) {
    out.write(`gitsheets: ${err.message}\n`);
    return;
  }
  if (err instanceof GitsheetsError) {
    out.write(`gitsheets: ${err.name}: ${err.message}\n`);
    out.write(`  code:   ${err.code}\n`);
    if (err instanceof ValidationError && err.issues.length > 0) {
      for (const i of err.issues) {
        out.write(
          `  issue:  ${i.path.join('.') || '<root>'}: ${i.message} (${i.source})` +
            `${i.contract ? ` [${i.contract}]` : ''}` +
            `${i.source === 'reference' ? ` [${i.sheet}/${recordLabel(i.record ?? '', i.title, titles)}]` : ''}\n`,
        );
      }
    }
    if (err instanceof ContractError && err.issues && err.issues.length > 0) {
      for (const i of err.issues) {
        out.write(
          `  issue:  ${i.path.join('.') || '<root>'}: ${i.message}${i.contract ? ` [${i.contract}]` : ''}\n`,
        );
      }
    }
    if (err instanceof AggregationError) {
      out.write(`  sheet:  ${err.sheet}\n  aggregate: ${err.aggregate}\n`);
      if (err.partition !== undefined) out.write(`  partition: ${err.partition}\n`);
    }
    if (err.cause !== undefined) {
      out.write(`  cause:  ${err.cause instanceof Error ? err.cause.message : String(err.cause)}\n`);
    }
    return;
  }
  if (err instanceof Error) {
    out.write(`gitsheets: ${err.name}: ${err.message}\n`);
    return;
  }
  out.write(`gitsheets: ${String(err)}\n`);
}

async function readInput(input: string | undefined, encoding: BufferEncoding): Promise<string> {
  if (input === undefined || input === '-') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
    }
    return Buffer.concat(chunks).toString(encoding);
  }
  // Treat anything starting with `{` or `[` as inline JSON, otherwise a path.
  const trimmed = input.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return input;
  return readFile(input, encoding);
}

const VALID_ENCODINGS: ReadonlySet<BufferEncoding> = new Set([
  'utf8',
  'utf-8',
  'utf16le',
  'utf-16le',
  'ascii',
  'latin1',
  'binary',
  'base64',
  'hex',
]);

function resolveEncoding(raw: string | undefined): BufferEncoding {
  const enc = (raw ?? 'utf8').toLowerCase() as BufferEncoding;
  if (!VALID_ENCODINGS.has(enc)) {
    throw new CliUsageError(`--encoding "${raw}" is not a recognized encoding`);
  }
  return enc;
}

async function loadRepoAndSheet(
  argv: GlobalArgs & { sheet: string },
): Promise<{ repo: Awaited<ReturnType<typeof openRepo>>; sheet: Sheet }> {
  const repo = await openCliRepo(argv);
  // `--ref` pins every read (specs/api/cli.md "Global flags"). Commands that
  // then commit do so through `repo.transact` with `parent: --ref`
  // (buildTxOpts), so the read side and the commit see the same ref.
  const sheetOpts: { root?: string; prefix?: string; ref?: string } = {};
  if (argv.root) sheetOpts.root = argv.root;
  if (argv.prefix) sheetOpts.prefix = argv.prefix;
  if (argv.ref) sheetOpts.ref = argv.ref;
  const sheet = await repo.openSheet(argv.sheet, sheetOpts);
  return { repo, sheet };
}

// --- Commands ---

async function runUpsert(argv: UpsertArgs): Promise<void> {
  const { repo, sheet } = await loadRepoAndSheet(argv);
  void sheet; // loadRepoAndSheet validates the config exists
  const encoding = resolveEncoding(argv.encoding);
  // yargs-parser turns a bare `-` positional into `''` (#392); `-` is the
  // stdin sentinel and never a file name (specs/api/cli.md "upsert").
  const input = argv.input === '' ? '-' : argv.input;
  const explicitFormat = validateInputFormat(argv.format);
  const format: InputFormat = explicitFormat ?? inferInputFormat(input);
  const text = await readInput(input, encoding);
  const records = parseRecords(text, format);
  if (records.length === 0) return;

  const attachmentMap = argv.attachment ?? {};
  const attachmentNames = Object.keys(attachmentMap);
  if (attachmentNames.length > 0 && records.length !== 1) {
    throw new CliUsageError(
      `--attachment requires a single-record input (got ${records.length} records)`,
    );
  }

  // Resolve attachment source paths up front so a missing file fails before
  // the transaction opens. The bytes are later hashed into the ODB via the
  // binding (`repo.writeBlob`) so binary content is hashed verbatim. For `-`
  // (stdin), we buffer it to a tmp file first since stdin may already be
  // consumed by the record input.
  const attachmentSources: Record<string, string> = {}; // name → absolute path
  const tmpDirs: string[] = []; // cleanup at end
  let stdinConsumed = input === '-' || input === undefined;
  const inputDir = input && input !== '-' ? dirname(input) : process.cwd();
  for (const name of attachmentNames) {
    const source = attachmentMap[name]!;
    if (source === '-') {
      if (stdinConsumed) {
        throw new CliUsageError(
          `--attachment ${name}=-: stdin is already consumed; only one '-' source per command`,
        );
      }
      stdinConsumed = true;
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
      }
      const dir = await mkdtemp(join(tmpdir(), 'gitsheets-attach-'));
      tmpDirs.push(dir);
      const tmpPath = join(dir, 'data');
      await writeFile(tmpPath, Buffer.concat(chunks));
      attachmentSources[name] = tmpPath;
    } else {
      const resolved = isAbsolute(source) ? source : join(inputDir, source);
      attachmentSources[name] = resolved;
    }
  }

  if (argv.patch && argv.deleteMissing) {
    throw new CliUsageError('--patch and --delete-missing cannot be combined');
  }
  if (argv.patch && attachmentNames.length > 0) {
    throw new CliUsageError('--patch and --attachment cannot be combined');
  }

  // For --patch: pre-load the sheet's path-template so we know which input
  // fields form the query (record-identifier) and which are the patch payload.
  let templateKeyFields: ReadonlySet<string> | undefined;
  if (argv.patch) {
    const config = await sheet.readConfig();
    const tpl = (await import('../path-template/index.js')).Template.fromString(config.path);
    templateKeyFields = new Set(tpl.getFieldNames());
    if (templateKeyFields.size === 0) {
      throw new Error(
        '--patch: cannot auto-derive a query — sheet path template has no extractable field names',
      );
    }
  }

  const messageDefault = argv.patch
    ? `${argv.sheet} patch (${records.length})`
    : argv.deleteMissing
      ? `${argv.sheet} full-replace (${records.length})`
      : `${argv.sheet} upsert (${records.length})`;
  const txOpts = buildTxOpts(argv, messageDefault);

  const txSheetOpts: { prefix?: string } = argv.prefix ? { prefix: argv.prefix } : {};

  // For --delete-missing, capture the existing record paths BEFORE the
  // transaction opens, so we can compute the "missing" set after all upserts.
  // Reading from the same Sheet handle the loadRepoAndSheet returned gives us
  // the committed snapshot at --ref (else the default branch) — the parent
  // the transaction commits onto — not the in-flight tx state.
  const existingPaths = new Set<string>();
  if (argv.deleteMissing) {
    for await (const r of sheet.query()) {
      const p = (r as Record<symbol, unknown>)[Symbol.for('gitsheets-path')];
      if (typeof p === 'string') existingPaths.add(p);
    }
  }

  await repo.transact(txOpts, async (tx) => {
    const target = tx.sheet(argv.sheet, txSheetOpts);
    const upsertedPaths = new Set<string>();
    let lastResult: UpsertResult | undefined;
    for (const record of records) {
      if (argv.patch && templateKeyFields) {
        // Split the input into (query, partial) using the template's field
        // names: keys present in the template AND in the record form the
        // query; the rest is the JSON Merge Patch payload.
        const query: RecordLike = {};
        const partial: RecordLike = {};
        for (const [k, v] of Object.entries(record)) {
          if (templateKeyFields.has(k)) {
            query[k] = v;
          } else {
            partial[k] = v;
          }
        }
        if (Object.keys(query).length === 0) {
          throw new Error(
            `--patch: input record does not include any of the path-template fields (${[...templateKeyFields].join(', ')})`,
          );
        }
        const result: UpsertResult = await target.patch(query, partial as Partial<typeof record>);
        upsertedPaths.add(result.path);
        process.stdout.write(`${result.blob.hash} ${result.path}\n`);
        lastResult = result;
        continue;
      }
      const result: UpsertResult = await target.upsert(record);
      upsertedPaths.add(result.path);
      process.stdout.write(`${result.blob.hash} ${result.path}\n`);
      lastResult = result;
    }
    // Attach files alongside the (single) record. Already guarded above to
    // run only when records.length === 1. Each source is read and hashed into
    // the ODB via the binding (`repo.writeBlob`); binary content is hashed
    // verbatim and placed in the tree with `writeChildBytes`.
    if (attachmentNames.length > 0 && lastResult) {
      const blobMap: Record<string, import('../working-tree.js').BlobHandle> = {};
      for (const [name, sourcePath] of Object.entries(attachmentSources)) {
        const bytes = await readFile(sourcePath);
        blobMap[name] = await repo.writeBlob(bytes);
      }
      const stored = await target.setAttachments(lastResult.path, blobMap);
      for (const name of attachmentNames) {
        process.stdout.write(`+ ${lastResult.path}/${name}\n`);
        // A policy that strips metadata stores other bytes than given; say so
        // once, on stderr, so stdout stays one line per path
        // (specs/api/cli.md "upsert").
        const given = blobMap[name]!;
        const kept = stored[name];
        if (kept && kept.hash !== given.hash) {
          process.stderr.write(
            `gitsheets: ${lastResult.path}/${name}: metadata stripped, stored ${kept.size} bytes as ${kept.hash} (given ${given.size} bytes)\n`,
          );
        }
      }
    }
    if (argv.deleteMissing) {
      // Anything in the existing set that's not in the upserted set must die.
      for (const p of existingPaths) {
        if (!upsertedPaths.has(p)) {
          await target.delete(p);
          process.stdout.write(`- ${p}\n`);
        }
      }
    }
  });

  // Clean up tmp dirs used to materialize stdin-sourced attachments.
  for (const dir of tmpDirs) {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Parse `--filter` clauses into a `Sheet.query` filter. `field=value` is an
 * equality entry; `>=`, `<=`, `>`, `<` build a range entry on the field
 * (several bounds on one field merge into one range object). Values stay
 * strings, so comparisons follow the string-bound rules in
 * specs/api/sheet.md — an ISO 8601 value compares chronologically against a
 * datetime field, and a range on a date-bucket path field prunes the walk.
 * Operators are matched longest-first so `>=` beats `>`.
 *
 * @see specs/api/cli.md § `git sheet query`
 */
export function parseCliFilters(raw: string[] | string): RecordLike {
  const items = Array.isArray(raw) ? raw : [raw];
  const out: RecordLike = {};
  const OPS: Array<[string, string | undefined]> = [
    ['>=', '$gte'],
    ['<=', '$lte'],
    ['>', '$gt'],
    ['<', '$lt'],
    ['=', undefined],
  ];
  for (const item of items) {
    let matched = false;
    for (const [token, op] of OPS) {
      const idx = item.indexOf(token);
      if (idx <= 0) continue;
      const field = item.slice(0, idx);
      const value = item.slice(idx + token.length);
      if (op === undefined) {
        out[field] = value;
      } else {
        const existing = out[field];
        const range: RecordLike =
          existing !== null && typeof existing === 'object' ? (existing as RecordLike) : {};
        range[op] = value;
        out[field] = range;
      }
      matched = true;
      break;
    }
    if (!matched) {
      throw new CliUsageError(`--filter expects field=value or field>=value / <= / > / <, got ${item}`);
    }
  }
  return out;
}

/** The key `--title` adds to each record it prints. */
const TITLE_KEY = '_title';

/**
 * `record` with its title, or `null` when it has a field of that name already,
 * which is the record's and stays. Never fails: a title that cannot be made is
 * the key.
 */
async function withTitle(sheet: Sheet, record: RecordLike): Promise<RecordLike | null> {
  if (TITLE_KEY in record) return null;
  const key = String((record as Record<symbol, unknown>)[RECORD_PATH_KEY]);
  const title = await sheet.titleOf(record).then((t) => t.title, () => key);
  return { ...record, [TITLE_KEY]: title };
}

function warnOwnTitle(count: number): void {
  if (count === 0) return;
  process.stderr.write(
    `gitsheets: ${count} record(s) have a field named ${TITLE_KEY}; --title left it as it is\n`,
  );
}

async function runQuery(argv: QueryArgs): Promise<void> {
  const { sheet } = await loadRepoAndSheet(argv);
  const filter = (argv.filter as RecordLike | undefined) ?? {};
  if (argv.format === 'geojson') {
    if (argv.title) throw new CliUsageError('--title does not apply to --format=geojson');
    return runQueryGeoJSON(argv, sheet, filter);
  }
  const format: OutputFormat = validateOutputFormat(argv.format) ?? 'json';
  const headers = argv.headers ?? true;
  const fields = argv.title && argv.fields ? [...argv.fields, TITLE_KEY] : argv.fields;
  // `--body` defaults to true; `--no-body` flips it off via yargs' implicit
  // boolean negation. No effect on TOML sheets.
  const withBody = argv.body ?? true;

  let yielded = 0;
  let headerWritten = false;
  let ownTitle = 0;
  const allRecords: RecordLike[] = []; // only used for TOML output

  for await (const found of sheet.query(filter, { withBody })) {
    let record = found;
    if (argv.title) {
      const titled = await withTitle(sheet, found);
      if (titled === null) ownTitle++;
      else record = titled;
    }
    if (format === 'csv' || format === 'tsv') {
      if (!headerWritten) {
        // Header columns come from --fields, otherwise from the first record.
        const cols = fields ?? Object.keys(record).filter((k) => !k.startsWith('__'));
        if (headers) process.stdout.write(csvHeader(cols, format));
        headerWritten = true;
      }
      process.stdout.write(stringifyRecord_text(record, format, fields));
    } else if (format === 'toml') {
      // TOML needs all records to assemble [[records]] — buffer.
      allRecords.push(record);
    } else {
      // json (default) — stream NDJSON
      process.stdout.write(stringifyRecord_text(record, 'json', fields));
    }

    yielded++;
    if (argv.limit !== undefined && yielded >= argv.limit) break;
  }
  warnOwnTitle(ownTitle);

  if (format === 'toml') {
    // Emit a single TOML document with a [[records]] array. The wrapper keeps
    // the output round-trippable through `parseRecords(text, 'toml')`.
    for (const r of allRecords) {
      process.stdout.write('[[records]]\n');
      process.stdout.write(stringifyRecord_text(r, 'toml', fields));
    }
  }
}

/**
 * `query --format=geojson`: one RFC 7946 FeatureCollection from the library's
 * encoder, streamed, then a newline. A sheet with no geometry declaration
 * throws `ConfigError` (`geometry_undeclared`) before any output; records
 * whose geometry is present but invalid are written with null geometry and
 * counted on stderr.
 *
 * @see specs/api/cli.md § `git sheet query`, specs/behaviors/geometry.md § GeoJSON
 */
async function runQueryGeoJSON(argv: QueryArgs, sheet: Sheet, filter: RecordLike): Promise<void> {
  let invalid = 0;
  const chunks = sheet.queryGeoJSON(filter, {
    withBody: argv.body ?? true,
    ...(argv.fields !== undefined ? { fields: argv.fields } : {}),
    ...(argv.limit !== undefined ? { limit: argv.limit } : {}),
    onInvalidGeometry: () => {
      invalid++;
    },
  });
  for await (const chunk of chunks) process.stdout.write(chunk);
  process.stdout.write('\n');
  if (invalid > 0) {
    process.stderr.write(
      `gitsheets: ${invalid} record(s) with invalid geometry written with null geometry; run \`git sheet check ${argv.sheet}\`\n`,
    );
  }
}

/**
 * Parse one `--agg <name>=<form>[:<field>]` clause: `count`, or `sum` / `min`
 * / `max` / `avg` / `distinct` with a field. `reduce` is library-only.
 *
 * @see specs/api/cli.md § `git sheet aggregate`
 */
export function parseAggClause(item: string): [string, AggregateSpec] {
  const eq = item.indexOf('=');
  const name = eq > 0 ? item.slice(0, eq) : '';
  const rhs = eq > 0 ? item.slice(eq + 1) : '';
  const colon = rhs.indexOf(':');
  const form = colon === -1 ? rhs : rhs.slice(0, colon);
  const field = colon === -1 ? undefined : rhs.slice(colon + 1);
  if (!name) {
    throw new CliUsageError(`--agg expects <name>=<form>[:<field>], got ${item}`);
  }
  if (form === 'count') {
    if (field !== undefined) throw new CliUsageError(`--agg ${name}: count takes no field, got ${item}`);
    return [name, { count: true }];
  }
  if (form === 'sum' || form === 'min' || form === 'max' || form === 'avg' || form === 'distinct') {
    if (!field) throw new CliUsageError(`--agg ${name}: ${form} needs a field (${name}=${form}:<field>)`);
    return [name, { [form]: field } as unknown as AggregateSpec];
  }
  throw new CliUsageError(
    `--agg ${name}: unknown form ${JSON.stringify(form)} — use count, sum, min, max, avg, or distinct (reduce is library-only)`,
  );
}

async function runAggregate(argv: AggregateArgs): Promise<void> {
  const { sheet } = await loadRepoAndSheet(argv);
  const format = argv.format ?? 'json';
  if (format !== 'json' && format !== 'toml') {
    throw new CliUsageError(`--format must be one of: json, toml (got "${format}")`);
  }
  // Null-prototype so names like `toString` aren't mistaken for duplicates.
  const aggregates = Object.create(null) as Record<string, AggregateSpec>;
  for (const [name, spec] of argv.agg) {
    if (Object.hasOwn(aggregates, name)) throw new CliUsageError(`--agg ${name} given twice`);
    aggregates[name] = argv.groupBy !== undefined ? { ...spec, groupBy: argv.groupBy } : spec;
  }
  const filter = (argv.filter as RecordLike | undefined) ?? {};
  const result = await sheet.aggregate(filter, aggregates);
  process.stdout.write(stringifyRecord_text(result, format));
}

// `git sheet rollup <sheet> [--check]` — specs/api/cli.md, specs/behaviors/rollups.md
// "Materializing explicitly".
async function runRollup(argv: RollupArgs): Promise<void> {
  const repo = await openCliRepo(argv);
  // Reads at --ref when given (the parent the materialize commit lands on).
  const sheetOpts: { root?: string; prefix?: string; ref?: string } = {};
  if (argv.root) sheetOpts.root = argv.root;
  if (argv.prefix) sheetOpts.prefix = argv.prefix;
  if (argv.ref) sheetOpts.ref = argv.ref;
  if (argv.check) {
    // --check reads and writes nothing.
    const sheet = await repo.openSheet(argv.sheet, sheetOpts);
    const entries = await sheet.rollupStatus();
    for (const e of entries) process.stdout.write(`${e.status} ${e.path}\n`);
    if (entries.length > 0) {
      throw new Error(
        `rollup --check: ${entries.length} partition(s) of ${argv.sheet} are not fresh — run \`git sheet rollup ${argv.sheet}\` to repair`,
      );
    }
    return;
  }
  const sheet = await repo.openSheet(argv.sheet, sheetOpts);
  await sheet.rollupStatus(); // a non-rollup sheet fails here, before a transaction opens
  const txOpts = buildTxOpts(argv, `${argv.sheet} rollup`);
  const txSheetOpts: { prefix?: string } = argv.prefix ? { prefix: argv.prefix } : {};
  let out: { recomputed: string[]; deleted: string[] } = { recomputed: [], deleted: [] };
  await repo.transact(txOpts, async (tx) => {
    out = await tx.sheet(argv.sheet, txSheetOpts).materialize();
  });
  for (const p of out.recomputed) process.stdout.write(`recomputed ${p}\n`);
  for (const p of out.deleted) process.stdout.write(`deleted ${p}\n`);
}

async function runRead(argv: ReadArgs): Promise<void> {
  const { sheet } = await loadRepoAndSheet(argv);
  const format: OutputFormat = validateOutputFormat(argv.format) ?? 'json';
  // The path is treated as the record's full slug-rendered key plus optional
  // .toml extension. For the simple `${{ slug }}` case this is just the slug.
  const target = argv.path.endsWith('.toml') ? argv.path.slice(0, -5) : argv.path;
  // One blob read by rendered path — no sheet scan (specs/api/sheet.md#sheetget).
  let found: RecordLike | undefined = await sheet.get(target);
  if (!found) {
    throw new NotFoundError('record_not_found', `${argv.sheet}: no record at ${target}`);
  }
  if (argv.title) {
    const titled = await withTitle(sheet, found);
    if (titled === null) warnOwnTitle(1);
    else found = titled;
  }
  if (format === 'json') {
    // Pretty-print for human reads — JSON.stringify(_, null, 2) matches v1.0 behavior
    const cleaned = { ...found };
    delete (cleaned as Record<symbol, unknown>)[Symbol.for('gitsheets-path')];
    delete (cleaned as Record<symbol, unknown>)[Symbol.for('gitsheets-sheet')];
    process.stdout.write(`${JSON.stringify(cleaned, null, 2)}\n`);
    return;
  }
  process.stdout.write(stringifyRecord_text(found, format));
}

/**
 * Read the raw TOML bytes of a sheet config at HEAD (or whichever ref the
 * caller's `--ref` points to). Returns the file's text content.
 *
 * Reads the raw blob through the core rather than the parsed Sheet config so
 * the same helper supports both v1.0-shaped and pre-v1.0
 * (`[gitsheet.fields]`) configs — `migrate-config` operates on the latter.
 */
async function readSheetConfigText(
  gitDir: string,
  ref: string,
  configPath: string,
): Promise<string> {
  const text = readTreeBlobText(gitDir, ref, configPath);
  if (text === null) {
    throw new ConfigError('config_missing', `sheet config not found at ${ref}:${configPath}`);
  }
  return text;
}

/** Update one of a record-like field's observed type info during inference. */
function observeField(
  acc: Record<string, { types: Set<string>; min?: number; max?: number; items?: Set<string> }>,
  key: string,
  value: unknown,
): void {
  if (!acc[key]) acc[key] = { types: new Set() };
  const slot = acc[key];
  if (value === null) {
    slot.types.add('null');
  } else if (Array.isArray(value)) {
    slot.types.add('array');
    if (!slot.items) slot.items = new Set();
    for (const el of value) slot.items.add(jsonTypeOf(el));
  } else if (value instanceof Date) {
    slot.types.add('string'); // TOML datetimes stringify as ISO-8601 in JSON Schema
  } else if (typeof value === 'object') {
    slot.types.add('object');
  } else if (typeof value === 'number') {
    slot.types.add(Number.isInteger(value) ? 'integer' : 'number');
    if (slot.min === undefined || value < slot.min) slot.min = value;
    if (slot.max === undefined || value > slot.max) slot.max = value;
  } else if (typeof value === 'boolean') {
    slot.types.add('boolean');
  } else if (typeof value === 'string') {
    slot.types.add('string');
  }
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'string';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

async function runInfer(argv: InferArgs): Promise<void> {
  const { repo, sheet } = await loadRepoAndSheet(argv);
  const configPath = `${argv.root && argv.root !== '/' && argv.root !== '.' ? argv.root + '/' : ''}.gitsheets/${argv.sheet}.toml`;

  const observed: Record<
    string,
    { types: Set<string>; min?: number; max?: number; items?: Set<string> }
  > = {};
  const presence: Map<string, number> = new Map();
  let recordCount = 0;
  for await (const record of sheet.query()) {
    recordCount++;
    for (const [k, v] of Object.entries(record)) {
      presence.set(k, (presence.get(k) ?? 0) + 1);
      observeField(observed, k, v);
    }
  }

  if (recordCount === 0) {
    process.stderr.write('gitsheets: no records to infer from\n');
    return;
  }

  const properties: Record<string, RecordLike> = {};
  for (const [field, info] of Object.entries(observed)) {
    const types = [...info.types].sort();
    const prop: RecordLike = {};
    prop['type'] = types.length === 1 ? types[0]! : types;
    if (info.items && info.items.size > 0) {
      const itemTypes = [...info.items].sort();
      prop['items'] = { type: itemTypes.length === 1 ? itemTypes[0]! : itemTypes };
    }
    if (info.min !== undefined) prop['minimum'] = info.min;
    if (info.max !== undefined) prop['maximum'] = info.max;
    properties[field] = prop;
  }
  // Fields present on every record, plus the template's static fields (always
  // required — see migrate-config and specs/behaviors/path-templates.md).
  const required = [
    ...new Set([
      ...[...presence.entries()].filter(([, count]) => count === recordCount).map(([n]) => n),
      ...Template.fromString((await sheet.readConfig()).path).getStaticFieldNames(),
    ]),
  ].sort();

  // Read existing config and merge schema into it (preserving root / path / fields).
  const ref = readRef(argv, repo);
  const configText = await readSheetConfigText(repo.gitDir, ref, configPath);
  const parsed = parseToml(configText) as RecordLike;
  const gitsheet = (parsed['gitsheet'] ?? {}) as RecordLike;
  const newSchema: RecordLike = { type: 'object', properties };
  if (required.length > 0) newSchema['required'] = required;
  gitsheet['schema'] = newSchema;
  parsed['gitsheet'] = gitsheet;

  const newText = stringifyRecord(parsed);
  const txOpts = buildTxOpts(argv, `${argv.sheet} infer schema (${Object.keys(properties).length} fields)`);
  await repo.transact(txOpts, async (tx) => {
    tx.writeFile(configPath, newText);
  });
  process.stdout.write(
    `inferred schema for .gitsheets/${argv.sheet}.toml — ${Object.keys(properties).length} properties, ${required.length} required\n`,
  );
}

async function runInit(argv: InitArgs): Promise<void> {
  if (argv.commit === false) {
    throw new CliUsageError('init --no-commit is not supported: init always commits the config (--commit is the explicit spelling)');
  }
  const repo = await openCliRepo(argv);
  const configPath = `${argv.root && argv.root !== '/' && argv.root !== '.' ? argv.root + '/' : ''}.gitsheets/${argv.sheet}.toml`;

  // Refuse to overwrite an existing config (unless --force).
  const ref = readRef(argv, repo);
  if (!argv.force) {
    try {
      await readSheetConfigText(repo.gitDir, ref, configPath);
      throw new Error(
        `.gitsheets/${argv.sheet}.toml already exists at ${ref} — use --force to overwrite`,
      );
    } catch (err) {
      // err is "already exists" → rethrow; otherwise it doesn't exist → proceed.
      if (
        err instanceof Error &&
        err.message.startsWith(`.gitsheets/${argv.sheet}.toml already exists`)
      ) {
        throw err;
      }
    }
  }

  const config: RecordLike = {
    gitsheet: {
      root: argv.sheet,
      path: argv.path ?? '${{ id }}',
    },
  };

  if (argv.schema) {
    const schemaText = await readFile(argv.schema, 'utf8');
    const schemaParsed = JSON.parse(schemaText);
    if (typeof schemaParsed !== 'object' || schemaParsed === null) {
      throw new Error(`--schema: ${argv.schema} did not parse as a JSON object`);
    }
    (config['gitsheet'] as RecordLike)['schema'] = schemaParsed;
  }

  const newText = stringifyRecord(config);

  // Validate the config parses through the standard SheetConfig loader so we
  // don't commit something we'll then fail to open.
  try {
    const { parseConfigToml } = await import('../toml.js');
    parseConfigToml(newText, configPath);
  } catch (err) {
    throw new Error(
      `init produced an invalid config: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const txOpts: import('../transaction.js').TransactionOptions = await bootstrapTxOpts(
    repo,
    buildTxOpts(argv, `${argv.sheet} init sheet config`),
  );
  await repo.transact(txOpts, async (tx) => {
    tx.writeFile(configPath, newText);
  });
  process.stdout.write(`created .gitsheets/${argv.sheet}.toml\n`);
}

/**
 * `init` onto a `--ref` branch that does not exist yet: start it with a root
 * commit (an orphan transaction creating that branch) rather than failing to
 * resolve the parent. The default-branch case needs nothing here —
 * `repo.transact` bootstraps an unborn default branch itself.
 * See specs/behaviors/default-branch.md#bootstrapping.
 */
async function bootstrapTxOpts(
  repo: Awaited<ReturnType<typeof openRepo>>,
  txOpts: ReturnType<typeof buildTxOpts>,
): Promise<import('../transaction.js').TransactionOptions> {
  const parent = txOpts.parent;
  if (parent === undefined || (await repo.resolveRef(parent)) !== null) return txOpts;
  // Only a plain branch name is bootstrapped (specs/api/cli.md `init`):
  // anything else keeps the transaction's own ref_not_found.
  if (parent === 'HEAD' || (parent.startsWith('refs/') && !parent.startsWith('refs/heads/'))) return txOpts;
  const name = parent.replace(/^refs\/heads\//, '');
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    await promisify(execFile)('git', ['check-ref-format', '--branch', name], { cwd: repo.gitDir });
  } catch {
    return txOpts;
  }
  if (name.startsWith('@') || name === 'HEAD') return txOpts;
  await assertNotRemoteOnly(repo.gitDir, name, '--ref');
  return { ...txOpts, parent: null, branch: txOpts.branch ?? `refs/heads/${name}` };
}

async function runMigrateConfig(argv: MigrateConfigArgs): Promise<void> {
  const repo = await openCliRepo(argv);
  const configPath = `${argv.root && argv.root !== '/' && argv.root !== '.' ? argv.root + '/' : ''}.gitsheets/${argv.sheet}.toml`;

  const ref = readRef(argv, repo);
  const configText = await readSheetConfigText(repo.gitDir, ref, configPath);
  const parsed = parseToml(configText) as RecordLike;
  const gitsheet = (parsed['gitsheet'] ?? {}) as RecordLike;
  const fields = gitsheet['fields'] as Record<string, RecordLike> | undefined;

  if (!fields || typeof fields !== 'object') {
    process.stderr.write('gitsheets: no [gitsheet.fields] block to migrate\n');
    return;
  }

  const properties: Record<string, RecordLike> = {};
  const remainingFields: Record<string, RecordLike> = {};
  let warnings = 0;
  for (const [name, cfg] of Object.entries(fields)) {
    if (typeof cfg !== 'object' || cfg === null) continue;
    const schemaProp: RecordLike = {};
    const remainingField: RecordLike = {};
    if (cfg['type'] !== undefined) schemaProp['type'] = cfg['type'];
    if (cfg['enum'] !== undefined) schemaProp['enum'] = cfg['enum'];
    if (cfg['default'] !== undefined) schemaProp['default'] = cfg['default'];
    if (cfg['sort'] !== undefined) remainingField['sort'] = cfg['sort'];
    // A reference is a store-level rule, not shape: it stays on the field (behaviors/references.md).
    if (cfg['reference'] !== undefined) remainingField['reference'] = cfg['reference'];
    // So is a generated id (behaviors/generated-ids.md).
    if (cfg['generate'] !== undefined) remainingField['generate'] = cfg['generate'];
    if (cfg['trueValues'] !== undefined || cfg['falseValues'] !== undefined) {
      process.stderr.write(
        `gitsheets: warning — ${name}.trueValues/falseValues moved out of validation (use a CSV-ingest helper)\n`,
      );
      warnings++;
    }
    if (Object.keys(schemaProp).length > 0) properties[name] = schemaProp;
    if (Object.keys(remainingField).length > 0) remainingFields[name] = remainingField;
  }

  // Rebuild gitsheet block: drop the old fields, keep root/path, add schema.
  const newGitsheet: RecordLike = {};
  for (const [k, v] of Object.entries(gitsheet)) {
    if (k === 'fields' || k === 'schema') continue;
    newGitsheet[k] = v;
  }
  if (Object.keys(remainingFields).length > 0) newGitsheet['fields'] = remainingFields;
  if (Object.keys(properties).length > 0) {
    // The template's static fields are always required: a record missing one
    // can never be stored, and the open-time template-coherence check
    // (specs/behaviors/path-templates.md) rejects a schema that omits them.
    const required = Template.fromString(String(gitsheet['path'] ?? '')).getStaticFieldNames();
    const schema: RecordLike = { type: 'object' };
    if (required.length > 0) schema['required'] = required;
    schema['properties'] = properties;
    newGitsheet['schema'] = schema;
  }
  parsed['gitsheet'] = newGitsheet;

  const newText = stringifyRecord(parsed);
  const txOpts = buildTxOpts(argv, `${argv.sheet} migrate-config`);
  await repo.transact(txOpts, async (tx) => {
    tx.writeFile(configPath, newText);
  });
  process.stdout.write(
    `migrated .gitsheets/${argv.sheet}.toml — ${Object.keys(properties).length} property migrations${warnings ? `, ${warnings} warning(s)` : ''}\n`,
  );
}

/**
 * `gitsheets merge <theirs>` — sheet-aware merge (specs/behaviors/merge.md).
 * Conflicts are listed on stderr and exit 1 with nothing written unless
 * `--prefer` resolves them.
 */
/**
 * `gitsheets merge --install-driver` — register the merge driver
 * (specs/behaviors/merge.md "Merge driver"): the two `merge.gitsheets.*`
 * git-config keys plus one `.gitattributes` line per sheet at HEAD, kept
 * idempotent and never committed.
 */
async function runInstallDriver(argv: MergeArgs): Promise<void> {
  const repo = await openCliRepo(argv);
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const exec = promisify(execFile);
  const git = async (...args: string[]): Promise<string> =>
    (await exec('git', args, { cwd: repo.gitDir })).stdout.trim();

  await git('config', 'merge.gitsheets.name', 'gitsheets record merge');
  await git('config', 'merge.gitsheets.driver', 'git sheet merge-driver %O %A %B %P');
  process.stdout.write('set: merge.gitsheets.name = "gitsheets record merge"\n');
  process.stdout.write('set: merge.gitsheets.driver = "git sheet merge-driver %O %A %B %P"\n');

  const root = argv.root && argv.root !== '/' ? argv.root : '.';
  const sheets = await sheetsAtHead(repo, root);
  const wanted: string[] = [];
  for (const name of Object.keys(sheets).sort()) {
    const config = await sheets[name]!.readConfig();
    const base = [root === '.' ? '' : root, config.root === '.' ? '' : config.root].filter((p) => p.length > 0).join('/');
    const pattern = `${base.length > 0 ? `${base}/` : ''}**/*${extensionFor(config.format.type)}`;
    const line = `${pattern} merge=gitsheets`;
    if (!wanted.includes(line)) wanted.push(line);
  }

  // Running git inside `.git` itself reports "bare", so ask the config and
  // resolve the top level from the directory that contains the git dir.
  let workTree: string | null = null;
  try {
    const bare = (await exec('git', ['--git-dir', repo.gitDir, 'config', '--get', 'core.bare'])).stdout.trim();
    if (bare !== 'true') {
      workTree = (await exec('git', ['-C', dirname(repo.gitDir), 'rev-parse', '--show-toplevel'])).stdout.trim();
    }
  } catch {
    workTree = null;
  }
  if (workTree === null) {
    process.stdout.write('bare repository — add these lines to .gitattributes in a working tree:\n');
    for (const line of wanted) process.stdout.write(`  ${line}\n`);
    return;
  }
  const attributesPath = join(workTree, '.gitattributes');
  const existing = await readFile(attributesPath, 'utf8').catch(() => '');
  const have = new Set(existing.split('\n').map((l) => l.trim()).filter((l) => l.length > 0));
  const added = wanted.filter((line) => !have.has(line));
  for (const line of wanted) {
    process.stdout.write(`${have.has(line) ? 'kept' : 'added'}: ${line}\n`);
  }
  if (added.length > 0) {
    const sep = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
    await writeFile(attributesPath, `${existing}${sep}${added.join('\n')}\n`, 'utf8');
    process.stdout.write(`wrote ${attributesPath} — review and commit it\n`);
  } else {
    process.stdout.write(`${attributesPath} already up to date\n`);
  }
}

async function runMerge(argv: MergeArgs): Promise<void> {
  // A merge commit's parents are git's (specs/api/cli.md "git sheet merge").
  if ((argv.alsoParent && argv.alsoParent.length > 0) || argv.replace !== undefined) {
    throw new CliUsageError("merge: --also-parent and --replace are not taken — a merge commit's parents are git's");
  }
  if (argv.installDriver) return runInstallDriver(argv);
  const repo = await openCliRepo(argv);
  const opts: import('../repository.js').MergeOptions = {
    theirs: argv.theirs!,
    commit: !argv.dryRun,
    ...(argv.into ? { ours: argv.into } : {}),
    ...(argv.prefer ? { prefer: argv.prefer as 'ours' | 'theirs' } : {}),
    ...(argv.ff === false ? { fastForward: false } : {}),
    ...(argv.message ? { message: argv.message } : {}),
    ...(argv.trailer && argv.trailer.length > 0 ? { trailers: argv.trailer } : {}),
    ...(argv.root ? { root: argv.root } : {}),
    ...(argv.authorName && argv.authorEmail ? { author: { name: argv.authorName, email: argv.authorEmail } } : {}),
  };
  // A refused merge (reference_unresolved) throws: the error report lists
  // each issue on stderr and exits 22 (specs/api/cli.md "git sheet merge").
  const r = await repo.merge(opts);
  switch (r.outcome) {
    case 'conflict':
      for (const c of r.conflicts) {
        const detail = c.kind === 'field' ? `field ${c.field}` : c.kind;
        process.stderr.write(`gitsheets: merge conflict: ${recordLabel(c.path, c.title, argv.title)} (${detail})\n`);
      }
      throw new Error(`merge: ${r.conflicts.length} conflict(s) — nothing written; pass --prefer ours|theirs to resolve`);
    case 'dry-run':
      process.stdout.write(`dry-run: merged tree ${r.tree} (${r.mergedRecords.length} record(s) field-merged)\n`);
      if (r.issues.length > 0) {
        // What the merge would be refused for (specs/behaviors/references.md "On merge").
        throw new ValidationError(
          'reference_unresolved',
          `merge: ${r.issues.length} reference issue(s) — the merge would be refused`,
          { issues: r.issues },
        );
      }
      return;
    case 'up-to-date':
      process.stdout.write(`up-to-date: ${r.commit}\n`);
      return;
    case 'fast-forward':
      process.stdout.write(`fast-forward: ${r.commit}\n`);
      return;
    case 'merged':
      process.stdout.write(`merged: ${r.commit} (${r.mergedRecords.length} record(s) field-merged)\n`);
      return;
  }
}

/**
 * Sheets declared at git's `HEAD` — the merge driver works on the checked-out
 * branch's merge, whatever the repository's default branch is (an explicit
 * ref, specs/behaviors/default-branch.md). Empty when HEAD is unborn.
 */
async function sheetsAtHead(
  repo: Awaited<ReturnType<typeof openRepo>>,
  root: string,
): Promise<Record<string, Sheet>> {
  try {
    return await repo.openSheets(root === '.' ? { ref: 'HEAD' } : { root, ref: 'HEAD' });
  } catch {
    return {};
  }
}

/** Extension for a sheet's format type. */
function extensionFor(type: string): string {
  return type === 'markdown' ? '.md' : type === 'mdx' ? '.mdx' : '.toml';
}

/**
 * `gitsheets merge-driver <base> <ours> <theirs> <path>` — the git merge
 * driver (specs/behaviors/merge.md "Merge driver"). Field-merges a record
 * through the sheet owning `<path>` at HEAD and writes the canonical result
 * over `<ours>`; on a conflict (or a path no sheet owns) falls back to
 * `git merge-file`, leaving git's markers, and exits 1.
 */
async function runMergeDriver(argv: MergeDriverArgs): Promise<void> {
  const repo = await openCliRepo(argv);
  const root = argv.root && argv.root !== '/' ? argv.root : '.';
  const [baseText, oursText, theirsText] = await Promise.all([
    readFile(argv.base, 'utf8').catch(() => ''),
    readFile(argv.ours, 'utf8'),
    readFile(argv.theirs, 'utf8'),
  ]);
  const sheets = await sheetsAtHead(repo, root);
  let owner: { name: string; configPath: string } | undefined;
  for (const [name, sheet] of Object.entries(sheets)) {
    const config = await sheet.readConfig();
    const base = [root === '.' ? '' : root, config.root === '.' ? '' : config.root].filter((p) => p.length > 0).join('/');
    const under = base.length === 0 || argv.path.startsWith(`${base}/`);
    if (under && argv.path.endsWith(extensionFor(config.format.type))) {
      owner = { name, configPath: root === '.' ? `.gitsheets/${name}.toml` : `${root}/.gitsheets/${name}.toml` };
      break;
    }
  }
  if (owner !== undefined) {
    const r = mergeRecordTexts(repo.gitDir, 'HEAD', owner.name, owner.configPath, root, baseText.length > 0 ? baseText : null, oursText, theirsText, 'fail');
    if (r.text !== null) {
      await writeFile(argv.ours, r.text, 'utf8');
      return;
    }
    process.stderr.write(`gitsheets: merge-driver: ${argv.path}: conflicting field(s) ${r.conflicts.join(', ')} — leaving git's text merge\n`);
  }
  // Fallback: git's own text merge, markers and all (exit status = conflict count).
  const { execFile } = await import('node:child_process');
  await new Promise<void>((resolve) => {
    execFile('git', ['merge-file', argv.ours, argv.base, argv.theirs], { cwd: dirname(argv.ours) }, () => resolve());
  });
  throw new Error(`merge-driver: ${argv.path} did not merge cleanly`);
}

/**
 * `gitsheets check <sheet> <file>` — verify a single record file in the
 * working tree is parseable, valid, and in canonical form. Pass
 * `--fix` to also rewrite the file in canonical form when it isn't.
 *
 * Two use cases:
 *
 * - **CI / pre-commit verification:** `gitsheets check posts $file` — exits
 *   non-zero if the file isn't already canonical. Doesn't touch the file.
 * - **Post-edit auto-formatter:** `gitsheets check posts $file --fix` —
 *   rewrites the file to canonical form, exits 0 (1 only on parse /
 *   validation failure).
 *
 * Exit codes:
 * - `0` — file is canonical and valid (or `--fix` rewrote it successfully)
 * - `1` — file is parseable + valid but not canonical (without `--fix`)
 * - `22` — `ValidationError` (record fails the schema or a check)
 * - `64` — `ConfigError` (file failed to parse as the sheet's format)
 *
 * Works against the working tree only. Never commits.
 */
async function runCheck(argv: CheckArgs): Promise<void> {
  const { sheet } = await loadRepoAndSheet(argv);
  if (argv.file === undefined) {
    if (argv.fix) throw new CliUsageError('check --fix needs a file: the whole-sheet check writes nothing');
    await runCheckSheet(argv.sheet, sheet, argv.title);
    return;
  }
  const file = argv.file;
  const config = await sheet.readConfig();
  const { getFormat } = await import('../format/index.js');
  const format = getFormat(config.format.type);

  const absPath = isAbsolute(file) ? file : join(process.cwd(), file);

  // Read the file from the working tree (not from git). If the path doesn't
  // exist, fail with a clear message rather than a cryptic ENOENT.
  let original: string;
  try {
    original = await readFile(absPath, 'utf8');
  } catch (err) {
    throw new NotFoundError(
      'record_not_found',
      `gitsheets check: cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Parse via the sheet's format. Parse errors surface as ConfigError so the
  // exit code is well-defined.
  let record: RecordLike;
  try {
    record = format.parse(original, config.format);
  } catch (err) {
    throw new ConfigError(
      'config_invalid',
      `gitsheets check: failed to parse ${file} as ${config.format.type}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  // Validate the parsed record against everything the sheet declares (its
  // effective schema, contracts included, and its checks), on the tree its
  // config was read from. Throws ValidationError on failure — the CLI error
  // handler maps it to exit 22.
  const validated = await sheet.validateRecord(record);

  // Normalize the record (deep key sort + per-field array sort rules) and
  // re-serialize via the sheet's format. For markdown sheets the body also
  // goes through markdownlint at this step.
  const normalized = await sheet.normalizeRecord(validated as never);
  const newText = await format.serialize(
    { ...(normalized as RecordLike) },
    config.format,
  );

  if (newText === original) {
    process.stdout.write(`ok ${file}\n`);
    return;
  }

  if (argv.fix) {
    await writeFile(absPath, newText, 'utf8');
    process.stdout.write(`fixed ${file}\n`);
    return;
  }

  process.stderr.write(
    `gitsheets check: ${file} is not in canonical form. Run with --fix to rewrite.\n`,
  );
  throw new CliExit(1);
}

/**
 * `gitsheets check <sheet>` (no file) — every committed record of the sheet
 * (at `--ref` when given) against its schema, checks and references, through
 * `sheet.checkRecords()`. One line per issue on stdout; exit 22 when any.
 * See specs/api/cli.md and specs/behaviors/references.md.
 */
async function runCheckSheet(name: string, sheet: Sheet, titles: boolean | undefined): Promise<void> {
  const issues = await sheet.checkRecords();
  for (const i of issues) {
    process.stdout.write(`${i.record === undefined ? '<sheet>' : recordLabel(i.record, i.title, titles)}: ${i.path.join('.') || '<root>'}: ${i.message}\n`);
  }
  if (issues.length > 0) {
    const records = new Set(issues.map((i) => i.record)).size;
    throw new ValidationError(
      'validation_failed',
      `check: ${issues.length} issue(s) in ${records} record(s) of ${name}`,
      { issues: [] },
    );
  }
}

async function runEdit(argv: EditArgs): Promise<void> {
  const { repo, sheet } = await loadRepoAndSheet(argv);
  const target = argv.path.endsWith('.toml') ? argv.path.slice(0, -5) : argv.path;

  // Resolve the record by walking query() and matching the rendered path.
  let found: RecordLike | undefined;
  for await (const record of sheet.query()) {
    const pathSym = (record as Record<symbol, unknown>)[Symbol.for('gitsheets-path')];
    if (pathSym === target) {
      found = record;
      break;
    }
  }
  if (!found) {
    throw new NotFoundError('record_not_found', `${argv.sheet}: no record at ${target}`);
  }

  // Drop symbols before serializing; they're not part of the record's data.
  const cleaned: RecordLike = { ...found };
  delete (cleaned as Record<symbol, unknown>)[Symbol.for('gitsheets-path')];
  delete (cleaned as Record<symbol, unknown>)[Symbol.for('gitsheets-sheet')];
  const originalToml = stringifyRecord(cleaned);

  const tmpDir = await mkdtemp(join(tmpdir(), 'gitsheets-edit-'));
  const tmpFile = join(tmpDir, `${argv.sheet}-${target.replace(/\//g, '-')}.toml`);
  try {
    await writeFile(tmpFile, originalToml, 'utf8');

    const editor = process.env['VISUAL'] || process.env['EDITOR'] || 'vi';
    const shell = process.platform === 'win32' ? 'cmd' : 'sh';
    const shellArgs = process.platform === 'win32'
      ? ['/c', `${editor} "${tmpFile}"`]
      : ['-c', `${editor} "${tmpFile}"`];

    // Spawn with inherited stdio so the editor takes the terminal.
    const { spawn } = await import('node:child_process');
    const exit = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(shell, shellArgs, { stdio: 'inherit' });
      child.on('error', reject);
      child.on('exit', (code) => resolve(code));
    });
    if (exit !== 0) {
      throw new Error(`editor exited with code ${exit ?? 'null'} — aborting`);
    }

    const editedToml = await readFile(tmpFile, 'utf8');
    if (editedToml === originalToml) {
      // No-op; don't commit. Matches the "no commit on no change" idiom.
      process.stderr.write('gitsheets: no changes — nothing to commit\n');
      return;
    }

    const edited = parseToml(editedToml);

    const txOpts = buildTxOpts(argv, `${argv.sheet} edit ${target}`);
    const txSheetOpts: { prefix?: string } = argv.prefix ? { prefix: argv.prefix } : {};
    await repo.transact(txOpts, async (tx) => {
      const sheetTx = tx.sheet(argv.sheet, txSheetOpts);
      // Carry the original path annotation so upsert detects renames if the
      // user changed a path-template field.
      (edited as Record<symbol, unknown>)[Symbol.for('gitsheets-path')] = target;
      const result: UpsertResult = await sheetTx.upsert(edited);
      process.stdout.write(`${result.blob.hash} ${result.path}\n`);
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function runNormalize(argv: NormalizeArgs): Promise<void> {
  const { repo, sheet } = await loadRepoAndSheet(argv);
  const records: RecordLike[] = [];
  for await (const r of sheet.query()) {
    records.push(r);
  }
  if (records.length === 0) return;
  const txOpts = buildTxOpts(argv, `${argv.sheet} normalize`);
  const txSheetOpts: { prefix?: string } = argv.prefix ? { prefix: argv.prefix } : {};
  await repo.transact(txOpts, async (tx) => {
    const target = tx.sheet(argv.sheet, txSheetOpts);
    for (const r of records) {
      const result = await target.upsert(r);
      process.stdout.write(`${result.blob.hash} ${result.path}\n`);
    }
  });
}

// --- commit / head / push (specs/api/cli.md) ---

async function runCommit(argv: CommitArgs): Promise<void> {
  if (!argv.message) throw new CliUsageError('commit: --message is required');
  if (!argv.allowEmpty && argv.replace === undefined) {
    throw new CliUsageError('commit: nothing to commit — pass --allow-empty, --replace <tip>, or both');
  }
  const repo = await openCliRepo(argv);
  const txOpts = buildTxOpts(argv, argv.message);
  if (argv.allowEmpty) txOpts.allowEmpty = true;
  const result = await repo.transact(txOpts, async () => undefined);
  if (result.commitHash !== null) process.stdout.write(`${result.commitHash}\n`);
}

async function runHead(argv: HeadArgs): Promise<void> {
  const repo = await openCliRepo(argv);
  const info = await repo.readCommit(argv.ref);
  process.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
}

/**
 * `git sheet reconcile <source>[=<commit-ish>]...` — a reconcile commit
 * through `repo.reconcile` (specs/api/cli.md, specs/behaviors/sources.md). A
 * bare name moves to the declared ref's commit; `name=<rev>` reconciles to an
 * explicit commit the declared ref reaches, or declares an undeclared source
 * with that full ref.
 */
async function runReconcile(argv: ReconcileArgs): Promise<void> {
  const sources: Record<string, string | null> = {};
  for (const item of argv.sources) {
    const eq = item.indexOf('=');
    if (eq === 0 || eq === item.length - 1) throw new CliUsageError(`reconcile expects <source> or <source>=<commit-ish>, got ${item}`);
    const name = eq === -1 ? item : item.slice(0, eq);
    if (name in sources) throw new CliUsageError(`reconcile: source ${name} given twice`);
    sources[name] = eq === -1 ? null : item.slice(eq + 1);
  }
  const repo = await openCliRepo(argv);
  const { message: _m, ...txOpts } = buildTxOpts(argv, '');
  const opts: Parameters<typeof repo.reconcile>[1] = {
    ...txOpts,
    ...(argv.message !== undefined ? { message: argv.message } : {}),
    ...(argv.allowUnresolved ? { allowUnresolved: true } : {}),
  };
  const result = await repo.reconcile(sources, opts);
  for (const i of result.issues) {
    process.stderr.write(`gitsheets reconcile: unresolved: ${i.sheet}/${recordLabel(i.record ?? '', i.title, argv.title)}: ${i.path.join('.')}: ${i.message}\n`);
  }
  for (const r of result.reconciled) process.stderr.write(`gitsheets reconcile: ${r.source} ${r.commit}\n`);
  process.stdout.write(result.commitHash !== null ? `${result.commitHash}\n` : 'no change\n');
}

/** `git sheet sources [--check]` — list the declared sources, or check a commit. */
async function runSources(argv: SourcesArgs): Promise<void> {
  const repo = await openCliRepo(argv);
  const refOpt = argv.ref !== undefined ? { ref: argv.ref } : {};
  if (!argv.check) {
    for (const s of await repo.sources({ ...refOpt, resolve: argv.resolve })) {
      const at = s.commit ?? (argv.resolve ? 'unreconciled' : '-');
      process.stdout.write(`${s.name} ${s.ref} ${at}${s.description ? ` ${s.description}` : ''}\n`);
    }
    return;
  }
  const report = await repo.checkSources(refOpt);
  for (const p of report.problems) process.stdout.write(`${p.source}: ${p.code}: ${p.message}\n`);
  if (report.problems.length > 0) {
    throw new ValidationError('validation_failed', `sources: ${report.problems.length} problem(s) at ${report.commit}`, { issues: [] });
  }
}

/**
 * `git sheet migrate-references <sheet> <config-file>` — write the sheet's
 * new config and rewrite every record's references into the new
 * declaration's canonical form, in one commit
 * (specs/behaviors/references.md "Changing a declaration").
 */
async function runMigrateReferences(argv: MigrateReferencesArgs): Promise<void> {
  const text = await readFile(argv.config, 'utf8');
  const repo = await openCliRepo(argv);
  const txOpts = buildTxOpts(argv, argv.message ?? `Change the ${argv.sheet} declaration and migrate its references`);
  let rewritten: string[] = [];
  const result = await repo.transact(txOpts, async (tx) => {
    const configPath = tx.sheet(argv.sheet, argv.prefix ? { prefix: argv.prefix } : {}).configPath;
    tx.writeFile(configPath, text);
    rewritten = await tx.sheet(argv.sheet, argv.prefix ? { prefix: argv.prefix } : {}).migrateReferences();
  });
  for (const r of rewritten) process.stderr.write(`gitsheets migrate-references: rewrote ${argv.sheet}/${r}\n`);
  process.stdout.write(result.commitHash !== null ? `${result.commitHash}\n` : 'no change\n');
}

/** `git sheet follow <sheet> <path> <field>` — read through a reference. */
async function runFollow(argv: FollowArgs): Promise<void> {
  const { sheet } = await loadRepoAndSheet(argv);
  const target = argv.path.replace(/\.(toml|md|mdx)$/, '');
  const followed = await sheet.follow(target, argv.field);
  const format = argv.format ?? 'json';
  let unresolved = 0;
  for (const f of followed) {
    if (f.record === null) unresolved += 1;
    if (format === 'toml') {
      const label = `${f.target.source !== null ? `${f.target.source}:` : ''}${f.target.sheet}/${f.target.key}`;
      process.stdout.write(`# ${label}${f.record === null ? ` (unresolved: ${f.problem ?? ''})` : ''}\n`);
      if (f.record !== null) process.stdout.write(stringifyRecord_text(f.record, 'toml'));
    } else {
      process.stdout.write(`${JSON.stringify(f)}\n`);
    }
  }
  if (unresolved > 0) {
    throw new ValidationError('reference_unresolved', `follow: ${unresolved} reference(s) did not resolve`, { issues: [] });
  }
}

/** `git sheet usage <[source:]sheet>` — who refers to each record of a target sheet. */
async function runUsage(argv: UsageArgs): Promise<void> {
  const repo = await openCliRepo(argv);
  const colon = argv.target.indexOf(':');
  const target =
    colon === -1 ? { sheet: argv.target } : { source: argv.target.slice(0, colon), sheet: argv.target.slice(colon + 1) };
  const u = await repo.referenceUsage(target, argv.ref !== undefined ? { ref: argv.ref } : {});
  if (argv.json) {
    process.stdout.write(`${JSON.stringify(u)}\n`);
    return;
  }
  process.stdout.write(
    `total ${u.total} unreferenced ${u.unreferenced.length} once ${u.once.length} multiple ${u.multiple.length}\n`,
  );
  for (const k of u.unreferenced) process.stdout.write(`unreferenced ${k}\n`);
  for (const m of u.multiple) {
    process.stdout.write(`multiple ${m.key} ${m.by.map((h) => `${h.sheet}/${h.record}`).join(',')}\n`);
  }
}

async function runPush(argv: PushArgs): Promise<void> {
  const repo = await openCliRepo(argv);
  const opts: { remote: string; to?: string } = { remote: argv.remote };
  if (argv.to !== undefined) opts.to = argv.to;
  const r = await repo.push(opts);
  if (r.outcome === 'pushed' || r.outcome === 'up-to-date') {
    process.stdout.write(`${r.outcome} ${r.commit}\n`);
    return;
  }
  throw new Error(`push ${r.outcome} (never forced): ${r.error ?? ''}`);
}

// --- Entry ---

/**
 * A repeated or paired binding flag (`--submodule x --no-submodule`) reaches
 * yargs as an array; the last one given wins, as in git. `--no-*` is `false`.
 */
function lastFlagValue(v: string | false | (string | false)[]): string | false {
  return Array.isArray(v) ? v[v.length - 1]! : v;
}

export async function main(args: string[] = hideBin(process.argv)): Promise<number> {
  const end = args.indexOf('--');
  const stagePointerOnCommandLine = (end === -1 ? args : args.slice(0, end)).some((a) =>
    /^--(no-)?stage-pointer(=|$)/.test(a),
  );
  const onCommandLine = (flag: string): boolean =>
    (end === -1 ? args : args.slice(0, end)).some((a) => a === `--${flag}` || a.startsWith(`--${flag}=`));
  let titles = false; // --title, for the error report
  const parser = yargs(args)
    .scriptName('gitsheets')
    .usage('Usage: $0 <command> [options]')
    .strict()
    .demandCommand(1, 'Specify a command')
    .option('git-dir', {
      type: 'string',
      describe: 'Path to a .git directory; default: $GIT_DIR or discovered from cwd',
      default: process.env['GIT_DIR'],
    })
    .option('root', { type: 'string', describe: 'Sub-directory under the data tree; default "/"' })
    .option('prefix', {
      type: 'string',
      describe:
        'Sub-prefix under each sheet\'s config root — scopes records to a sub-tree (multi-tenant)',
    })
    .option('branch', {
      type: 'string',
      describe:
        "The repository's default branch (reads, commits, sync); default: $GITSHEETS_BRANCH, gitsheets.branch git config, else HEAD's branch. --no-branch binds HEAD's branch, ignoring env and config",
      coerce: lastFlagValue,
    })
    .option('submodule', {
      type: 'string',
      describe:
        "Submodule mode: read and write the data submodule at this path (its HEAD is the superproject's pointer); default: $GITSHEETS_SUBMODULE, gitsheets.submodule git config. --no-submodule opens the superproject, ignoring env and config",
      coerce: lastFlagValue,
    })
    .option('stage-pointer', {
      type: 'boolean',
      describe:
        "Submodule mode: also stage the moved gitlink in the superproject's index after each commit (--no-stage-pointer turns it off); default: $GITSHEETS_STAGE_POINTER, gitsheets.stagePointer git config, else off",
    })
    .option('at', {
      type: 'string',
      describe:
        'Submodule mode: read-only at the data commit this superproject ref gitlinks (writes are refused); default: $GITSHEETS_AT',
    })
    .option('ref', {
      type: 'string',
      describe: 'Ref/commit to read from or transact against; default: the default branch (the pinned commit under --at)',
    })
    .option('commit-to', { type: 'string', describe: 'Branch to update on commit' })
    .option('message', { type: 'string', describe: 'Commit message (mutating commands)' })
    .option('author-name', { type: 'string', describe: 'Commit author name' })
    .option('author-email', { type: 'string', describe: 'Commit author email' })
    .option('trailer', {
      type: 'string',
      array: true,
      describe: "Commit trailers, 'Key: value' or Key=Value (repeatable; written in order, a key may repeat)",
      coerce: (raw: string[] | string): Array<{ key: string; value: string }> => {
        const items = Array.isArray(raw) ? raw : [raw];
        return items.map((item) => {
          const [key, value] = parseTrailerFlag(item);
          return { key, value };
        });
      },
    })
    .option('also-parent', {
      type: 'string',
      array: true,
      describe: 'Additional parent for the commit (repeatable): what this was built on; gitsheets attaches no behaviour',
    })
    .option('replace', {
      type: 'string',
      describe: 'Replace the branch tip, which must be this commit (compare-and-swap; refused when a remote has it)',
    })
    .option('title', {
      type: 'boolean',
      describe:
        "Show record titles: query and read add _title to each record, and a line that names a record by its key gives its title after it",
    })
    .env('GITSHEETS')
    .middleware((argv) => {
      // yargs' env folding reads only "true" as true, so GITSHEETS_STAGE_POINTER
      // and gitsheets.stagePointer are left to openRepo, which parses git
      // booleans. Keep the value only when the flag is on the command line.
      const a = argv as Record<string, unknown>;
      // Per-call options have no environment tier (specs/api/cli.md
      // "Commit-shape flags"): drop whatever yargs folded in from GITSHEETS_*.
      for (const [flag, keys] of [
        ['also-parent', ['alsoParent', 'also-parent']],
        ['replace', ['replace']],
        ['title', ['title']],
        ['allow-empty', ['allowEmpty', 'allow-empty']],
        ['allow-unresolved', ['allowUnresolved', 'allow-unresolved']],
      ] as const) {
        if (!onCommandLine(flag)) for (const k of keys) delete a[k];
      }
      titles = a['title'] === true;
      if (!onCommandLine('ff') && !onCommandLine('no-ff')) delete a['ff'];
      if (stagePointerOnCommandLine) return;
      delete a['stagePointer'];
      delete a['stage-pointer'];
    }, true)
    .command<UpsertArgs>(
      'upsert <sheet> [input]',
      'Insert or update one or more records',
      (y) =>
        y
          .positional('sheet', { type: 'string', demandOption: true })
          .positional('input', {
            type: 'string',
            describe: "Inline JSON, a file path, or '-' for stdin",
          })
          .option('format', {
            type: 'string',
            choices: ['json', 'toml', 'csv'] as const,
            describe: 'Input format; default: inferred from extension, falls back to json',
          })
          .option('encoding', {
            type: 'string',
            describe: 'Encoding for file/stdin input (default: utf8)',
          })
          .option('delete-missing', {
            type: 'boolean',
            default: false,
            describe:
              'DESTRUCTIVE: delete every record not present in the input set, in the same transaction',
          })
          .option('patch', {
            type: 'boolean',
            default: false,
            describe:
              'Treat each input record as an RFC 7396 merge-patch: fields matching the sheet path template become the query; the rest are merged into the matched record. Cannot be combined with --delete-missing or --attachment.',
          })
          .option('attachment', {
            type: 'string',
            array: true,
            describe:
              "Attach a file alongside the record: --attachment <name>=<source>. <source> is a file path (relative to the input file's dir, else cwd) or '-' for stdin. Repeatable. Requires a single-record input.",
            coerce: (raw: string[] | string): Record<string, string> => {
              const items = Array.isArray(raw) ? raw : [raw];
              const out: Record<string, string> = {};
              for (const item of items) {
                const eq = item.indexOf('=');
                if (eq === -1) {
                  throw new CliUsageError(`--attachment expects <name>=<source>, got ${item}`);
                }
                out[item.slice(0, eq)] = item.slice(eq + 1);
              }
              return out;
            },
          }),
      runUpsert,
    )
    .command<QueryArgs>(
      'query <sheet>',
      'Read records (output: JSON by default; --format=csv|tsv|toml|geojson supported)',
      (y) =>
        y
          .positional('sheet', { type: 'string', demandOption: true })
          .option('filter', {
            type: 'string',
            array: true,
            describe:
              'Filter clause (repeatable): field=value equality, or field>=value / field<=value / field>value / field<value range bounds',
            coerce: parseCliFilters,
          })
          .option('fields', { type: 'string', array: true })
          .option('limit', { type: 'number' })
          .option('format', {
            type: 'string',
            choices: ['json', 'toml', 'csv', 'tsv', 'geojson'] as const,
            describe:
              'Output format (default: json). geojson: one RFC 7946 FeatureCollection, geometry from the sheet\'s x-ogc-role / x-gitsheets-role marks',
          })
          .option('headers', {
            type: 'boolean',
            default: true,
            describe: 'Emit a header row for CSV/TSV output (default: true)',
          })
          .option('body', {
            type: 'boolean',
            default: true,
            describe:
              'For content-typed (markdown) sheets, include the body field. Pass --no-body for header-only reads. No effect on TOML sheets.',
          }),
      runQuery,
    )
    .command<AggregateArgs>(
      'aggregate <sheet>',
      'Compute ad-hoc aggregates over the records matching --filter (output: one JSON or TOML object)',
      (y) =>
        y
          .positional('sheet', { type: 'string', demandOption: true })
          .option('filter', {
            type: 'string',
            array: true,
            describe:
              'Filter clause (repeatable), as on query: field=value equality, or field>=value / field<=value / field>value / field<value range bounds',
            coerce: parseCliFilters,
          })
          .option('agg', {
            type: 'string',
            array: true,
            demandOption: true,
            describe:
              'Aggregate (repeatable): <name>=count, or <name>=sum|min|max|avg|distinct:<field>',
            coerce: (raw: string[] | string): Array<[string, AggregateSpec]> =>
              (Array.isArray(raw) ? raw : [raw]).map(parseAggClause),
          })
          .option('group-by', {
            type: 'string',
            describe: 'Apply groupBy to every aggregate: each result becomes a table keyed by this field',
          })
          .option('format', {
            type: 'string',
            choices: ['json', 'toml'] as const,
            describe: 'Output format (default: json)',
          }),
      runAggregate,
    )
    .command<RollupArgs>(
      'rollup <sheet>',
      'Materialize a rollup sheet: recompute stale/missing rollup records and delete orphans in one commit (--check: list them, write nothing, exit 1 if any)',
      (y) =>
        y
          .positional('sheet', { type: 'string', demandOption: true })
          .option('check', {
            type: 'boolean',
            default: false,
            describe: 'List each stale / missing / orphaned partition, write nothing, and exit 1 if there are any',
          }),
      runRollup,
    )
    .command<ReadArgs>(
      'read <sheet> <path>',
      'Read a single record by its rendered path',
      (y) =>
        y
          .positional('sheet', { type: 'string', demandOption: true })
          .positional('path', { type: 'string', demandOption: true })
          .option('format', {
            type: 'string',
            choices: ['json', 'toml', 'csv', 'tsv'] as const,
            describe: 'Output format (default: pretty json)',
          }),
      runRead,
    )
    .command<EditArgs>(
      'edit <sheet> <path>',
      "Open a record in $EDITOR (TOML form); on save, validate and upsert in a transaction",
      (y) =>
        y
          .positional('sheet', { type: 'string', demandOption: true })
          .positional('path', { type: 'string', demandOption: true }),
      runEdit,
    )
    .command<CheckArgs>(
      'check <sheet> [file]',
      'Verify a working-tree record file is parseable, valid, and canonical (--fix rewrites it); with no file, check every committed record\'s schema, checks and references.',
      (y) =>
        y
          .positional('sheet', { type: 'string', demandOption: true })
          .positional('file', { type: 'string' })
          .option('fix', {
            type: 'boolean',
            default: false,
            describe:
              'Rewrite the file in canonical form when it isn\'t already (no commit; working tree only)',
          }),
      runCheck,
    )
    .command<NormalizeArgs>(
      'normalize <sheet>',
      'Re-write every record through the canonical-normalization pipeline',
      (y) => y.positional('sheet', { type: 'string', demandOption: true }),
      runNormalize,
    )
    .command<InitArgs>(
      'init <sheet>',
      'Commit a starter .gitsheets/<sheet>.toml with sensible defaults',
      (y) =>
        y
          .positional('sheet', { type: 'string', demandOption: true })
          .option('path', {
            type: 'string',
            describe: "Path template (default: '${{ id }}')",
          })
          .option('schema', {
            type: 'string',
            describe: 'Path to a JSON Schema file to embed under [gitsheet.schema]',
          })
          .option('force', {
            type: 'boolean',
            default: false,
            describe: 'Overwrite an existing .gitsheets/<sheet>.toml',
          })
          .option('commit', {
            type: 'boolean',
            describe:
              'Commit the config to the target ref (what init always does); an absent branch is created with a root commit',
          }),
      runInit,
    )
    .command<InferArgs>(
      'infer <sheet>',
      "Scan every record and write a starter [gitsheet.schema] block",
      (y) => y.positional('sheet', { type: 'string', demandOption: true }),
      runInfer,
    )
    .command<MigrateConfigArgs>(
      'migrate-config <sheet>',
      "Convert a pre-v1.0 [gitsheet.fields] config to a v1.0 [gitsheet.schema] config",
      (y) => y.positional('sheet', { type: 'string', demandOption: true }),
      runMigrateConfig,
    )
    .command<MergeArgs>(
      'merge [theirs]',
      'Sheet-aware merge: record files changed on both sides are field-merged and written canonically (see specs/behaviors/merge.md)',
      (y) =>
        y
          .positional('theirs', { type: 'string', describe: 'Branch, tag, or commit to merge in' })
          .option('into', { type: 'string', describe: 'Branch to merge into (default: the default branch)' })
          .option('prefer', { type: 'string', choices: ['ours', 'theirs'], describe: 'Resolve conflicts in favour of a side' })
          .option('ff', {
            type: 'boolean',
            describe: '--no-ff: write a merge commit even when the merge could fast-forward',
          })
          .option('dry-run', { type: 'boolean', default: false, describe: 'Write the merged tree, move nothing' })
          .option('install-driver', {
            type: 'boolean',
            default: false,
            describe: 'Register the git merge driver (git config + .gitattributes) so plain `git merge` field-merges records',
          })
          .check((argv) => {
            // A returned string is an argument error (exit 2), not a thrown one.
            if (argv.installDriver && argv.theirs) return 'merge: --install-driver takes no <theirs>';
            if (!argv.installDriver && !argv.theirs) return 'merge: <theirs> is required (or pass --install-driver)';
            return true;
          }),
      runMerge,
    )
    .command<MergeDriverArgs>(
      'merge-driver <base> <ours> <theirs> <path>',
      'Git merge driver for record files: `git config merge.gitsheets.driver "git sheet merge-driver %O %A %B %P"`',
      (y) =>
        y
          .positional('base', { type: 'string', demandOption: true })
          .positional('ours', { type: 'string', demandOption: true })
          .positional('theirs', { type: 'string', demandOption: true })
          .positional('path', { type: 'string', demandOption: true }),
      runMergeDriver,
    )
    .command<CommitArgs>(
      'commit',
      'Commit without writing a record: an empty commit (--allow-empty) or a replacement of the tip (--replace)',
      (y) =>
        y
          .option('allow-empty', {
            type: 'boolean',
            default: false,
            describe: 'Commit even though no record changes',
          }),
      runCommit,
    )
    .command<ReconcileArgs>(
      'reconcile <sources..>',
      'Reconcile named sources: <source>... moves each to the commit its declared ref names now; <source>=<commit-ish> to a commit that ref reaches (or declares an undeclared source with that full ref). One commit: each source commit an extra parent with a Reconciled trailer (see specs/behaviors/sources.md)',
      (y) =>
        y
          .positional('sources', { type: 'string', array: true, demandOption: true })
          .option('allow-unresolved', {
            type: 'boolean',
            default: false,
            describe: 'Commit even when moving a source loses records that working records still reference (they are listed on stderr)',
          }),
      runReconcile,
    )
    .command<SourcesArgs>(
      'sources',
      'List the named sources declared at --ref (default: the default branch) with their declared ref and the commit each stands at; --check verifies the commit\'s Reconciled trailers and parents',
      (y) =>
        y
          .option('check', {
            type: 'boolean',
            default: false,
            describe: 'Check the commit instead of listing; exit 22 on any problem',
          })
          .option('resolve', {
            type: 'boolean',
            default: true,
            describe: 'Read history for the commit each source stands at (--no-resolve: declarations only, for a shallow clone)',
          }),
      runSources,
    )
    .command<MigrateReferencesArgs>(
      'migrate-references <sheet> <config>',
      'Write <config> as the sheet\'s config and rewrite its records\' references into the new declaration\'s canonical form, in one commit (see specs/behaviors/references.md)',
      (y) =>
        y
          .positional('sheet', { type: 'string', demandOption: true })
          .positional('config', { type: 'string', demandOption: true, describe: 'Path of the new sheet config file' }),
      runMigrateReferences,
    )
    .command<FollowArgs>(
      'follow <sheet> <path> <field>',
      'Read through the references a record holds in <field> to the records they name (local or in a named source)',
      (y) =>
        y
          .positional('sheet', { type: 'string', demandOption: true })
          .positional('path', { type: 'string', demandOption: true })
          .positional('field', { type: 'string', demandOption: true })
          .option('format', {
            type: 'string',
            choices: ['json', 'toml'] as const,
            describe: 'Output: one JSON line per reference (default), or each target record as TOML',
          }),
      runFollow,
    )
    .command<UsageArgs>(
      'usage <target>',
      'Which records of a target sheet (<sheet> or <source>:<sheet>) the working records reference: unreferenced, once, or more than once',
      (y) =>
        y
          .positional('target', { type: 'string', demandOption: true })
          .option('json', { type: 'boolean', default: false, describe: 'Print the whole usage object as JSON' }),
      runUsage,
    )
    .command<HeadArgs>(
      'head',
      'Print the tip commit of the branch being read (--ref, default the default branch) as JSON',
      (y) => y,
      runHead,
    )
    .command<PushArgs>(
      'push',
      'Push the branch (or the part of it up to --to) to a remote; never forced',
      (y) =>
        y
          .option('remote', { type: 'string', default: 'origin', describe: 'Remote to push to' })
          .option('to', {
            type: 'string',
            describe: "Push up to this commit: the tip or a first-parent ancestor of it (publish all but an open tip)",
          }),
      runPush,
    )
    .command(
      'contracts',
      'Manage schema contracts: adopt, verify, test, sync, export, prune (see specs/behaviors/contracts.md)',
      (y) => registerContractsCommands(y),
    )
    .command(
      'submodule',
      'Data submodule setup: init (see specs/behaviors/default-branch.md "Submodule mode")',
      (y) => registerSubmoduleCommands(y),
    )
    .fail((msg, err) => {
      // Rethrown to main's catch, which reports and returns the exit code.
      // yargs wraps an error thrown by a `coerce` (a malformed flag value) in
      // its own YError: that is an argument error, exit 2.
      if (err) throw err.name === 'YError' ? new CliUsageError(err.message) : err;
      throw new CliUsageError(msg);
    })
    .help()
    .alias('h', 'help')
    .version()
    // `--help` and `--version` return through `main` like every command:
    // yargs' own process.exit would drop output queued for a pipe.
    .exitProcess(false);

  try {
    await parser.parseAsync();
    return 0;
  } catch (err) {
    reportError(err, titles);
    return exitCodeForError(err);
  }
}
