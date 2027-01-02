# API: Sheet

A typed handle to a single sheet within a repository. The most-touched object in consumer code.

## Summary

A `Sheet<T>` represents one declared sheet in `.gitsheets/<name>.toml`. It owns the path template, the JSON Schema, the canonical-normalization rules, and the secondary in-memory indices. All record-level mutations and queries go through it.

## Properties

The public read-only properties of a `Sheet` handle:

| Property | Type | Meaning |
| --- | --- | --- |
| `name` | `string` | The sheet's name (`.gitsheets/<name>.toml`) |
| `pinnedRef` | `string \| undefined` | The ref this sheet is pinned to (`openSheet({ ref })`, or the gitlinked commit under `openRepo({ at })`); `undefined` for a live sheet |
| `isTransactionBound` | `boolean` | `true` for `tx.sheet(name)` handles, which read the transaction's private tree |
| `contractVerification` | object \| `undefined` | Set when opened with `opts.contract` — see [api/repository.md § openSheet](repository.md#repoopensheetname-opts) |

Members the source tags `@internal` (for example `rebindReadTree`, `verifyContract`) are not public API and are deliberately unspecified; they may change in any release.

## Type parameter

`T` is the record shape inferred from the sheet's JSON Schema, optionally narrowed by a consumer-supplied Standard Schema validator. Without a validator, `T = Record<string, unknown>`.

## Reading

Non-transaction reads resolve against the sheet's **read snapshot** — rebound automatically after each commit by the owning `Repository`, and explicitly via `refresh()`. See [behaviors/freshness.md](../behaviors/freshness.md).

### `sheet.refresh()`

Rebind this sheet's read snapshot to the current tree of the repository's **default branch** ([behaviors/default-branch.md](../behaviors/default-branch.md)), re-resolved now. A ref-pinned sheet re-resolves its own `ref` instead (see [api/repository.md § openSheet](repository.md#repoopensheetname-opts)). Returns `Promise<void>`.

```typescript
await sheet.refresh();       // pick up out-of-band ref movement
await sheet.queryAll();      // now reflects the default branch's current tree
```

- Rebinds **only this sheet** — the "did my row land?" primitive. For every open sheet at once, use `repo.refresh()` / `store.refresh()`.
- Not needed after this repository's own `repo.transact` — a successful commit auto-refreshes every live sheet.
- Lazily re-derives records, attachments, config, and index builds from the new tree ([behaviors/freshness.md](../behaviors/freshness.md#what-a-rebind-refreshes)).
- Throws `TypeError` on a transaction-bound sheet (`tx.sheet(name)`) — those read the transaction's private tree.

### `sheet.query(filter?, opts?)`

Async iterator yielding records matching `filter`.

```typescript
for await (const user of sheet.query({ accountLevel: 'staff' })) {
  // ...
}
```

- `filter` is a plain object. Each key on the filter is matched against the record's field by equality. Equality against a **local-date** field (a TOML `2026-03-01`, such as a rollup's bucket key field) also accepts that day as an ISO date string (`'2026-03-01'`) or as a datetime at midnight UTC (a JS `Date` of that day), the same coercion ranges apply. Function-valued filter entries are called as `(recordValue, record) => boolean`. Nested objects descend recursively — except a **range object**, below.
- **Range filter entries.** A filter value that is a plain object whose keys are all drawn from `$gt`, `$gte`, `$lt`, `$lte` (at least one) is a range predicate on that field, not a nested-table filter. Every bound present must hold. Comparison is by kind: integer and float bounds compare numerically against integer or float fields (`30` and `30.0` are the same bound); string bounds compare lexicographically against string fields; datetime bounds compare chronologically against datetime fields (offset datetimes as instants, offset-less values at face value in UTC, a local-date as its midnight). A **string bound in an accepted ISO 8601 shape** (date-only, datetime with or without offset — the same shapes [behaviors/path-templates.md](../behaviors/path-templates.md#rendering-semantics) accepts for buckets) compares chronologically against a datetime field, so `{ publishedAt: { $gte: '2026-01-01' } }` works without constructing a `Date`. Any other kind pairing (an absent field, a string bound against a number, a table or array field) does not match. A `$`-prefixed key outside this set, or a range object that mixes range keys with other keys, is `TypeError` at query start.
- If the filter includes fields from the path template, gitsheets prunes the tree traversal to only matching subtrees (see [behaviors/path-templates.md](../behaviors/path-templates.md)). A range entry on a **date-bucket** field prunes to the bounded span of partitions ([behaviors/path-templates.md § Range-pruned traversal](../behaviors/path-templates.md#range-pruned-traversal)); a range on any other field applies record-level only.
- Order of results: filesystem order within each tree level. Not guaranteed stable across implementation changes — sort in consumer code if order matters.
- `opts.signal?: AbortSignal` — cancel a streaming query. The query checks the signal before iteration starts and again before each yield. If aborted, the next iteration throws `signal.reason` (a `DOMException` with name `'AbortError'` by default, or whatever value the consumer passed to `controller.abort(reason)`). See [api/conventions.md](conventions.md#cancellation).
- `opts.withBody?: boolean` — for content-typed (markdown/mdx) sheets, whether to load the body field. Default `true`. Setting `false` reads only the frontmatter; the body field is `undefined` on yielded records. No effect on TOML sheets. Filters that reference the body field throw `TypeError` under `withBody: false`. See [behaviors/content-types.md](../behaviors/content-types.md#lazy-body-loading).
- `opts.stale?: 'recompute' | 'serve'` — [rollup sheets](#rollup-sheets) only (ignored elsewhere): `'recompute'` (default) recomputes a partition whose stored record's stamp no longer matches; `'serve'` yields the stored records exactly as committed. Also honored by `queryFirst`, `queryAll`, and `get`. See [behaviors/rollups.md § Reads](../behaviors/rollups.md#reads-always-correct-stamps-as-the-cache).

### `sheet.queryFirst(filter?, opts?)`

Returns `Promise<T | undefined>`. The first match, or `undefined`. Honors the same `opts.signal` and `opts.withBody` as `query`.

### `sheet.queryAll(filter?, opts?)`

Returns `Promise<T[]>`. All matches collected into an array. Convenience over `for await ... push`. Honors the same `opts.signal` and `opts.withBody` as `query`.

### `sheet.count(filter?)`

Returns `Promise<number>`, the number of matching records. With no filter (outside a transaction) it counts candidate paths from the tree walk without parsing any record, so it stays cheap on large sheets. A non-empty filter (value or function predicate) or a tx-bound sheet falls back to a body-less scan that honors the filter. Throws `TypeError` if passed a function.

### `sheet.aggregate(filter?, aggregates, opts?)`

Returns `Promise<Record<string, unknown>>`: one value per named aggregate, computed over the records matching `filter` (pruned like `query`). `aggregates` maps names to specs in the grammar of [behaviors/aggregation.md § Aggregate forms](../behaviors/aggregation.md#aggregate-forms) — `{ count: true }`, `{ sum: 'f' }`, `{ min: 'f' }`, `{ max: 'f' }`, `{ avg: 'f' }`, `{ distinct: 'f' }`, `{ reduce, initial, finalize }`, each with optional `where` (a filter) and `groupBy` (a field; the value becomes a table keyed by group). Evaluation follows [§ Canonical computation](../behaviors/aggregation.md#canonical-computation): canonical path order, body-less, empty results omitted except `count` (`0`) and `sum` (`0`). `filter` takes everything `query` does, function predicates included (they run host-side; the core folds over exactly the records they admit). Works on a tx-bound sheet against the transaction's private tree. Honors `opts.signal`. Throws `TypeError` for a malformed spec or a reference to a content-typed sheet's body field, `AggregationError` (`aggregation_failed`) for a data-dependent failure.

### `sheet.get(path, opts?)`

Returns `Promise<T | undefined>`: the one record stored at `path` — the rendered path-template result (no extension), the same string `query` annotates on each record and the CLI `read` command takes — or `undefined` when nothing lives there. One blob read, no tree walk: the by-path primitive behind "read a single record" surfaces.

- Honors `opts.withBody` exactly like `query` (default `true`; `false` reads only the frontmatter on content-typed sheets).
- On a transaction-bound sheet (`tx.sheet(name)`) reads the transaction's private tree, so a record staged earlier in the same handler is visible ([transaction.md § Read isolation](transaction.md#read-isolation)).
- A path that names a subtree or an attachment file (not a record blob) is `undefined`, not an error. An unparseable blob throws `ConfigError` (`config_invalid`).

### `sheet.loadBody(record)`

Hydrate a body-less record (returned by `query` / `queryFirst` / `queryAll` / `findByIndex` under `withBody: false`) with its full body. Re-reads the record blob and returns a fresh record with the body field populated. For TOML sheets (no body concept), returns the record unchanged. See [behaviors/content-types.md](../behaviors/content-types.md#lazy-body-loading).

Throws `NotFoundError` if the underlying blob is missing. Throws `TypeError` if the input lacks the `RECORD_PATH_KEY` annotation (i.e., the record didn't come from a Sheet read).

### `sheet.pathForRecord(record)`

Returns `Promise<string>` — the path the sheet's template would render this record to (no extension). Does not write. Rendered by the core exactly as a write renders it ([behaviors/path-templates.md § Rendering](../behaviors/path-templates.md#rendering)), so the result is the path an upsert of the same record would commit to; throws `PathTemplateError` in exactly the cases a write would.

### `sheet.titleOf(record)`

Returns `Promise<RecordTitle>`, `{ title: string, source: 'template' | 'heading' | 'key' }`: what to call the record when showing it to a person, and which source said so ([behaviors/titles.md](../behaviors/titles.md)). The record need not be stored. Its key is its path annotation when it was read from a sheet, else `path` rendered; when the title falls to the key and `path` cannot render, it throws `PathTemplateError` as `pathForRecord` does, and so does a record holding a value no record can. A content-typed record read with `withBody: false` has its body read when the title may be its heading.

### `sheet.titleFields()`

Returns `Promise<string[]>`: the fields the sheet's `title` template names, in template order; `[]` without one ([behaviors/titles.md § The fields a title names](../behaviors/titles.md#the-fields-a-title-names)).

### `sheet.titles()`

Returns `Promise<ReadonlyMap<string, RecordTitle>>`: every record's title by key, in key order, from the sheet's [title index](../behaviors/titles.md#the-title-index). The map is a snapshot: a later change gives a new one.

### `sheet.normalizeRecord(record)`

Returns `Promise<T>` — the record with canonical normalization applied (sorted keys deep, array-field sorts per [behaviors/normalization.md](../behaviors/normalization.md)). Does not write, does not validate (no JSON Schema, no consumer validator).

It runs the core's normalization — the same code the write path applies — on the record as marshalled into the core, and returns the core's value marshalled back. So the result is exactly the value an upsert would serialize: array order (`sort = true` by the pinned ICU collator, directives and raw-JS comparators in the core engine) and key order match the committed bytes. Marshalling applies both ways ([normalization.md § Normalization runs on the marshalled record](../behaviors/normalization.md#normalization-runs-on-the-marshalled-record)): the result is a fresh plain object, `null` / `undefined` keys are absent from it, and a record the core cannot represent — including a `null` / `undefined` record itself — throws `ValidationError` (`validation_failed`, no issues) naming the marshal failure. A raw-JS comparator that throws is `ConfigError` (`config_invalid`) naming the field, as on write.

### `sheet.validateRecord(record)`

Returns `Promise<T>` — the record, after every validation layer this sheet has, without writing: the effective JSON Schema (contracts included), the [checks](../behaviors/checks.md) (contracts' and own), then the sheet's Standard Schema validator, whose transform is what comes back. Throws `ValidationError` (`validation_failed`) with the failing layer's issues. The config is read at the sheet's read snapshot (a transaction-bound sheet: the transaction's tree).

The record is taken as given: [generated ids](../behaviors/generated-ids.md) are not filled, the path is not rendered, references are not resolved and unique indexes are not consulted. The one exception is a content-typed sheet's missing body, which is validated as the `''` a write would store ([behaviors/content-types.md](../behaviors/content-types.md#upsert-with-a-body-less-record)). For "what would this write do", use `willChange`. It backs `check <sheet> <file>` in both CLIs. The exported `validateRecord({ record, schema, … })` helper is for a schema in hand with no sheet ([behaviors/validation.md § Schema files](../behaviors/validation.md#schema-files-ref-to-a-json-file)).

### `sheet.checkRecords(opts?)`

Returns `Promise<ValidationIssue[]>` — every problem with the records the sheet holds at its read snapshot (a transaction-bound sheet: the transaction's tree), without writing. Each record is validated against the sheet's effective JSON Schema (contracts included), each record the schema passes is run through the sheet's effective [checks](../behaviors/checks.md) (issues with `source: 'check'`), and every [reference](../behaviors/references.md) of every record is resolved against the same snapshot. Each issue carries `record` (the record's path); reference issues carry `source: 'reference'` plus `sheet`, `target`, `value`, and `targetSource` for a reference into a [source](../behaviors/sources.md) ([api/errors.md](errors.md#validationissue)). An empty array means the sheet is clean.

`opts.references: false` (default `true`) leaves the references out, so nothing outside the sheet is read and no source history is needed. `contracts verify` uses it: a contract says nothing about references.

It never throws for a bad record: a record that fails to parse is an issue at path `[]` with `code: 'parse'`. It throws for a bad definition (`ConfigError`, `ContractError`) as opening the sheet would. The consumer validator (Standard Schema) does not run: the check covers what the repository itself declares. This is the adoption path for references on existing data ([behaviors/references.md § Whole-sheet check](../behaviors/references.md#whole-sheet-check)); it backs `check <sheet>` in both CLIs and `check_records` in Python.

### `sheet.follow(path, field)`

Returns `Promise<FollowedReference[]>`: every reference the record at `path` holds in `field`, resolved in order to the record it names ([behaviors/references.md § Reading through a reference](../behaviors/references.md#reading-through-a-reference)). Local and source-qualified references read alike; a source-qualified one is read from the commit the source stands at for the sheet's snapshot (its nearest reconcile), which needs that history ([behaviors/sources.md § Shallow clones](../behaviors/sources.md#shallow-clones)). `target` is always the full `{ source, sheet, key }`, whatever form the record stores.

### `sheet.migrateReferences()`

Returns `Promise<string[]>`. On a transaction-bound sheet only (`TypeError` otherwise): rewrites the references of every record whose stored form the sheet's config change in this transaction left behind, reading each value with the previous declaration (from the first parent's config) and writing it as the new declaration stores that target; returns the record paths rewritten. Write the new config in the same transaction first ([behaviors/references.md § Changing a declaration](../behaviors/references.md#changing-a-declaration)).

```typescript
interface FollowedReference {
  path: string[];                                         // [field] or [field, index]
  target: { source: string | null; sheet: string; key: string };
  record: Record<string, unknown> | null;                 // the target record, or null when unresolved
  problem?: string;                                       // why it did not resolve
}
```

A `field` the sheet does not declare as a reference is `ConfigError` (`config_invalid`); a `path` with no record is `NotFoundError` (`record_not_found`). An absent field returns `[]`.

### `sheet.geometry()`

Returns `Promise<GeometryDeclaration | null>`: the sheet's effective geometry, `{ form: 'field', field, format? }` (a property marked `x-ogc-role = 'primary-geometry'`) or `{ form: 'pair', latitude, longitude }` (properties marked `x-gitsheets-role`), as its `[gitsheet.schema]` and implemented contracts mark it and the core read it at open (the same answer Python's `sheet_geometry` gives); `null` when nothing is marked ([behaviors/geometry.md § Effective geometry](../behaviors/geometry.md#effective-geometry)). Read from the same snapshot as the config; throws what opening the sheet throws (an unusable or conflicting mark is `ConfigError` / `ContractError` there).

### `sheet.queryGeoJSON(filter?, opts?)`

Async iterator yielding the text of one RFC 7946 `FeatureCollection`, in chunks, for the records `query(filter, opts)` yields: one `Feature` per record, `id` its path, `geometry` from the effective declaration (or `null`), `properties` the record ([behaviors/geometry.md § GeoJSON](../behaviors/geometry.md#geojson)). Joining the chunks gives one JSON document; writing them as they come streams it.

```typescript
for await (const chunk of sheet.queryGeoJSON({ status: 'open' })) res.write(chunk);
```

- Takes `query`'s `filter` and `opts` (`signal`, `withBody`, `stale`), plus `opts.fields?: string[]` (project `properties` to these fields, in this order) and `opts.limit?: number` (stop after this many features).
- A sheet that marks no geometry throws `ConfigError` (`geometry_undeclared`) on the first iteration, before any record is read.
- Never throws for a record's data: geometry that is present but does not make a geometry is encoded as `null` (`opts.onInvalidGeometry?: (record) => void` is called for each such record).

The encoder is also exported for records in hand: `toGeoJSONFeature(record, declaration, opts?)` (one `Feature`; `id` from the record's path annotation), `geometryOf(record, declaration)` (the `geometry` member alone, or `null`), and `encodeGeoJSON(records, declaration, opts?)` (the chunk iterator over any iterable or async iterable of records). For a schema document in hand (a consumer's contract, say), `readGeometryDeclaration(schema, source)` reads its marks under the same [config errors](../behaviors/geometry.md#config-errors) (it does not follow a root `$ref`). The keyword names are exported as `OGC_ROLE_KEYWORD`, `PRIMARY_GEOMETRY` and `GITSHEETS_ROLE_KEYWORD`, and `noGeometryMessage(sheet)` gives the `geometry_undeclared` wording.

## Writing

All write methods stage to the current transaction's tree (or, in permissive mode, auto-open and commit a single-mutation transaction). See [behaviors/transactions.md](../behaviors/transactions.md).

### `sheet.upsert(record, opts?)`

```typescript
const { blob, path, record } = await sheet.upsert({
  slug: 'janedoe',
  email: 'jane@x.org',
  fullName: 'Jane Doe',
});
```

- On a create, fills every missing field that declares [`generate`](../behaviors/generated-ids.md)
- Validates the record (JSON Schema, [checks](../behaviors/checks.md), optional Standard Schema; see [behaviors/validation.md](../behaviors/validation.md))
- Applies canonical normalization
- Renders the record's path from the template
- If the record was loaded from disk (has the `Symbol.for('gitsheets-path')` annotation) and the new rendered path differs, the old path's file is deleted and its attachment directory moves to the new path (rename semantics — see [behaviors/attachments.md](../behaviors/attachments.md#move-on-record-rename))
- Serializes through the configured sheet format (TOML by default, markdown/mdx for content-typed sheets — see [behaviors/content-types.md](../behaviors/content-types.md)) and writes the blob
- Returns the staged blob, its path, and `record`: the full record as written (canonical normalization applied, generated values included), carrying the same path annotation a query result does, so passing it back to `upsert` is an update. On a content-typed sheet its body is the body as given, before the formatter runs

`opts.allowMissingBody?: boolean` — content-typed sheets only. Permits an upsert whose record omits the configured body field (absent or `undefined`); without it, a missing body throws `TypeError` so a body-less upsert can't silently erase on-disk content. An explicit `null` body needs no opt-in: it is written as an empty body. Either way the record is validated with the body `''`. See [behaviors/content-types.md](../behaviors/content-types.md#upsert-with-a-body-less-record).

For a typed sheet whose `T` requires the generated field, pass the empty string: it counts as missing.

Throws `ValidationError` on invalid input. Throws `TransactionError` (`id_generation_failed`) when no free generated id could be found. Throws `PathTemplateError` if the template can't render against the record. A reference that does not resolve ([behaviors/references.md](../behaviors/references.md)) is found at commit, not here: in permissive mode the auto-transaction's commit throws `ValidationError` (`reference_unresolved`); inside `repo.transact`, the transaction's commit does.

### `sheet.willChange(record, opts?)`

Pre-flight idempotency check for `upsert`. Returns the canonical bytes the upsert would write and whether they differ from the current blob at the rendered path. Does NOT mutate the tree.

```typescript
const { changed, path, currentBlobHash, nextText } = await sheet.willChange({
  slug: 'janedoe',
  email: 'jane@x.org',
});
if (changed) {
  await sheet.upsert({ slug: 'janedoe', email: 'jane@x.org' });
}
```

- Runs the same pipeline as `upsert` (body-presence guard, JSON Schema, checks and Standard Schema validation, canonical normalization, path rendering, unique-index conflict check, format serialization) — throws the same errors `upsert` would on the same input.
- The one step it leaves out is [generation](../behaviors/generated-ids.md#operations-that-do-not-generate): a record that lacks a generated field is taken as given, so it fails if the schema or the path needs the field. Preflight a create through `generateFields` first.
- Compares the serialized bytes to the existing blob at the rendered path.
- Returns `{ changed, path, currentBlobHash, nextText }`:
  - `changed: boolean` — `true` if the bytes differ, `false` for a logical no-op.
  - `path: string` — sheet-relative path the record renders to.
  - `currentBlobHash?: string` — hash of the existing blob, or `undefined` when the record doesn't exist on disk yet.
  - `nextText: string` — the UTF-8 serialized bytes that `upsert` would write.

`opts` matches `upsert` — `allowMissingBody` behaves the same way.

Intended for consumers that want commit-skipping idempotency semantics: "only commit when something actually changed." The agent-facing CLI (`gitsheets-axi`) uses this to make mutations idempotent — an `upsert` of unchanged content exits 0 with `(no-op)` rather than producing an empty commit.

On a sheet not bound to a transaction, each call resolves the default branch and opens (then discards) a short-lived read-only core transaction. That is cheap once and costly in a loop: a batch should use `willChangeAll`.

### `sheet.willChangeAll(records, opts?)`

`willChange` for a batch, against one snapshot. Returns one settled result per record, in input order, shaped like `Promise.allSettled`:

```typescript
const results = await sheet.willChangeAll(records);
for (const [i, r] of results.entries()) {
  if (r.status === 'rejected') console.error(`row ${i + 1}: ${r.reason.message}`);
  else if (r.value.changed) toWrite.push(records[i]);
}
```

- Each record gets exactly the outcome `willChange(record, opts)` would give it, alone, against the same tree: `{ status: 'fulfilled', value: WillChangeResult }`, or `{ status: 'rejected', reason }` carrying the error `willChange` would throw. One invalid record does not stop the others.
- Records are compared independently against the starting tree, never against each other: two records rendering to the same path both compare to the blob already there.
- A sheet not bound to a transaction resolves the default branch **once** and runs every comparison in **one** short-lived read-only core transaction, discarded without committing. A tx-bound sheet runs them in its transaction, against its private tree.
- Does NOT mutate the tree. `opts` matches `willChange`.

The agent-facing CLI's bulk `upsert` and `normalize` preflight through it, so a batch costs one tree read rather than one transaction and one `git` process per record.

### `sheet.generateFields(records)`

```typescript
const [{ record, generated }] = await sheet.generateFields([{ title: 'Buy paint' }]);
// record    → { title: 'Buy paint', id: '3q1rkm8f' }
// generated → { id: '3q1rkm8f' }
```

The [generated values](../behaviors/generated-ids.md) a create of each record would get, without writing: one `{ record, generated }` per input, in order. `record` is a copy with the values filled; `generated` holds just those values, and is empty for a record that already has them, that would not be a create, or on a sheet that declares none.

- The paths the filled records render to are clear of the sheet's read snapshot (a transaction-bound sheet: the transaction's tree) and of each other.
- Nothing is reserved. `upsert` recognizes a record filled here (by a symbol annotation, which a spread keeps and JSON does not) and refuses it with `id_generation_failed` if its path has been taken since, instead of overwriting.
- Records are not validated. One whose path cannot be rendered even with its id is returned filled; the write reports why.

For a preflight that needs the id or path before the write. A plain `upsert` needs none of this.

### `sheet.delete(recordOrPath)`

```typescript
await sheet.delete({ slug: 'janedoe' });   // delete by record
await sheet.delete('users/janedoe');       // delete by path
```

If passed a record, renders its path via the template first. Returns void.

Throws `NotFoundError` if the path doesn't exist in the current tree.

### `sheet.patch(query, partial)`

Applies an RFC 7396 JSON Merge Patch to an existing record.

```typescript
await sheet.patch(
  { slug: 'janedoe' },
  { fullName: 'Jane O. Doe', bio: null }
);
```

Steps:

1. `queryFirst(query)` → existing record. Throws `NotFoundError` if no match.
2. Apply RFC 7396 semantics — see [behaviors/patch-semantics.md](../behaviors/patch-semantics.md). (`null` deletes, arrays replace, objects merge.)
3. Validate the merged record (same pipeline as `upsert`).
4. `upsert` the result.

Returns `Promise<{ blob, path, record }>` matching `upsert`.

### `sheet.clear()`

Removes every record from the sheet's tree. Used during full-replace imports (snapshot importers, full re-syncs).

**O(1)** regardless of record count — the core points the sheet's subtree at git's canonical empty-tree hash (`4b825dc642cb6eb9a060e54bf8d69288fbee4904`) without loading the cleared subtree's contents (holo-tree's `clear_children`). Invalidates the sheet's in-memory indexes. The resulting empty subtree is pruned when the transaction's tree is written, so consumers querying the committed sheet root after a clear see no entries.

Pairs naturally with `Transaction#finalize`'s no-op detection (see [transaction.md](transaction.md)) — a `clear()` + re-upsert of byte-identical data produces no commit.

### `sheet.clone()`

Returns a deep clone of the `Sheet` instance with a cloned data tree. Used to stage a tentative state for diffing / proposing without mutating the original. A clone is a Repository-issued sheet like any other: it participates in the freshness model (auto-refresh on commit, `refresh()`), and is **not** a pinned snapshot — see [behaviors/freshness.md](../behaviors/freshness.md#pinned--historical-reads).

## Rollup sheets

A sheet declared with `[gitsheet.rollup]` ([behaviors/rollups.md](../behaviors/rollups.md)) is **derived**: its records are per-partition aggregates over a source sheet, regenerated by gitsheets at every commit it produces and stamped with the source partition's tree id. Every read method above works unchanged — `query` prunes by the key fields (including bucket ranges) exactly as on the source — and always returns correct values: a partition whose stamp (`sourceTree` + `configTree`) no longer matches is recomputed transiently on read. `sheet.aggregate` on a rollup sheet folds over those read-through records, not the stored bytes. The write methods (`upsert`, `delete`, `patch`, `clear`, `setAttachment(s)`, `deleteAttachment(s)`) throw `TransactionError` (`sheet_derived`).

### `sheet.materialize()`

Rollup sheets only. Recomputes every stale or missing rollup record and deletes orphaned ones in one transaction (into the current one on a transaction-bound sheet). Returns `Promise<MaterializeResult>` — `{ recomputed: string[], deleted: string[] }` of partition paths; no commit when nothing is stale. `TypeError` on a non-rollup sheet. See [behaviors/rollups.md § Materializing explicitly](../behaviors/rollups.md#materializing-explicitly).

Called on a standing (non-transaction) sheet from inside a `repo.transact` handler, `materialize()` joins that transaction instead of opening its own, so the repairs commit with the handler's other changes. Like the other permissive writes it throws `TransactionError` (`transaction_required`) when no transaction is open and the repository is in strict mode, and always on a ref-pinned sheet.

### `sheet.rollupStatus()`

Rollup sheets only. Reports the partitions that are **not** fresh against the sheet's read snapshot (a transaction-bound sheet: the transaction's tree), writing nothing. Returns `Promise<RollupStatusEntry[]>`:

```typescript
interface RollupStatusEntry {
  path: string;                                  // partition path
  status: 'stale' | 'missing' | 'orphaned';      // stamp mismatch / no stored record / no source partition
}
```

An empty array means every stored rollup record matches its source. `TypeError` on a non-rollup sheet. Backs `git sheet rollup --check` ([api/cli.md](cli.md)); the Python twin is `rollup_status` ([api/python-binding.md](python-binding.md)).

## Indexing

### `sheet.defineIndex(name, opts?, keyFn)`

Declare a secondary in-memory index.

```typescript
sheet.defineIndex(
  'byEmail',
  { unique: true, eager: false },
  (record) => record.email.toLowerCase()
);

sheet.defineIndex(
  'byProjectAndStatus',
  (record) => `${record.projectId}:${record.status}`
);
```

- `opts.unique?: boolean` — default `false`
- `opts.eager?: boolean` — default `false` (lazy)
- `keyFn(record): string | undefined` — return `undefined` to exclude a record from the index

Once built, a unique index refuses a conflicting `upsert` or `patch` through this handle with `IndexError` (`index_unique_conflict`), before anything is staged ([what it guards](../behaviors/indexing.md#what-a-unique-index-guards)). See [behaviors/indexing.md](../behaviors/indexing.md) for build, invalidation, and conflict semantics.

### `sheet.findByIndex(name, key)`

- Unique index: returns `Promise<T | undefined>`
- Non-unique index: returns `Promise<T[]>`

Throws `IndexError` (`index_not_defined`) if `name` isn't declared on this sheet.
Throws `IndexError` (`index_unique_conflict`) during a lazy build if uniqueness is violated.

## Attachments

Binary blobs colocated with a record.

```typescript
await sheet.setAttachment(record, 'avatar.jpg', bufferOrBlob);
await sheet.setAttachments(record, { 'avatar.jpg': buffer1, 'avatar-128.jpg': blob2 });

const attachments = await sheet.getAttachments(record); // name → BlobHandle
const avatar = await sheet.getAttachment(record, 'avatar.jpg'); // BlobHandle | null: { hash, size, read(), stream() }

await sheet.deleteAttachment(record, 'avatar.jpg');     // throws NotFoundError if missing
await sheet.deleteAttachments(record);                  // no-op if record has no attachment dir
```

`setAttachment` / `setAttachments` values accept raw bytes (`Buffer` / `Uint8Array`), UTF-8 `string` content, or a `BlobHandle` from `repo.writeBlob` — the raw-bytes form makes the common "here are the bytes, attach them" case one call. See [behaviors/attachments.md](../behaviors/attachments.md#sheetsetattachmentrecord-name-content).

On a sheet whose config declares `[gitsheet.attachments]`, each call is checked against that policy before anything is staged and refused whole with `ValidationError` (`attachment_type_refused`, `attachment_too_large`, `attachment_malformed` or `attachment_count_exceeded`) — see [behaviors/attachments.md § Attachment policy](../behaviors/attachments.md#attachment-policy) — and, unless the policy says `metadata = 'keep'`, each attachment's metadata is [stripped](../behaviors/attachments.md#metadata-stripping) before it is stored. `setAttachments` resolves to `Record<string, BlobHandle>` (each name's stored blob) and `setAttachment` to the one `BlobHandle`: the hash and size of what was stored, which differ from the given bytes' when stripping changed them. The parsed policy is `SheetConfig.attachments` (`{ maxSize, types, maxCount, metadata }`, `metadata` defaulted to `'strip'`), absent when the sheet declares none.

Streaming read without materializing the record:

```typescript
const stream = await sheet.getAttachmentStream('janedoe', 'avatar.jpg'); // Readable | null
stream?.pipe(httpResponse);
```

`getAttachmentStream(recordOrPath, name)` accepts a record object or a rendered record path (like `getAttachment`), returns a Node `Readable` over the attachment's bytes, or `null` when the attachment is absent — resolved through the sheet's read snapshot. See [behaviors/attachments.md](../behaviors/attachments.md#streaming-reads-by-keypath).

Iterator surface:

```typescript
for await (const { name, mimeType, blob } of sheet.attachments(record)) {
  const bytes = await blob.read();    // Buffer
  // or pipe blob.stream() to wherever
}
```

`mimeType` is inferred from the filename extension (with `application/octet-stream` for unknown extensions). `blob` is the same `BlobHandle` `getAttachment` returns: `hash`, `size`, `read()` (`Buffer`), `stream()` (a `Readable` with bounded buffering — in-core up to 1 MiB, piped from `git cat-file blob` above that; see [behaviors/attachments.md](../behaviors/attachments.md#blob-metadata-and-bounded-buffering)).

## Diff

### `sheet.diffFrom(srcCommitHash?, opts?)`

Async iterator of changes between `srcCommitHash` and the current tree, scoped to this sheet's root. Useful for "what changed since the last review" surfaces, audit trails, change-feed consumers.

```typescript
for await (const change of sheet.diffFrom('HEAD~1', { records: true, patches: true })) {
  // change.path                            // record path (no .toml suffix, relative to sheet root)
  // change.status                          // 'added' | 'modified' | 'deleted' | 'renamed'
  // change.srcMode / change.dstMode        // git file modes (null on add/delete)
  // change.srcHash / change.dstHash        // blob hashes (null on add/delete)
  // change.src / change.dst                // parsed records (records: true)
  // change.patch                           // RFC 6902 JSON Patch ops (patches: true)
  // change.srcBlob / change.dstBlob        // gitsheets BlobHandle handles (blobs: true)
}
```

- `srcCommitHash` accepts a commit hash, a tree hash, or a ref name (`'HEAD~1'`, `'main'`). Defaults to the empty tree — every current record yields `status: 'added'`.
- `opts.blobs?: boolean` — attach `srcBlob` / `dstBlob` (gitsheets `BlobHandle`) handles.
- `opts.records?: boolean` — parse src/dst TOML into records.
- `opts.patches?: boolean` — produce an RFC 6902 JSON Patch (`Operation[]`) from src to dst. Add and delete entries get a single-op patch (`add` / `remove` on the root); modify entries get the full op sequence.

Scope: `*.toml` records only. Attachment-blob diffs (binary blobs under the record dir) are out of scope for v1.1 — consumers diff attachment blob hashes directly using the hashes the iterator surfaces.

Throws `RefError` (`ref_not_found`) when `srcCommitHash` doesn't resolve.

## Errors

See [api/errors.md](errors.md). Common: `ValidationError`, `NotFoundError`, `PathTemplateError`, `IndexError`.

## Coordinates with

- [api/conventions.md](conventions.md)
- [api/transaction.md](transaction.md)
- [api/errors.md](errors.md)
- [behaviors/path-templates.md](../behaviors/path-templates.md)
- [behaviors/validation.md](../behaviors/validation.md)
- [behaviors/checks.md](../behaviors/checks.md)
- [behaviors/generated-ids.md](../behaviors/generated-ids.md)
- [behaviors/normalization.md](../behaviors/normalization.md)
- [behaviors/transactions.md](../behaviors/transactions.md)
- [behaviors/freshness.md](../behaviors/freshness.md)
- [behaviors/indexing.md](../behaviors/indexing.md)
- [behaviors/patch-semantics.md](../behaviors/patch-semantics.md)
- [behaviors/attachments.md](../behaviors/attachments.md)
- [behaviors/aggregation.md](../behaviors/aggregation.md)
- [behaviors/rollups.md](../behaviors/rollups.md)
- [behaviors/references.md](../behaviors/references.md)
