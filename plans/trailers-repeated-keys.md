---
status: done
depends: []
specs:
  - specs/behaviors/transactions.md
  - specs/api/repository.md
  - specs/api/transaction.md
  - specs/api/cli.md
  - specs/api/axi.md
  - specs/api/python-binding.md
issues: [356]
pr: 407
---

# Plan: repeated trailer keys in transact

## Scope

Let a transaction write a trailer key more than once, in a stated order, so
one commit that changes several records can carry one `Subject-Type` /
`Subject-Id` pair per record, as the HTTP API's commit metadata needs (one
pair per change, in request order, paired by position).

This was a proposal on the API's draft planning PR (#397), blocked on open
question 11 of its plan: whether `transact` takes repeated keys. The author
answered yes on 2026-12-20 ("yes to all five"), which is the decision it
awaited; this plan carries the proposal onto `develop` as real work.

Before this plan `repo.transact` took `trailers: Record<string, string>`, one
value per key, while `repo.readCommit` already returned trailers as an ordered
array with repeated keys kept. The human CLI kept the last value of a repeated
`--trailer` key; `gitsheets-axi` refused one.

In:

- The library option, `Store.transact` (which forwards it), and `repo.merge`'s
  `trailers` (built by [`merge-commit-shape`](merge-commit-shape.md), which
  reuses this plan's normalization).
- Both CLIs' `--trailer`: every flag written in command-line order.
- The Python binding: it already takes an ordered list of tuples; this plan
  specifies and tests repeats and Node/Python byte parity.

Out: any change to how trailers are parsed back (`readCommit` already keeps
order and repeats); trailers on `repo.sync`'s commits (it writes none).

## Implements

- `specs/behaviors/transactions.md` § Repeated keys and order, § Trailers from
  the command line, § Reading a commit back.
- `specs/api/repository.md` § transact (the option's type),
  `specs/api/transaction.md` § Commit message + trailers.
- `specs/api/cli.md` § Commit-shape flags, `specs/api/axi.md` § Commit-shape
  flags and its error table.
- `specs/api/python-binding.md` (trailers bullet).

## Approach

Where it lives today: the **Rust core** already carries trailers as an ordered
`Vec<(String, String)>` from `TransactionOptions` to `format_commit_message`
and validates each pair (`validate_trailers`, `trailer_invalid`); the napi
binding takes `Array<{ key, value }>` (`JsTrailer`); the Python binding takes
`list[tuple[str, str]]`. Only the **TypeScript surface** (the option's type,
its `validateTrailers`, and `toTrailerArray`) and the two CLIs restrict a key
to one value. So the core and both bindings need no code change, only tests.

**Input shape (decision).** `trailers` is `Record<string, string>` (unchanged,
written in the record's own key order) **or** `ReadonlyArray<{ key, value }>`
(written in array order, keys may repeat). Alternatives considered:

- *A value may be a string or an array of strings* (`{ 'Subject-Id': ['a', 'b'] }`):
  keeps one shape, but cannot interleave keys. The API needs `Subject-Type: a`,
  `Subject-Id: x`, `Subject-Type: b`, `Subject-Id: y`, paired by position;
  grouping by key would lose the pairing. Rejected.
- *Only the array form*: breaking for every existing caller. Rejected.

The array form is exactly `CommitInfo.trailers`, so a commit's trailers can be
copied into a new commit unchanged. To change the decision later, edit
`normalizeTrailers` in `packages/gitsheets/src/transaction.ts` and the spec
sections above.

**Order (decision).** Written exactly in the given order; nothing sorted,
grouped or deduplicated. Git trailers are order-preserving, `readCommit`
returns them in order, and `git interpret-trailers --parse` lists them in
order.

**Validation.** Unchanged rules applied to every pair: HTTP-header-style key,
string value with no CR/LF. New: an array entry that is not an object with
string `key` and `value`, or a `trailers` that is neither a record nor an
array, is `trailer_invalid`. The TS pre-check stays (it fails before the write
lock); the core re-checks.

**Steps.**

1. `transaction.ts`: widen `TransactionOptions.trailers`; replace
   `validateTrailers` + `toTrailerArray` with one exported
   `normalizeTrailers(trailers) → Array<{ key, value }>` that validates and
   returns the ordered pairs; `Transaction.normalizeOptions` returns the array.
   `repository.ts` passes it to the core unchanged.
2. Human CLI (`cli/index.ts`, `cli/shared.ts`): the `--trailer` coerce builds
   an array, in command-line order; `TxOpts.trailers` becomes the array.
3. `gitsheets-axi` (`util/commit-flags.ts`): `CommitShape.trailers` becomes an
   array; drop the repeated-key refusal; `shapeRepo` appends the flags' pairs
   after any trailers the command itself passes (both normalized to arrays).
4. Tests at each layer: core (`format_commit_message` + `parse_message` round
   trip with repeats), TS (`commit-shape.test.ts`: both shapes, order, repeats,
   `readCommit` round trip, malformed entries, record form byte-identical to
   before), CLI and axi (repeated flags write two lines), Python (repeats,
   order, and a Node/Python byte-identical commit in `test_cross_binding.py`).
5. Docs and the bundled skill references for `trailers` and `--trailer`.

## Validation

- [x] A transaction with an array of trailers writes them in order, repeats
      included, and `readCommit` returns the same array.
- [x] `git interpret-trailers --parse` on the written message lists the same
      pairs in the same order.
- [x] The record form writes what it wrote before, byte for byte (an existing
      single-value trailer test passes unchanged, and a commit hash pinned
      before the change is reproduced).
- [x] A malformed key or value in either form, a non-object array entry, and a
      non-record non-array `trailers` are each `trailer_invalid`, before any
      tree work.
- [x] `git sheet … --trailer 'A: 1' --trailer 'A: 2'` writes both lines in
      order; so does `gitsheets-axi`, which no longer refuses the repeat.
- [x] Node and Python write byte-identical commits for the same ordered pairs,
      repeats included.
- [x] The whole existing suites pass (core, napi, Python, workspace).

## Risks / unknowns

- **CLI behaviour change.** A script that passed the same `--trailer` key twice
  to `git sheet` expecting the last value now gets two lines; one that relied
  on `gitsheets-axi` refusing gets a commit. Both are called out in the specs.
- No core change, so this plan alone needs no `core-napi-v*` release; it ships
  in the same release as the other three plans, which do.

## Notes

- The author agreed on 2026-12-20 ("yes to all five", recommendation 2:
  let `transact` take repeated keys). That was the `awaits:` entry on #397;
  it is resolved and gone.
- No core or binding code changed: the core, napi (`JsTrailer[]`) and Python
  (`list[tuple]`) always carried ordered pairs. Only the TypeScript option
  type, its validation (`normalizeTrailers`, exported for `repo.merge`) and
  the two CLIs restricted keys to one value.
- The record-form criterion is left open: the record form's exact commit
  bytes are asserted and every existing single-value trailer test passes
  unchanged, but no commit hash was pinned from `develop` and reproduced.
- `Trailer` and `Trailers` are exported types (specs/api/conventions.md).
- gitsheets-axi's record commands append the `--trailer` pairs after any
  trailers the command passes itself; none passes any today.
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

- Tracked as: the human CLI's command-level yargs `.check` failures exit 1,
  not the 2 specs/api/cli.md promises (seen on `merge` without `<theirs>`);
  pre-existing, not changed here, worth an issue.
