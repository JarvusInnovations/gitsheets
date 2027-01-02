---
status: done
depends: []
specs:
  - specs/behaviors/transactions.md
  - specs/api/transaction.md
  - specs/api/errors.md
  - specs/api/repository.md
  - specs/api/python-binding.md
issues: [413]
pr: 432
---

# Plan: a transaction never takes commits off a branch

## Scope

`transact({ parent, branch })` could move an existing `branch` to a commit that
does not descend from its tip, silently dropping commits. Refuse it in the core,
so every binding does. Out of scope: an override (none is wanted; `replace` and
git cover the deliberate cases).

## Implements

- `specs/behaviors/transactions.md`: "Moving another branch", "Optimistic
  concurrency", and the local principle on ref moves.
- `specs/api/transaction.md`, `errors.md`, `repository.md`,
  `python-binding.md`: the same rule on each surface.

## Approach

1. At open, once every parent is resolved (additional and reconcile parents
   included): if `branch` is an existing ref other than the parent ref, one of the
   new commit's parents must contain its tip, else `parent_moved`.
2. At commit, re-check that branch against its tip at open, and report a move as
   `parent_moved` (it was `commit_failed`): it is the same condition, seen later.
3. Create an absent branch with "must not exist". holo-tree's `update_ref` with no
   expected value overwrites, so a branch created during the transaction was lost.

## Validation

- [x] Core tests: stale parent, diverged and unrelated branches, a branch behind
      the parent, a tip kept through an additional parent, and a branch moved or
      created while the transaction is open (orphan included).
- [x] Node and Python tests for the same rule through each binding.
- [x] Full local suites and CI green.

## Risks / unknowns

- A caller that relied on `transact` to reset a branch now gets an error. That was
  never specified, and git does it explicitly.

## Notes

- Three ways to lose a commit, not one: a stale or diverged parent, a branch created
  while the transaction was open, and (with the default parent) a plain
  `transact({ branch })` onto an existing branch.
- `parent_moved` was kept rather than adding a code: the caller's recovery is the
  same, and a race seen at open or at commit is one condition.
- A branch behind the parent is allowed because nothing is lost. A caller that needs
  its parent to be exactly the tip compares the two, as `gitsheets-api` does.

## Follow-ups

None.
