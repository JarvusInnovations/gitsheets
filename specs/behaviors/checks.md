# Behavior: Record Checks

## Rule

A sheet may declare **checks**: named JS expressions that must hold for a record to be written. A check sees **one record** and nothing else. It runs in the core's deterministic engine on every write, after the record's shape is known to be valid, and a failure is an ordinary validation failure naming the check.

Checks cover what a JSON Schema cannot say about a single record, a relation between its fields: a double-entry ledger whose transaction lines must sum to zero, an end date that must not precede a start date.

## Applies To

- [`.gitsheets/<sheet>.toml`](../concepts.md#sheet) — the `[[gitsheet.checks]]` array
- [behaviors/validation.md](validation.md) — where checks sit in the write pipeline
- [behaviors/contracts.md](contracts.md#checks) — a contract may carry checks
- [rust-core.md](../rust-core.md#determinism-rule-for-definition-snippets) — checks are definition snippets
- [api/sheet.md](../api/sheet.md) — `upsert`, `patch`, `willChange`, `validateRecord`, `checkRecords`
- [api/errors.md](../api/errors.md#validationissue) — `source: 'check'`

## Declaration

```toml
[[gitsheet.checks]]
name = "balanced"
expr = "lines.reduce((s, l) => s + l.amount, 0) === 0"
message = "lines must sum to zero"
```

| Key | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Identifies the check in issues. A letter, then letters, digits, `_` or `-`. Unique within the sheet's own list |
| `expr` | yes | A non-empty JS expression |
| `message` | no | What a failure says. Default: `check "<name>" failed` |

Checks are read from the committed config (or, for a transaction-bound sheet, the config in the transaction's tree), like every other sheet config key.

### Config errors

Each is `ConfigError` (`config_invalid`) at sheet open, naming the config and the check:

- `checks` is not an array of tables
- a missing or malformed `name`, or a name used twice in the list
- a missing, empty, or non-string `expr`
- an `expr` that does not compile
- a non-string or empty `message`
- any other key in the table

## Evaluation

- **Scope.** The expression is bound exactly as a [path-template expression](path-templates.md#expression-rendering) is: `with (record) { return (<expr>) }`. The record's top-level fields are in scope by name, and `record` names the whole record (a field called `record` hides it).
- **An absent field is an undefined name.** Naming it throws a `ReferenceError`, which fails the check. A check on an optional field tests for it first: `typeof ends === 'undefined' || ends >= starts`, or `record.ends === undefined || …`.
- **The result is taken as a boolean**, by ECMAScript `ToBoolean`: a truthy result passes, a falsy one (`false`, `0`, `NaN`, `''`, `null`, `undefined`) fails. This is how a query's `$pred` filter reads its result, so one expression means the same in both places.
- **A throw is a failure**, not an error of its own kind. The issue's message is the check's message followed by the thrown message: `lines must sum to zero (the check threw TypeError: …)`.
- **Values are what a definition snippet sees**: integers and floats are JS numbers (an integer beyond ±(2^53 − 1) loses precision), datetimes are `Date`s, and local time is UTC. Decimal fractions held as floats sum as floats (`0.1 + 0.2 !== 0.3`); hold money as integer minor units.
- **Determinism.** A check is a definition snippet under the [one determinism rule](../rust-core.md#determinism-rule-for-definition-snippets): no clock, no entropy, UTC, no locale. "Not in the future" cannot be a check. A call the realm forbids throws, so it fails the check, naming the call.
- **No runtime limit** applies, as for path expressions: an expression that does not terminate hangs the write.
- **Compiled once.** Each expression compiles once, when the sheet opens, into the sheet's engine, and the handle is reused for every record.

## When checks run

1. The record passes the effective JSON Schema. If it does not, checks do not run, so a check may rely on the shape the schema requires.
2. **Every** check runs; every failure is reported, not only the first.
3. The consumer's Standard Schema validator runs, if any. When it transforms the record, the schema and the checks run again on the result: what is written always satisfies both.

The record a check sees is the one the schema validated, with [generated ids](generated-ids.md) filled and [references](references.md#one-canonical-form) in their canonical form, but before canonical sorting. A check should not depend on the order of an array the sheet sorts.

| Path | Checks run |
| --- | --- |
| `upsert`, `patch`, and every command or API route built on them | yes |
| `willChange` / `willChangeAll`, Python `will_change` | yes: they throw what `upsert` would |
| `sheet.validateRecord(record)`, and `check <sheet> <file>` in both CLIs | yes |
| `validateRecord({ record, schema, checks })`, Python `validate_batch(…, checks=)` | the checks passed in |
| `sheet.checkRecords()`, `check <sheet>`, Python `check_records` | yes, over every existing record |
| `normalize` | yes, it re-upserts |
| A [rollup](rollups.md) record the core computes | yes, as its schema does |
| `normalizeRecord`, `pathForRecord` | no: neither validates |
| `repo.merge`, `repo.sync`, `migrateReferences` | no: they do not re-run the schema either |

A merge of two valid records can therefore produce one that fails a check (each side changed a different ledger line). `checkRecords` on the merged tree reports it, as it does for the schema ([merge.md](merge.md#the-merge)).

## Issues

A failure is `ValidationError` (`validation_failed`) with one issue per failing check:

```typescript
{ path: [], source: 'check', code: 'balanced', message: 'lines must sum to zero' }
```

`code` is the check's name and `path` is empty, since a check is about the record as a whole. A check a contract carries also sets `contract`. Issues come in evaluation order: each contract's checks in `implements` order, then the sheet's own, each list in its declared order. The CLIs and the HTTP API surface these like any other validation issue.

## Changing checks

Adding or changing a check neither rewrites nor re-validates existing records, exactly as a schema change does not. `check <sheet>` reports the records that fail it. Until they are fixed they stay readable, and the next write of each one is refused.

## One record only

A check never sees another record, another sheet, or the tree. A rule across records stays with the features that define when it is evaluated: [references](references.md) for "this names something that exists", [rollups](rollups.md) for totals over a partition, a [unique index](indexing.md) for uniqueness.

## Principles

**Local** — what the design rests on:

- **A check is a predicate on one record.** That is what makes it cheap to run on every write, identical in every binding, and portable inside a contract.

**Inherited** — project principles that bite here:

- [Declarative first](../rust-core.md#embedded-code-execution): use the JSON Schema for anything it can say. A check is the escape hatch for relations between fields.

## Coordinates with

- [behaviors/validation.md](validation.md)
- [behaviors/contracts.md](contracts.md)
- [behaviors/path-templates.md](path-templates.md)
- [rust-core.md](../rust-core.md)
