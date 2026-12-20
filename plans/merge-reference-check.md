---
status: done
depends: []
specs:
  - specs/behaviors/references.md
  - specs/behaviors/merge.md
  - specs/api/repository.md
  - specs/api/errors.md
  - specs/api/cli.md
  - specs/api/python-binding.md
  - specs/deferred.md
issues: [356]
pr: 407
---

# Plan: the reference pass on repo.merge

## Scope

`repo.merge` runs the commit-time reference pass on the tree it would land,
before it commits or moves anything, and refuses a dangling combination with
the transaction's error. A dry run reports what the pass found instead.

This was a proposal on the API's draft planning PR (#397), blocked on open
question 3 of its plan: whether `repo.merge` runs the reference pass. The
author answered yes on 2026-12-20 ("yes to all five"), which is the decision
it awaited. It promotes the merge half of the deferred item "Reference checks
on merge and sync"; sync stays deferred.

Why in the core rather than in the API: the API's accept would otherwise run
`checkRecords` on a dry-run merge and then merge, two calls that cannot share
the write lock (`repo.merge` takes it itself and is `lock_held` inside
`withLock`), so an out-of-process writer could move the target between them.
A check inside the merge closes that window and gives every merge caller (the
CLI's `git sheet merge` included) the same rule.

Out: a check on `repo.sync`; schema validation of field-merged records (a
merge of two valid records can produce an invalid one; the API's accept still
checks it with `checkRecords`, and the merge spec now says so); attachment
policy on merge (`attachment-policy-core` checks writes only).

## Implements

- `specs/behaviors/references.md` § On merge, § Where the pass does not run,
  § Cost, § Out of scope.
- `specs/behaviors/merge.md` § The merge (step 4), principles.
- `specs/api/repository.md` § `repo.merge(opts)` (`MergeResult.issues`, the
  throw).
- `specs/api/errors.md` (`reference_unresolved` row).
- `specs/api/cli.md` § `git sheet merge` (exit 22, dry-run issues).
- `specs/api/python-binding.md` (`merge_sheets` result `issues`).
- `specs/deferred.md` (the entry narrows to sync).

## Approach

Where it lives today: the pass is `reference::run_pass(ctx, old, new,
open_root)` in **`rust/gitsheets-core/src/reference.rs`**, called only from
`Transaction::finalize`. It is tree-based (two tree ids), so the merge can call
it directly on its own trees. `merge_sheets` (core) owns the merge.

**Scope of the check (decision).** The pass's own incremental rule, with
`ours`' tree as `old` and the tree to land as `new`: referrers the merge
changes, targets it removes or re-identifies, and whole referring sheets whose
definitions it changes. Not the whole tree. Why: it is exactly the
transaction's rule ("refuse at the write that breaks it"), so a merge is held
to what writing the same change directly would be; a dangling reference
already on `ours` in an untouched record does not block an unrelated merge;
and the cost is proportional to what the merge brings in (one config scan plus
tree diffs from `ours`), not to the sheets' size. The alternative, a whole-tree
`checkRecords` of every referring sheet, would refuse merges for problems
`ours` already had and cost a full read per merge. To change it, change the
`old` tree passed in `merge.rs`.

**Which outcomes run it (decision).** Every outcome that would move a ref or
return a landable tree: `merged` (on the final tree, after the record and
rollup passes), `fast-forward` and the refused fast-forward (on `theirs`'
tree), and their dry runs. `up-to-date` and `conflict` run nothing. A
fast-forward is checked too because the guarantee is about the branch, not
about how it moved: `theirs` may carry commits made outside gitsheets.

**Refusal shape (decision).** A committing merge throws the existing
`ValidationError` (`reference_unresolved`) with the pass's `issues`, and
nothing is committed or moved, as a transaction's refusal. A dry run returns
them in a new `MergeResult.issues` (always present, `[]` when clean) and keeps
`outcome: 'dry-run'`, so a caller can show what an accept would be refused
for. The alternative, a new `conflict` kind, would mix reference issues into
`conflicts` whose entries are paths with blob ids. Rejected.

**Escape hatch (decision).** None, because the transaction's pass has none.

**Steps.**

1. Core `merge.rs`: a `reference_check(repo, ours_tree, tree, open_root,
   commit)` helper: runs `run_pass`; on `ReferenceUnresolved` returns the
   error when committing, or its issues for a dry run. Call it in the three
   landing paths before any ref moves or commit is written. `MergeResult`
   gains `issues: Vec<ValidationIssue>`.
2. napi `JsMergeResult.issues: JsValidationIssue[]`; Python result dict gains
   `issues` (the same dict shape as `ValidationError.issues`).
3. TS `MergeResult.issues`; `Repository.merge` maps them as
   `ValidationIssue`s (reusing the binding's issue mapper).
4. CLI `git sheet merge`: a thrown `reference_unresolved` exits 22 with each
   issue on stderr; `--dry-run` with issues prints the tree line, then the
   issues on stderr, then exits 22.
5. Tests: core (`merge.rs`): one side deletes a target, the other adds a
   referrer → `reference_unresolved`, refs unmoved; the same as a dry run →
   `issues`; a dangling reference already on `ours` in an untouched record
   does not refuse; a fast-forward to a dangling tip is refused; no
   references declared → unchanged. napi, Python and `repo-merge.test.ts` the
   same at their surfaces; CLI exit 22 for both modes.
6. Docs (`docs/references.md`, `docs/api.md`, `docs/cli.md`) and the skill
   references.

## Validation

- [x] A merge of a side that deletes a target with a side that adds a referrer
      is refused with `reference_unresolved` (issues name the referrer, field
      and value), and neither the branch nor any object reachable from a ref
      changes.
- [x] The same merge with `commit: false` returns `outcome: 'dry-run'` and the
      issues in `issues`; a clean dry run has `issues: []`.
- [x] A dangling reference already present on `ours`, in a record the merge
      does not change, does not refuse the merge.
- [x] A fast-forward (and a refused fast-forward) to a `theirs` whose tree
      dangles relative to `ours` is refused, and the branch does not move.
- [x] A repository with no reference declarations merges exactly as before
      (every existing merge test unchanged).
- [x] Node and Python raise the same code with the same issues; `git sheet
      merge` exits 22 for a refusal and for a dry run with issues.

## Risks / unknowns

- **Behaviour change.** A merge that used to land a dangling reference is now
  refused. That is the decision; the specs say so, and `checkRecords` was the
  only report before.
- **Cost on large fast-forwards.** One diff from `ours` to `theirs` per
  referring and target sheet, however many commits lie between: bounded by
  what changed, but a fast-forward over a bulk import diffs the import once.
- A core change: a `core-napi-v*` release precedes the JS release that uses it.

## Notes

- The author agreed on 2026-12-20 ("yes to all five", recommendation 3:
  `repo.merge` checks references before it merges). That was the `awaits:`
  entry on #397. The merge half of the deferred entry is promoted; the entry
  is now "Reference checks on sync".
- `reference::run_pass` is tree-based, so the merge calls it directly
  (`reference_check` in `merge.rs`) with `ours`' tree as the old side. No
  change to the pass itself.
- A raw dangling commit for tests has to be made with git plumbing: a
  transaction's own pass refuses it, which is the point.
- **Release order.** The Rust core changed on this branch (merge, config,
  errors, sheet), so: merge the PR → tag `core-napi-v0.15.0` on `develop` (do
  not bump the napi manifests first) → wait for the 7 packages on npm → PR the
  manifest sync (`rust/gitsheets-napi` version and `optionalDependencies`,
  `npm/*/package.json`, `packages/gitsheets`' `@gitsheets/core-napi` range to
  `^0.15.0`, lockfile) → merge → the `Release: v2.19.0` PR for `gitsheets` and
  `gitsheets-axi`. Python: bump `rust/gitsheets-py/Cargo.toml` to `0.12.0` on
  `develop`, then tag `py-v0.12.0` from a commit where `rust-core.yml` is
  green. Version numbers are the expected next ones, not yet decided.
- **Checks run** on the branch (Node 22.23.4, Rust 1.99.1, local release
  addon): `cargo build --workspace --all-targets`, `cargo test -p
  gitsheets-core` (441 passed), `cargo clippy --workspace --all-targets -D
  warnings` (clean), napi `npm test` (167 passed), Python wheel + `pytest
  tests/` in a scratch uv venv (154 passed, cross-binding parity included),
  workspace `npm run build`, `npm run type-check`, `npm test` (gitsheets 768,
  gitsheets-axi 202 passed), `specops next`, `git diff --check`. CI itself has
  not run: nothing is pushed.
- **Closeout pending.** `status` stays `in-progress` until a PR number exists;
  the closeout commit then sets `done` and `pr:`.

## Follow-ups

- Tracked as: schema validation of field-merged records on merge is still
  the caller's (`checkRecords` on the dry run's tree); the HTTP API's accept
  keeps that half of its check. A core option for it would be a new
  decision.
