# Behavior: References

## Rule

A sheet may declare that a field **references** records in another sheet of the
same repository. Every value of a reference field names a record of the
**target** sheet, and gitsheets keeps that true at commit: a transaction, or a
merge, whose resulting tree would leave a written record pointing at nothing,
or would take away a target that a record still points at, is refused with a
`ValidationError` (`reference_unresolved`) naming the field, the value, and the
target sheet. Nothing cascades.

A reference is a **store-level rule**, not a shape rule. It is declared in the
sheet's config next to the schema, never inside the JSON Schema, and it is
checked against the whole tree a transaction would commit, not against one
record in isolation.

## Applies To

- [`.gitsheets/<sheet>.toml`](../concepts.md#sheet) — `[gitsheet.fields.<field>].reference`
- [behaviors/transactions.md](transactions.md) — the commit-time reference pass
- [behaviors/merge.md](merge.md) — the same pass before a merge moves a branch
- [behaviors/validation.md](validation.md) — references are the commit-time check after the per-write layers
- [api/sheet.md](../api/sheet.md) — `sheet.checkRecords()`
- [api/cli.md](../api/cli.md), [api/axi.md](../api/axi.md) — whole-sheet `check <sheet>`
- [api/python-binding.md](../api/python-binding.md) — `check_records`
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
```

`reference` is a key of the field's entry in `[gitsheet.fields]`, the table the
config already uses for per-field rules that are not record shape (`sort`, a
normalization rule, lives there too). The table form
`[gitsheet.fields.organization.reference]` with `sheet = …` / `field = …` lines
is the same TOML and equally valid.

| Key | Required | Meaning |
| --- | --- | --- |
| `sheet` | yes | The target sheet's name: a config at `.gitsheets/<sheet>.toml` beside this one. |
| `field` | no | The target field whose value identifies a target record. Omitted: the target's **key** (below). |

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

- `reference` is a table holding `sheet` (a non-empty string) and optionally
  `field` (a non-empty string), and no other key.
- The field is a top-level record field (the `[gitsheet.fields]` key is a field
  name, as for `sort`). Dotted paths into nested tables are not references.
- `sheet` names a config present in the same `.gitsheets/` directory of the
  tree the sheet opens from. Its config must parse. It may be the referring
  sheet itself (a parent link).
- Neither the referring field nor the target `field` may be the body field of a
  content-typed sheet ([content-types.md](content-types.md)): references are
  read from frontmatter, without loading bodies.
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
does not require the target field to be unique (declare a unique index, or a
schema rule, where that matters).

**Value shapes in the referring record:**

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
   records.
2. **Removed targets.** For every target record the transaction deleted or
   changed, the value that identified it before (its key, or its old `field`
   value) is looked up in the resulting tree. If nothing identifies that value
   any more, every record of every sheet that references this target (by the
   same key or field) is scanned, and any record still holding the value fails
   the commit. Deleting a target, renaming it (a key change is a delete plus an
   add), or editing its identifying field are all covered.
3. **Changed definitions.** When the transaction changes the config of a
   referring sheet or of one of its targets, or there is no first parent (an
   orphan or the first commit), every record of that referring sheet is
   checked as in step 1.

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
| `target` | The target sheet |
| `value` | The unresolved value, as a string |
| `message` | e.g. `"City of Philly" matches no organizations record (by title)`, or for a removed target `"Health" is still referenced; the categories record it named (by name) was removed or changed` |

The error message is the first issue as `<sheet>/<record>: <field path>: <message>`, followed by the count of further issues.

### On merge

`repo.merge` ([merge.md](merge.md)) runs the same pass before it moves a
branch, because each side passed at its own commits but the combination can
dangle: one side deletes a target, the other adds a referrer. The pass runs on
the tree the branch would hold (the merged tree; for a fast-forward, or a
merge commit that refuses one, `theirs`' tree) and compares it with `ours`'
tree, as a transaction compares with its first parent. So, relative to
`ours`:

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

`sheet.checkRecords()` ([api/sheet.md](../api/sheet.md#sheetcheckrecords)) reads
every record of the sheet at the sheet's snapshot and returns the issues: each
record against the sheet's effective JSON Schema, and every reference of every
record against the same snapshot. It writes nothing and never throws for a bad
record. The schema is the one the sheet opened with, so its file `$ref`s resolve from
the same tree ([validation.md § Schema files](validation.md#schema-files-ref-to-a-json-file)).
This is how a project adopts references on existing data: declare
them, run the check, fix what it lists. The CLIs expose it as `check <sheet>`
with no file ([api/cli.md](../api/cli.md#git-sheet-check-sheet-file),
[api/axi.md](../api/axi.md#check)), and Python as `check_records`
([api/python-binding.md](../api/python-binding.md)).

## Cost

gitsheets is for human-scale data, and this check is built for that. Per
committing transaction, only when some sheet in the tree declares references:

- **Config scan.** Every sheet config under `.gitsheets/` is read to find the
  declarations (configs that do not contain the word `reference` are skipped
  without parsing). The rollup pass does the same.
- **A write to a referring sheet.** One tree diff of that sheet's root against
  the first parent; for each changed record, its frontmatter is parsed. Each
  key lookup is one tree-entry read. The first `field` lookup against a target
  reads every target record's frontmatter once and keeps the values for the
  rest of the pass; for a catalog of a few hundred datasets and dozens of
  organizations that is dozens of small reads.
- **A change to a target sheet.** One tree diff of the target's root. Only when
  an identifying value actually disappears is each referring sheet read in
  full (frontmatter only), once per pass however many values disappeared.
- **Nothing else.** A transaction that touches no referring sheet and no target
  costs the config scan.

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
  its title).
- Cascade rules (`on delete` restrict / cascade / set-null). v1 is restrict-only.
- References across repositories or submodules.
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
