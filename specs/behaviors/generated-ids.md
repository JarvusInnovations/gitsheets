# Behavior: Generated Ids

## Rule

A field may declare that the core **generates** its value when a record is created. The value is made once, at write time, before validation and path rendering, and is ordinary data from then on: nothing recomputes it. A record that brings its own value keeps it, and an update never generates.

## Applies To

- [`.gitsheets/<sheet>.toml`](../concepts.md#sheet) — `[gitsheet.fields.<field>].generate`
- [api/sheet.md](../api/sheet.md) — `upsert`, `generateFields`, `willChange`, `pathForRecord`, `normalizeRecord`
- [behaviors/validation.md](validation.md#order) — generation precedes validation
- [behaviors/path-templates.md](path-templates.md) — the path may use the generated field
- [rust-core.md](../rust-core.md#generated-values-are-not-snippets) — why this is not a snippet

## Declaration

```toml
[gitsheet]
root = "notes"
path = "${{ id }}"

[gitsheet.fields.id]
generate = "microid"   # or "ulid"

[gitsheet.schema]
type = "object"
required = ["id", "title"]

[gitsheet.schema.properties.id]
type = "string"
```

`<field>` is a top-level field of the record. Several fields may each declare `generate`.

### Kinds

Both use Crockford base32 (`0123456789abcdefghjkmnpqrstvwxyz`), emitted in **lowercase**, and sort by creation time as strings.

| Kind | Length | Layout | Use |
| --- | --- | --- | --- |
| `ulid` | 26 | A standard ULID: 48 bits of Unix milliseconds, then 80 random bits | Ids that must not clash across independent writers |
| `microid` | 8 | 5 characters (25 bits) of whole minutes since `2020-01-01T00:00:00Z`, then 3 characters (15 bits) of randomness | Short ids people read and type, in a sheet that gains a few records a minute |

- Values made in the same millisecond (`ulid`) or minute (`microid`) are in random order among themselves.
- `microid` has 32,768 values per minute. Its clock runs from 2020 to October 2083.

### Config errors

`ConfigError` (`config_invalid`) at sheet open, naming the field:

- `generate` is not one of the kinds above
- the sheet has a persisted schema (its own or a contract's) and no document in it declares the field as a string: the property must appear in at least one document's top-level `properties`, and every document that gives it a `type` must allow `string`. A property given only as a `$ref` is accepted without following it. A sheet with no schema is not checked, like [template coherence](path-templates.md#template-fields-must-be-schema-required)
- the field also declares `reference`: a new id names nothing yet
- the field is the format's body field
- the sheet is a [rollup sheet](rollups.md): its records are derived

## When a value is generated

All of these must hold:

1. **The write creates a record.** It is not a create when the record was loaded from a path that still holds a record (the path annotation in Node, `previous_path` in Python), or when the record as given already renders to a path that holds one. The second case arises when the path does not use the generated field, for example `path = "${{ slug }}"` with a generated `id` beside it.
2. **The field is missing**: absent, `null` / `undefined` ([dropped at the boundary](normalization.md#null--undefined-handling)), or the empty string. Any other value is kept untouched, whatever its form.

So an upsert that replaces an existing record without its generated field is not given a new one. An upsert is a full replace: if the schema requires the field, the write fails as it would for any missing required field; otherwise the stored value is dropped. `patch` keeps it.

The field is filled before the JSON Schema runs, so a generated field may, and normally should, be in `required`. The path template then satisfies [template coherence](path-templates.md#template-fields-must-be-schema-required) with no exemption. A schema constraint the generated form cannot meet (a `pattern`, a `maxLength`) fails every create with an ordinary `ValidationError`.

When a write generates several fields, they share one clock reading.

## Clashes

**Within one tree a clash is never written.** When the path a new record renders to already holds a record, in the tree being written (records staged earlier in the same transaction included), the core draws new values and tries again, up to **128** times. Then the write fails with `TransactionError` (`id_generation_failed`, status 409) and nothing is staged. In practice that means a `microid` minute is almost used up, or the template uses only the part of the id that does not vary; for the first, the same write succeeds a minute later.

The same error is raised when:

- a consumer validator changed the record so that its path, free when the id was drawn, now holds a record. The validator has already seen the id, so the core does not swap it
- a record filled by `generateFields` finds its path taken when it is written
- the clock is outside the range a `microid` can encode, or the system gives no randomness

The check is on the **path**. A generated field the path does not use is not compared with other records; declare it [unique](unique-fields.md) if no two may match.

**Across branches a clash is a merge conflict**, never an overwrite. Two branches that each created a record at the same path are an add/add conflict on that path in plain `git merge`. In [`repo.merge`](merge.md#the-merge) both sides are field-merged against an empty base, so every field they hold with different values is a conflict and nothing is written under the default policy. (Two records that disagree on no field they share merge into one record holding the fields of both, as any two added records do.) Use `ulid` where branches create records independently and at volume.

## What the caller gets back

The write result holds the full record as written, the generated value included: `record` on Node's `UpsertResult`, and in Python on the dicts `Transaction.upsert`, `prepare_upsert` and `stage_upsert` return. The consumer validator also sees the filled record. In Node the returned record carries its path annotation, so passing it back to `upsert` is an update.

## Operations that do not generate

| Operation | On a record lacking the field |
| --- | --- |
| `sheet.pathForRecord` | Does not generate. A template that uses the field throws `PathTemplateError` (`path_render_failed`), as for any missing field |
| `sheet.normalizeRecord` | Does not generate; the field stays absent |
| `sheet.willChange` / `willChangeAll`, `will_change` | Do not generate. They run the write pipeline on the record as given: a `required` field that is missing is `ValidationError`, and a template that needs it is `path_render_failed` |
| `sheet.validateRecord` and `check <sheet> <file>` | Do not generate; the record is validated as given |
| `sheet.checkRecords` | Does not generate; an existing record missing a required field is reported |
| `repo.merge`, `repo.sync` | Do not generate |

A preflight that answered with a made-up id would describe a write that never happens. A caller that needs the id or the path before writing asks for it with [`sheet.generateFields(records)`](../api/sheet.md#sheetgeneratefieldsrecords): it returns each record with the values a create would fill, their paths clear of the read tree and of each other. Those records then go through `willChange` and `upsert` like any others, and `upsert` refuses one whose path has been taken since. The agent CLI's preflight and the HTTP API, which names each record's path in its commit, work this way.

## Time and randomness

Generation reads the system clock and the operating system's randomness, in the core. Both are injectable there, so tests are deterministic and the bindings can be compared: the same clock, entropy and records give the same ids, paths and bytes in Node and Python. The binding hooks for this (`idClockMs` / `idEntropy` on Node's `CoreTransaction.begin`, `id_clock_ms` / `id_entropy` on Python's) are test-only and carry no compatibility promise.

A generated value is not a definition snippet and never enters the JS realm, which keeps no clock and no entropy ([rust-core.md](../rust-core.md#generated-values-are-not-snippets)).

## Not included

Sequential or counter ids, which are unsafe across branches ([deferred.md](../deferred.md#sequential-or-counter-ids)). A contract does not carry `generate`: like `sort` and `reference` it is the producer's own field config, and a consumer sees only the resulting string.

## Principles

**Inherited** — project principles that bite here:

- [Records carry their own path](../principles.md#records-carry-their-own-path) — the id is stored in the record, so the path stays a pure function of the stored record.

## Coordinates with

- [behaviors/validation.md](validation.md)
- [behaviors/transactions.md](transactions.md)
- [behaviors/merge.md](merge.md)
- [api/errors.md](../api/errors.md)
