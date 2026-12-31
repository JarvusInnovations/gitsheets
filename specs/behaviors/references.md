# Behavior: References

## Rule

A sheet may declare that a field **references** records: of one other sheet of
the same tree, of any of several sheets, or of sheets in a named
[source](sources.md) (another branch, reconciled into the working branch's
history). Every value
of a reference field names a record of a **target**, and gitsheets keeps that
true at commit: a transaction, or a merge, whose resulting tree would leave a
written record pointing at nothing, or would take away a target that a record
still points at, is refused with a `ValidationError` (`reference_unresolved`)
naming the field, the value, and the target. Nothing cascades.

A reference is a **store-level rule**, not a shape rule. It is declared in the
sheet's config next to the schema, never inside the JSON Schema, and it is
checked against the whole tree a transaction would commit, not against one
record in isolation. Every reference is checkable from the working commit
and its history, and resolves identically at any historical commit.

There are two declaration forms, and the first is the special case of the
second:

- **One target** (`reference = { sheet = 'orgs' }`, optionally with `source`):
  the target is fixed, so a value is only the key (or the value of a named
  field). This is the form references have always had.
- **Several targets** (`reference = { targets = ['invoices', 'estimates'] }`):
  a value names its target as a table holding exactly the parts the
  declaration leaves open ([One canonical form](#one-canonical-form)).

Why a typed tuple rather than one field per parent sheet or a string like
`invoice:2026-014`, why no default among alternatives, and why sources resolve
through the commit graph rather than a branch or a stored id:
[decision 0001](../decisions/0001-references-and-named-sources.md).

## Applies To

- [`.gitsheets/<sheet>.toml`](../concepts.md#sheet) — `[gitsheet.fields.<field>].reference`
- [behaviors/sources.md](sources.md) — named sources, reconcile commits, shallow clones
- [behaviors/transactions.md](transactions.md) — the commit-time reference pass
- [behaviors/merge.md](merge.md) — the same pass before a merge moves a branch
- [behaviors/validation.md](validation.md) — references are the commit-time check after the per-write layers
- [api/sheet.md](../api/sheet.md) — `sheet.checkRecords()`, `sheet.follow()`
- [api/repository.md](../api/repository.md) — `repo.readReference()`, `repo.referenceUsage()`
- [api/cli.md](../api/cli.md), [api/axi.md](../api/axi.md) — whole-sheet `check <sheet>`, `follow`, `usage`
- [api/python-binding.md](../api/python-binding.md) — `check_records`, `follow`, `read_reference`, `reference_usage`
- [api/errors.md](../api/errors.md) — `reference_unresolved`, reference issue fields

## Declaration

```toml
# .gitsheets/datasets.toml
[gitsheet]
root = '_datasets'
path = '${{ slug }}'

[gitsheet.fields.organization]
reference = { sheet = 'organizations', field = 'title' }

[gitsheet.fields.category]
reference = { sheet = 'categories', field = 'name' }

[gitsheet.fields.maintainer]
reference = { sheet = 'people' }    # by key: the value is a people record's key

[gitsheet.fields.account]
reference = { source = 'crm', sheet = 'accounts' }   # one sheet of a source, by key

[gitsheet.fields.subject]
reference = { targets = ['invoices', 'estimates'] }   # a { sheet, key } table

[gitsheet.fields.mirrors]
reference = { targets = ['crm:*'] }                  # any sheet of source crm
```

`reference` is a key of the field's entry in `[gitsheet.fields]`, the table the
config already uses for per-field rules that are not record shape (`sort`, a
normalization rule, lives there too). The table form
`[gitsheet.fields.organization.reference]` with `sheet = …` / `field = …` lines
is the same TOML and equally valid.

**One target:**

| Key | Required | Meaning |
| --- | --- | --- |
| `sheet` | yes | The target sheet's name: a config at `.gitsheets/<sheet>.toml` beside this one, or, with `source`, in the source commit's tree. |
| `field` | no | The target field whose value identifies a target record. Omitted: the target's **key** (below). |
| `source` | no | A [source](sources.md) name: the target sheet is the source's, at the commit the source stands at. Omitted: this tree. |

**Several targets:**

| Key | Required | Meaning |
| --- | --- | --- |
| `targets` | yes | A non-empty array of allowed targets, each a string: `'<sheet>'` (a sheet of this tree), `'*'` (any sheet of this tree), `'<source>:<sheet>'` (a sheet of a source), or `'<source>:*'` (any sheet of a source). |

A field declared with `targets` takes [reference tables](#reference-tables) as
values and matches by key only; `field` does not combine with `targets`.

**Why here and not in the schema.** The schema is the record's shape, checkable
against one record with nothing else in hand; strict mode rejects keywords it
does not know, and a contract copies the schema to parties that may not have
the target sheet at all. A reference needs the rest of the tree. **Why not a
separate `[gitsheet.references]` table.** A reference is a rule about one field,
and the config already has exactly one place for per-field rules; a second
per-field table would give a field two homes.

### Config rules

All are checked when the referring sheet opens, and a violation is
`ConfigError` (`config_invalid`) naming the field:

- `reference` is a table holding either `sheet` (a non-empty string) with
  optionally `field` and `source` (non-empty strings), or `targets` alone, and
  no other key.
- A `source` name, and the source part of a `targets` entry, follows the
  [source name rule](sources.md#the-source-file). A `targets` entry has at most
  one `:`, a non-empty part on each side of it, and appears once.
- The field is a top-level record field (the `[gitsheet.fields]` key is a field
  name, as for `sort`). Dotted paths into nested tables are not references.
- A local target (`sheet` without `source`, or a `targets` entry without a
  source part other than `*`) names a config present in the same `.gitsheets/`
  directory of the tree the sheet opens from. Its config must parse. It may be
  the referring sheet itself (a parent link).
- A source target is **not** checked at open: the source is resolved only when
  a reference into it is checked or read ([sources.md § What needs a
  source](sources.md#what-needs-a-source)), so a sheet can be declared before
  its source's first reconcile. A reference into a source that is not
  declared, not yet reconciled, or whose source commit lacks the sheet, is an
  unresolved reference, not a config error.
- Neither the referring field nor a local target `field` may be the body field
  of a content-typed sheet ([content-types.md](content-types.md)): references
  are read from frontmatter, without loading bodies.
- A rollup sheet ([rollups.md](rollups.md)) may be a target but cannot declare
  references: its records are derived, never written by a consumer.

## What a value means

**The key.** With no `field`, a value names a target record by its **key**: the
record's path under the target sheet's root, without the extension. For the
common `path = '${{ slug }}'` that is the slug; for
`path = '${{ domain }}/${{ username }}'` it is `af.mil/GrandmaCOBOL`. Looking a
key up is one tree-entry read, with no records parsed.

**A field.** With `field`, a value names every target record whose `field` holds
an equal value. The match is exact (strings case-sensitive, no trimming, no
Unicode normalization), and a string never equals an integer. A target record
whose `field` is absent or not a string or integer is not identified by it. The
reference is satisfied when **at least one** target record matches; gitsheets
does not require the target field to be unique. Where that matters, declare the
field [unique](unique-fields.md) in the target sheet.

**Value shapes in the referring record (one target):**

| Referring value | Meaning |
| --- | --- |
| Field absent | No reference. Whether the field must be present is the schema's call (`required`). |
| `null` | No reference. TOML has no null, and every binding drops a `null` field before the core sees it ([normalization.md](normalization.md#null--undefined-handling)), so it is the same as absent. |
| A string or integer | One reference. An integer names a key by its decimal rendering. |
| `''` (empty string) | One reference, like any other string, and it must resolve. An empty string never names a key, so under key lookup it never resolves. No value is a sentinel for "none"; a record without a reference leaves the field out. |
| An array | One reference per element; every element must resolve. An empty array holds no references (`minItems` is the schema's call). |
| Anything else (float, boolean, datetime, table, an array element that is an array or table) | Unresolved: it cannot name a record. |

A key-lookup value that is not a usable relative path (an empty segment, `.`,
`..`, a leading or trailing `/`) is unresolved. It is never looked up, so a
value cannot reach outside the target's root.

### Reference tables

A field declared with `targets` holds a **reference table**, or an array of
them for a list of references:

```toml
# subject: targets = ['invoices', 'estimates'], both in this tree
[subject]
key = '2026-014'
sheet = 'invoices'

# links: targets = ['crm:*', 'erp:items', 'invoices'], three places
[[links]]
key = 'acct-0042'
sheet = 'accounts'
source = 'crm'

[[links]]
key = '2026-014'
sheet = 'invoices'
```

| Key | Meaning |
| --- | --- |
| `sheet` | The target sheet's name. Always present in a table. |
| `key` | The target record's key, a string or an integer (decimal rendering), with the key rules above. Always present. |
| `source` | The source the sheet belongs to. Present only when the declaration's targets span more than one place, and then only for a target in a source; absent means this tree. |

### One canonical form

A reference value carries **exactly the parts its field's declaration leaves
open**, and that is its one stored form:

| The declaration fixes | Example declaration | The value |
| --- | --- | --- |
| source and sheet (one target, with or without `source`) | `{ sheet = 'people' }`, `{ source = 'crm', sheet = 'accounts' }` | the bare key: `'acct-0042'` |
| the source, not the sheet: every `targets` entry is in the same source, or every one is in this tree | `['crm:accounts', 'crm:contacts']`, `['crm:*']`, `['invoices', 'estimates']`, `['*']` | `{ sheet, key }` |
| neither: the targets span more than one source, or this tree and a source | `['crm:*', 'erp:items']`, `['invoices', 'crm:accounts']` | `{ source, sheet, key }`, with `source` left out for a target in this tree |

- **No default among alternatives.** An omitted part must have exactly one
  possible meaning under the declaration. A part is never left out because a
  config names a preferred source or sheet; there is no such setting.
- **Fixed parts are normalized away on write.** Input that includes a part the
  declaration fixes is accepted when it matches and stored without it:
  `{ source = 'crm', sheet = 'accounts', key = 'a1' }` written to a field fixed
  on `crm:accounts` is stored as `'a1'`; a `source = 'crm'` in a table for
  `['crm:*']` is dropped. This runs before the schema check, so the schema
  sees the stored shape. A fixed part that does not match (`source = 'erp'` for
  a field fixed on `crm`) is not dropped; it is an unresolved reference naming
  the mismatch.
- **Reads return the full target.** `follow`, `usage`, reference issues and the
  typed API always spell out `{ source, sheet, key }`, whatever the record
  stores.
- **Deterministic.** A reference table is ordinary TOML data, so canonical
  normalization ([normalization.md](normalization.md)) makes it byte-stable:
  keys sorted (`key`, `sheet`, `source`), a single table written as a
  `[field]` section and a list as `[[field]]` sections. A `sort` rule on the
  field orders a list like any array of tables. A compact string such as
  `crm:accounts/acct-0042` was weighed and not taken: keys are paths that may
  contain `/` and `:`.

| Referring value | Meaning |
| --- | --- |
| Field absent or `null` | No reference. |
| A reference table in the field's form | One reference. |
| An array of them | One reference per element; an empty array holds none. |
| A table with a missing or unknown key, a `sheet` or `source` that is not a non-empty string, a `key` that is not a string or integer; a `source` the declaration fixes to something else; or any other value | Unresolved: it cannot name a record. |
| A table whose `(source, sheet)` the declaration's `targets` does not allow | Unresolved: the issue names the allowed targets. |

### Changing a declaration

Widening a declaration (one source to two, one sheet to several, a fixed
target to a list) or narrowing it changes the canonical form of records that
already hold references: `'a1'` under `{ source = 'crm', sheet = 'accounts' }`
must become `{ key = 'a1', sheet = 'accounts', source = 'crm' }` under
`['crm:accounts', 'erp:items']`, and back again when it is narrowed.

- **The config change is checked.** A commit that changes a referring sheet's
  config rechecks every record of it ([Integrity at commit](#integrity-at-commit),
  step 3). A record the commit did not write whose value is in the canonical
  form of the field's *previous* declaration, and is not the canonical form of
  the same target under the new one, is an issue: "stored in the form of this
  field's previous declaration … rewrite the sheet's references with the new
  declaration in the same commit". So the commit is refused, and the issues
  list exactly the records to rewrite. (Read with the new declaration alone,
  such a value would either not resolve or, worse, name a different target.)
- **The rewrite is one commit.** `sheet.migrateReferences()` (Node, on a
  transaction-bound sheet), `tx.migrate_references(sheet, config_path)`
  (Python), and `migrate-references <sheet> <config-file>` on both CLIs rewrite
  every record whose references the change left behind: each value is read with
  the previous declaration's meaning (from the first parent's config) and
  written as the new declaration stores that target. Run in the transaction
  that writes the new config; the CLI command does both. A value the new
  declaration cannot name is left as it was, and the check reports it.
- **Narrowing** is the same rewrite in the other direction: parts the new
  declaration fixes are dropped. A record written in the same commit is read
  with the new declaration, and normalization already stores it in the new
  form.

## Source-qualified references

A reference into a source (one-target `source = …`, or a reference table whose
target is a source) is resolved from the working commit and its history:

1. read `.gitsheets/sources/<source>.toml` in the working tree: the source must
   be declared ([sources.md](sources.md#the-source-file));
2. find the commit the source stands at: the
   [nearest reconcile](sources.md#the-reconciled-commit) on the working
   commit's first-parent chain;
3. read that commit's tree from the repository's object database, and open the
   named sheet in **that** tree, with that tree's own `.gitsheets/<sheet>.toml`
   (its root, path template and format);
4. look the key up (or, with `field`, match the field) there.

No remote, no branch and no network is consulted, and the declared ref is not
read (it is for [reconcile](sources.md#reconciling) only). So:

- **Every reference resolves identically at any historical commit**:
  `checkRecords` on an old commit resolves its source references against the
  commit its own nearest reconcile names.
- **A record that exists in the source only after that commit does not
  resolve** until a reconcile moves the source past it.
- **A reconcile that loses a referenced record refuses the commit**
  ([sources.md § When a reconcile would leave a reference dangling](sources.md#when-a-reconcile-would-leave-a-reference-dangling)).

Steps 1, 3 and 4 that cannot complete leave the reference unresolved, with a
message that names the step: the source is not declared in this tree; it has
not been reconciled at this commit; the source commit has no sheet of that
name; no record has that key. Steps 2 and 3 that cannot read the history or
objects they need are errors, not unresolved references:
`source_history_incomplete` and `source_objects_missing`
([sources.md § Shallow clones](sources.md#shallow-clones)). A source file that
exists but does not parse is `ConfigError` (`config_invalid`), as a bad sheet
config is.

## Integrity at commit

The **reference pass** runs inside every transaction's finalize, after the
rollup pass ([transactions.md](transactions.md#reference-pass)) and before the
tree is written, against the tree the transaction would commit. It compares
that tree with the new commit's first parent:

1. **Written referrers.** Every record added or changed in a sheet that
   declares references (any record file whose blob differs from the first
   parent's) must have every reference resolve in the resulting tree. A record
   the transaction did not write is not checked here, so a sheet can adopt
   references over data that predates them and still take writes to its other
   records. A **source** reference that the record's previous version (at the
   first parent, under its old path too when the record moved in this
   transaction) already held, into a source this commit does not move, is not
   re-checked: it was valid at the parent, and checking it again would only
   cost a source resolution ([sources.md § What needs a source](sources.md#what-needs-a-source)).
2. **Removed targets.** For every target record the transaction deleted or
   changed, the value that identified it before (its key, or its old `field`
   value) is looked up in the resulting tree. If nothing identifies that value
   any more, every record of every sheet that references this target (by the
   same key or field) is scanned, and any record still holding the value fails
   the commit. Deleting a target, renaming it (a key change is a delete plus an
   add), or editing its identifying field are all covered.
3. **Changed definitions.** When the transaction changes the config of a
   referring sheet or of one of its local targets (for a `'*'` target, any
   other sheet config of the tree), or there is no first parent (an orphan or
   the first commit), every record of that referring sheet is checked as in
   step 1, and the [previous declaration's form](#changing-a-declaration) is
   checked too.
4. **Moved sources.** A source this commit moves (a reconcile, or a merge
   taking the other side's reconcile) is a change to every target in it. For
   each source target a referring sheet may name (for `'<source>:*'`, every
   sheet of either source commit's tree), the target sheet is compared between
   the old source commit's tree and the new one, as a local target is compared
   between the two working trees in step 2: a key that vanished, and is still
   held by a record, fails the commit. When the target sheet's config differs
   between the two, or the source file was removed, every record of each
   referring sheet that may name that source is checked as in step 1. A source
   reconciled for the first time has nothing to lose.

The checks see one tree, so order inside the transaction does not matter: a
transaction that creates an organization and a dataset referring to it commits;
one that renames a category and rewrites every dataset that used the old name
commits; one that deletes a category still in use is refused, whatever else it
does.

On failure the transaction does not commit and nothing moves. The error is
`ValidationError` with code `reference_unresolved` (status 422), raised by the
commit: from `repo.transact` after the handler returns, or from a permissive
`upsert` / `delete` / `patch` / `clear`, whose auto-transaction commits
immediately. Its `issues` list every unresolved reference the pass found, each
with `source: 'reference'`:

| Issue field | Holds |
| --- | --- |
| `path` | `[field]`, or `[field, index]` for an array element |
| `record` | The referring record's path under its sheet's root |
| `sheet` | The referring sheet |
| `target` | The target sheet (for a reference table, the table's `sheet`; for one that does not name one, the declaration's first target) |
| `targetSource` | The target's source, for a source-qualified reference; absent for a local one |
| `value` | The unresolved value (the key), as a string |
| `message` | e.g. `"City of Philly" matches no organizations record (by title)`, or for a removed target `"Health" is still referenced; the categories record it named (by name) was removed or changed`, or `"acct-0042" matches no crm:accounts record (by key) at the reconciled commit 4f1c2e0` |

The error message is the first issue as `<sheet>/<record>: <field path>: <message>`, followed by the count of further issues.

**A reconcile that loses targets** may commit anyway with `allowUnresolved`
([sources.md](sources.md#when-a-reconcile-would-leave-a-reference-dangling)):
the issues step 4 finds for a source the commit reconciles, in records the
transaction did not write, are returned in `TransactionResult.issues` instead of
refusing. No other issue is ever tolerated.

### On merge

`repo.merge` ([merge.md](merge.md)) runs the same pass before it moves a
branch, because each side passed at its own commits but the combination can
dangle: one side deletes a target, the other adds a referrer. The pass runs on
the tree the branch would hold (the merged tree; for a fast-forward, or a
merge commit that refuses one, `theirs`' tree) and compares it with `ours`'
tree, as a transaction compares with its first parent, with each source at the
commit the merge keeps ([sources.md § Merges](sources.md#merges)). So, relative
to `ours`:

- every record the merge adds or changes in a referring sheet must have every
  reference resolve;
- every target the merge removes or re-identifies must no longer be
  referenced;
- a merge that changes a referring sheet's config, or a target's, checks every
  record of that referring sheet.

A reference that already dangles on `ours`, in a record the merge does not
change, does not refuse the merge, as it would not refuse a transaction. The
pass runs after the record pass and the rollup pass, on the final tree, and
reads sheet configs under the merge's `root`.

On failure the merge writes nothing: no commit, and no ref moves (not even a
fast-forward). It throws the same `ValidationError` (`reference_unresolved`)
with the same `issues` as a transaction. A dry run (`commit: false`) runs the
same pass and returns what it found in the result's `issues` instead of
throwing, so a caller can show what an accept would be refused for; an empty
`issues` is a merge that would land. A merge that stops at a conflict, or is
`up-to-date`, runs no pass and reports no issues.

There is no option to skip the pass, as there is none on a transaction. A
combination that must land anyway is fixed on either side first, or merged
with plain git and reported by `checkRecords`.

### Where the pass does not run

- **`repo.sync`** replays commits each of which passed at its own commit, and
  does not run the reference pass: a sync that rebases local commits over
  remote ones that deleted a target can land a dangling reference.
  `checkRecords` reports it. A sync-time check is deferred
  ([deferred.md](../deferred.md#reference-checks-on-sync)).
- **The merge driver** (`git sheet merge-driver`) merges one file at a time
  inside a plain `git merge`, which gitsheets does not commit.
- **Plain git commits** that bypass gitsheets (editing files and running
  `git commit`) are not checked. That is the route by which a project adds a
  reference declaration to data that does not yet satisfy it; `check <sheet>`
  then lists what to fix.
- **Preflight** (`willChange`, `willChangeAll`) and per-record validation do not
  look at references; a write that will dangle fails at commit.

### Prefix scoping

References are resolved against the target sheet's whole root. A sheet opened
with a `prefix` ([concepts.md](../concepts.md#prefix-scoping)) reads and writes
under that prefix, but the reference pass works from the committed configs,
which have no prefix, so a key includes any prefix directories. References
scoped per prefix (per tenant) are deferred.

## Whole-sheet check

`sheet.checkRecords()` ([api/sheet.md](../api/sheet.md#sheetcheckrecordsopts)) reads
every record of the sheet at the sheet's snapshot and returns the issues: each
record against the sheet's effective JSON Schema, every reference of every
record against the same snapshot, and the sheet's [unique
fields](unique-fields.md) for duplicates. It writes nothing and never throws for a bad
record. The schema is the one the sheet opened with, so its file `$ref`s resolve from
the same tree ([validation.md § Schema files](validation.md#schema-files-ref-to-a-json-file)).
This is how a project adopts references on existing data: declare
them, run the check, fix what it lists. The CLIs expose it as `check <sheet>`
with no file ([api/cli.md](../api/cli.md#git-sheet-check-sheet-file),
[api/axi.md](../api/axi.md#check)), and Python as `check_records`
([api/python-binding.md](../api/python-binding.md)).

A sheet opened at a past commit (`repo.openSheet(name, { ref })`, `--ref`,
Python's tree ref) checks that commit: its source references resolve through
that commit's own nearest reconcile. Replaying history is checking each commit
in turn. A whole-sheet check over source references needs the history back to
the nearest reconcile and the source commit's objects; a read through a bare
tree id (no commit) cannot resolve a source ([sources.md § Shallow
clones](sources.md#shallow-clones)).

## Reading through a reference

Following a reference to the record it names is an explicit read; no query
expands references in place ([Out of scope](#out-of-scope-v1)).

- **`sheet.follow(path, field)`** reads the record at `path` in the sheet's
  snapshot and resolves every reference its `field` holds, in order. Each
  result is `{ path, target: { source?, sheet, key }, record }`: `path` is the
  reference's place in the record (`[field]` or `[field, index]`), `target` the
  reference spelled out (for a one-target declaration, the declaration's sheet
  and source with the value as key), and `record` the target record, parsed as
  its own sheet stores it, body included, or `null` with a `problem` message when
  the reference does not resolve. With `field` matching, `record` is the first
  matching target record in key order and `key` is its key. The read uses the
  same resolution as the pass, so a source-qualified reference is read from the
  source commit's tree. A `path` with no record is `NotFoundError` (`record_not_found`).
- **`repo.readReference(target, { ref? })`** resolves one reference
  `{ source?, sheet, key }` against a tree (the default branch's tip, or `ref`)
  and returns the record, or `null` when it does not resolve.

The CLIs expose these as `follow <sheet> <path> <field>` ([api/cli.md](../api/cli.md),
[api/axi.md](../api/axi.md)); Python as `follow` and `read_reference`.

## Who refers to a record

`repo.referenceUsage({ source?, sheet }, { ref? })` (`usage <[source:]sheet>` on
the CLIs, Python `reference_usage`) answers, for one target sheet, which of its
records are referenced by which working records: every key of the target sheet
(at the commit the source stands at, for a source) with the list of references that name it,
each `{ sheet, record, path }`. The result groups the keys by count:
`unreferenced` (no reference), `once` (exactly one) and `multiple` (two or
more), with `total`, the number of target records. A sync tool uses this to
prove it has accounted for every mirrored record: nothing in `unreferenced`
that should be mapped, nothing in `multiple` that should be unique. References
that do not resolve are not counted against any key; `checkRecords` reports
those.

It costs one pass over the target sheet's tree listing (keys only, no record
read) plus one frontmatter parse of every record of every working sheet whose
declaration may name the target, with a hash map from key to references in
between: linear in the two sheets, never a lookup per pair. On a target of
several hundred thousand records it reads no target record at all.

## Cost

gitsheets is for human-scale data, and this check is built for that. Per
committing transaction, only when some sheet in the tree declares references:

- **Config scan.** Every sheet config under `.gitsheets/` is read to find the
  declarations (configs that do not contain the word `reference` are skipped
  without parsing). The rollup pass does the same.
- **A write to a referring sheet.** One streaming tree diff of that sheet's
  root against the first parent (no tree is loaded whole); for each changed record, its frontmatter is parsed. Each
  key lookup is one tree-entry read. The first `field` lookup against a target
  reads every target record's frontmatter once and keeps the values for the
  rest of the pass; for a catalog of a few hundred datasets and dozens of
  organizations that is dozens of small reads.
- **A change to a target sheet.** One tree diff of the target's root. Only when
  an identifying value actually disappears is each referring sheet read in
  full (frontmatter only), once per pass however many values disappeared.
- **A source target.** Resolved **once per source per pass**, not per record,
  and only when a reference into it must be checked: the first such reference
  walks the working commit's first-parent chain to the nearest reconcile (one
  walk for every source the pass needs, reading commit objects only) and reads
  the source commit's tree id; the first reference into one of its sheets
  reads that sheet's config in that tree. Key lookups into any target (local
  or source) are direct reads of the tree objects for the first 32; after that
  the target's tree is loaded once, kept for the pass, and every further lookup
  is in memory. So a commit that writes a few referring records never loads a
  large target, a rewrite that leaves its source references unchanged resolves
  no source at all, and a whole-sheet check over N referring records costs N
  frontmatter parses, one history walk, and one tree load per target sheet
  named. The walk is bounded by the distance to the nearest reconcile of the
  sources needed, not by the size of the history.
  Measured on a packed repository with the nearest reconcile 3,000 commits
  behind the working commit: the walk takes 23 ms; a whole-sheet check of
  100,000 records, each referring into a 100,000-record source sheet, takes
  2.4 s, of which reading and parsing the 100,000 records is most; `usage` of
  the source sheet takes 2.1 s; the commit pass after writing one of those
  records takes 0.45 s with a new source reference and 0.26 s when its source
  reference is unchanged.
- **A moved source.** One tree diff of each named source sheet between the old
  and new source commits' trees, like a change to a target sheet; referring
  sheets are read in full only when a key vanished or a definition changed.
- **Nothing else.** A transaction that touches no referring sheet, no target and
  moves no source costs the config scan.

A merge costs the same, with the diffs taken from `ours`' tree to the merged
tree: proportional to what the merge brings in, not to the size of the
sheets. A fast-forward over many commits is diffed once, end to end.

Secondary indexes ([indexing.md](indexing.md)) are not used: they are defined by
host code (a key function) on one `Sheet` instance in one process, while the
reference pass runs in the core for every binding and every writer. The pass's
value sets are its own and live for one pass. A persisted index that the core
could consult is part of the deferred persisted-index work.
## Contracts

A contract ([contracts.md](contracts.md)) is a JSON Schema document, and
references are not part of it: implementing a contract says nothing about
references, a referring sheet's contracts compose with its schema as before,
and consumer verification (both rungs) ignores references. A reference names a
sheet in *this* repository, which a contract consumer in another repository
does not have. Contract assertions about sheet-level structure are deferred
([deferred.md](../deferred.md#contract-assertions-beyond-record-shape)).

## Out of scope (v1)

Each is in [deferred.md](../deferred.md):

- Expanding a reference on read (returning the organization record in place of
  its title inside a query result). Following a reference explicitly is
  [above](#reading-through-a-reference).
- Cascade rules (`on delete` restrict / cascade / set-null). v1 is restrict-only.
- References across repositories or submodules. A [source](sources.md) is a
  branch whose objects are in this repository, reachable from the working
  branch through its reconcile commits; a repository that holds none of the
  source's objects is still out of scope.
- Reference checks at sync (merge runs the pass: [On merge](#on-merge)).
- Prefix-scoped references.

## Principles

**Inherited:**

- [Records carry their own path](../principles.md#records-carry-their-own-path) —
  its corollary for relations: a child keyed by its parent's handle holds that
  handle as a required field. A reference is the same idea for links that are
  not part of the path: the handle lives in the record, and the pass checks it
  names something.

**Local:**

- **Refuse at the write that breaks it, never the write that inherits it.** The
  pass checks the records a transaction writes and the targets it removes. It
  never fails a write (or a merge) because some other, untouched record already dangles:
  that is how a project adopts references on old data without a flag day, and
  why the whole-sheet check is a report, not a gate. The one widening: a
  transaction that changes the definitions (a referring sheet's config, or a
  target's) takes on every record those definitions govern, as adopting a
  contract does ([contracts.md](contracts.md#evolution)).
- **No sentinel values.** An empty string is a value like any other; "no
  reference" is an absent field. A sentinel would need a rule in every binding
  and every consumer, and the schema already says whether a field is required.
- **No cascades in the store.** A delete that would dangle is refused, and the
  caller decides what happens to the referrers, in the same transaction. A
  store that rewrites records the caller did not name makes commits nobody
  asked for.
