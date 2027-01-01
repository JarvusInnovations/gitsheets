---
status: done
depends: [record-checks-and-generated-ids]
specs:
  - specs/behaviors/unique-fields.md
  - specs/behaviors/indexing.md
  - specs/behaviors/path-templates.md
  - specs/behaviors/references.md
  - specs/behaviors/freshness.md
  - specs/behaviors/generated-ids.md
  - specs/api/sheet.md
  - specs/api/errors.md
  - specs/api/cli.md
  - specs/api/axi.md
  - specs/api/python-binding.md
  - specs/api/http.md
  - specs/concepts.md
issues: []
pr: 443
---

# Plan: unique fields

## Scope

Build what [decision 0002](../specs/decisions/0002-facts-in-the-sheet-indexes-in-the-application.md)
settled.

- `[gitsheet.fields.<f>] unique = true`, verified by the whole-sheet check.
- A one-line way for an application to enforce it through its own indexes.
- Index refresh that reads only the partitions that changed.
- What a change to a partition field does, in the path template spec.

Out of scope: a scan on a plain write, a key apart from the path, indexes
declared in a config, a check across sources, a check inside `repo.merge`.

## Implements

- `specs/behaviors/unique-fields.md` (new): the whole behavior.
- `specs/behaviors/indexing.md`: "Refreshing by partition", "What a unique
  index guards".
- `specs/behaviors/path-templates.md`: "When a partition field changes".
- `specs/api/*.md`: `sheet.defineUniqueIndexes`, `uniqueKey`, issue source
  `unique` with `records`, and the check on every surface.

## Approach

The options and why they lost are in decision 0002.

1. **Core `unique.rs`**: the config rules, and a collector `check_records` feeds
   as it walks. One issue per duplicate value. No new command and no new error
   code: the check that reports references reports this too.
2. **Core `query_partitions`**: the records of each partition, skipping those
   whose tree hash the caller already holds. It reuses the partition walk that
   rollups use.
3. **Bindings**: the issue's `records`, and `recordQueryPartitions` in napi.
4. **JS library**: indexes keep entries per partition. The pre-write check
   covers what the specs already said it covers (see Notes).
   `defineUniqueIndexes` defines one index per declared field.
5. **CLIs, HTTP API, docs, skill.**

## Validation

- [x] A malformed `unique`, one on the body field, and one on a rollup sheet are
      `config_invalid` naming the field.
- [x] The check reports each duplicate with its field, value and records; `"5"`
      and `5` differ; absent fields are not counted; a value of another type is
      reported.
- [x] A plain upsert of a duplicate succeeds and calls no record read; the check
      then reports it.
- [x] The check works on another ref and on a transaction's own tree.
- [x] The same issues come from the library, both CLIs and Python.
- [x] After `defineUniqueIndexes`, a standing sheet refuses duplicates on every
      later write, records from other handles included, and nothing is committed;
      a transaction-bound sheet refuses a duplicate of its own earlier write.
- [x] A record that moves, a value given up, and the write that repairs a
      duplicate are not refused.
- [x] A refresh reads only changed partitions, keeps the order of a full query,
      and drops everything when the sheet's layout changes.
- [x] `migrate-config` keeps `unique`.
- [x] A submission that makes a duplicate is refused at accept; a duplicate the
      target already holds does not block one.
- [x] Full checks as CI runs them.

## Risks / unknowns

- **Writes that used to land are refused.** See the first note.
- **A `keyFn` that reads outside state.** It no longer runs for records in
  partitions that did not change. The spec says it must depend on the record
  alone.

## Notes

- **The pre-write check had two holes.** The spec and the recipe said a built
  unique index refuses a conflicting `upsert`. On a standing sheet it did not:
  the write ran on a transaction handle that had no indexes. In a transaction it
  refused only until the first write, which marked the index as not built. Both
  now behave as the spec said. Without this, `defineUniqueIndexes` on a server's
  handle would have enforced nothing.
- **A record that moved conflicted with itself** when its unique value stayed the
  same. The check now knows the record's old path.
- **Strings and integers only.** They are what a reference compares, and they are
  the types whose equality every binding agrees on. A field of another type is
  reported and not skipped, so the declaration never covers less than it says.
- **A sheet with one path component is one partition.** A refresh there still
  reads the whole sheet.

## Follow-ups

None.
