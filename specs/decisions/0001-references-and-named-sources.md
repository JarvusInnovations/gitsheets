---
status: proposed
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
working branch (data mirrored from an outside system by a sync tool)? How is
such a reference written, and how is it checked, now and at any past commit?

## Constraints

- A reference must be checkable. The two patterns in use today are not: an
  unvalidated string like `invoice:2026-014`, and one field per possible parent
  with a rule that only one of them is set.
- The existing one-sheet reference (`reference = { sheet, field? }`) has data
  and users, and must keep working unchanged.
- A branch is a movable pointer outside a commit's lineage, so anything
  resolved through a branch name at read time can change meaning with no commit
  on the working branch.
- Mirrored data is machine-driven; the working branch is human work. The two
  should not be mixed in one tree.
- A sync tool needs to find what changed upstream since it last reconciled.

## Options

### A: A declared channel, with the reconciled commit read from the graph

A reference field may allow several target sheets. A source is declared by
name in a committed file that holds the channel: a ref to follow (or a fixed
commit or tag). A reconcile commit takes the source commit it reconciles to as
an additional parent, with a `Reconciled: <source>=<commit>` trailer. The
commit a source stands at, for any working commit, is the one named by the
nearest reconcile in that commit's history. A reference value holds only the
parts its field's declaration leaves open.

- **Buys:** every reference means the same thing at every commit, because what
  it resolves through is in the commit graph; the source's objects stay
  reachable; merge base finds what changed upstream; each fact has one home.
- **Costs:** resolving a source reads history, so a tree alone, or a shallow
  clone cut before the nearest reconcile, cannot resolve one; a commit pass
  that needs a source walks back to its reconcile once.

### B: A commit id stored in the source file

The file holds the commit last reconciled to, rewritten by each reconcile.

- **Buys:** resolution from the tree alone, no history walk.
- **Costs:** a third copy of a fact the parent and trailer already record. Every
  reconcile bumps the file, which is noise in diffs and a conflict between
  branches that reconciled separately, and a rule is needed just to keep the
  copies in step.

### C: Resolve a source by branch name at read time

- **Buys:** nothing to reconcile; references always see the latest mirror.
- **Costs:** a reference can silently change meaning, or stop resolving, with no
  commit on the working branch, and a past commit cannot be checked against
  what it saw.

### D: A compact string form for a reference, such as `source:sheet:key`

- **Buys:** short values, one string per reference.
- **Costs:** keys are paths and may contain both `:` and `/`, so no separator
  splits every value unambiguously.

### E: A configurable default source or sheet for an omitted part

- **Buys:** shorter values in fields that allow several targets.
- **Costs:** an omitted part would have more than one possible meaning, and
  editing the default would silently repoint existing records.

### F: Merge the source's files into the working tree

- **Buys:** plain same-tree references.
- **Costs:** mixes machine-driven state with human work: every sync rewrites
  files beside human edits, and conflicts become routine.

### G: One field per possible parent sheet, or unvalidated strings

- **Buys:** nothing new to build.
- **Costs:** invalid states are representable (two parents set, none set), or
  nothing is checked at all.

## Choice

A, with the encoding rule that a value carries exactly the parts its field's
declaration leaves open: one canonical form, and no default among
alternatives. The owner chose it. It keeps each fact in one place, the commit
graph, and keeps every reference meaning the same thing at every commit.

- B lost because it stores a third copy of what the parent and trailer say.
- C lost because a branch moves outside the lineage.
- D lost because keys can contain any separator.
- E lost because an omitted part must have exactly one possible meaning, and a
  config edit must not repoint records.
- F lost because it mixes machine-driven state with human work.
- G lost because it leaves references unchecked.

## Revisit if

- Checking source references in shallow or partial clones becomes a common
  need that the walk to the nearest reconcile cannot serve.
- A consumer needs a reference into a source that is not in this repository's
  object database at all (another repository, fetched on demand).
