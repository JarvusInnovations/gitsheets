---
status: accepted
date: 2026-12-26
supersedes: []
superseded_by:
governs:
  - specs/behaviors/references.md
  - specs/behaviors/sources.md
---

# 0001: How records refer to other records, including records on unrelated branches

## Question

How does a record name another record when the target may be in one of several
sheets, and when it may live on a branch that shares no history with the
working branch (data mirrored from an outside system by a sync tool)? And how
is such a reference checked, now and at any past commit?

## Constraints

- A reference must be checkable. The two patterns in use today are not: an
  unvalidated string like `invoice:2026-014`, and one field per possible parent
  with a rule that only one of them is set.
- The existing one-sheet reference (`reference = { sheet, field? }`) has data
  and users, and must keep working unchanged.
- A branch is a movable pointer. It is not part of a commit's lineage, so
  anything resolved through a branch name can change meaning without any
  commit on the working branch changing.
- Whoever has the working branch should have everything its references need,
  with no remote, no other branch and no network.
- Mirrored data is machine-driven; the working branch is human work. The two
  should not be mixed in one tree.
- A sync tool needs to find what changed upstream since it last reconciled.

## Options

### A: A reference type naming sheet and key, plus named sources pinned three ways

A reference field may allow several target sheets (any sheet, or a list). Its
value names the record as a tuple of sheet and key, with an optional source.
A source is declared by name in a committed file beside the sheet configs,
holding the commit of the source the working data was last reconciled to (the
pin). A reconcile commit on the working branch takes that source commit as an
additional parent (its tree stays the working tree), carries a
`Reconciled: <source>=<commit>` trailer, and writes the pin. A source-qualified
reference is resolved from the working commit alone: name, to pin, to that
commit's tree, to the sheet as that tree configures it, to the key.

- **Buys:** every reference checkable from one commit, the same at any past
  commit; the source's objects travel with the working branch; merge base finds
  what changed upstream since the last reconcile; resolution needs one file
  read, not a history walk; one-sheet references are the special case of one
  allowed sheet and no source.
- **Costs:** three things to keep in agreement (parent, trailer, file), so the
  library has to write them together and ship a check that they agree.

### B: Resolve a source by branch name, or by a stored remote-plus-branch mapping

- **Buys:** no pin to maintain; references always see the latest mirror.
- **Costs:** a branch is a movable pointer outside the lineage, so a reference
  can silently change meaning, or stop resolving, with no commit on the working
  branch. A past commit cannot be checked against what it saw. A clone without
  that branch or remote cannot check anything.

### C: A trailer alone

- **Buys:** the link is recorded in the commit that made it, with no extra file
  or parent.
- **Costs:** does not keep the source's objects reachable, so a clone of the
  working branch may not have them; reading the current pin means walking
  history to the last trailer.

### D: A pin file alone

- **Buys:** immediate resolution from the tree.
- **Costs:** does not keep the source's objects reachable; garbage collection
  or a partial clone can leave a pin naming a commit nobody has; no merge base
  for "what changed since the last reconcile".

### E: Merge the source's files into the working tree

- **Buys:** plain same-tree references; nothing new to resolve.
- **Costs:** mixes machine-driven state with human work in one tree: every sync
  rewrites files beside human edits, conflicts become routine, and the history
  of the human work drowns in mirror churn.

### F: One field per possible parent sheet

- **Buys:** each field is a plain one-sheet reference the store already checks.
- **Costs:** invalid states are representable (two set, none set), and a rule
  outside the store has to forbid them; a new parent sheet is a schema change.

### G: Unvalidated string references

- **Buys:** nothing to build.
- **Costs:** nothing checks them; a typo or an upstream deletion dangles
  silently.

## Choice

A. The owner decided it: a reference must be checkable from the working commit
alone and must mean the same thing at every commit, which rules out anything
resolved through a branch. Each of the three records does a job the others
cannot: the parent keeps the source's objects reachable and gives merge base;
the trailer says which parent is which source when one commit reconciles
several; the file makes resolution immediate without walking history.

- B lost because a branch is a movable pointer outside the lineage, so a
  reference could silently change meaning.
- C lost because a trailer neither keeps the objects reachable nor can be read
  without walking history.
- D lost because a file alone does not keep the source's objects reachable.
- E lost because it mixes machine-driven state with human work.
- F lost because it makes invalid states representable.
- G lost because nothing checks it.

## Revisit if

- git gains a way to keep objects reachable from a commit without a parent
  (then the parent could go, and the trailer with it).
- A consumer needs a reference into a source that is not in this repository's
  object database at all (another repository, fetched on demand).
