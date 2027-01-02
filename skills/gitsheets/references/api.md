# gitsheets TypeScript API reference

ESM-only. `import { … } from 'gitsheets'`. Targets Node ≥ 22 / Bun ≥ 1, `strict: true`.

## Table of contents

- [Module surface](#module-surface)
- [openRepo](#openrepo) — open a Repository
- [Repository](#repository) — methods on the repo handle
- [Sheet](#sheet) — per-sheet operations
  - [Reading](#reading) — query / queryFirst / queryAll / count / get / loadBody / pathForRecord / titleOf / normalizeRecord
  - [Writing](#writing) — upsert / delete / patch / clear / clone
  - [Attachments](#attachments) — get / set / delete / iterator
  - [Indexing](#indexing) — defineIndex / findByIndex
  - [Diff](#diff) — diffFrom
  - [Aggregation](#aggregation) — aggregate
  - [Rollup sheets](#rollup-sheets) — stored per-partition aggregates, materialize
- [Transaction](#transaction) — the handler arg of `repo.transact`
- [openStore + Store](#openstore--store) — typed multi-sheet wrapper
- [PushDaemon](#pushdaemon) — async push to remote
- [Errors](#errors) — `GitsheetsError` hierarchy
- [validateRecord](#validaterecord) — standalone validation
- [Template](#template) — path templates
- [Record annotations](#record-annotations) — RECORD_PATH_KEY / RECORD_SHEET_KEY

## Module surface

```typescript
import {
  // factories
  openRepo, openStore,

  // primary classes
  Repository, Sheet, Transaction, PushDaemon, Template,

  // error classes
  GitsheetsError, ConfigError, ValidationError, TransactionError,
  IndexError, RefError, PathTemplateError, NotFoundError,
  AggregationError,

  // utilities
  mergePatch, validateRecord,

  // record annotation symbols
  RECORD_SHEET_KEY, RECORD_PATH_KEY,
} from 'gitsheets';

import type {
  OpenRepoOptions, OpenSheetOptions, OpenSheetsOptions,
  TransactionOptions, TransactionResult, TransactionHandler, Author,
  SheetConfig, SheetFieldConfig, SortRule, UpsertResult, UpsertOptions,
  IndexKeyFn, DefineIndexOptions,
  QueryFilter, RangeFilter, QueryOptions, DiffStatus, DiffOptions, DiffChange,
  AggregateSpec, AggregatesSpec, AggregateModifiers, AggregateOptions,
  AttachmentBlobHandle, AttachmentEntry,
  Format, FormatConfig,
  OpenStoreOptions, Store, StoreTx, StoreTransactFn, ValidatorMap, InferRecord,
  PushDaemonOptions, PushDaemonStatus, PushFailureReason, BackoffConfig,
  JSONSchema, StandardSchemaV1, ValidationIssue,
  RecordLike,
} from 'gitsheets';
```

Don't deep-import (`gitsheets/lib/...`). The package-root surface is the only stable API.

## openRepo

```typescript
const repo = await openRepo();                          // discover from cwd
const repo = await openRepo({ gitDir: '/.git' });       // explicit
const repo = await openRepo({ gitDir, workTree });      // working-tree hint
const repo = await openRepo({ branch: 'data' });        // branch mode: records on a never-checked-out branch
const repo = await openRepo({ submodule: 'data' });     // submodule mode: records in the `data` submodule
const repo = await openRepo({ submodule: 'data', stagePointer: true }); // also stage the moved gitlink
const repo = await openRepo({ submodule: 'data', at: 'v1.2.0' });       // read-only: the data v1.2.0 pinned
```

Binding resolves option → `GITSHEETS_BRANCH` / `GITSHEETS_SUBMODULE` → `gitsheets.branch` / `gitsheets.submodule` git config → `HEAD`'s branch; `repo.branch` / `repo.submodule` report it. In submodule mode the submodule's `HEAD` is the superproject's pointer: a write advances it (its branch, or a detached `HEAD` directly), the superproject shows `modified: data (new commits)`, and the user commits the pointer. A submodule with no git dir is `ConfigError(config_missing)` naming `git sheet submodule init <path>`; `at` with no pointer is `RefError(ref_not_found)`, and writes on an `at`-bound repo are `TransactionError(transaction_required)`. A `stagePointer` index update that fails after the commit landed is `TransactionError(pointer_stage_failed)` with `err.commitHash` — stage with `git add <path>`, never retry the write.

Backed by the Rust core's git repository discovery (gix). Fresh-but-initialized repositories (no commits yet) are supported.

## Repository

| Method | Purpose |
| --- | --- |
| `repo.openSheet<T>(name, opts?)` | Sheet handle; `opts.validator` (Standard Schema), `opts.root`, `opts.prefix`, `opts.ref` (v2.8+: pin reads to a branch/tag/commit — read-only, never auto-refreshed; `sheet.refresh()` re-resolves the ref; writes throw `TransactionError(transaction_required)` — write via `repo.transact({ parent: ref })`) |
| `repo.openSheets(opts?)` | `Record<string, Sheet>` of every sheet declared under `.gitsheets/`; `opts.ref` pins them all |
| `repo.transact(opts, handler)` | Single-commit transaction; see below |
| `repo.requireExplicitTransactions()` | One-way strict-mode switch — standalone Sheet writes throw |
| `repo.startPushDaemon(opts)` | Start async push to a remote (returns `PushDaemon`) |
| `repo.resolveRef(ref)` | `Promise<string \| null>` — resolve a ref or commit hash |
| `repo.readBlob(ref, path)` | `Promise<BlobHandle>` (v2.8+) — the blob at `<ref>:<path>` resolved now: `hash`, `size`, `read()`, `stream()`; `RefError` / `NotFoundError` |
| `repo.readBlobStream(ref, path)` | `Promise<Readable>` — `readBlob(…).stream()` |
| `repo.sync(opts?)` | `Promise<SyncResult>` (v2.8+) — fetch + fast-forward / replay / preserve-on-conflict under the write lock; see PushDaemon section |
| `repo.fetch(opts?)` | (v2.11+) sync's fetch step alone, outside any lock → `{ ok: true, remoteRef, remoteCommit }` or `{ ok: false, remoteRef, error }`; pair with `sync({ fetch: false })` |
| `repo.isAncestor(a, b)` | `Promise<boolean>` (v2.8+) — is commit `a` reachable from `b` |
| `repo.tag(name, target?, { force? })` | (v2.11+) lightweight tag in-core; existing tag refused unless `force` — use instead of shelling out to `git tag -f` |
| `repo.listTree(ref, path?)` | (v2.11+) direct entries `{ name, type, mode, hash }` at `<ref>:<path>` or `null` — use instead of `git ls-tree` |
| `repo.reconcile(sources, opts?)` | A reconcile commit: `['crm']` (to what its declared ref names now) or `{ crm: '<commit on that ref>' }` (or, undeclared, `{ erp: 'refs/heads/mirror/erp' }` to declare it): extra parent + `Reconciled: crm=<id>` trailer per source moved, nothing else; `result.reconciled` lists them; `opts.allowUnresolved` lands one that loses referenced records (issues in `result.issues`). See `sheet-config.md` → `reference` |
| `repo.sources({ ref?, resolve? })` | `Promise<SourceInfo[]>` — `{ name, description, ref, commit }` per declared source (`commit`: the nearest reconcile's; `resolve: false` reads no history) |
| `repo.checkSources({ ref? })` | `Promise<{ commit, sources, problems }>` — every `Reconciled` trailer names an extra parent of a declared source. Problem codes `invalid` · `undeclared` · `not-a-parent` · `unreachable` · `unrecorded` |
| `repo.readReference({ source?, sheet, key }, { ref? })` | `Promise<{ source, sheet, key, record } \| null>` — resolve and read one reference (a source one through its nearest reconcile) |
| `repo.referenceUsage({ source?, sheet }, { ref? })` | `Promise<{ target, total, unreferenced, once, multiple }>` — which target records the working records reference, and by whom |
| `repo.merge({ theirs, ours?, prefer?, commit?, message? })` | `Promise<MergeResult>` (v2.8+) — sheet-aware merge: records changed on both sides are field-merged and written canonically; `prefer: 'fail'` (default) reports conflicts in `result.conflicts` with nothing written, `'ours'` / `'theirs'` resolves field, delete/modify and blob conflicts; `commit: false` = dry run. Outcomes `up-to-date` · `fast-forward` · `merged` · `conflict` · `dry-run`. (v2.19+) `fastForward: false` always writes a merge commit `[ours, theirs]`; `trailers` (as `transact`) go on it; a merge that would dangle a reference throws `reference_unresolved` with nothing moved, and a dry run lists those in `result.issues` |

### `repo.transact`

Commit-shape options (v2.15+): `alsoParents` (extra parents; provenance only, gitsheets attaches no behaviour — keep such a branch single-writer, append-only, published with `repo.push`), `replace: '<expected tip>'` (compare-and-swap amend; `tip_mismatch` / `tip_published` / `replace_daemon_running`), `allowEmpty`, `reconcile: ['<source>']` or `{ <source>: <commit-ish> | null }` (a reconcile commit, with the handler's record changes; `reconcile_invalid` for a bad one; caller `Reconciled` trailers are refused), `allowUnresolved` (with `reconcile`; the tolerated issues come back in `result.issues`). `repo.readCommit(rev?)` reads a commit back (parents as hashes, trailers as `[{key, value}]`); `repo.push({ to })` publishes up to a first-parent ancestor of the tip.

```typescript
const result = await repo.transact(
  {
    parent: 'main',                  // ref or commit hash; default HEAD
    author: { name: 'Jane', email: 'jane@x.org' },
    committer: { name: 'Jane', email: 'jane@x.org' },  // default: author
    message: 'janedoe: POST /api/users',
    trailers: { 'X-Request-Id': 'req-123' },  // appended per git-interpret-trailers, in order
    // (v2.19+) or an ordered array that may repeat a key:
    // trailers: [{ key: 'Subject-Id', value: 'a' }, { key: 'Subject-Id', value: 'b' }],
    branch: 'refs/heads/main',       // ref to advance on success
  },
  async (tx: Transaction) => {
    await tx.sheet('users').upsert({ slug: 'janedoe', email: 'jane@x.org' });
    return { ok: true };
  }
);
// result: { value: { ok: true }, commitHash, treeHash, ref, parentCommitHash }
```

**Commit-on-success-only.** If the handler stages no mutations, the transaction does *not* commit — `commitHash`, `treeHash`, `ref` are `null` and the parent ref is unchanged. Throws from the handler discard the staged tree.

Trailer keys follow HTTP-style casing (`Some-Header`).

## Sheet

`Sheet<T extends RecordLike = RecordLike>`. With a validator (via `openSheet({ validator })` or `openStore`), `T` flows through every method signature.

### Reading

```typescript
for await (const user of sheet.query({ accountLevel: 'staff' })) { … }
const jane = await sheet.queryFirst({ slug: 'jane' });
const all = await sheet.queryAll();
```

| Method | Returns | Notes |
| --- | --- | --- |
| `sheet.query(filter?, opts?)` | `AsyncGenerator<T>` | `opts.signal` (AbortSignal), `opts.withBody` (content-typed sheets) |
| `sheet.queryFirst(filter?, opts?)` | `Promise<T \| undefined>` | Same opts |
| `sheet.queryAll(filter?, opts?)` | `Promise<T[]>` | Same opts |
| `sheet.count(filter?)` | `Promise<number>` | Cheap count (walks candidate paths, no parse) when unfiltered; a filter falls back to a body-less scan |
| `sheet.get(path, opts?)` | `Promise<T \| undefined>` | One record by its rendered path — one blob read, no scan; `opts.withBody`; tx-bound reads the private tree. The primitive behind "read one record" |
| `sheet.loadBody(record)` | `Promise<T>` | Hydrate a body-less record (markdown sheets); no-op on TOML sheets |
| `sheet.pathForRecord(record)` | `Promise<string>` | Render the path template; doesn't write |
| `sheet.titleOf(record)` | `Promise<{ title, source }>` | What to call the record when showing it to a person; `source` is `template`, `heading` or `key`. Works on an unstored record |
| `sheet.titles()` | `Promise<ReadonlyMap<string, RecordTitle>>` | Every record's title by key; an in-memory index updated from changed records only |
| `sheet.titleFields()` | `Promise<string[]>` | Fields the `title` template names, in order — a good default for pinned columns |
| `sheet.normalizeRecord(record)` | `Promise<T>` | Canonical form (deep-sort keys, array sort rules); doesn't write/validate |
| `sheet.validateRecord(record)` | `Promise<T>` | Every validation layer (schema, contracts, checks, validator), no write |
| `sheet.generateFields(records)` | `Promise<Array<{ record, generated }>>` | Fill missing generated ids as a create would, no write |
| `sheet.checkRecords({ references? })` | `Promise<ValidationIssue[]>` | Schema failures, failed checks and dangling references among the sheet's records; writes nothing. A sheet opened at an old `ref` checks against that commit's own nearest reconciles |
| `sheet.follow(path, field)` | `Promise<FollowedReference[]>` | Read through every reference `field` holds: `{ path, target: { source, sheet, key }, record \| null, problem? }`; local and source references alike |
| `sheet.migrateReferences()` | `Promise<string[]>` | Transaction-bound, after writing the new config: rewrite records a widened/narrowed declaration left in the old form; returns their paths |
| `sheet.geometry()` | `Promise<GeometryDeclaration \| null>` | The geometry marked by `x-ogc-role` / `x-gitsheets-role`: `{ form: 'field', … }` or `{ form: 'pair', … }` |
| `sheet.queryGeoJSON(filter?, opts?)` | `AsyncGenerator<string>` | Matching records as one GeoJSON FeatureCollection, in chunks (`geometry_undeclared` if none declared). Encoder also exported: `encodeGeoJSON`, `toGeoJSONFeature`, `geometryOf` |

**Filters.** A filter is a plain object; every entry must hold (AND). Per field, the value is one of:

| Entry | Meaning |
| --- | --- |
| literal (`'staff'`, `42`, `true`, a `Date`) | strict equality (`Date`s compare by instant) |
| `(value, record) => boolean` | predicate — opaque to pruning |
| plain object | nested-table filter, descends recursively |
| `{ $gt?, $gte?, $lt?, $lte? }` | **range** — see below (v2.7+) |

Filters that reference path-template fields prune the tree walk (see `sheet-config.md` → "How queries use the template"); predicates and most other entries filter record-level after the walk.

**Range filters** (`RangeFilter<V>`): any combination of the four bounds, at least one. Comparison is by kind — numbers numerically (int and float interchangeably), strings lexicographically, `Date`s as instants — and a `Date` field also accepts an **ISO 8601 string bound** (`'2026-01-01'`, `'2026-01-01T00:00:00Z'`), so you rarely need to construct a `Date`. Mismatched kinds (a string bound against a number field, an absent field) never match. A `$`-keyed object outside this vocabulary, or mixing `$gte` with ordinary keys, or giving both `$gt` and `$gte`, throws `TypeError` at query start. `$in` / `$or` don't exist — use a predicate or filter in consumer code.

```typescript
// template '${{ publishedAt: YYYY/MM/DD }}/${{ slug }}' — walks only the 2025/11/20 … 2026/02/03 partitions
const q1 = await posts.queryAll({ publishedAt: { $gte: '2025-11-20', $lt: '2026-02-03' } });
const recent = await posts.queryAll({ publishedAt: { $gt: new Date('2026-01-01T00:00:00Z') } });  // one-sided
const adults = await users.queryAll({ age: { $gte: 18, $lt: 65 } });                               // numeric, record-level
const n = await posts.count({ publishedAt: { $gte: '2026-01-01' } });                              // count honors it too
```

On a **date-bucket** path field (`${{ field: YYYY/MM/DD }}` etc.) a range prunes the walk to the bounded span of partitions — pruning is inclusive at the day/month/year level and the record-level comparison applies the exact `$gt` / `$lt` cutoff, so results equal a full scan, just far cheaper. On any other field a range is record-level only. Typed sheets: `RangeFilter<Date>` admits string bounds, `RangeFilter<number>` doesn't.

AbortSignal: throws `signal.reason` on the next yield boundary. Filters that reference the body field under `withBody: false` throw `TypeError` at query start.

### Writing

```typescript
await sheet.upsert({ slug: 'jane', email: 'jane@x.org' });
await sheet.delete({ slug: 'jane' });             // by record
await sheet.delete('users/jane');                  // by path
await sheet.patch({ slug: 'jane' }, { email: 'new@x.org', bio: null });
await sheet.clear();                               // remove all records
const cloned = await sheet.clone();                // staging copy
```

| Method | Purpose |
| --- | --- |
| `sheet.upsert(record, opts?)` | Insert or replace; returns `{ blob, path, record }`, `record` the full record as written, generated ids included. `opts.allowMissingBody` for markdown sheets — only for an absent/`undefined` body; an explicit `null` body is accepted as-is and written empty (v2.8+). |
| `sheet.delete(recordOrPath)` | Remove a record + cascade attachment directory |
| `sheet.patch(query, partial)` | RFC 7396 merge: `null` deletes a field, arrays replace, objects merge |
| `sheet.willChange(record, opts?)` | Would `upsert` change the bytes? `{ changed, path, currentBlobHash?, nextText }`; throws what `upsert` would. No write |
| `sheet.willChangeAll(records, opts?)` | `willChange` for a batch against one snapshot, `Promise.allSettled`-shaped and in input order. One read-only core transaction instead of one per record: use it, not a `willChange` loop, for a batch |
| `sheet.clear()` | Wipe the sheet's tree |
| `sheet.clone()` | Deep-clone the Sheet handle (for staged comparisons) |

**Important:** `upsert` is a full-record replace. Use `patch` for partial updates.

All writes route through the current transaction (auto-opened in permissive mode; required-explicit in strict mode).

### Attachments

Binary blobs colocated with a record at `<recordPath>/<attachmentName>`.

```typescript
const blob = await repo.writeBlobFromFile('/path/to/avatar.jpg');
await sheet.setAttachment(record, 'avatar.jpg', blob);
await sheet.setAttachments(record, { 'avatar.jpg': blob, 'cover.png': otherBlob });

const blob = await sheet.getAttachment(record, 'avatar.jpg');
const map = await sheet.getAttachments(record);          // Map of name → BlobHandle { hash, size, read(), stream() } (size + stream() v2.8+)

await sheet.deleteAttachment(record, 'avatar.jpg');      // throws if missing
```

(v2.19+) A sheet's `[gitsheet.attachments]` table (`maxSize` bytes, `types` from `image/jpeg` · `image/png` · `image/webp`, `maxCount`; all three required) binds every `setAttachment(s)`: type by the name's extension plus the file's first bytes, size, and no added name past `maxCount`. Refusals are `ValidationError` `attachment_type_refused` (415) / `attachment_too_large` (413) / `attachment_count_exceeded` (422), nothing staged. No table, no limits; existing attachments stay.

(v2.20+) The table's optional `metadata` is `'strip'` (the default when the table is present) or `'keep'`. Under `strip` every write stores the image without its metadata (Exif/GPS, XMP, IPTC, comments, text chunks, thumbnails, trailing data; ICC, transparency, animation and orientation kept; nothing re-encoded), so `setAttachment` resolves to the stored `BlobHandle` and `setAttachments` to name → handle, whose `hash`/`size` differ from the given bytes. A file too broken to strip is `attachment_malformed` (422). `maxSize` counts the given bytes. Upgrading turns stripping on for sheets that already have the table; `metadata = 'keep'` restores verbatim storage.

```typescript
await sheet.deleteAttachments(record);                   // no-op if no attachment dir

for await (const { name, mimeType, blob } of sheet.attachments(record)) {
  const buf = await blob.read();      // Buffer
  // or pipe blob.stream() — Readable backed by `git cat-file blob <hash>`
}
```

`AttachmentEntry.mimeType` is inferred from the extension; defaults to `application/octet-stream`.

Cascade-on-delete: `sheet.delete(record)` removes the record's attachment directory in the same operation.

### Indexing

In-memory secondary indices.

```typescript
sheet.defineIndex(
  'byEmail',
  { unique: true, eager: false },                       // opts: defaults shown
  (record) => record.email.toLowerCase()
);

sheet.defineIndex(
  'byProjectStatus',
  (record) => `${record.projectId}:${record.status}`,   // non-unique by default
);

await sheet.defineIndex('byTag', { eager: true }, fn);  // returns Promise<void>

const jane = await sheet.findByIndex('byEmail', 'jane@x.org');  // T | undefined (unique)
const open = await sheet.findByIndex('byProjectStatus', 'p1:open');  // T[] (non-unique)
```

- `keyFn` returns `undefined`/`null` → exclude from index
- `eager: true` builds at definition time (returns Promise); `false` (default) builds lazily on first `findByIndex`
- Indexes rebuild when the underlying tree hash changes
- A built unique index refuses a duplicate `upsert`/`patch` (`IndexError` `index_unique_conflict`) made through the handle it is defined on. In a transaction, define it on one `tx.sheet(name)` handle and keep that handle; each call returns a new one without indexes
- **For markdown sheets**: index builds always use body-less reads. A `keyFn` referencing `record.body` sees `undefined`. Don't index on body content; index on frontmatter fields. `findByIndex` returns body-less records — `sheet.loadBody(record)` to hydrate.

### Diff

```typescript
for await (const change of sheet.diffFrom('HEAD~1', { records: true, patches: true })) {
  // change.path                        — relative to sheet root, no extension
  // change.status                      — 'added' | 'modified' | 'deleted' | 'renamed'
  // change.srcMode / dstMode           — git modes (null on add/delete)
  // change.srcHash / dstHash           — blob hashes (null on add/delete)
  // change.src / dst                   — parsed records (records: true)
  // change.patch                       — RFC 6902 ops (patches: true)
  // change.srcBlob / dstBlob           — gitsheets BlobHandle handles (blobs: true)
}
```

`srcCommitHash` accepts a commit hash, tree hash, or ref name. Omitted → defaults to the empty tree (every current record yields `status: 'added'`).

Scope: matches the sheet's storage format (`.toml` for TOML sheets, `.md` for markdown). Attachment-blob diffs are out of scope.

Throws `RefError(ref_not_found)` if `srcCommitHash` doesn't resolve.

### Aggregation

`sheet.aggregate(filter, aggregates, opts?)` → `Promise<Record<string, unknown>>`. Reach for it instead of `queryAll` + a JS reduce: the fold runs in the core (identical across Node and Python), reads body-less, and folds in canonical path order.

```typescript
const r = await sheet.aggregate(
  { postedAt: { $gte: '2026-01-01' } },               // any query filter (functions allowed); undefined or {} = all
  {
    n: { count: true },
    total: { sum: 'amountCents' },                     // integer when every value is; else the float fold
    mean: { avg: 'amountCents' },                      // float
    range: { min: 'postedAt' },                        // number / string / datetime, one kind per field
    teams: { distinct: 'team' },                       // sorted unique scalars
    byStatus: { count: true, groupBy: 'status' },      // → { posted: 1390, pending: 12 }
    refunds: { sum: 'amountCents', where: { kind: 'refund' } },
    ids: { reduce: 'acc.push(record.id); return acc;', initial: [], finalize: 'return acc.length;' },
  },
);
```

- `where` takes values and ranges only (no functions). `groupBy` keys by the field's string form (string / integer / boolean values only); a grouped result is always an object.
- Nothing to fold → the aggregate is omitted, except `count` / `sum` (`0`).
- `reduce` / `finalize` are JS **bodies** (use `return`), run in the core's embedded engine — pure by construction: `Math.random()`, `Date.now()`, and argument-less `new Date()` / `Date()` throw → `AggregationError` (`new Date(ms)`, `Date.UTC`, `Date.parse` work; local-time methods read UTC); runaway loops hit runtime limits → `AggregationError`. `acc` starts at `initial` (required). Integral numbers come back as integers (`1.0` → `1`).
- Throws `TypeError` for a malformed spec or a body-field reference (markdown sheets); `AggregationError` (`aggregation_failed`, `.sheet`, `.aggregate`) for mixed kinds under `min`/`max`/`distinct`, a throwing `reduce`, or a non-TOML result.

### Rollup sheets

A sheet config with `[gitsheet.rollup]` is a **rollup sheet**: one record per partition of a source sheet, regenerated by every gitsheets commit that touches the partition (same commit), stamped `sourceTree = <partition tree id>` + `configTree = <.gitsheets/ tree id>` (fresh only while both match).

```toml
[gitsheet]
root = 'transactions-monthly'
path = '${{ postedAt: YYYY/MM }}'        # proper prefix of the source path; 'all' = whole sheet

[gitsheet.rollup]
from = 'transactions'

[gitsheet.rollup.aggregates]
count = { count = true }
total = { sum = 'amountCents' }
```

```typescript
const monthly = await repo.openSheet('transactions-monthly');
await monthly.queryAll({ postedAt: { $gte: '2026-01-01' } });  // read-through: stale partitions recomputed, nothing written
await monthly.get('2026/03', { stale: 'serve' });              // the stored record as committed
await monthly.materialize();                                    // → { recomputed, deleted }; one commit, none when fresh
```

- Records carry the key fields (a bucket → the period's first day as a TOML local date; equality accepts `'2026-03-01'` or a midnight-UTC `Date`), `sourceTree`, `configTree`, and one field per aggregate. `aggregate()` on a rollup sheet folds the read-through. Prefixed sources → per-prefix rollups at `<root>/<prefix>/…`.
- Writes (`upsert`/`delete`/`patch`/`clear`/attachments) → `TransactionError('sheet_derived')`. Bad config (not a prefix, expression component, overlapping roots, a chain, …) → `ConfigError('config_invalid')` at open.
- An aggregate failure aborts the commit: `AggregationError` with `.sheet`, `.aggregate`, `.partition`.
- `repo.merge` and `repo.sync` regenerate them; a plain `git merge` leaves stale stamps → `git sheet rollup [--check]`.

## Transaction

The handler argument of `repo.transact`. Don't construct directly.

```typescript
tx.sheet<T>(name, opts?)        // sheet bound to the tx's tree (opts: validator, prefix)
tx.parentCommitHash             // may be null on fresh repos and orphan commits
tx.parentRef                    // ref the tx is reading from
tx.branchRef                    // ref the tx will advance on commit
tx.writeFile(path, content)     // raw file (string → UTF-8, or Buffer/Uint8Array) at a repo-root-relative path → BlobHandle (v2.8+)
tx.deleteFile(path)             // → boolean: did a blob exist there (v2.8+)
```

Writes inside the handler are atomic; throws from the handler discard the staged tree. Nested `repo.transact` throws `TransactionError(transaction_in_progress)`.

`writeFile` / `deleteFile` are for non-record files that belong in the same commit — a `.gitsheets/<sheet>.toml`, a vendored contract, a fixture, a README. Nothing is validated or normalized; use `tx.sheet(name)` for records.

**Orphan commits and new branches (v2.8+).** `repo.transact({ parent: null, branch: 'snapshot' }, …)` starts from the empty tree and commits with no parents (always, even if the handler stages nothing); the branch is created and must not already exist (`TransactionError(commit_failed)` at open). Without `branch` the result is a detached root (`ref: null`). Separately, `branch` may name a branch that does not exist yet: `transact({ parent: 'main', branch: 'review/x' }, …)` forks it from `main` in one call. An existing `branch` moves only to a commit that descends from its tip, so `transact({ parent: checkedTip, branch: 'main' }, …)` is a compare-and-swap: if `main` moved on, `TransactionError(parent_moved)` at open. Re-read the tip before retrying.

## openStore + Store

Typed wrapper over `Repository.openSheets()` that binds per-sheet Standard Schema validators.

```typescript
import { openStore } from 'gitsheets';
import { z } from 'zod';

const UserSchema   = z.object({ slug: z.string(), email: z.string().email() });
const ProjectSchema = z.object({ id: z.string(), name: z.string() });

const store = await openStore(repo, {
  validators: { users: UserSchema, projects: ProjectSchema },
  // ref: 'published',  // v2.8+: read-only store pinned at a ref; store.refresh() re-resolves it
});

// Each named sheet is Sheet<InferRecord<schema>>:
const jane = await store.users.queryFirst({ slug: 'jane' });
// jane is typed as z.infer<typeof UserSchema> | undefined

// Single-commit multi-sheet writes:
await store.transact(
  { message: 'janedoe: register' },
  async (tx) => {
    const user = await tx.users.upsert({ slug: 'janedoe', email: 'jane@x.org' });
    await tx.projects.upsert({ id: 'p1', name: `${user.path}'s project` });
  }
);
```

Sheets not in `validators` aren't on the typed `Store` surface; access them via `repo.openSheet(name)` for one-off un-typed reads.

`Store<V>` is a mapped type — `store.<name>` is `Sheet<InferRecord<V[name]>>` for every named validator, plus a `store.transact` that mirrors `repo.transact` with typed `tx.<name>` aliases.

## PushDaemon

```typescript
const daemon = await repo.startPushDaemon({
  remote: 'origin',
  branch: 'main',                             // default: HEAD's branch
  backoff: 'exponential',                     // or { base, multiplier, cap }
  maxRetries: Infinity,                       // default
});

daemon.on('push',    ({ commit, durationMs }) => log.info({ commit, durationMs }));
daemon.on('retry',   ({ commit, attempt, nextDelayMs, reason }) => log.info({ … }));
daemon.on('error',   ({ commit, err, attempt, reason }) => {
  if (reason === 'non-fast-forward') alerts.page({ message: 'remote diverged' });
  else log.warn({ err: String(err), attempt }, 'push failed');
});
daemon.on('stopped', () => log.info('daemon stopped'));

daemon.status();                              // snapshot — see below
await daemon.stop({ timeoutMs: 30_000 });    // graceful drain
```

**Status snapshot:**

```typescript
{
  running: boolean,
  lastPushAt: ISO-8601 | null,
  lastError: { message, at, attempt, reason: 'non-fast-forward' | 'unknown' } | null,
  pendingCommits: number,
  currentBackoffMs: number | null,
  currentAttempt: number | null,
}
```

`reason: 'non-fast-forward'` is **terminal** — the daemon doesn't retry that batch. Page on-call.

On `startPushDaemon` the daemon runs a startup-backlog check (fetch + `rev-list --count <remote>/<branch>..<branch>`) and queues any commits ahead of the remote — useful for catching up after a restart.

**Push-only.** Never pulls. The consumer process is the single writer — the reverse direction is `repo.sync()`:

```typescript
const r = await repo.sync({ remote: 'origin', branch: 'main', onConflict: 'preserve-branch' }); // v2.8+
// r.outcome: 'in-sync' | 'fast-forwarded' | 'ahead' | 'rebased' | 'conflict' | 'conflict-escaped' | 'fetch-failed'
// r.oldCommit, r.newCommit, r.ahead, r.behind, r.conflictBranch?, r.conflictCommit?, r.fetchError?
```

Fetch happens outside the write lock; classification and ref movement happen under it (no transaction can interleave); live sheets are rebound when HEAD's branch moved; `ahead` / `rebased` tips are handed to a running push daemon. `onConflict: 'fail'` (default) leaves everything in place and names the commit that would not replay; `'preserve-branch'` keeps the local history on `conflicts/<UTC>` (pushed best-effort) and adopts the remote. `repo.isAncestor(a, b)` is the "do I already have this commit?" short-circuit. **Hot reload:** pass `afterMove: async (r) => { await store.refresh(); rebuildCaches(); }` (v2.11+) — it runs under the write lock after the move and rebind, so no transaction can land between the ref move and your rebuild (inside it, `transact` is `lock_held`). Don't hold `withLock` and call `sync()` on a second `Repository` handle.

## Errors

All exceptions extend `GitsheetsError` and carry a stable `code` field.

```typescript
class GitsheetsError extends Error {
  readonly code: string;       // stable identifier
  readonly status: number;     // HTTP-style hint
  readonly cause?: unknown;
}
```

Subclasses + codes:

| Class | Codes |
| --- | --- |
| `ConfigError` | `config_missing`, `config_invalid` |
| `ValidationError` | `validation_failed` (carries `issues: ValidationIssue[]`); `reference_unresolved` at commit (issues with `source: 'reference'`) |
| `TransactionError` | `transaction_in_progress`, `transaction_required`, `parent_moved`, `commit_failed`, `push_daemon_running`, `transaction_closed`, `id_generation_failed` |
| `IndexError` | `index_unique_conflict`, `index_not_defined` (carries `conflictingPaths`) |
| `RefError` | `ref_not_found`, `not_an_ancestor` |
| `PathTemplateError` | `path_render_failed`, `path_invalid_chars` |
| `NotFoundError` | `record_not_found` |
| `AggregationError` | `aggregation_failed` (carries `sheet`, `aggregate`, `partition?`) |

Consumers switch on `instanceof` or `err.code` — never on `err.message`.

`ValidationError.issues[]` shape: `{ path: string[], message: string, source: 'json-schema' | 'check' | 'standard-schema' | 'reference' | 'attachment', schemaPath?, code? }`. For a record check, `code` is the check's name and `path` is empty.

## validateRecord

The same validation pipeline `Sheet.upsert` uses, exposed for pre-flight checks (UI form submission, CSV ingest audits).

```typescript
import { validateRecord } from 'gitsheets';

const validated = await validateRecord({
  record,
  schema,                          // JSONSchema | null
  schemaSourcePath,                // for error messages
  checks,                          // optional [{ name, expr, message? }]
  validator,                       // optional Standard Schema
});
// returns the possibly-transformed record on success; throws ValidationError on failure
```

## Template

`Template.fromString(s)` — parse + cache. Most consumers don't construct `Template` directly; it's exposed for advanced use (path-template diagnostics, custom `queryTree` integrations).

```typescript
const tpl = Template.fromString('${{ domain }}/${{ username }}');
tpl.render({ domain: 'af.mil', username: 'jane' });  // → 'af.mil/jane'
tpl.getFieldNames();                                  // → ['domain', 'username']
```

## Record annotations

Records read from a Sheet carry two symbol-keyed annotations:

```typescript
import { RECORD_SHEET_KEY, RECORD_PATH_KEY } from 'gitsheets';

const jane = await sheet.queryFirst({ slug: 'jane' });
const sheetName = (jane as Record<symbol, unknown>)[RECORD_SHEET_KEY];  // 'users'
const recordPath = (jane as Record<symbol, unknown>)[RECORD_PATH_KEY]; // 'jane'
```

These annotations let `Sheet.upsert` detect renames: if the rendered path differs from `RECORD_PATH_KEY`, the old file is deleted **and the record's attachment directory moves to the new path** (v2.8+). Symbols are stripped before writing to disk.

So the rename idiom is "load, change the key, upsert the same object" — `await sheet.upsert({ ...person, slug: 'new' })` (spread keeps symbol keys). Do **not** `delete` then `upsert`: `delete` cascades to the attachment directory first, so the attachments are lost. A validator that drops symbol keys (Zod `.parse`) needs the annotation re-applied — `parsed[RECORD_PATH_KEY] = person[RECORD_PATH_KEY]` — or pass the validator via `openSheet({ validator })` so the sheet carries it across itself.
