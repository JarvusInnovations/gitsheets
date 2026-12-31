# Behavior: Secondary Indexing

## Rule

A `Sheet` may declare one or more **secondary indices** for fast lookup by a derived key — typically a field that isn't in the path template. Indices are built and kept in process memory; they are not persisted to the data repo.

Indices supplement the path template (the *primary* index, which determines record locations on disk). The path template handles the dominant access pattern; secondary indices handle the others.

## Applies To

- [api/sheet.md](../api/sheet.md) — `defineIndex`, `findByIndex`
- [api/repository.md](../api/repository.md) — Sheet instances obtained via `repo.openSheet` and `repo.openSheets`
- [api/store.md](../api/store.md) — Store-wrapped sheets get indices defined the same way
- [behaviors/unique-fields.md](unique-fields.md) — a field the sheet declares unique, and `defineUniqueIndexes`

An index is defined in the application, never in the sheet's config: it serves one way of reading, and another application's writes should not pay for it. Why: [decision 0002](../decisions/0002-facts-in-the-sheet-indexes-in-the-application.md).

## Declaration

```typescript
sheet.defineIndex(
  name: string,
  opts?: { unique?: boolean; eager?: boolean },
  keyFn: (record: T) => string | undefined,
): void;
```

- `name` — identifier used by `findByIndex`. Unique within the sheet.
- `opts.unique` — default `false`. If `true`, each key maps to at most one record.
- `opts.eager` — default `false`. If `true`, the index is built at sheet-open time.
- `keyFn` — called per record. Returns the index key (string) or `undefined` to exclude the record from the index.

Composite keys: concatenate inside `keyFn` (`record.projectId + ':' + record.status`).

```typescript
sheet.defineIndex('byEmail', { unique: true }, (r) => r.email.toLowerCase());
sheet.defineIndex('byProjectAndStatus', (r) => `${r.projectId}:${r.status}`);
```

## Lookup

```typescript
sheet.findByIndex(name: string, key: string): Promise<T | undefined>;       // unique
sheet.findByIndex(name: string, key: string): Promise<T[]>;                  // non-unique
```

The return type depends on whether the index was declared unique. TS overloads disambiguate.

Throws `IndexError` (`index_not_defined`) if `name` isn't declared on this sheet.

## Build timing

### Lazy (default)

The index is empty until the first `findByIndex(name, ...)` call for that name. On first call:

1. Iterate every record in the sheet
2. Call `keyFn(record)` for each
3. Populate the in-memory index
4. Serve the lookup
5. Subsequent lookups hit the populated index

### Eager (`opts.eager: true`)

The index is built at `sheet.defineIndex` time (synchronously enough — see below).

```typescript
sheet.defineIndex('byLegacyId', { unique: true, eager: true }, (r) => r.legacyId);
// → returns after the iteration completes; index ready
```

`defineIndex` with `eager: true` returns a `Promise<void>` that resolves when the build completes. The lazy variant returns `void` synchronously.

## Invalidation

### On `Sheet.upsert(record)` / `Sheet.delete(record)` (same instance)

**A transaction-bound sheet.** `findByIndex` reads the transaction's tree again on each call, so it always sees what the transaction has staged. A built unique index is also kept in step with every upsert, delete and clear made through that handle, with no read of the sheet: the record's old key is removed and its new key added. The [pre-write check](#unique-conflicts) uses that.

**A standing sheet.** Its write commits, and the commit rebinds the snapshot (below).

### On read-snapshot rebind (ref movement)

If the sheet's read snapshot is rebound — automatically after this repository's own commit, or explicitly via `refresh()` after out-of-band movement (see [freshness.md](freshness.md)) — every index on the sheet is marked dirty.

Next `findByIndex(name, ...)` call:

1. Detects the dirty state (by comparing the current snapshot's tree hash against the hash captured at last build)
2. [Refreshes](#refreshing-by-partition) the index for that name
3. Serves the lookup

Other indices on the same sheet don't rebuild until accessed.

### Refreshing by partition

A **partition** is a directory that holds record files directly: everything in the path template before its last component, date buckets included. For `${{ account }}/${{ created: YYYY/MM }}/${{ id }}` it is one account's month. For a template with one component, or one recursive component, the whole sheet is the only partition.

A standing sheet's index remembers each partition's tree hash, and the key and record of each entry it got there. A refresh walks the directories, reads and parses only the partitions whose hash differs, drops those that are gone, and puts the index together again. The result is the same as a full build. So:

- a commit that touches nothing in the sheet reads no record;
- a commit to one partition reads that partition;
- on a sheet with one partition, any change to the sheet reads all of it, as a first build does;
- a change to the sheet's root, path template or format reads everything.

`keyFn` runs only for the records read, so it must depend on the record alone. A record from a partition that did not change is the same object as before the refresh: treat the records `findByIndex` returns as read-only.

The index of a transaction-bound sheet, and of a [rollup sheet](rollups.md), is always built by a full read.

### Across multiple `Sheet` instances

Two `Sheet` instances opened against the same repo (e.g., a `Sheet` from `repo.openSheet('users')` and another from `store.users`) maintain *independent* indices. Mutations against one don't update the other.

This is a deliberate simplification — coordinating indices across instances would require an event bus the library otherwise doesn't need. Consumers building applications typically hold one `Sheet` (or one `Store`) per repo per process; the multi-instance scenario is unusual.

## Unique conflicts

When `opts.unique: true`:

- **Lazy build:** the conflict throws on first `findByIndex` call (or any `upsert`/`delete` that triggers a build). `IndexError` (`index_unique_conflict`) names both conflicting paths.
- **Eager build:** the conflict throws from the `defineIndex` Promise.
- **Mutation that would create a conflict:** `Sheet.upsert(record)` throws `IndexError` (`index_unique_conflict`) before writing to the tree. The mutation is aborted; the tree is unchanged. (This is the *only* index-related validation that affects writes — non-unique indices never block a write.) A record that moves to a new path does not conflict with its own old path. `willChange` runs the same check.

### What a unique index guards

A unique index guards writes made **through the handle it is defined on**, from its first successful build. A write with no built unique index does no scan.

- **A standing sheet's own `upsert` and `patch`**, each of which commits by itself. Before each one the index is brought up to the commit the write lands on, so a record another process committed is seen too. The cost is a [refresh](#refreshing-by-partition): nothing when the sheet has not changed since, else a read of the partitions that did.
- **A transaction-bound sheet's `upsert` and `patch`**, when the index is defined and built on that `tx.sheet(name)` handle. That build is one full read of the sheet per transaction. Keep the handle: each `tx.sheet(name)` call returns a new one, with no indices.
- **Not guarded:** a write inside `repo.transact` through a handle without the index, even when a standing sheet has one, and a standing sheet's write called inside `repo.transact`; another process; `repo.merge`; plain git. A field [declared unique](unique-fields.md) is verified by the whole-sheet check for these.

When a duplicate is committed past the index, `findByIndex` throws `index_unique_conflict` until it is repaired. Writes are not blocked by it: only a write whose own key another record holds is refused, so the write that repairs the duplicate goes through.

## Memory + performance

- Each index entry costs roughly `key.length + 24` bytes plus a reference to the record (which is held by the sheet's in-memory record cache, not duplicated).
- A 10,000-record sheet with a single unique index on a 32-char key: ~600 KB.
- Build time for 10,000 records on commodity hardware: well under a second.

Memory limits are the consumer's concern. The library doesn't bound index size; consumers running on memory-constrained hosts should be deliberate about which indices to declare.

## Persisted indices?

Out of scope for v1.0. The reasoning:

- Most use cases at gitsheets' "civic scale" target rebuild in <1s
- Persistence requires choosing an on-disk format, deciding when to rebuild on schema change, and handling crash-during-write — substantial design + test surface
- If a consumer's corpus grows past the threshold, that's the time to design persisted indices with real requirements in hand

See [deferred.md](../deferred.md#persisted-indexes).

## Lookups vs. queries

`findByIndex` is an in-memory hash lookup — O(1). `Sheet.query` is a tree walk + filter — O(records) in the worst case (path template helps when applicable). They're complementary:

- Use `findByIndex` when you have a derived key and need fast point lookups
- Use `query` when you need to enumerate or filter on path-template fields

There's no `findManyByIndex` for non-unique indices because `findByIndex` already returns an array when the index is non-unique.

## Coordinates with

- [api/sheet.md](../api/sheet.md)
- [api/errors.md](../api/errors.md)
- [behaviors/path-templates.md](path-templates.md)
- [behaviors/unique-fields.md](unique-fields.md)
- [GitHub #134](https://github.com/JarvusInnovations/gitsheets/issues/134) — implementation issue
