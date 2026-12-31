# Secondary indices

The path template is gitsheets's primary index — it determines the dominant access path. Secondary indices give you cheap lookups in *other* directions ("find user by email," "all memberships for this person") without restructuring the tree.

Indices are **in-memory only**. They build lazily on first lookup and refresh when the sheet changes. No persistence, no extra files in your repo.

## When to use one

You have a sheet with `path = '${{ slug }}'`. The primary index makes `findBySlug` cheap. But your code also needs to find users by their `email` — a field the path template doesn't use. Without an index, that's an `O(records)` walk every time.

```typescript
// without an index — fast for primary key, walks for everything else
const jane = await users.queryFirst({ slug: 'jane' });        // O(1) path
const byEmail = await users.queryFirst({ email: 'jane@x.org' }); // O(n) walk
```

With an index:

```typescript
users.defineIndex('byEmail', { unique: true }, (r) => r.email.toLowerCase());

const byEmail = await users.findByIndex('byEmail', 'jane@x.org'); // O(1) after build
```

The build itself is `O(n)` (one walk) but only on first access, and it's amortized across every subsequent lookup.

## Define + look up

```typescript
import { openRepo } from 'gitsheets';

const repo = await openRepo();
const users = await repo.openSheet('users');

users.defineIndex('byEmail', { unique: true }, (record) =>
  (record.email as string).toLowerCase(),
);

const jane = await users.findByIndex('byEmail', 'jane@x.org');
// → record | undefined  (unique index)
```

The `keyFn` is the heart of the index — it takes a record and returns the string key it should be indexed under. Returning `undefined` or `null` excludes the record from the index entirely (useful for sparse indices).

## Unique vs non-unique

**Unique** — `findByIndex` returns a single record (or `undefined`). On the first lookup, if the index detects duplicate keys, it throws `IndexError('index_unique_conflict')` with the conflicting paths.

```typescript
users.defineIndex('byEmail', { unique: true }, (r) => r.email.toLowerCase());
```

**Non-unique** — `findByIndex` returns an array. Multiple records can share a key.

```typescript
users.defineIndex('byTeam', (r) => r.team);   // no { unique: true }

const eng = await users.findByIndex('byTeam', 'engineering');
// → record[]
```

## Composite keys

`keyFn` returns a string — composition is the consumer's responsibility. The standard approach: concatenate field values with a separator that won't appear in the data.

```typescript
projects.defineIndex(
  'byOrgAndStatus',
  (r) => `${r.orgSlug}\x00${r.status}`,
);

const active = await projects.findByIndex(
  'byOrgAndStatus',
  `acme\x00active`,
);
```

`\x00` (null byte) is a good separator because it can't appear in a meaningful slug. Otherwise pick something your data definitely doesn't contain.

## Eager vs lazy

By default, indices build **lazily** — on first `findByIndex` call. The build cost is paid by whoever hits the index first.

For predictable startup latency, opt into **eager** building. `defineIndex({ eager: true }, ...)` returns a `Promise<void>` that resolves when the build completes:

```typescript
await users.defineIndex(
  'byLegacyId',
  { unique: true, eager: true },
  (r) => (r.legacyId !== undefined ? String(r.legacyId) : undefined),
);
// Index is now built — any subsequent findByIndex hits memory
```

Eager builds surface unique conflicts at definition time rather than first access.

## Sparse indices

Return `undefined` from `keyFn` to exclude a record:

```typescript
// Index only records that have a legacyId
users.defineIndex(
  'byLegacyId',
  { unique: true },
  (r) => (r.legacyId !== undefined ? String(r.legacyId) : undefined),
);
```

This is the right pattern for fields that only some records have (legacy IDs, external identifiers, optional handles).

## Invalidation

Indices invalidate on:

- `sheet.upsert(...)` / `sheet.delete(...)` against the same `Sheet` instance
- The data tree's hash changing (another handle or process committed, and the sheet was refreshed)

Either way the next lookup refreshes the index. A refresh reads only the **partitions** that changed: a partition is a directory of record files, everything in the path template before its last component. On `path = '${{ account }}/${{ id }}'` a write to one account re-reads that account. On `path = '${{ slug }}'` the sheet is one partition, so any change to it re-reads the sheet.

The records in the partitions that did not change are kept, so prefer a single long-lived `Sheet` instance over opening a fresh one per request, and treat the records `findByIndex` returns as read-only.

Inside a transaction, a `tx.sheet(...)` handle builds its indices with a full read of the sheet.

## Multiple indices per sheet

Define as many as you want:

```typescript
users.defineIndex('byEmail',  { unique: true }, (r) => r.email.toLowerCase());
users.defineIndex('byTeam',                      (r) => r.team);
users.defineIndex('byAccountLevel',              (r) => r.accountLevel);
```

Each is independent, and refreshes on its own next lookup.

## Don't index on the body field

For the upcoming markdown-format sheets ([#158](https://github.com/JarvusInnovations/gitsheets/issues/158)), indices key on metadata (frontmatter fields). Indexing on the body field is not a supported use case — bodies are content, not keys. The lazy-loading path-spec for content sheets makes body access opt-in, and indices use body-less reads.

## Cost model

- **Memory:** ~1 entry per record per index. For a sheet of 10,000 records, three indices ≈ 30k Map entries. Trivial.
- **First build:** one read of the sheet, the same cost as a body-less `queryAll`.
- **Refresh:** after the sheet changes, a walk of its directories plus a read of the partitions that changed. A commit that does not touch the sheet reads no record.
- **A write through a handle with a built unique index:** a refresh first when the sheet has changed since the last one. With no unique index built, a write costs nothing extra.
- **Lookup:** `Map.get` — constant time.

For sheets with > ~100k records, consider whether to keep all records in a single sheet vs splitting by path template segment. Indices stay efficient at that scale, but `queryAll` (the build trigger) doesn't.

## Errors

```typescript
import { IndexError } from 'gitsheets';

try {
  await users.findByIndex('byEmail', 'jane@x.org');
} catch (err) {
  if (err instanceof IndexError && err.code === 'index_unique_conflict') {
    console.error('Duplicate emails:', err.conflictingPaths);
    // → ['users/alice.toml', 'users/alice2.toml']
  }
  if (err instanceof IndexError && err.code === 'index_not_defined') {
    // typo'd the index name
  }
}
```

## Upsert-time uniqueness check

Beyond the build-time conflict detection, the library checks unique constraints **before writing** during `Sheet.upsert`. If a write would violate a built unique index, it throws `IndexError('index_unique_conflict')` *before* any tree mutation:

```typescript
users.defineIndex('byEmail', { unique: true }, (r) => r.email.toLowerCase());
await users.findByIndex('byEmail', 'jane@x.org');  // build the index

// Later — this attempt is rejected without touching the tree
try {
  await users.upsert({ slug: 'imposter', email: 'jane@x.org' });
} catch (err) {
  if (err instanceof IndexError) {
    console.error('Would violate byEmail:', err.conflictingPaths);
  }
}
```

So an index isn't just a read accelerator — it's also an enforced uniqueness constraint at write time, for writes made **through the handle it is defined on**. Inside `repo.transact`, define it on the `tx.sheet(...)` handle you write with, and keep that handle: each `tx.sheet(...)` call returns a new one. Another process, a merge and plain git are not guarded.

## Fields the sheet declares unique

When uniqueness is a fact about the data and not one application's need, declare it in the sheet, and let the index enforce it:

```toml
# .gitsheets/users.toml
[gitsheet.fields.legacyId]
unique = true
```

```typescript
import { uniqueKey } from 'gitsheets';

const users = await repo.openSheet('users');
await users.defineUniqueIndexes();   // builds 'unique:legacyId'

await users.upsert({ slug: 'imposter', legacyId: 100 });   // IndexError if 100 is taken
await users.findByIndex('unique:legacyId', uniqueKey(100));
```

`git sheet check users` finds the duplicates that no index stopped. The declaration compares exact values. To compare emails without case, define your own index, as above. See [Unique fields](../unique-fields.md).

## See also

- [Concepts: Index](../concepts.md#index)
- [Unique fields](../unique-fields.md)
- [`specs/behaviors/indexing.md`](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/behaviors/indexing.md) — invalidation rules, conflict semantics
- [`specs/api/sheet.md`](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/api/sheet.md) — full Sheet API
