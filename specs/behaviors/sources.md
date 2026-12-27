# Behavior: Sources

## Rule

A working branch can refer to records that live on an unrelated branch: data
mirrored from an outside system by a sync tool. Such a branch is a **source**.
The working tree declares each source **by name** in a small committed file
that names its **channel**: the ref to follow, or a fixed commit or tag. A
reference into a source ([references.md](references.md#source-qualified-references))
is resolved through the commit the source **stands at**, and that commit is
read from the commit graph, never from a branch at read time and never from a
file.

A **reconcile commit** on the working branch moves a source. It does two
things together, and gitsheets writes both or neither:

1. it takes the source commit as an **additional parent**, while its tree stays
   the working branch's own (nothing from the source's tree is merged in);
2. it carries a trailer `Reconciled: <source>=<commit id>`, one per source the
   commit moves.

The **parent** keeps the source's objects reachable from the working branch,
so anyone who has the working branch (with its history) has the exact source
state it refers to, and it gives git a merge base, so a sync tool finds what
changed upstream since the last reconcile with `git diff <merge-base> <source
tip>`. The **trailer** says which parent is which source when one commit
reconciles several. The source commit a working commit sees is the one named by
its [nearest reconcile](#the-reconciled-commit).

Why this design and not the alternatives (a commit id stored in the file,
branch names at read time, merging the source's files in):
[decision 0001](../decisions/0001-references-and-named-sources.md).

## Applies To

- `.gitsheets/sources/<name>.toml` — the source file (below)
- [behaviors/references.md](references.md) — source-qualified references and their resolution
- [behaviors/transactions.md](transactions.md) — the `reconcile` option
- [behaviors/merge.md](merge.md) — which reconcile a merge keeps
- [api/repository.md](../api/repository.md) — `repo.reconcile`, `repo.sources`, `repo.checkSources`
- [api/transaction.md](../api/transaction.md) — `reconcile`, `allowUnresolved`, `TransactionResult.issues` and `.reconciled`
- [api/cli.md](../api/cli.md), [api/axi.md](../api/axi.md) — `reconcile`, `sources`
- [api/python-binding.md](../api/python-binding.md) — `reconcile=`, `sources`, `check_sources`

## The source file

```toml
# .gitsheets/sources/crm.toml
[source]
description = "Contacts and accounts mirrored nightly from the CRM"
ref = "refs/heads/mirror/crm"
```

| Key | Required | Meaning |
| --- | --- | --- |
| `[source].ref` | yes | The channel: a full ref name (`refs/heads/…`, `refs/remotes/…`, `refs/tags/…`, any `refs/…`) or a full commit id. Read only by [reconcile](#reconciling). |
| `[source].description` | no | A note for people. gitsheets never reads it. |

- **The name is the filename**, as a sheet's name is its config's: the file
  above declares the source `crm`. A name is one or more of `A–Z a–z 0–9 _ . -`,
  starting with a letter or digit. It has no `:` (which separates a source from
  a sheet in a [target list](references.md#declaration)) and no `=` (which ends
  it in the trailer).
- **Where.** `sources/` under the same `.gitsheets/` directory as the sheet
  configs. Sheet discovery reads only `.gitsheets/*.toml` directly, so a source
  file is never mistaken for a sheet.
- **Shape.** A `[source]` table holding `ref` and optionally `description` (a
  string), and nothing else. `ref` is a full commit id (40 hex digits, or 64 in
  a SHA-256 repository) or a full ref name: `refs/` and then non-empty segments,
  none `.` or `..` or ending `.lock`, with no whitespace and none of `~ ^ : ? *
  [ \` or `@{`. A bare branch name (`mirror/crm`) is not accepted: it would mean
  a different ref in different clones. Anything else, including the `commit`
  key of an earlier draft of this design, is `ConfigError` (`config_invalid`)
  wherever the file is read.
- **The file holds no commit that a reconcile rewrites.** The commit a source
  stands at is in the graph only. The file changes when a person changes the
  channel or the description, as an ordinary edit.
- **The source's own tree.** A source commit's tree is read as a gitsheets tree
  in its own right: its sheets are the configs at the top-level
  `.gitsheets/*.toml` of *that* tree, with their own roots, path templates and
  formats. A source is any branch whose top level is a gitsheets tree; it need
  not know that anything refers to it.

### Resolving the declared ref

Reconcile resolves `ref` to the commit it names now, in the repository it runs
in:

1. **A full commit id** names itself. It must be in the repository.
2. **Any `refs/…` name that exists** names its commit, a tag peeled to the
   commit it tags.
3. **`refs/heads/<branch>` that is not a local branch** falls back to the
   remote-tracking ref of that branch: `refs/remotes/origin/<branch>` when
   there is one, else the single `refs/remotes/<remote>/<branch>`. Several
   remotes having it and none of them `origin` is `reconcile_invalid`, naming
   them, because which one was meant is not knowable; declare the
   remote-tracking ref instead.

So `ref = "refs/heads/mirror/crm"` works both in a clone that has the mirror
branch locally and in one that has only `origin/mirror/crm`. A ref that
resolves to nothing is `reconcile_invalid`, saying to fetch it.

### Frozen imports

A source declared by a **tag or a commit id** is a frozen import. Its first
reconcile moves it to that commit; after that the declared ref names the commit
it already stands at, so `reconcile <name>` moves nothing and commits nothing.
Only a change to the declaration, or an explicit commit, moves it again.

### Changing the declaration

Changing `ref` (to another branch, a tag, or an unrelated history) is an
ordinary edit and commits like any file. It resolves nothing and moves nothing:
references keep resolving through the last reconcile. The next reconcile
follows the new ref and is checked like any other, so references into records
the new history lacks surface then as
[stranded references](#when-a-reconcile-would-leave-a-reference-dangling).
Removing the file undeclares the source: references into it stop resolving,
and the reference pass checks every record that may hold one.

## The reconciled commit

The commit a source `S` stands at, at a working commit `W`, is found by the
**nearest reconcile**:

- Walk `W`'s **first-parent chain**, starting with `W` itself: `W`, its first
  parent, that commit's first parent, and so on to the root.
- The first commit on that chain whose message carries a well-formed
  `Reconciled: S=<full commit id>` trailer names the commit `S` stands at. If
  one commit carries several for `S`, the first one counts.
- No such commit to the root: `S` has never been reconciled at `W`, and a
  reference into it does not resolve ("has not been reconciled").

The first-parent chain is the working branch's own line: a merge brings the
other side's reconcile onto that line by writing its own trailer
([Merges](#merges)), so commits on merged-in branches are never consulted.

**Cost.** The walk reads commit objects only, never trees, and stops at the
nearest reconcile of every source the operation needs. It is done at most once
per operation (one transaction's commit pass, one whole-sheet check, one
`follow` or `usage`), however many records or sources it covers, and only when
something [needs a source](#what-needs-a-source). Measured: about 23 ms to walk
3,000 commits back to the reconcile on a packed repository, inside a 100,000
reference check; see [references.md § Cost](references.md#cost).

**History is required.** Resolution reads history: a tree alone, with no
commit, cannot resolve a source, and a clone whose history is cut before the
nearest reconcile cannot either. Both are errors that say so, never an
unresolved reference and never a pass; see [Shallow clones](#shallow-clones).

## Reconciling

A reconcile is a transaction option, so a source can move together with the
record changes that go with it (fixing referrers of a record upstream deleted,
adding working records for new upstream ones) in one commit:

```ts
await repo.transact({ message: 'Reconcile crm', reconcile: ['crm'] }, async (tx) => {
  await tx.sheet('deals').delete('acme-old'); // its upstream account is gone
});
// or, sources only:
await repo.reconcile(['crm', 'billing']);
await repo.reconcile({ crm: '4f1c2e0b9a7d6c5b4a3928170f6e5d4c3b2a1908' }); // an explicit commit
```

```bash
git sheet reconcile crm billing
git sheet reconcile crm=4f1c2e0
```

`reconcile` is a list of source names, or a map of name to an optional
**commit-ish**. At open, for each entry, in the order given:

- the name must be a valid source name, given once (`reconcile_invalid`);
- there must be a first parent: reconciling on an orphan or unborn branch is
  `reconcile_invalid` (make the first commit, then reconcile);
- **a declared source, no commit given:** it moves to what its declared ref
  [resolves to](#resolving-the-declared-ref) now;
- **a declared source, a commit given** (an override): the commit-ish must
  resolve to a commit (`RefError` `parent_not_found` otherwise) that is the
  declared ref's commit or an ancestor of it. A commit off the channel is
  `reconcile_invalid`: reconciling to it would point references at data the
  declared channel never held. To follow a different history, change the
  declaration. Reconciling back to an earlier commit of the channel is allowed;
- **an undeclared source, a commit given:** a first reconcile declares the
  source. The value must be a valid declared ref (a full ref name or a full
  commit id; `reconcile_invalid` otherwise), and gitsheets writes
  `.gitsheets/sources/<name>.toml` with that `ref` in the same commit, then
  reconciles to what it resolves to. Declaring the file by hand first, then
  `reconcile <name>`, is the same thing in two commits;
- **an undeclared source, no commit given:** `reconcile_invalid`, saying to
  declare it or pass `<name>=<ref>`;
- the source's current commit ([nearest reconcile](#the-reconciled-commit) at
  the first parent) is read. A source already at the target commit is left
  out: it gets no parent and no trailer. Otherwise the commit is added as an
  additional parent, after any `alsoParents` (unless it is already a parent; a
  commit that is the first parent itself is `reconcile_invalid`), and the
  trailer `Reconciled: <name>=<commit id>` is appended after the caller's
  trailers.

A reconcile that moves at least one source commits even when the tree is
unchanged: the parent and trailer are the record. One that moves none commits
nothing (unless something else changed, or `allowEmpty`). The result's
`reconciled` lists each source moved with its new commit.

**A `Reconciled` trailer is written only by gitsheets.** A transaction or merge
whose caller trailers include the key `Reconciled` is `reconcile_invalid`, so a
trailer always names an actual additional parent. Plain git commits that carry
one by hand are not refused (gitsheets never sees them) and are reported by
[the check](#checking-a-commit).

Because the source's tree is not merged in, every rule that concerns the first
parent (no-op detection, the rollup pass, `parent_moved`) behaves as for any
commit with [additional parents](transactions.md#additional-parents).

### When a reconcile would leave a reference dangling

The [reference pass](references.md#integrity-at-commit) runs on every
reconcile. Moving a source is a change to every target in it, so the pass
compares the source sheets at the old and new commit: a source record that a
working record still references and that no longer exists at the new commit
(upstream deleted or re-keyed it) refuses the commit with `ValidationError`
(`reference_unresolved`), naming each referring record, the field, the source,
the sheet and the key.

**The default is to refuse.** An upstream deletion is exactly what a sync tool
must not paper over; refusing makes it surface at the moment it happens, with
the records to fix listed, and the fix lands in the same transaction as the
reconcile.

**The override is `allowUnresolved: true`** (`--allow-unresolved` on the
CLIs). With it, reference issues caused by this reconcile do not block: those
whose target is in a source the commit moves, held by a record the transaction
did not write. The commit lands, and the issues are returned in
`TransactionResult.issues` so the caller can report or queue them. Every other
reference issue still refuses. The override exists because a mirror must be
able to advance: without it, one upstream deletion would block every other
upstream change until a person fixed the referrers. After an override the
dangling references are what `checkRecords` reports, and the next write that
changes one of them is refused until it is fixed.

## Merges

`repo.merge` ([merge.md](merge.md)) decides, for each source declared in the
landed tree, which reconcile the merged commit stands at. It looks only at
reconciles on each side since the two histories met (commits reachable from one
side and not the other, along that side's first-parent chain):

| `ours` moved it | `theirs` moved it | The merge |
| --- | --- | --- |
| either | no | keeps `ours`' (nothing to write) |
| no | yes, to `B` | takes `B` |
| yes, to `A` | yes, to `B = A` | keeps it |
| yes, to `A` | yes, to `B`, `A` an ancestor of `B` | takes `B`, the later |
| yes, to `A` | yes, to `B`, `B` an ancestor of `A` | keeps `A`, the later |
| yes, to `A` | yes, to `B`, neither an ancestor of the other | refused: `RefError` `not_an_ancestor` |

Taking a commit means the merge commit carries `Reconciled: <name>=<commit>`
for it, so the [nearest reconcile](#the-reconciled-commit) on the merged
branch's first-parent chain names it; the source commit is already reachable
through the merge's second parent. The reference pass then runs on the landed
tree with the sources at their merged commits, so a reference the later commit
no longer satisfies refuses the merge like any other. The refusal for
divergent commits is for a rewritten mirror: the two sides saw histories that
disagree, and no rule can pick one; reconcile one side to the other's commit,
then merge.

A fast-forward needs no trailer: the landed tip is `theirs`' own commit, and
its nearest reconcile is already on its chain. A plain `git merge` writes no
trailer and so keeps `ours`' reconcile on the first-parent chain; the check
reports it when `theirs` stood later (`unrecorded`).

## Checking a commit

`repo.checkSources({ ref? })` (`git sheet sources --check`, `gitsheets-axi
sources --check`, Python `check_sources`) checks one commit, the default
branch's tip when no `ref` is given, and reports, never throws for what it
finds:

| Problem `code` | Meaning |
| --- | --- |
| `invalid` | A source file does not parse as the shape above, or a `Reconciled` trailer value is not `<name>=<full commit id>`. |
| `undeclared` | A `Reconciled` trailer names a source this commit's tree does not declare. |
| `not-a-parent` | A `Reconciled` trailer names a commit that is neither an additional parent of this commit nor what one of its merged parents already stood at (a merge carrying it over). A hand-written trailer. |
| `unreachable` | A `Reconciled` trailer names a commit that is not in the repository. |
| `unrecorded` | A merged parent stood at a later commit for a source than this commit does, and no trailer takes it (a plain `git merge` that dropped it). |

The result is `{ commit, sources, problems }`: the commit checked (full id),
every source declared in its tree as `{ name, description, ref, commit }`
(`commit`: the nearest reconcile's, `null` when never reconciled), and each
problem as `{ source, code, message }`.

`repo.sources({ ref?, resolve? })` (`git sheet sources`) lists the declared
sources with the commit each stands at; `resolve: false` (`--no-resolve`)
lists the declarations only and reads no history.

## What needs a source

A source is resolved (its nearest reconcile found, its commit's trees read)
only when an operation needs a reference into it checked or read. These need
none, and never touch a source's history or objects:

- reads and queries of any sheet;
- writing records that hold no source reference;
- writing references to sheets of the same tree, and deleting or re-keying a
  same-tree target (the reference pass is the same-tree one);
- **rewriting a record whose source references did not change.** The commit
  pass compares each written record with its version at the first parent,
  including the version under its old path when it moved or was renamed in the
  same commit, and skips every source reference the previous version already
  held: it was valid at the parent, so there is nothing new to prove. A
  reference that is new, or changed in any part, is checked. A source the
  commit moves (a reconcile, a merge taking a later commit) is never skipped.

These need the source, and resolve it once:

- adding or changing a source reference;
- a reconcile, and a merge that takes another side's reconcile;
- a whole-sheet check (`checkRecords`, `git sheet check`), and a commit that
  changes a referring sheet's config (which rechecks the whole sheet);
- `follow`, `readReference` and `usage` on a source target.

## Shallow clones

A shallow clone (or any clone missing some history or objects) stays usable
for everything in the first list above. When an operation that needs a source
cannot resolve it, it fails with one of two errors, never an unresolved
reference and never a pass:

| Error | When | Says |
| --- | --- | --- |
| `RefError` `source_history_incomplete` (409) | The first-parent walk reached the shallow boundary, or a commit that is not in the repository, before a reconcile of the source; or the read had a tree and no commit. | The source, the commit where the history ends, and the fix: `git fetch --deepen=<n>` (or `--unshallow`) so the nearest reconcile is present. |
| `RefError` `source_objects_missing` (409) | The nearest reconcile was found, and the source commit it names (or its tree) is not in the repository. | The source, the commit from the trailer, and the fix: `git fetch <remote> <commit>`, or fetch the source's branch. |

A depth-1 clone of a working branch has the tip commit and its tree, but not
its additional parents' objects: when the tip is itself a reconcile, the walk
finds the trailer and the source commit is missing (`source_objects_missing`);
otherwise the history ends first (`source_history_incomplete`). A reconcile in
a shallow clone also needs the declared ref fetched (else `reconcile_invalid`,
saying to fetch it) and the history back to the current reconcile.

## Where it does not hold

- **`repo.sync`** replays local commits onto the remote branch along their
  first parents only ([push-sync.md](push-sync.md)); a reconcile commit is a
  multi-parent commit and, as for any [additional parent](transactions.md#additional-parents),
  is not for a branch that is synced by replay. Push a working branch that
  reconciles, or merge it. A replayed reconcile commit loses its source parent,
  and `checkSources` reports it (`not-a-parent`).
- **Two branches that both reconciled one source** since they diverged share
  source commits as common ancestors, so git's merge base between them can be
  a source commit rather than a working one. `repo.merge`'s source rule is
  unaffected; git's own merge base for record files may be. Prefer reconciling
  on one working branch and merging feature branches into it.
- **Pushing** a working branch transfers every object reachable from it, the
  reconciled source commits and their histories included. That is the point:
  a full clone of the working branch can check every reference. It also means
  a source's history is published wherever the working branch is.
- **Garbage collection** never removes a reconciled commit from a repository
  that has the working branch: it is reachable through the reconcile commit's
  parent.

## Principles

**Inherited:**

- [Records carry their own path](../principles.md#records-carry-their-own-path)
  — a reference holds the parts of its address that its declaration leaves
  open, and the declaration and the graph supply the rest.

**Local:**

- **One home per fact.** Which commit a source stands at is recorded once, in
  the reconcile commit (its parent and trailer). The source file says only
  what to follow.
- **Resolve through the lineage, never through a pointer.** Everything a
  reference resolves through is reachable from the commit that holds it, so it
  resolves identically at every historical commit, and a branch moving never
  changes what any commit means.
- **Lazy, and loud when it cannot.** A source is resolved only when an
  operation needs it; when the history or objects are not there, the operation
  says exactly what to fetch.
- **Machine state and human work stay in separate trees.** The source's files
  are never merged into the working tree.
