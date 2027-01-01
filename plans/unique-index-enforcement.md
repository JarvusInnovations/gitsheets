---
status: done
depends: []
specs:
  - specs/behaviors/indexing.md
  - specs/behaviors/freshness.md
  - specs/api/sheet.md
issues: []
pr: 445
---

# Plan: a built unique index checks every write through its handle

## Scope

The docs promise that a built unique index refuses a conflicting `upsert`
before anything is staged. Three defects broke that promise:

1. A standing sheet's `upsert` ran on a new transaction-bound handle that
   did not have the standing sheet's indexes, so no check ran.
2. In a transaction, a write marked every index of its handle as not built,
   and the check skipped indexes that were not built. Only the first write
   after a build was checked.
3. A record that moved to a new path was reported as conflicting with its own
   old path.

Out of scope: any uniqueness declared in the sheet's configuration
([decision 0002](../specs/decisions/0002-facts-in-the-sheet-indexes-in-the-application.md)).

## Implements

- `specs/behaviors/indexing.md`: "What a unique index guards", and the
  sections on invalidation and unique conflicts, which now say what happens.
- `specs/behaviors/freshness.md`: when the check reads the sheet.
- `specs/api/sheet.md`: `defineIndex`, and `willChange`'s conflict check.

## Approach

1. A unique index keeps, beside its lookup map, a guard: path to key and key
   to paths, plus the state of the sheet they describe. That state is a tree
   hash on a standing sheet, and a count of the sheet's writes in a
   transaction.
2. Each write through a handle updates its guards. A guard that is behind is
   read again before the next check, with no `await` between the check and
   the staged write.
3. A standing sheet lends its guards to the handle it writes through, and
   takes them back after the commit.
4. The check leaves out the path the record is moving from.

## Validation

- [x] Each of the three defects has a test that fails before the fix
      (`packages/gitsheets/src/sheet-indexing.test.ts`).
- [x] A standing sheet's writes inside `repo.transact` are checked.
- [x] Keys given up by a change, a move, a delete or a clear are free again.
- [x] A handle that is the only writer never reads the sheet again.
- [x] A write that repairs an existing duplicate is not blocked.
- [x] `npm run type-check` and `npm test` pass.

## Risks / unknowns

- **Writes that used to land may now be refused.** That is the documented
  behaviour. The PR says so for adopters.
- **Cost of a read.** When something else changes the sheet, the next guarded
  write reads the whole sheet once.

## Notes

- The change is in the Node package only. Indexes with a host `keyFn` live
  there; the Python binding has batch lookups and no standing index, so it has
  no write check to fix.

## Follow-ups

- None for the Node package. The core crate's own `Sheet::define_index`, which
  no binding calls, also ignores `previous_path` in its conflict check. Fix it
  when a binding first uses it.
