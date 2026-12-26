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

A list of references is an array of such tables (`[[links]]` sections). The table is plain TOML, so canonical normalization keeps it stable: keys sorted (`key`, `sheet`, `source`), the same bytes on every write. A table that names a sheet the field does not allow, has no `key`, or has an unknown key is refused like any unresolved reference. This replaces both an unchecked string such as `invoice:2026-014` and one field per possible parent. The one-sheet form above is the special case: the sheet is fixed by the declaration, so the value is just the key.

## References into a source

A **source** is a branch whose records the working branch refers to without merging its files in. It is declared by name in `.gitsheets/sources/<name>.toml`, which holds the commit of the source the working data was last reconciled to (the *pin*):

```toml
# .gitsheets/sources/crm.toml
[source]
commit = "4f1c2e0b9a7d6c5b4a3928170f6e5d4c3b2a1908"
description = "Contacts and accounts mirrored nightly from the CRM"
```

A reference names a source with `source` in its declaration or in its table:

```toml
[gitsheet.fields.account]
reference = { source = 'crm', sheet = 'accounts' }   # value: an accounts key in crm

[gitsheet.fields.links]
reference = { targets = ['crm:*', 'invoices'] }       # tables; { source = "crm", ... } for crm records
```

Resolution uses only the working commit: the pin in the source file, that commit's tree, the named sheet as *that* tree configures it, the key. No remote, no branch name, no network, so a reference means the same thing at every commit, and checking an old commit checks it against the source as pinned then. A record added upstream after the pin does not resolve until the pin moves.

### Reconciling

The pin moves only by a **reconcile commit**, which does three things together: it takes the source commit as an additional parent (so the source's objects travel with the working branch, and `git merge-base` finds what changed upstream since the last reconcile), it carries a `Reconciled: crm=<commit>` trailer (which parent is which source), and it writes the pin (so resolution needs no history walk). The working tree is otherwise untouched.

```bash
git sheet reconcile crm=refs/remotes/origin/mirror/crm
gitsheets-axi reconcile crm=refs/remotes/origin/mirror/crm billing=mirror/billing
```

```typescript
await repo.reconcile({ crm: 'refs/remotes/origin/mirror/crm' });
// or with record changes in the same commit:
await repo.transact({ message: 'Reconcile crm', reconcile: { crm: 'mirror/crm' } }, async (tx) => {
  await tx.sheet('deals').delete('acme-old');
});
```

The branch name is only used to find the commit; only the commit id is stored. A pin written any other way is refused at commit (`reconcile_invalid`).

If the new pin no longer has a record that a working record references (upstream deleted it), the reconcile is refused with `reference_unresolved`, naming each referring record. Fix the referrers in the same reconcile, or pass `allowUnresolved: true` (`--allow-unresolved`) to land the pin anyway; the dangling references then come back in the result's `issues`, `check <sheet>` lists them, and the next write to one of those records is refused until it is fixed.

`git sheet sources --check` (`repo.checkSources()`) verifies a commit made by any means: every `Reconciled` trailer names a parent and matches the pin, every moved pin is recorded, every pinned commit is an ancestor.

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

`sheet.checkRecords()` reports every schema failure and dangling reference among a sheet's committed records, writing nothing:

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

gitsheets is built for human-scale data, and so is this check. A commit in a repository with references reads the sheet configs. A write to a referring sheet parses the frontmatter of the records it changed, does one tree read per key reference, and reads a target's records once when references match on a `field`. Deleting or changing a target scans the referring sheets only when a value actually disappears. A source is resolved once per check, not per record: its pin, pinned tree and sheet configs are read on first use and kept. Moving a pin diffs each referenced source sheet between the two pinned trees.

## Not in v1

Expanding references inside query results, cascade rules, references to another repository, checks at sync, and per-prefix references are not supported yet. Contracts do not carry references. Reconciling and reading source records are not exposed over the HTTP API; its writes still validate source-qualified references.
