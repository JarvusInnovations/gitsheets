---
status: in-progress
depends: []
specs:
  - specs/behaviors/references.md
  - specs/behaviors/transactions.md
  - specs/behaviors/validation.md
  - specs/behaviors/contracts.md
  - specs/api/errors.md
  - specs/api/sheet.md
  - specs/api/cli.md
  - specs/api/axi.md
  - specs/api/python-binding.md
  - specs/concepts.md
  - specs/deferred.md
issues: []
---

# Plan: fields that reference records in another sheet

## Scope

A sheet declares, per field, that its values name records of another sheet
(`[gitsheet.fields.<field>].reference = { sheet, field? }`), and the core keeps
that true at commit. The motivating consumer is an open-data catalog
(the `gitsheets-plugin` branch of a public `opendataphilly-jkan` fork) whose
dataset schema hard-codes 45 organization names and 14 categories as enums a
script regenerates from the `_organizations/` and `_dataset_categories/`
collections.

In scope:

- Config parsing and open-time rules for `reference` (core).
- The commit-time reference pass in the core transaction (written referrers,
  removed targets, changed definitions), raising `ValidationError`
  (`reference_unresolved`) with structured issues.
- The whole-sheet check: core `check_records`, Node `sheet.checkRecords()`,
  Python `check_records`, `git sheet check <sheet>` and
  `gitsheets-axi check <sheet>` with no file.
- Error marshalling of the new code and issue fields through napi, the JS
  error classes, Python, and both CLIs' error output.
- `migrate-config` (both CLIs) keeps `reference` like `sort`.
- Docs (`docs/`) and the bundled skill references where the config grammar
  and the check are user-facing.

Out of scope (deferred.md): expansion on read, cascades, cross-repository
references, merge/sync checks, prefix-scoped references, contracts carrying
references.

## Implements

- `specs/behaviors/references.md` — the whole behavior (new).
- `specs/behaviors/transactions.md` — the reference pass.
- `specs/behaviors/validation.md` — references as the commit-time check; `migrate-config` keeps `reference`.
- `specs/behaviors/contracts.md` — references are not part of a contract.
- `specs/api/errors.md` — `reference_unresolved`; `ValidationIssue.source: 'reference'`, `sheet`, `target`, `value`.
- `specs/api/sheet.md` — `sheet.checkRecords()`; upsert's note on commit-time references.
- `specs/api/cli.md`, `specs/api/axi.md` — `check <sheet>` without a file.
- `specs/api/python-binding.md` — references in `transact`, `check_records`.
- `specs/concepts.md`, `specs/deferred.md` — the concept and the deferrals.

## Approach

1. **Core config** (`config.rs`): parse `reference` under `[gitsheet.fields.<f>]`
   into `FieldConfig.reference`; shape errors are `config_invalid`. Open-time
   rules (target config present and parseable, body-field exclusions, rollup
   sheets cannot refer) in `Sheet::open`, reading only the target's config.
2. **Core pass** (new `reference.rs`): discover referring sheets from the
   tree's configs (skip configs without the word `reference`); diff each
   referrer's and target's root against the first parent; resolve written
   records' references (key: one tree-entry read; field: a per-pass value set
   built from the target's frontmatter); for removed/re-identified targets,
   scan referrers only when a value vanished; full check of a referrer whose
   config or target config changed, or with no parent. Called from
   `Transaction::finalize` after the rollup pass, with the replace-mode
   comparison pairs the rollup pass uses.
3. **Errors** (`error.rs`): `Error::ReferenceUnresolved { message, issues }`
   (class `ValidationError`, 422); `IssueSource::Reference`; `ValidationIssue`
   gains `sheet`, `target`, `value`. napi, JS `errors.ts`, Python mapping carry
   them.
4. **Whole-sheet check**: core `check_records(ctx, tree, sheet)` returning
   issues (schema per record + references against the same tree); exposed in
   napi and pyo3; Node `Sheet.checkRecords()`; Python `check_records`.
5. **CLIs**: `git sheet check <sheet>` (no file) and `gitsheets-axi check <sheet>`;
   reference issues in both CLIs' `ValidationError` output; `migrate-config`
   keeps `reference`.
6. **Tests**: core unit tests for config parsing and every pass case (scalar,
   array, key and field lookup, absent / empty string / wrong type, create
   target and referrer together, delete in use, rename with referrers
   rewritten, edit identifying field, self-reference, config change triggers a
   full check, untouched dangling records do not block, replace mode); Node
   tests for upsert/transact/delete errors and `checkRecords`; CLI and axi
   tests for `check <sheet>` and the refused write; Python tests for the
   refused write and `check_records`; cross-binding parity of the error.
7. **Docs**: `docs/` page section on references, CLI/API rows, the skill's
   config grammar.
8. **Trial**: the catalog in a scratch clone (not pushed): organizations and
   categories as sheets, both references declared on datasets, the whole-sheet
   check over every dataset, and a refused write from the CLI, Node and Python.

## Validation

- [ ] Config: valid declarations parse; each malformed or unresolvable one is `config_invalid` naming the field.
- [ ] A write whose reference resolves commits; one whose reference (scalar or any array element) does not is refused with `reference_unresolved`, naming field, value and target sheet, and nothing moves.
- [ ] Creating target and referrer in one transaction commits; deleting, re-keying, or changing the identifying field of a referenced target is refused; doing so while rewriting every referrer in the same transaction commits.
- [ ] Absent field and empty array are no reference; `''` and non-string/integer values are unresolved.
- [ ] A write to one record does not fail because another, untouched record dangles; a commit that changes a referring or target config checks the whole referring sheet.
- [ ] `checkRecords` / `check_records` / `git sheet check <sheet>` / `gitsheets-axi check <sheet>` report schema and reference issues on committed data and write nothing.
- [ ] The refused write raises the same code and issues from Node and Python.
- [ ] `migrate-config` keeps `reference`.
- [ ] Full checks as CI runs them: Rust (fmt, clippy, tests), napi build + tests, workspace `npm test`, `npm run type-check`, Python tests, docs build.
- [ ] Catalog trial run and reported in the PR.

## Risks / unknowns

- The pass adds a config scan to every commit in a repository with references;
  measured on the catalog in the trial.
- Datasets read through the pass are markdown; the pass parses frontmatter
  only, which the codec already supports.
