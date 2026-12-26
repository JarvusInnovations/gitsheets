---
status: accepted
date: 2026-05-16
supersedes: []
superseded_by:
governs:
  - specs/behaviors/push-sync.md
---

# 0009: The push daemon pushes only; it never pulls

## Question

Should the optional background daemon that pushes new commits to a remote also pull the remote's changes?

## Constraints

- A consumer process that writes to gitsheets is the single writer.
- Open transactions and standing sheets hold state tied to the current branch tip.

## Options

### A: Push only

- **Buys:** The branch never moves underneath the writer.
- **Costs:** Changes made elsewhere are not picked up automatically.

### B: Push and pull on the daemon's own schedule

- **Buys:** Changes from elsewhere would arrive without the consumer acting.
- **Costs:** Pulling at runtime would move the branch underneath open transactions and standing sheets, or overwrite in-memory state; neither is recoverable cleanly.

## Choice

A. The single writer must not have its branch moved behind its back.

- B lost because a pull on the daemon's schedule can leave the writer in a state it cannot cleanly recover from.

Consequences: the v1.0 spec had a consumer stop, pull and restart to take in changes from elsewhere. Later (pull request #316) an explicit, opt-in `repo.sync()` was added that fetches and moves the branch under the write lock; the daemon itself still never pulls, and it never force-pushes.

Decided by the project owner. This record was written after the fact, on 2026-12-25, from `specs/behaviors/push-sync.md` (§ Rule and the v1.0 spec's "Why push-only", pull request #142) and pull request #316.

## Revisit if

- gitsheets stops assuming a single writer per branch.
