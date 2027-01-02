---
status: accepted
date: 2026-12-31
supersedes: []
superseded_by:
governs:
  - specs/behaviors/path-templates.md
  - specs/behaviors/references.md
  - specs/api/sheet.md
---

# 0002: Indexes and uniqueness belong to the application, and the key stays the path

## Question

A sheet's path template is its one built-in index: given a record's key,
gitsheets goes straight to the file. Applications also need to find records by
other fields, and some of those fields are meant to be unique. Where is an
index declared, in the sheet's definition or in the application that reads the
sheet? Does a sheet say which of its fields are unique? And may a record's
key differ from its path, so that a sheet can be partitioned without the
partition showing up in every reference to it?

The question came up while working out how to partition a branch mirrored from
an outside system. Such a sheet is filed by partition and then by the outside
system's id, as in `<account>/<year>/<month>/<id>`, and the id alone is what
people think of as the key.

## Constraints

- A path is unique, and a key must lead to its record with no scan. This is a
  core property of gitsheets, and the owner will not trade it.
- A reference stores the target's key, and the key is the path. So a partition
  field that changes moves the record, and references to it must be rewritten.
- A write through the command line or the library, with no long-lived process,
  must not pay for a walk of the whole sheet.
- Two applications reading one repository want different lookups. Neither
  should add cost to the other's writes, or files to the repository.
- The library already has indexes that an application defines in code, held in
  memory, built on first use and rebuilt when the tree's hash changes
  (`sheet.defineIndex`). A unique one refuses a conflicting write once built.
- A declaration that says more than gitsheets will stand behind misleads the
  people who build on it.

## Options

### A: Indexes and uniqueness in the application

The sheet's definition holds what is true of the data for every reader and can
be checked on every write: a field's schema, and what a field refers to. It
does not list indexes, and it does not say that a field is unique. An
application defines the indexes it needs, in code, and they stay in memory and
out of the repository. Where an application needs a field to be unique, it
defines a unique index on it, and that index refuses a conflicting write.

The key stays the path. A sheet is partitioned by fields that rarely change.
When one does change, the record moves and references to it are rewritten.

- **Buys:** the key still leads straight to the record; the repository holds
  no derived index files; applications are free to differ; the sheet's
  definition never claims more than every write upholds.
- **Costs:** uniqueness holds only for writes that go through an application
  with the index built, so a plain write can commit a duplicate; a reference
  to a partitioned sheet carries the partition; repartitioning a referenced
  sheet means one commit that moves the files and rewrites the references.

### B: A key declared apart from the path

A sheet declares `key` as well as `path`, so the partition is layout only and
a reference holds the short key.

- **Buys:** short references; a sheet can be repartitioned without touching a
  reference.
- **Costs:** finding a record from its key needs a scan or a stored index, and
  nothing in the tree makes the key unique. It breaks the property the first
  constraint names.

### C: Indexes declared in the sheet's definition

The sheet lists its indexes, and gitsheets keeps them current, in the tree or
beside it.

- **Buys:** every reader gets the same lookups; uniqueness can be enforced on
  every write.
- **Costs:** every writer pays for every index; index files in the tree add
  noise to diffs and conflicts between branches; one application's way of
  reading becomes part of the data's definition.

### D: `unique` as a hint with no check

The sheet may mark a field unique, and nothing verifies it.

- **Buys:** no cost at all.
- **Costs:** it reads as a guarantee and is not one.

### E: `unique` declared, and verified only on demand

The sheet may mark a field unique. A check command walks the sheet and reports
duplicates when asked. A plain write does no check.

- **Buys:** no cost on a write; a sync tool can run the check after a pull.
- **Costs:** a second meaning of "declared" beside the schema and references,
  which every write upholds. A reader of the definition cannot tell which kind
  a statement is. The check is something an application can already run with
  its own index.

### F: Uniqueness enforced on every write

Every write to a sheet with a unique field checks the whole sheet, by a scan or
by an index kept in the same commit.

- **Buys:** a duplicate can never be committed.
- **Costs:** a scan on each plain write, or stored index files with the costs
  of option C.

## Choice

A. The owner chose it in the discussion that raised the question.

- B lost because a key must lead to its record with no scan, and repartitioning
  a referenced sheet is too rare to break that for.
- C lost because an index serves one way of reading, and belongs with the
  reader.
- D lost because an unchecked `unique` misleads.
- E lost because a statement in a sheet's definition should be one that every
  write upholds, and the check is not worth its own place beside an
  application's index.
- F lost because the check costs more on every write than it is worth.

What follows from it:

- The sheet configuration has no `unique` setting and no list of indexes.
- Path templates say what a change to a partition field does: the record
  moves, its key changes, and references to it must be rewritten. They advise
  a field that rarely changes.
- A tool that mirrors an outside system, and needs each outside id to appear
  once, checks that itself after a pull.

## Revisit if

- Duplicates keep reaching repositories through plain writes, often enough
  that a declaration every write upholds would be worth its cost.
- Many applications on one repository turn out to define the same index, so
  that sharing its definition would save more than it costs.
- Repartitioning a referenced sheet becomes routine instead of rare.
