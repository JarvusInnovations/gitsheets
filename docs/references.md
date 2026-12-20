# References

A **reference** is a field whose values name records in another sheet of the same repository: a dataset's `organization` names an organization record, its `category` list names category records. gitsheets keeps references whole at commit. A write that points at nothing, or a delete that would leave something pointing at nothing, is refused.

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

A failure throws `ValidationError` with code `reference_unresolved`. Each issue has `source: 'reference'`, the field `path`, the referring `record` and `sheet`, the `target` sheet, and the `value`:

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

gitsheets is built for human-scale data, and so is this check. A commit in a repository with references reads the sheet configs. A write to a referring sheet parses the frontmatter of the records it changed, does one tree read per key reference, and reads a target's records once when references match on a `field`. Deleting or changing a target scans the referring sheets only when a value actually disappears.

## Not in v1

Expanding references on read, cascade rules, references to another repository, checks at sync, and per-prefix references are not supported yet. Contracts do not carry references.
