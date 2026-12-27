# Record checks

A JSON Schema describes each field. It cannot say how the fields of one record relate: that the lines of a double-entry transaction sum to zero, or that an end date does not precede a start date. A **check** can. It is a named JavaScript expression over one record that must hold for the record to be written.

```toml
# .gitsheets/ledger.toml
[gitsheet]
root = 'ledger'
path = '${{ id }}'

[[gitsheet.checks]]
name = "balanced"
expr = "lines.reduce((s, l) => s + l.amount, 0) === 0"
message = "lines must sum to zero"

[gitsheet.schema]
type = 'object'
required = ['id', 'lines']

[gitsheet.schema.properties.lines]
type = 'array'
items = { type = 'object', required = ['amount'], properties = { amount = { type = 'integer' } } }
```

| Key | | |
| --- | --- | --- |
| `name` | required | Names the check in errors. A letter, then letters, digits, `_` or `-`; unique in the sheet |
| `expr` | required | The expression |
| `message` | optional | What a failure says. Default: `check "<name>" failed` |

A malformed check, or an expression that does not compile, is `ConfigError(config_invalid)` when the sheet opens.

## Writing an expression

- The record's top-level fields are in scope by name, as in a [path template](path-templates.md) expression. `record` is the whole record.
- A truthy result passes. A falsy one (`false`, `0`, `''`, `null`, `undefined`, `NaN`) fails, as in a `$pred` filter.
- **Naming an absent field throws**, and a throw is a failure whose message includes what was thrown. Test for an optional field first: `typeof ends === 'undefined' || ends >= starts`.
- Datetimes are `Date`s in UTC. Compare with `<`, `>=`, or `.getTime()`.
- Hold money as integer minor units. Floats add as floats, and `0.1 + 0.2` is not `0.3`.
- There is no clock and no randomness, so the same record always gets the same answer, in Node and in Python. "Not in the future" cannot be a check.
- A check sees **one record**. For "this names something that exists" use a [reference](references.md); for totals over many records, a [rollup](recipes/rollups.md).

Say everything the JSON Schema can say in the schema, and use a check for the rest.

## When checks run

After the JSON Schema passes and before your Standard Schema validator. A check can therefore rely on the shape the schema requires. If your validator transforms the record, the schema and the checks run again on the result.

They run on every write (`upsert`, `patch`, `normalize`, and the CLIs and HTTP API built on them) and on `willChange`. Every failing check is reported, in one `ValidationError`:

```typescript
{ path: [], source: 'check', code: 'balanced', message: 'lines must sum to zero' }
```

`code` is the check's name. `path` is empty, because the check is about the whole record.

`repo.merge` and `repo.sync` do not re-validate records, so two valid edits can merge into a record that fails a check. Run the whole-sheet check on the result.

## Existing records

Adding or changing a check rewrites nothing and blocks no read. Find the records that fail it with:

```console
$ gitsheets check ledger
2026-014: <root>: lines must sum to zero
```

or `sheet.checkRecords()`, or `gitsheets.check_records(...)` in Python. The next write of a failing record is refused until it is fixed.

To validate a record without writing it, use `sheet.validateRecord(record)`.

## In a contract

A [contract](contracts.md) can carry checks beside its schema keywords, so the rule travels with the shape:

```json
{
  "$id": "https://example.com/ledger/v1",
  "type": "object",
  "required": ["id", "lines"],
  "checks": [
    {
      "name": "balanced",
      "expr": "lines.reduce((s, l) => s + l.amount, 0) === 0",
      "message": "lines must sum to zero"
    }
  ]
}
```

A sheet that implements it runs the contract's checks and then its own; an issue from a contract's check sets `contract`. The same name in a contract and in the sheet is fine. Checks are part of the document: they count toward its [canonical hash](contracts.md#verifying-the-consumer-side), `contracts adopt --sheet` refuses while an existing record fails one, and `contracts verify` and structural verification run them.

A gitsheets version older than checks refuses a contract that carries them, because `checks` is an unknown keyword to it.

## See also

- [`specs/behaviors/checks.md`](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/behaviors/checks.md) — authoritative spec
- [Validation](validation.md) — the whole write pipeline
