# Behavior: Sources

## Rule

A working branch can refer to records that live on an unrelated branch: data
mirrored from an outside system by a sync tool. Such a branch is a **source**.
The working tree declares each source **by name** in a small committed file,
and pins it to one commit of the source: the commit the working data was last
reconciled to. A reference into a source ([references.md](references.md#source-qualified-references))
is resolved through that pin, from the working commit alone. Branch names are
never part of how a reference is resolved: a branch is a movable pointer, not
part of any commit's lineage, so resolving through one would let a reference
change meaning with no commit on the working branch.

A **reconcile commit** on the working branch moves a pin. It does three things
together, and gitsheets writes all three or none:

1. it takes the source commit as an **additional parent**, while its tree stays
   the working branch's own (nothing from the source's tree is merged in);
2. it carries a trailer `Reconciled: <source>=<commit id>`, one per source the
   commit reconciles;
3. it writes that commit id as the pin in the source's file.

Each does a job the others cannot. The **parent** keeps the source's objects
reachable from the working branch, so anyone who has the working branch has
the exact source state it refers to, and it gives git a merge base, so a sync
tool finds what changed upstream since the last reconcile with
`git diff <merge-base> <source tip>`. The **trailer** says which parent is which
source when one commit reconciles several. The **file** makes resolution
immediate, one blob read, without walking history.

Why this design and not the alternatives (branch names, a trailer or a file
alone, merging the source's files in): [decision 0001](../decisions/0001-references-and-named-sources.md).

## Applies To

- `.gitsheets/sources/<name>.toml` — the source file (below)
- [behaviors/references.md](references.md) — source-qualified references and their resolution
- [behaviors/transactions.md](transactions.md) — the `reconcile` option, the pin rule at commit
- [behaviors/merge.md](merge.md) — pins on merge
- [api/repository.md](../api/repository.md) — `repo.reconcile`, `repo.sources`, `repo.checkSources`
- [api/transaction.md](../api/transaction.md) — `reconcile`, `allowUnresolved`, `TransactionResult.issues`
- [api/cli.md](../api/cli.md), [api/axi.md](../api/axi.md) — `reconcile`, `sources`
- [api/python-binding.md](../api/python-binding.md) — `reconcile=`, `sources`, `check_sources`

## The source file

```toml
# .gitsheets/sources/crm.toml
[source]
commit = "4f1c2e0b9a7d6c5b4a3928170f6e5d4c3b2a1908"
description = "Contacts and accounts mirrored nightly from the CRM"
```

| Key | Required | Meaning |
| --- | --- | --- |
| `[source].commit` | yes | The pin: the full id of the source commit the working data was last reconciled to. |
| `[source].description` | no | A note for people. gitsheets never reads it. |

- **The name is the filename**, as a sheet's name is its config's: the file
  above declares the source `crm`. A name is one or more of `A–Z a–z 0–9 _ . -`,
  starting with a letter or digit. It has no `:` (which separates a source from
  a sheet in a [target list](references.md#declaration)) and no `=` (which ends
  it in the trailer).
- **Where.** `sources/` under the same `.gitsheets/` directory as the sheet
  configs. Sheet discovery reads only `.gitsheets/*.toml` directly, so a source
  file is never mistaken for a sheet.
- **Shape.** The file is a `[source]` table holding `commit` (a full commit id:
  40 hex digits, or 64 in a SHA-256 repository) and optionally `description` (a
  string), and nothing else. Anything else is `ConfigError` (`config_invalid`)
  wherever the file is read.
- **Written by gitsheets.** A reconcile writes the file in canonical TOML
  ([normalization.md](normalization.md)), creating it for a source reconciled
  the first time and keeping its `description` otherwise. A person may edit the
  description by hand; a pin change that is not a reconcile is refused at
  commit ([below](#the-pin-rule-at-commit)).
- **The source's own tree.** The pinned commit's tree is read as a gitsheets
  tree in its own right: its sheets are the configs at the top-level
  `.gitsheets/*.toml` of *that* tree, with their own roots, path templates and
  formats. A source is any branch whose top level is a gitsheets tree; it need
  not know that anything refers to it.

## Reconciling

A reconcile is a transaction option, so a pin can move together with the
record changes that go with it (fixing referrers of a record upstream deleted,
adding working records for new upstream ones) in one commit:

```ts
await repo.transact(
  { message: 'Reconcile crm', reconcile: { crm: 'refs/remotes/origin/mirror/crm' } },
  async (tx) => {
    await tx.sheet('accounts').delete('acme-old');   // its upstream record is gone
  },
);
// or, pins only:
await repo.reconcile({ crm: '4f1c2e0…', billing: 'mirror/billing' });
```

```bash
git sheet reconcile crm=refs/remotes/origin/mirror/crm billing=mirror/billing
```

`reconcile` maps each source name to a **commit-ish** (a commit id, a branch,
a tag, a remote-tracking ref). The commit-ish is resolved to a commit id when
the transaction opens; only the id is stored, in all three places. The branch
name a caller used to find the commit is never recorded.

At open, for each entry, in the order given:

- the name must be a valid source name (`reconcile_invalid` otherwise), and
  appear once;
- the commit-ish must resolve to a commit in the repository (`RefError`
  `parent_not_found` otherwise, as for `alsoParents`);
- there must be a first parent: reconciling on an orphan or unborn branch is
  `reconcile_invalid` (make the first commit, then reconcile);
- the commit is added as an additional parent, after any `alsoParents`, unless
  it is already one of the commit's parents; a commit that is the first parent
  itself is `reconcile_invalid`;
- the trailer `Reconciled: <name>=<commit id>` is appended after the caller's
  trailers.

At commit, before the rollup and reference passes, the pin is written to
`.gitsheets/sources/<name>.toml`. A reconcile always counts as a mutation, so
`repo.reconcile` with no record changes commits. Reconciling a source to the
commit it is already pinned to changes no file, and like any transaction whose
tree equals its first parent's it commits nothing unless `allowEmpty` is set.

Because the source's tree is not merged in, every rule that concerns the first
parent (no-op detection, the rollup pass, `parent_moved`) behaves as for any
commit with [additional parents](transactions.md#additional-parents).

### When a reconcile would leave a reference dangling

The [reference pass](references.md#integrity-at-commit) runs on every
reconcile. Moving a pin is a change to every target in that source, so the
pass compares the source sheets as pinned before and after: a source record
that a working record still references and that no longer exists at the new
pin (upstream deleted or re-keyed it) refuses the commit with
`ValidationError` (`reference_unresolved`), naming each referring record, the
field, the source, the sheet and the key.

**The default is to refuse.** An upstream deletion is exactly what a sync tool
must not paper over; refusing makes it surface at the moment it happens, with
the records to fix listed, and the fix lands in the same transaction as the
pin move.

**The override is `allowUnresolved: true`** (`--allow-unresolved` on the
CLIs). With it, reference issues caused by this reconcile do not block: those
whose target is in a source the commit reconciles, held by a record the
transaction did not write. The commit lands, and the issues are returned in
`TransactionResult.issues` so the caller can report or queue them. Every other
reference issue (one in a record this transaction wrote, or about a local
sheet or another source) still refuses. The override exists because a mirror
must be able to advance: without it, one upstream deletion would block every
other upstream change from being reconciled until a person fixed the
referrers, and the working branch would fall behind its source on everything.
After an override the dangling references are what `checkRecords` reports,
and the next write to one of those referring records is refused until it is
fixed ([references.md § Principles](references.md#principles): refuse at the
write that breaks it).

## The pin rule at commit

Every transaction, reconciling or not, compares the source files in its tree
with its first parent's:

- A source file **added, or whose `commit` changed**, must be one this
  transaction reconciles, to exactly that commit. Anything else (a raw
  `tx.writeFile` of a pin, or a hand-edited file committed through gitsheets)
  is `TransactionError` (`reconcile_invalid`), and nothing commits. A pin
  therefore only ever names a parent of the commit that set it, so every pin
  in every gitsheets-written commit is reachable from that commit.
- A source file whose `description` alone changed commits as any file would.
- A source file **removed** commits; references into that source stop
  resolving, and the reference pass checks every record that may hold one.

The comparison is with the first parent, as for the other commit-time passes;
in [replace mode](transactions.md#replacing-the-tip) that is the replaced tip's
first parent, so replacing a reconcile commit means reconciling again in the
replacement. Plain git commits that bypass gitsheets are not checked at
commit; the check below reports them.

## Pins on merge

`repo.merge` ([merge.md](merge.md)) lands a tree whose source files come from
either side. A pin in the landed tree that differs from `ours`' must be
reachable from `theirs` (a fast-forward, or a merge commit whose second parent
is `theirs`, keeps it reachable); otherwise the merge is refused with
`reconcile_invalid` and nothing moves. Two sides that pinned one source to
different commits are a conflict in the source file, as for any file the
record-level merge does not own. The merge runs the reference pass on the
landed tree, which resolves each source through the landed pin.

## Checking a commit

`repo.checkSources({ ref? })` (`git sheet sources --check`, `gitsheets-axi
sources --check`, Python `check_sources`) checks one commit, the default
branch's tip when no `ref` is given, and reports, never throws for what it
finds:

| Problem `code` | Meaning |
| --- | --- |
| `invalid` | A source file does not parse as the shape above, or a `Reconciled` trailer value is not `<name>=<full commit id>`. |
| `not-a-parent` | A `Reconciled` trailer names a commit that is not one of this commit's parents (other than the first). |
| `pin-mismatch` | A `Reconciled` trailer's commit is not what the named source's file pins in this commit's tree (or the file is absent). |
| `unrecorded` | A source's pin differs from the first parent's, and no `Reconciled` trailer covers it, and no other parent's tree pins the same commit for that source (a merge carrying it over). |
| `unreachable` | A pinned commit is not in the repository, or is not an ancestor of this commit. |

The result is `{ commit, sources, problems }`: the commit checked (full id),
every source declared in its tree as `{ name, description, commit }`, and each
problem as `{ source, code, message }`. An empty `problems` is a commit whose
three records agree. Reachability is one merge-base computation per pin; the
other rules read the commit, its trailers and its parents' source files.

`repo.sources({ ref? })` (`git sheet sources`) lists the declared sources at a
commit or tree without checking them.

## Where it does not hold

- **`repo.sync`** replays local commits onto the remote branch along their
  first parents only ([push-sync.md](push-sync.md)); a reconcile commit is a
  multi-parent commit and, as for any [additional parent](transactions.md#additional-parents),
  is not for a branch that is synced by replay. Push a working branch that
  reconciles, or merge it. A replayed reconcile commit loses its source parent,
  and `checkSources` reports it (`not-a-parent`, `unreachable`).
- **Two branches that both reconciled one source** since they diverged share
  source commits as common ancestors, so git's merge base between them can be
  a source commit rather than a working one. Reconcile on one working branch
  and merge feature branches into it (a branch that did not reconcile merges
  normally: its only common ancestors are working commits).
- **Pushing** a working branch transfers every object reachable from it, the
  pinned source commits and their histories included. That is the point: a
  clone of the working branch can check every reference. It also means a
  source's history is published wherever the working branch is.
- **Garbage collection** never removes a pinned commit from a repository that
  has the working branch: it is reachable through the reconcile commit's
  parent.

## Principles

**Inherited:**

- [Records carry their own path](../principles.md#records-carry-their-own-path)
  — a source-qualified reference holds its whole address (source, sheet, key) in
  the record, and the pin that gives the source a meaning is in the same tree.

**Local:**

- **Resolve through the lineage, never through a pointer.** Everything a
  reference needs is reachable from the commit that holds it. That is why a
  reference resolves identically at every historical commit, against the source
  as pinned at that commit, and why a shallow understanding of "the latest
  mirror" never enters validation.
- **Write the three records together or not at all.** A reconcile is one
  commit made by one call. A pin that moves any other way is refused at commit,
  and reported by the check when it got in by plain git.
- **Machine state and human work stay in separate trees.** The source's files
  are never merged into the working tree; the working tree holds only the pin.
