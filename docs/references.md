# References

A **reference** is a field whose values name records in another sheet of the same repository: a dataset's `organization` names an organization record, its `category` list names category records. A reference can also allow several target sheets (a note about an invoice *or* an estimate), and can point into a **source**: another branch, such as data a sync tool mirrors from an outside system, pinned by the working branch. gitsheets keeps references whole at commit. A write that points at nothing, or a delete that would leave something pointing at nothing, is refused.

## Declaring a reference

References are declared in the sheet's config, under the field's entry in `[gitsheet.fields]` (where `sort` rules live too), not inside the JSON Schema:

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
reference = { sheet = 'people' }
```

- `sheet` — the target sheet's name (`.gitsheets/<sheet>.toml`).
- `field` — optional. The target field whose value identifies a record. Leave it out to reference the target by its **key**: the record's path under the target's root, without the extension. For a target with `path = '${{ slug }}'` that is the slug, and looking it up costs one tree read.

A sheet may reference itself (a `mentor` field naming another person). A rollup sheet can be a target but cannot declare references, and neither side of a reference can be a markdown sheet's body field.

## One of several sheets

When a field may name a record of more than one sheet, declare the allowed `targets` instead of one `sheet`, and store each reference as a table naming its sheet and key:

```toml
# .gitsheets/notes.toml
[gitsheet.fields.subject]
reference = { targets = ['invoices', 'estimates'] }   # '*' allows any sheet of this tree
```

```toml
# notes/late-payment.toml
slug = "late-payment"

[subject]
key = "2026-014"
sheet = "invoices"
```

A list of references is an array of such tables (`[[links]]` sections). The table is plain TOML, so canonical normalization keeps it stable: keys sorted (`key`, `sheet`, `source`), the same bytes on every write. A table that names a sheet the field does not allow, has no `key`, or has an unknown key is refused like any unresolved reference. This replaces both an unchecked string such as `invoice:2026-014` and one field per possible parent.

### Only the parts the declaration leaves open

A value holds exactly the parts its declaration does not fix, and that is the one stored form:

| Declaration | Stored value |
| --- | --- |
| `{ sheet = 'people' }` or `{ source = 'crm', sheet = 'accounts' }` | `"a1"` |
| `{ targets = ['invoices', 'estimates'] }` or `['crm:*']` (one place) | `{ key = "a1", sheet = "accounts" }` |
| `{ targets = ['crm:*', 'invoices'] }` (several places) | `{ key = "a1", sheet = "accounts", source = "crm" }`; no `source` for a sheet of this tree |

There is no default source or sheet to fill in: an omitted part always has exactly one possible meaning. You may write the fixed parts anyway (`{ source = "crm", sheet = "accounts", key = "a1" }` into a field fixed on `crm:accounts`): they are checked and dropped on write. A fixed part that does not match is refused. `follow`, `usage` and every issue always report the full `{ source, sheet, key }`.

### Widening or narrowing a declaration

Changing `account` from `{ source = 'crm', sheet = 'accounts' }` to `{ targets = ['crm:accounts', 'erp:items'] }` changes how its existing values must be stored (`"a1"` becomes a table with `source = "crm"`). A commit that changes the config alone is refused, and its issues list every record to rewrite. Rewrite them in the same commit:

```bash
git sheet migrate-references deals ./deals.toml       # writes the config and rewrites the records
gitsheets-axi migrate-references deals ./deals.toml
```

```typescript
await repo.transact({ message: 'Widen deals.account' }, async (tx) => {
  tx.writeFile('.gitsheets/deals.toml', newConfig);
  await tx.sheet('deals').migrateReferences();         // returns the record paths rewritten
});
```

Narrowing is the same command in the other direction: the parts that become fixed are dropped.

## References into a source

A **source** is a branch whose records the working branch refers to without merging its files in. It is declared by name in `.gitsheets/sources/<name>.toml`, which says which ref to follow:

```toml
# .gitsheets/sources/crm.toml
[source]
description = "Contacts and accounts mirrored nightly from the CRM"
ref = "refs/heads/mirror/crm"
```

`ref` is a full ref name or a full commit id. `refs/heads/mirror/crm` also finds `refs/remotes/origin/mirror/crm` in a clone that has only the remote-tracking branch. A tag or a commit id makes a frozen import: once reconciled, it does not move again.

A reference names a source with `source` in its declaration, or in its table when the targets span places:

```toml
[gitsheet.fields.account]
reference = { source = 'crm', sheet = 'accounts' }   # value: an accounts key in crm

[gitsheet.fields.links]
reference = { targets = ['crm:*', 'invoices'] }       # tables; source = "crm" for crm records
```

A source reference resolves through the commit the source **stands at**: the one named by the nearest reconcile commit on the working branch's first-parent history. No branch is read at that point and no remote or network is used, so a reference means the same thing at every commit, and checking an old commit checks it against its own reconcile. A record added upstream does not resolve until the next reconcile.

### Reconciling

A source moves only by a **reconcile commit**. It takes the source commit as an additional parent, so the source's objects travel with the working branch and `git merge-base` finds what changed upstream since the last reconcile. It also carries a `Reconciled: crm=<commit>` trailer, which says which parent is which source. The working tree is otherwise untouched, and the source file is not rewritten.

```bash
git sheet reconcile crm                       # to what refs/heads/mirror/crm names now
git sheet reconcile crm=4f1c2e0               # an earlier commit of that ref
gitsheets-axi reconcile crm billing
git sheet reconcile erp=refs/heads/mirror/erp # first reconcile: declares erp, same commit
```

```typescript
await repo.reconcile(['crm']);
// or with record changes in the same commit:
await repo.transact({ message: 'Reconcile crm', reconcile: ['crm'] }, async (tx) => {
  await tx.sheet('deals').delete('acme-old');
});
```

An explicit commit must be on the declared ref's history; to follow a different branch, edit `ref` (an ordinary commit) and reconcile. A source already at the commit is left alone, and a reconcile that moves nothing commits nothing. gitsheets writes `Reconciled` trailers itself and refuses them from callers.

If the new commit no longer has a record that a working record references (upstream deleted it), the reconcile is refused with `reference_unresolved`, naming each referring record. Fix the referrers in the same reconcile, or pass `allowUnresolved: true` (`--allow-unresolved`) to land it anyway; the dangling references then come back in the result's `issues`, `check <sheet>` lists them, and the next write that changes one of them is refused until it is fixed.

When two branches both reconciled a source, `repo.merge` keeps the later commit and rechecks references. If neither commit is an ancestor of the other (the mirror was rewritten), the merge is refused.

`git sheet sources` lists each source with its ref and the commit it stands at. `git sheet sources --check` (`repo.checkSources()`) verifies a commit made by any means: every `Reconciled` trailer names an additional parent of a declared source, and no merge dropped a later reconcile.

### In a shallow clone

Sources are resolved only when something needs one. In a shallow clone you can read and query, write records with no source reference, write same-tree references, and rewrite records whose source references did not change (also when the record moves). Adding or changing a source reference, a whole-sheet check, `follow` or `usage` on a source, and reconcile need the history back to the nearest reconcile and the source commit. When those are missing you get one of two errors, never a silent "unresolved":

- `source_history_incomplete`: the history ends before a reconcile was found. Run `git fetch --deepen=<n>` (or `--unshallow`).
- `source_objects_missing`: the reconcile names a source commit this clone does not have. Run `git fetch <remote> <commit>`, or fetch the source branch.

## Reading through a reference

```typescript
const [acct] = await deals.follow('d1', 'account');      // { path, target: { source, sheet, key }, record }
const rec = await repo.readReference({ source: 'crm', sheet: 'accounts', key: 'a1' });
```

```bash
git sheet follow deals d1 account            # one JSON line per reference
gitsheets-axi follow deals d1 links
```

## Who refers to a record

`repo.referenceUsage({ source: 'crm', sheet: 'accounts' })` (`git sheet usage crm:accounts`) lists every record of the target sheet as unreferenced, referenced once, or referenced more than once, with the referring records. A sync tool uses it to prove it accounted for every mirrored record. It reads the target's keys from the tree listing and each working record's frontmatter once, so it stays linear on sheets of hundreds of thousands of records.

## What values mean

| Value in the record | Meaning |
| --- | --- |
| field absent (or `null` from a binding) | no reference; use the schema's `required` to demand one |
| a string or integer | one reference |
| an array | one reference per element; `[]` holds none |
| `""` | a value like any other: it must resolve |
| a float, boolean, date or table | refused: it cannot name a record |

With `field`, matching is exact (case-sensitive, no trimming), and a reference resolves when at least one target record has that value.

## What is checked, and when

The check runs when a transaction commits, against the tree it would commit:

- Every record the transaction **writes** must have every reference resolve.
- A target the transaction **deletes**, renames, or whose identifying field it changes must not still be referenced by any record.
- When the transaction changes a referring sheet's config or a target's config, every record of the referring sheet is checked.

Order inside the transaction does not matter: creating an organization and a dataset that names it in one transaction works, and so does renaming a category while rewriting every dataset that used it. Nothing cascades: to delete a target in use, change or delete its referrers in the same transaction.

Records a transaction does not touch are not checked, so references can be added to data that does not satisfy them yet; other writes keep working while you clean up.

A failure throws `ValidationError` with code `reference_unresolved`. Each issue has `source: 'reference'`, the field `path`, the referring `record` and `sheet`, the `target` sheet (and `targetSource` for a reference into a source), and the `value`:

```text
gitsheets: ValidationError: datasets/bus-routes: organization: "City of Philly" matches no organizations record (by title)
  code:   reference_unresolved
  issue:  organization: "City of Philly" matches no organizations record (by title) (reference) [datasets/bus-routes]
```

In a `repo.transact` the error comes from the commit, after the handler returns. A permissive `sheet.upsert` / `delete` commits immediately, so it throws there.

`repo.merge` (and `git sheet merge`) runs the same check on the tree it would land, against the branch merged into: a branch that deletes an organization merged with one that adds a dataset naming it is refused with `reference_unresolved`, and nothing moves. A dry run (`commit: false`, `--dry-run`) reports the issues instead. `repo.sync` and plain `git commit` do not run the check.

## Checking existing data

`sheet.checkRecords()` reports every schema failure, dangling reference and [duplicate in a unique field](unique-fields.md) among a sheet's committed records, writing nothing:

```typescript
const issues = await datasets.checkRecords();
for (const i of issues) console.log(`${i.record}: ${i.path.join('.')}: ${i.message}`);
```

From the command line:

```bash
git sheet check datasets           # one line per issue; exit 22 when there are any
gitsheets-axi check datasets       # VALIDATION_FAILED listing every issue
```

In Python, `gitsheets.check_records(git_dir, tree_ref, 'datasets')` returns the same issues as dicts.

To adopt references on an existing project: add the declarations, commit them, run the check, and fix what it lists.

## Cost

gitsheets is built for human-scale data, and so is this check. A commit in a repository with references reads the sheet configs. A write to a referring sheet parses the frontmatter of the records it changed, does one tree read per key reference, and reads a target's records once when references match on a `field`. Deleting or changing a target scans the referring sheets only when a value actually disappears. A source is resolved once per check, not per record, and only when a source reference must be checked: one walk back to the nearest reconcile (commit objects only; 23 ms for 3,000 commits), then the source commit's tree and sheet configs, kept for the check. A rewrite that leaves its source references unchanged resolves no source at all. Moving a source diffs each referenced source sheet between the two source commits.

## Not in v1

Expanding references inside query results, cascade rules, references to another repository, checks at sync, and per-prefix references are not supported yet. Contracts do not carry references. Reconciling and reading source records are not exposed over the HTTP API; its writes still validate source-qualified references.
