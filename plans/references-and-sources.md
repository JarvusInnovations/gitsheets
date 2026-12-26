---
status: in-progress
depends: [sheet-references, merge-reference-check]
specs:
  - specs/behaviors/references.md
  - specs/behaviors/sources.md
  - specs/behaviors/transactions.md
  - specs/behaviors/merge.md
  - specs/api/transaction.md
  - specs/api/repository.md
  - specs/api/sheet.md
  - specs/api/cli.md
  - specs/api/axi.md
  - specs/api/python-binding.md
  - specs/api/errors.md
  - specs/api/http.md
  - specs/concepts.md
  - specs/deferred.md
issues: [230]
---

# Plan: a reference type over several targets, and named sources

## Scope

A reference field may allow several target sheets (any local sheet, a list,
or sheets of a named source), holding a `{ sheet, key, source? }` table per
reference. A working branch declares sources by name with a pinned commit, and
moves a pin only by a reconcile commit (additional parent + `Reconciled`
trailer + pin file, together). Source-qualified references resolve through the
pin from the working commit alone. Plus: reading through a reference, the
inverse "who refers to this" query, and a check that a commit's three reconcile
records agree.

In scope: the core (config, resolution, the commit-time pass with moved pins,
reconcile in transactions, the pin rule on transactions and merges, follow,
usage, the commit check); the napi and Python bindings; the JS library
(`repo.reconcile`, `repo.sources`, `repo.checkSources`, `repo.readReference`,
`repo.referenceUsage`, `sheet.follow`, transaction `reconcile` /
`allowUnresolved`, `TransactionResult.issues`, issue `targetSource`); both
CLIs (`reconcile`, `sources`, `follow`, `usage`); the HTTP API's issue shape;
docs and the bundled skill.

Out of scope: reconcile and source reads over HTTP (specs/api/http.md "Not in
scope"); expanding references inside query results; references into
repositories whose objects this one does not hold.

## Implements

- `specs/behaviors/references.md` — the two declaration forms, reference
  tables, source-qualified resolution, moved pins in the pass, follow, usage,
  the cost model.
- `specs/behaviors/sources.md` — the whole behavior (new).
- `specs/behaviors/transactions.md` — the pin rule, reconciling a source.
- `specs/behaviors/merge.md` — pins on merge.
- `specs/api/*.md` — the surfaces listed in Scope; `reconcile_invalid`;
  `targetSource`.
- `specs/concepts.md`, `specs/deferred.md` — the Source concept; what stays
  deferred.

## Approach

Decisions: [0001 references and named sources](../specs/decisions/0001-references-and-named-sources.md).

1. **Core config** (`config.rs`): `ReferenceConfig` becomes one-target
   `{ sheet, field?, source? }` or `{ targets }`; parse `'<sheet>'`, `'*'`,
   `'<source>:<sheet>'`, `'<source>:*'`. Open-time rules check local targets
   only.
2. **Core sources** (new `source.rs`): parse `.gitsheets/sources/<name>.toml`,
   name rule, list sources, write a pin, the pin rule (transaction and merge
   forms), and `check_commit` (trailers, parents, pins, reachability).
3. **Core resolution** (`reference.rs`): a resolver keyed by
   `(source?, sheet)`, caching each source's pinned tree and each source
   sheet's config and key set for the pass; reference tables; the moved-pin
   step (diff each source target between old and new pinned trees); tolerated
   issues under `allowUnresolved`; `follow`, `read_reference`, `usage`.
4. **Core transaction**: `reconcile` / `allow_unresolved` options; reconcile
   parents and trailers at open; pin files written at finalize; the pin rule
   before the reference pass; `TransactionResult.issues`. Merge calls the
   merge pin rule.
5. **Errors**: `reconcile_invalid` (TransactionError, 422); `ReferenceIssue`
   gains `target_source`, surfaced as `targetSource` / `target_source`.
6. **Bindings**: napi and Python functions for each core entry point; the JS
   library methods and both CLIs' commands; the HTTP API's issue type.
7. **Tests** at each layer (core unit tests with real repositories, napi
   boundary, JS library and CLI, Python), plus a benchmark of a validation pass
   over 100,000 source-qualified references.

## Validation

- [ ] Config: both declaration forms parse; malformed `targets`, mixed forms,
      bad source names are `config_invalid` naming the field.
- [ ] Existing one-sheet references behave exactly as before (the existing
      reference tests pass unchanged).
- [ ] Reference tables: single and list values resolve against allowed local
      targets and `'*'`; a disallowed target, a missing key, a malformed table
      are unresolved with clear messages; both the single table and the array
      of tables round-trip byte for byte through canonical normalization.
- [ ] Source-qualified references resolve through the pin using only the
      working commit; a record added to the source after the pin is unresolved
      until a reconcile moves the pin.
- [ ] Reconcile: one call reconciles several sources at once, with record
      changes in the same transaction; the commit has the source commits as
      extra parents, one `Reconciled` trailer each, the pins written, and the
      working tree otherwise unchanged.
- [ ] A reconcile whose new pin lost a referenced record is refused naming the
      referring records; with `allowUnresolved` it commits and returns those
      issues; issues in records the transaction wrote still refuse.
- [ ] A pin moved without a reconcile is `reconcile_invalid`.
- [ ] `checkSources` reports nothing for a gitsheets reconcile commit and each
      problem code for hand-made bad commits.
- [ ] History replay: `checkRecords` at an old commit validates against that
      commit's pin.
- [ ] `follow` / `readReference` read through local and source-qualified
      references from the library, both CLIs and Python.
- [ ] `referenceUsage` reports unreferenced / once / multiple correctly.
- [ ] 100,000-record validation pass measured and reported.
- [ ] Full checks as CI runs them: `cargo build --workspace --all-targets`,
      `cargo test -p gitsheets-core`, `cargo clippy --workspace --all-targets
      -- -D warnings`, the napi release build and its `npm test`,
      `npm run build`, `npm run type-check`, workspace `npm test`, the maturin
      wheel and `pytest tests/`.

## Risks / unknowns

- Tree-entry lookups into a large source sheet per reference; mitigated by a
  per-pass key set, measured by the benchmark.
- Merge bases between two branches that both reconciled one source can be
  source commits (specs/behaviors/sources.md "Where it does not hold").

## Notes

## Follow-ups
