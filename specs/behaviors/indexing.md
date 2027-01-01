# Behavior: Secondary Indexing

## Rule

A `Sheet` may declare one or more **secondary indices** for fast lookup by a derived key — typically a field that isn't in the path template. Indices are built and kept in process memory; they are not persisted to the data repo.

Indices supplement the path template (the *primary* index, which determines record locations on disk). The path template handles the dominant access pattern; secondary indices handle the others.

## Applies To

- [api/sheet.md](../api/sheet.md) — `defineIndex`, `findByIndex`
- [api/repository.md](../api/repository.md) — Sheet instances obtained via `repo.openSheet` and `repo.openSheets`
- [api/store.md](../api/store.md) — Store-wrapped sheets get indices defined the same way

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

The next `findByIndex` sees the write, by building the index again:

- **A standing sheet's** write commits, and the commit rebinds the snapshot (below).
- **A transaction-bound sheet** reads the transaction's tree again on every `findByIndex`.

The keys that the [pre-write check](#what-a-unique-index-guards) of a built unique index consults are kept apart from the lookup, and do follow each write with no read of the sheet: the record's old key is removed and its new key is added.

### On read-snapshot rebind (ref movement)

If the sheet's read snapshot is rebound — automatically after this repository's own commit, or explicitly via `refresh()` after out-of-band movement (see [freshness.md](freshness.md)) — every index on the sheet is marked dirty.

Next `findByIndex(name, ...)` call:

1. Detects the dirty state (by comparing the current snapshot's tree hash against the hash captured at last build)
2. Discards the existing index for that name
3. Re-runs the build pipeline
4. Serves the lookup

Other indices on the same sheet don't rebuild until accessed.

### Across multiple `Sheet` instances

Two `Sheet` instances opened against the same repo (e.g., a `Sheet` from `repo.openSheet('users')` and another from `store.users`) maintain *independent* indices. Mutations against one don't update the other.

This is a deliberate simplification — coordinating indices across instances would require an event bus the library otherwise doesn't need. Consumers building applications typically hold one `Sheet` (or one `Store`) per repo per process; the multi-instance scenario is unusual.

## Unique conflicts

When `opts.unique: true`:

- **Lazy build:** the conflict throws on first `findByIndex` call. `IndexError` (`index_unique_conflict`) names both conflicting paths.
- **Eager build:** the conflict throws from the `defineIndex` Promise.
- **Mutation that would create a conflict:** `Sheet.upsert(record)` throws `IndexError` (`index_unique_conflict`) before writing to the tree. The mutation is aborted; the tree is unchanged. (This is the *only* index-related validation that affects writes — non-unique indices never block a write.) A record that moves to a new path does not conflict with its own old path. `willChange` runs the same check.

### What a unique index guards

A unique index guards the writes made **through the handle it is defined on**, every one of them, from its first successful build. Before that (a lazy index no lookup has built yet) it refuses nothing, and a write does not build it.

- **A standing sheet's own `upsert` and `patch`.** The check runs against the commit the write lands on, so a record committed by another handle or process is seen too.
- **The same calls made inside `repo.transact`.** They are checked against the transaction's tree, writes staged earlier in it included.
- **A transaction-bound sheet's `upsert` and `patch`**, when the index is defined and built on that `tx.sheet(name)` handle. The check covers what the transaction has staged, through any handle. Each `tx.sheet(name)` call returns a new handle with no indices, so define the index once and keep the handle.

Not guarded: a write through a handle without the index, even when another handle has one; `repo.merge`; another process; plain git.

The check costs nothing while only this handle writes to the sheet. When something else has changed the sheet, the next write first reads it once, body-less, as a build does. A standing sheet also reads it once in each `repo.transact` it upserts in.

When a duplicate is committed past the index, `findByIndex` throws `index_unique_conflict` until it is repaired. Writes are not blocked by it: an upsert is refused only when another record holds its own key, so the write that repairs the duplicate goes through.

## The title index

`sheet.titles()` is an index the library defines itself, from key to [record title](titles.md#the-title-index). It lives and is invalidated as the indexes here are, and because a title depends on nothing but the record and the config, it rebuilds from the changed records alone.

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
- [GitHub #134](https://github.com/JarvusInnovations/gitsheets/issues/134) — implementation issue
