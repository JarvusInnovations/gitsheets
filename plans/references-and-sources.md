---
status: done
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
pr: 429
---

# Plan: a reference type over several targets, and named sources

## Scope

A reference field may allow several target sheets (any local sheet, a list,
or sheets of a named source). A reference value carries exactly the parts its
field's declaration leaves open: a bare key, `{ sheet, key }`, or
`{ source, sheet, key }`. A working branch declares each source by name with
its channel (a ref, or a fixed tag or commit), and moves it only by a
reconcile commit (additional parent + `Reconciled` trailer). The commit a
source stands at is read from the graph: the nearest reconcile on the working
commit's first-parent chain. Plus: reading through a reference, the inverse
"who refers to this" query, a check of a commit's reconcile records,
migrating records when a declaration widens or narrows, and shallow clones
that stay usable until a source is actually needed.

In scope: the core (config, the canonical forms and their normalization and
migration, resolution with lazy source pins, the commit-time pass with moved
sources and unchanged-reference skipping, reconcile in transactions, the merge
rule, follow, usage, the commit check, the shallow-history errors); the napi
and Python bindings; the JS library (`repo.reconcile`, `repo.sources`,
`repo.checkSources`, `repo.readReference`, `repo.referenceUsage`,
`sheet.follow`, `sheet.migrateReferences`, transaction `reconcile` /
`allowUnresolved`, `TransactionResult.issues` / `.reconciled`, issue
`targetSource`); both CLIs (`reconcile`, `sources`, `follow`, `usage`,
`migrate-references`); the HTTP API's issue shape; docs and the bundled skill.

Out of scope: reconcile and source reads over HTTP (specs/api/http.md "Not in
scope"); expanding references inside query results; references into
repositories whose objects this one does not hold.

## Implements

- `specs/behaviors/references.md` — the two declaration forms, the one
  canonical form, changing a declaration, source-qualified resolution, moved
  sources and unchanged source references in the pass, follow, usage, cost.
- `specs/behaviors/sources.md` — the whole behavior (new): the source file and
  ref resolution, the nearest reconcile, reconciling, merges, the check, what
  needs a source, shallow clones.
- `specs/behaviors/transactions.md` — reconcile, `Reconciled` trailers.
- `specs/behaviors/merge.md` — which reconcile a merge keeps.
- `specs/api/*.md` — the surfaces listed in Scope; `reconcile_invalid`,
  `source_history_incomplete`, `source_objects_missing`; `targetSource`.
- `specs/concepts.md`, `specs/deferred.md` — the Source concept; what stays
  deferred.

## Approach

Decisions: [0001 references and named sources](../specs/decisions/0001-references-and-named-sources.md)
(proposed; the owner reviews it).

1. **Core config** (`config.rs`): `ReferenceConfig` is one-target
   `{ sheet, field?, source? }` or `{ targets }`; parse `'<sheet>'`, `'*'`,
   `'<source>:<sheet>'`, `'<source>:*'`. Open-time rules check local targets
   only.
2. **Core sources** (`source.rs`): parse `.gitsheets/sources/<name>.toml`
   (`ref`, `description`), resolve a declared ref (local, else
   remote-tracking, tags peeled), `Pins` (the lazy first-parent walk with the
   shallow-boundary and missing-object errors), `merge_pins`, `check_commit`.
3. **Core resolution** (`reference.rs`): a resolver keyed by
   `(source?, sheet)` that asks `Pins` only when a source reference must be
   checked; the canonical form per declaration (normalize on write, lenient
   decode, encode, migrate); the previous-declaration check on a config
   change; skipping unchanged source references (including under a moved
   path); moved sources; tolerated issues under `allowUnresolved`; `follow`,
   `read_reference`, `usage`, `migrate_sheet_references`.
4. **Core transaction**: `reconcile` entries with an optional commit; declared
   ref resolution, override reachability, first-reconcile declaration,
   already-there sources left out, `Reconciled` caller trailers refused, a
   moving reconcile commits with an unchanged tree; `TransactionResult.issues`
   and `.reconciled`; `migrate_references`. Merge: `merge_pins`, trailers on
   the merge commit, the pass with merged pins.
5. **Errors**: `reconcile_invalid` (TransactionError, 422);
   `source_history_incomplete`, `source_objects_missing` (RefError, 409);
   `ReferenceIssue.target_source`.
6. **Bindings**: napi and Python functions for each core entry point, each
   read taking the history commit; the JS library methods (reads pass their
   commit as history) and both CLIs' commands; the HTTP API's issue type.
7. **Tests** at each layer, with real shallow clones, plus the 100,000
   reference benchmark with the nearest reconcile 3,000 commits back.

## Validation

- [x] Config: both declaration forms parse; malformed `targets`, mixed forms,
      bad source names are `config_invalid` naming the field.
- [x] Existing one-sheet references behave exactly as before (the existing
      reference tests pass unchanged).
- [x] The three canonical forms: each stores only what its declaration leaves
      open; fixed parts given on input are normalized away; a mismatching
      fixed part is unresolved; singles and lists of each round-trip byte for
      byte; reads return the full target.
- [x] Widening and narrowing: a config change that leaves records in the old
      form is refused naming them; `migrateReferences` / `migrate-references`
      rewrites them in the same commit (core, Node library, both CLIs, Python).
- [x] Source file: `ref` + `description`; a bare branch name and the old
      `commit` key are `config_invalid`.
- [x] Reconcile by name resolves the declared ref (also via
      `refs/remotes/origin/…`); an explicit commit must be reachable from it;
      an undeclared source is declared by `name=<ref>`; already-there commits
      nothing; tag and commit declarations are frozen imports.
- [x] Nearest reconcile: first trailer on the first-parent chain; history
      replay checks each commit against its own reconcile.
- [x] Multi-source reconcile; a reconcile that loses a referenced record is
      refused unless `allowUnresolved`, and fixable in the same commit.
- [x] Merge: the later of two reconciles wins and references are rechecked;
      divergent mirrors are refused with `not_an_ancestor`.
- [x] Hand-written `Reconciled` trailers are refused at commit and reported
      by `checkSources` (`not-a-parent`), with `undeclared`, `invalid`,
      `unrecorded`.
- [x] Changing the declared ref is an ordinary edit; the next reconcile
      surfaces stranded references.
- [x] Shallow clones (depth 1, and a depth that cuts before the reconcile):
      reads, writes with no source reference, same-tree references, deleting
      a same-tree target, and rewriting records with unchanged source
      references (also renamed) succeed; adding a source reference, a
      whole-sheet check, follow, usage, readReference, sources and reconcile
      fail with `source_history_incomplete` or `source_objects_missing`
      naming the fix (core, Node library, `git sheet`, axi).
- [x] `follow` / `readReference` / `referenceUsage` from the library, both
      CLIs and Python.
- [x] 100,000-reference benchmark re-run with the reconcile 3,000 commits back.
- [x] Full checks as CI runs them.

## Risks / unknowns

- Merge bases between two branches that both reconciled one source can be
  source commits (specs/behaviors/sources.md "Where it does not hold").

## Notes

- Revised on the PR after the owner's review: the source file declares a
  channel and stores no commit; the reconciled commit comes from the graph;
  the pin rule and `pin-mismatch` are gone; values carry only what the
  declaration leaves open; shallow clones resolve sources lazily.
- Ref naming: a declared ref is a full ref name or a full commit id. A bare
  branch name is refused because it would resolve differently per clone;
  `refs/heads/<b>` falls back to `refs/remotes/origin/<b>` (or the one remote
  that has it) so a clone without the local branch works.
- Override: an explicit commit off the declared channel is refused (unless
  the declared ref is that commit).
- First reconcile: `reconcile <name>=<ref>` on an undeclared source writes the
  file with that ref in the same commit; declaring by hand first also works.
- Unchanged source references are skipped by comparing each written record
  with its previous version, the old path's included when it moved in the
  same commit, so renames in a shallow clone work.
- A config change is read against the previous declaration only for records
  the commit did not write: a record written in that commit is read with the
  new declaration (it was normalized on write). This avoids reading a correctly
  migrated `{ sheet, key }` as the old declaration's local target.
- Performance (packed repo, `bench_validation_of_100k_source_references`,
  reconcile 3,000 commits back): walk 23 ms; whole-sheet check 2.4 s; usage
  2.1 s; commit pass for one written record 0.45 s with a new source
  reference, 0.26 s with an unchanged one.
- HTTP: writes validate source references through the core pass and carry
  `targetSource`; reconcile and source reads are out of scope there.
- `mkdocs build` was not run locally (mkdocs not installed).

## Follow-ups

- Merge bases between two working branches that both reconciled one source
  can be source commits (specs/behaviors/sources.md "Where it does not hold").
- Decision 0001 is proposed; the owner reviews it.
