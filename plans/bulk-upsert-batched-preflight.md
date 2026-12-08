---
status: done
depends: [axi-read-path-and-bulk-preflight]
specs:
  - specs/api/sheet.md
  - specs/api/axi.md
issues: [387]
pr: 388
---

# Plan: one-snapshot preflight for bulk upsert and normalize

## Scope

`gitsheets-axi upsert` with a batch, and `gitsheets-axi normalize`, called
`sheet.willChange` once per record on a sheet with no transaction. Each call
spawned `git rev-parse` to resolve the default branch, began a core
transaction, opened the sheet in it, compared, and discarded it. Measured on
a throwaway repo: 200 records spawned 201 `git rev-parse` processes, and a
CPU profile put the time in `spawn`, `CoreTransaction.begin` and
`openSheet`. The one commit that follows is fast.

- **`sheet.willChangeAll(records, opts?)`** in the TypeScript library: per-record
  `willChange` outcomes, `Promise.allSettled`-shaped, against one snapshot —
  one default-branch resolve and one read-only core transaction for the whole
  batch (or the bound transaction, on a tx-bound sheet).
- **axi bulk `upsert`** and **`normalize`** preflight through it.

Unchanged, by design: every per-record outcome, the counts, the output
shape, the commit message (`<sheet> upsert (<changed>)` needs the changed
count before the committing transaction opens, which is why the preflight
is a separate read-only transaction rather than a halt inside the
committing one, as bulk `patch` does), idempotence, the first-invalid-row
error, and `--dry-run`, which still never opens a committing transaction.

Bulk `patch` already preflights inside its one transaction
(`axi-read-path-and-bulk-preflight`), so it is not touched. The single-record
`upsert` makes one `willChange` call; not a batch, not touched.

Out of scope: the core (no Rust change — the fix is host-side), and a
`will_change_all` in the Python binding (a parity add if a consumer asks).

## Implements

- `specs/api/sheet.md` — `sheet.willChangeAll(records, opts?)`; the cost note on `willChange`.
- `specs/api/axi.md` — `upsert` batch preflight and `normalize` use `willChangeAll`.

## Approach

1. `Sheet.willChangeAll`: per record, the host-side steps of `willChange`
   (body-presence guard, Standard Schema validation) — a failure settles that
   record as rejected; then one `#withCoreTx` running `prepareUpsert` +
   `willChange` for every surviving record, catching each record's core error;
   then the host-side unique-index pre-check per record. `willChange` keeps
   its own path.
2. axi `batchUpsert` and `normalize` map the settled results onto the same
   changed / unchanged / invalid sets as before.
3. Tests: library parity of `willChangeAll` against `willChange`; axi batch
   behavior pins (per-record counts, one commit, idempotent re-run, invalid
   rows, dry-run); a guard that a 1,000-record bulk upsert spawns a constant
   number of `git` processes and begins a constant number of core
   transactions.
4. Docs: `docs/api.md`, skill `references/api.md` gain the row.

## Validation

- [x] `willChangeAll` matches `willChange` per record (changed, no-op, new, invalid, body guard) and does not mutate.
- [x] axi bulk upsert: same counts, one commit, re-run is a no-op with no commit, invalid row aborts with the same error, dry-run unchanged.
- [x] 1,000-record bulk upsert and 300-record normalize: `git` spawns, core transactions (counted at `discard`/`finalize`) and sheet opens do not grow with the batch.
- [x] Full suite green (`npm test`), `npm run type-check`.
- [x] Before/after wall times recorded in the PR: 1,000 records 25.2 s → 3.9 s (no-op re-run 28.8 s → 1.7 s); 6,000 records 200.5 s → 16.1 s. Guard against the old code: 1,011 git spawns vs 14 (upsert, 1,000), 305 vs 8 (normalize, 300).

## Follow-ups

- Python `will_change_all`, if a consumer needs a batch preflight there.
