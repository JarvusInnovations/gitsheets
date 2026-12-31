# Behavior: Unique Fields

## Rule

A sheet may declare that a field is **unique**: no two records of the sheet hold
the same value in it. The declaration is a fact about the data, true for every
reader. It is not an index, and it does not say that gitsheets refuses a
duplicate on every write. It has three strengths, each stated as what it is:

- **Verified on demand.** The whole-sheet check reads the sheet and reports
  every duplicate.
- **Enforced where an index exists.** A sheet handle that has built a unique
  index on the field refuses a conflicting write
  ([indexing.md § Unique conflicts](indexing.md#unique-conflicts)).
- **Not enforced on a plain write.** A write through a handle with no such index
  does no scan and does not fail. A duplicate it commits is found at the next
  check.

Why the sheet declares the fact and the application owns the index:
[decision 0002](../decisions/0002-facts-in-the-sheet-indexes-in-the-application.md).

## Applies To

- [`.gitsheets/<sheet>.toml`](../concepts.md#sheet): `[gitsheet.fields.<field>].unique`
- [api/sheet.md](../api/sheet.md): `sheet.checkRecords()`, `sheet.defineUniqueIndexes()`
- [api/cli.md](../api/cli.md), [api/axi.md](../api/axi.md): whole-sheet `check <sheet>`
- [api/python-binding.md](../api/python-binding.md): `check_records`
- [behaviors/indexing.md](indexing.md): unique indexes and what they guard

## Declaration

```toml
# .gitsheets/transactions.toml
[gitsheet]
root = 'transactions'
path = '${{ account }}/${{ created: YYYY/MM }}/${{ id }}'

[gitsheet.fields.id]
unique = true
```

These rules are checked when the sheet opens. A violation is `ConfigError`
(`config_invalid`) naming the field:

- `unique` is a boolean. `false` is the same as leaving it out.
- The field is a top-level record field, as for `sort` and `reference`. A dotted
  path into a nested table is not supported.
- The field is not the body field of a content-typed sheet
  ([content-types.md](content-types.md)).
- The sheet is not a [rollup sheet](rollups.md): its records are derived.

`unique` combines with `sort`, `reference` and `generate`. On a reference field
it says that no two records point at the same target, and it applies to a field
whose values are bare keys, not [reference tables](references.md#reference-tables).

The path needs no declaration: it is already unique. Declare a field when the
path holds more than the field, as in the example, where one `id` could be filed
under two months.

A [contract](contracts.md) does not carry `unique`, as it does not carry
`reference` or `generate`.

## How values are compared

- **A unique field holds a string or an integer.** A float, boolean, datetime,
  array or table cannot be compared, and the check reports the record that holds
  one.
- **The match is exact.** Strings are case-sensitive, with no trimming and no
  Unicode normalization. This is how a reference matches a
  [field](references.md#what-a-value-means).
- **The match is typed.** The string `"5"` and the integer `5` are different
  values.
- **A record where the field is absent is not counted.** Any number of records
  may lack it. Whether it must be present is the schema's call (`required`).
- **The empty string is a value**, so two records that hold it are duplicates.

The rule covers **the records of the sheet in one tree**. It says nothing about
a sheet of the same name on another branch or in a [source](sources.md). A sheet
opened with a prefix covers the records under that prefix.

## The check

`sheet.checkRecords()` ([api/sheet.md](../api/sheet.md#sheetcheckrecordsopts)),
`git sheet check <sheet>`, `gitsheets-axi check <sheet>` and Python's
`check_records` report duplicates beside the schema, check and reference issues
they already report. They read the tree they are given, so any ref can be
checked. There is **one issue per value** that more than one record holds:

| Issue field | Holds |
| --- | --- |
| `source` | `'unique'` |
| `code` | `'unique'` |
| `path` | `[field]` |
| `value` | The shared value, as a string |
| `records` | The paths of every record that holds it, in path order |
| `record` | The first of them |
| `message` | e.g. `"tx-9" is held by 2 records: chk/2026/01/tx-9, chk/2026/02/tx-9`. A string is quoted and an integer is not |

A record whose value cannot be compared is an issue of its own, with the same
`source`, `code` and `path`, the record in `record`, and no `value` or
`records`.

These issues come after the per-record issues: by field in declared order, then
by first record. A record file that does not parse is reported as such and
counts toward no duplicate. The CLIs exit as for any other issue
([api/cli.md](../api/cli.md#git-sheet-check-sheet-file),
[api/axi.md](../api/axi.md#check)).

A sync tool runs the check after a pull, on the sheet it has just rewritten,
and does not publish a pull that fails.

`contracts verify` and `contracts adopt` do not report duplicates: a contract
says nothing about them.

## Enforcement through an index

`sheet.defineUniqueIndexes()`
([api/sheet.md](../api/sheet.md#sheetdefineuniqueindexes)) defines and builds one
unique index per declared field, so a server that writes through one handle gets
enforcement in one line:

```typescript
const transactions = await repo.openSheet('transactions');
await transactions.defineUniqueIndexes();
```

- Each index is named `unique:<field>`. Its key for a value is
  `uniqueKey(value)`, which keeps the string `"5"` and the integer `5` apart.
- It rejects with `IndexError` (`index_unique_conflict`) when the sheet already
  holds a duplicate. Nothing is enforced for that field then. Run the check to
  list the duplicates, and repair them.
- A value that cannot be compared is not indexed. The check reports it.
- An application may define its own unique index on the field instead, with
  `defineIndex(name, { unique: true }, keyFn)`, for example to compare without
  case. gitsheets does not compare that key with the declaration.

What an index guards, and what it does not (another handle, another process, a
merge, plain git), is in
[indexing.md § What a unique index guards](indexing.md#what-a-unique-index-guards).

## Where duplicates can still come from

- A plain write through a handle with no index.
- `repo.merge` and `repo.sync`: two branches can each add a record with the same
  value at different paths. Neither runs the check.
- Plain git commits.

Run the check where it matters: after a pull, after a merge, in CI.

## Principles

**Local:**

- **Say no more than is checked.** The declaration never claims that a duplicate
  cannot be committed. Every text about it says when it is verified and when it
  is enforced.

## Coordinates with

- [behaviors/indexing.md](indexing.md)
- [behaviors/references.md](references.md)
- [behaviors/path-templates.md](path-templates.md)
- [api/errors.md](../api/errors.md)
