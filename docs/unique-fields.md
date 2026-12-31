# Unique fields

Declare `unique` on a field to say that no two records of the sheet hold the same value in it:

```toml
# .gitsheets/transactions.toml
[gitsheet]
root = 'transactions'
path = '${{ account }}/${{ created: YYYY/MM }}/${{ id }}'

[gitsheet.fields.id]
unique = true
```

The path is always unique, so a sheet filed at `${{ id }}` alone needs no declaration. Here the path holds more than the id, and one id could be filed under two months.

## What it does, and what it does not

| | |
| --- | --- |
| **The check verifies it** | `git sheet check <sheet>` reads the sheet and reports every duplicate. |
| **An index enforces it** | A sheet handle with a built unique index refuses a conflicting write. |
| **A plain write does neither** | It does no scan and does not fail. A duplicate stays until the next check finds it. |

## How values are compared

- A unique field holds a string or an integer. The check reports a record that holds anything else.
- The match is exact and typed: `"A"` is not `"a"`, and `"5"` is not `5`.
- A record without the field is not counted. Use the schema's `required` if every record must have it.
- The empty string is a value like any other. Leave the field out for "none".
- The rule covers one sheet in one tree, not other branches or [sources](references.md).

The field must be a top-level field, and not the body of a markdown sheet. `unique` must be `true` or `false`. A bad declaration is a `ConfigError` (`config_invalid`) when the sheet opens.

## Check it

```bash
git sheet check transactions
# chk/2026/01/tx-9: id: "tx-9" is held by 2 records: chk/2026/01/tx-9, chk/2026/02/tx-9
```

It exits 22 when there is any issue, and takes `--ref` to check another branch or an old commit. `gitsheets-axi check transactions` reports the same issues.

In code, a duplicate is one issue per value:

```typescript
const issues = await transactions.checkRecords();
for (const i of issues) {
  if (i.source === 'unique') console.log(i.path[0], i.value, i.records);
}
```

```python
issues = gitsheets.check_records(git_dir, "HEAD", "transactions")
duplicates = [i for i in issues if i["source"] == "unique" and "records" in i]
```

Run it after a sync, after a merge, and in CI. A merge can bring in a duplicate: each branch adds a record with the same value at a different path.

## Enforce it in a server

```typescript
const transactions = await repo.openSheet('transactions');
await transactions.defineUniqueIndexes();
```

From then on, `transactions.upsert(...)` and `transactions.patch(...)` throw `IndexError` (`index_unique_conflict`) instead of committing a duplicate. The call itself throws that error if the sheet already holds one, so run the check first.

Inside `repo.transact`, call it on the handle you write with, and keep that handle:

```typescript
await repo.transact({ message: 'import' }, async (tx) => {
  const sheet = tx.sheet('transactions');
  await sheet.defineUniqueIndexes();   // one read of the sheet
  for (const record of records) await sheet.upsert(record);
});
```

See [Secondary indices](recipes/secondary-indices.md) for lookups and costs.

## Adding it to a sheet that has data

1. Add `unique = true` and commit it. Existing records are not touched, and writes go on as before.
2. Run `git sheet check <sheet>`.
3. Repair what it lists. Then turn on `defineUniqueIndexes()`.

`unique` was not a known key before this release, and was ignored. If a config already has it, a value that is not a boolean now stops the sheet from opening.

## See also

- [`specs/behaviors/unique-fields.md`](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/behaviors/unique-fields.md)
- [Decision 0002](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/decisions/0002-facts-in-the-sheet-indexes-in-the-application.md): why the sheet states the fact and the application owns the index
