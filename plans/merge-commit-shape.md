---
status: in-progress
depends: []
specs:
  - specs/behaviors/merge.md
  - specs/behaviors/transactions.md
  - specs/api/repository.md
  - specs/api/cli.md
  - specs/api/python-binding.md
issues: [356]
---

# Plan: merge commits with trailers and without fast-forward

## Scope

Two options on `repo.merge` that accepting a proposed branch needs: the HTTP
API's accept is a real merge commit with parents `[target tip, submission
head]`, carrying the accepting actor as author and `Action`, `Actor-Slug` and
`Submission-Id` trailers, also when the target has not moved since the
submission branched.

This was a proposal on the API's draft planning PR (#397), blocked on open
question 10 of its plan: whether `repo.merge` takes trailers and can refuse to
fast-forward. The author answered yes on 2026-12-20 ("yes to all five"), which
is the decision it awaited.

- **`fastForward: false`** — when `ours` is reachable from `theirs`, write a
  merge commit with parents `[ours, theirs]` and `theirs`' tree instead of
  moving `ours` to `theirs` (`git merge --no-ff`). Default `true`.
- **`trailers`** — the transaction's option (both shapes, same validation,
  same order rules), appended to the merge commit's message.
- **The author rule of transactions** — on the Node surface `repo.merge`
  resolves a missing `author` the way `repo.transact` does (git config, else
  `Anonymous`, with the one-time warning); `committer` defaults to `author`.
- The CLI gains `--no-ff` and uses `--trailer` on `git sheet merge`; Python's
  `merge_sheets` gains `trailers` and `fast_forward`.

Out: a merge-commit `alsoParents` / `replace` / `allowEmpty` (a merge's
parents are git's); trailers on `repo.sync`; an axi `merge` command (axi has
none today).

## Implements

- `specs/behaviors/merge.md` § Classification, § Merge commits, § The merge
  (step 5).
- `specs/behaviors/transactions.md` § Repeated keys and order (merge takes the
  same option).
- `specs/api/repository.md` § `repo.merge(opts)`.
- `specs/api/cli.md` § `git sheet merge`.
- `specs/api/python-binding.md` (`merge_sheets`).

## Approach

Where it lives today: `merge_sheets` in **`rust/gitsheets-core/src/merge.rs`**
does everything (classification, tree merge, record pass, rollup pass, commit,
compare-and-swap ref move). It already takes `message`, `author`, `committer`
and the host's time; it resolves a missing author in the core
(`transaction::resolve_author`, gix-read git config, else `Anonymous`). The
napi binding (`merge_sheets`, `JsMergeOptions`) and the Python binding
(`merge_sheets`) marshal options; `Repository.merge` in
`packages/gitsheets/src/repository.ts` adds the default `ours`, the write lock,
live-sheet rebinding and submodule pointer staging. Trailers and the
fast-forward rule belong in the core, so both bindings get them at once.

**Option names (decision).** `fastForward?: boolean` (default `true`) in Node,
`fast_forward=True` in Python, `--no-ff` in the CLI (git's spelling). The
alternatives were `noFastForward: true` (a negative boolean) and "a `message`
or `trailers` implies no fast-forward" (an option that changes the commit
graph as a side effect of metadata). Rejected: implied behaviour surprises a
caller that passes a message out of habit, and today a message on a
fast-forward is silently unused. To change it, edit `MergeOptions` in the
core and the three bindings.

**Trailers on a merge that writes no commit (decision).** `up-to-date`,
`fast-forward`, `conflict` and `dry-run` write no commit; `message`,
`trailers`, `author`, `committer` are then unused and not an error, exactly as
`message` is today. A caller that needs the record passes `fastForward:
false`. The alternative, refusing trailers when no commit results, would make
an `up-to-date` accept an error. Validation still runs up front, whatever the
outcome.

**The commit (decision).** Parents `[ours, theirs]`. Message: without
trailers, `opts.message` (or the default `Merge <theirs> into <ours>\n`) as
given, so every existing merge's bytes are unchanged; with trailers,
`format_commit_message(message, trailers)` (message trimmed, blank line,
trailer lines), exactly a transaction's format. A refused fast-forward's
commit has `theirs`' tree with no record or rollup pass (a fast-forward runs
neither), `merged_records` empty, `base` = `ours`.

**Steps.**

1. Core `merge.rs`: `MergeOptions` gains `trailers: Vec<(String, String)>` and
   `fast_forward: bool`; validate trailers first (`validate_trailers` becomes
   `pub(crate)`); the `ours`-reachable-from-`theirs` branch writes a merge
   commit when `!fast_forward && commit`; a shared `write_merge_commit` builds
   the message, signatures, commit and CAS ref move for both merge paths.
2. napi `JsMergeOptions` gains `trailers?: JsTrailer[]`, `fastForward?:
   boolean`; regenerate `index.d.ts` / `index.js` with the addon build.
3. Python `merge_sheets(…, trailers=None, fast_forward=True)`.
4. TS `MergeOptions` gains `trailers` and `fastForward`; `Repository.merge`
   normalizes trailers (shared `normalizeTrailers`) before taking the lock,
   resolves the author with `resolveAuthor`, committer defaults to author.
5. CLI `git sheet merge`: `--no-ff` (yargs boolean `ff`, default true),
   `--trailer` and `--author-*` passed through; `--also-parent`, `--replace`,
   `--allow-empty` refused with exit 2.
6. Tests: core unit tests (no-ff commit shape and CAS move, no-ff dry run,
   no-ff on up-to-date, trailers formatted and parsed back, trailers absent →
   bytes identical to before, malformed trailer refuses before work); napi
   boundary; Python (and Node/Python byte-identical merge commit);
   `repo-merge.test.ts` (fastForward false, trailers, author rule, regression
   of default fast-forward); CLI (`--no-ff`, `--trailer`, refused flags).
7. Docs (`docs/api.md`, `docs/cli.md`) and the skill references.

## Validation

- [ ] With `fastForward: false`, merging a descendant writes a two-parent
      merge commit `[ours, theirs]` whose tree is `theirs`' tree, moves `ours`
      to it by compare-and-swap, and returns `outcome: 'merged'`.
- [ ] With `fastForward: false` and `commit: false`, the outcome is `dry-run`
      with `theirs`' tree and nothing moves; on an up-to-date merge it is
      `up-to-date`.
- [ ] `trailers` on a merge are validated as on a transaction
      (`trailer_invalid`, nothing written), written in order with repeats, and
      read back by `readCommit`.
- [ ] Without `trailers`, a merge commit's message bytes are exactly what they
      were (default message and a caller's message without a trailing
      newline).
- [ ] With no `author`, Node's merge commit author is git config's
      `user.name` / `user.email`, as `repo.transact`'s; `committer` defaults to
      `author`.
- [ ] Default options leave every existing merge test unchanged (fast-forward
      still fast-forwards).
- [ ] `git sheet merge <b> --no-ff --trailer 'Action: x'` writes the merge
      commit with the trailer; `--also-parent` / `--replace` / `--allow-empty`
      exit 2.
- [ ] Node and Python write byte-identical merge commits for the same inputs.

## Risks / unknowns

- A core change: a `core-napi-v*` release precedes the JS release that uses
  it, and `py-v*` follows from a commit where `rust-core.yml` is green.
- Python's `merge_sheets` resolves a missing author in the core (gix's view of
  git config) while Node uses `git config`; both read the same keys, so they
  agree unless a caller relies on git's environment overrides
  (`GIT_AUTHOR_NAME`), which only Node's subprocess sees. This is the existing
  difference between Node's and Python's `transact`, not a new one.

## Notes

## Follow-ups
