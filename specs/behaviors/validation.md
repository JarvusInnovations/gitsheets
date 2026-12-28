# Behavior: Validation

## Rule

Records are validated on every write through three stacked layers, in order:

1. **JSON Schema** — declared in `.gitsheets/<sheet>.toml`, **persisted with the data**. Framework-agnostic. The shape contract the repo carries. When the sheet declares contracts ([behaviors/contracts.md](contracts.md)), the effective schema at this layer is `allOf: [<each vendored contract>, <[gitsheet.schema]>]` — contract conformance is enforced here, by construction, on every write.
2. **Checks** _(optional)_ — named expressions over one record, declared in the sheet config (`[[gitsheet.checks]]`) and in its contracts, **persisted with the data**. They say what a schema cannot: relations between a record's fields. See [behaviors/checks.md](checks.md).
3. **Standard Schema** _(optional, consumer-supplied)_ — runs after the checks, **lives in consumer code**. Adds branded types, refinements, transforms.

A failure at any layer throws `ValidationError`. Validation runs synchronously inside `Sheet.upsert` / `Sheet.patch`, before any tree mutation. Issues arising from a contract branch of the `allOf` identify the contract by name, so a failing write says which obligation it violated.

## Applies To

- [`.gitsheets/<sheet>.toml`](../concepts.md#sheet) — `[gitsheet.schema]` block, `[[gitsheet.checks]]`, `implements` key
- [behaviors/checks.md](checks.md) — the check layer
- [behaviors/generated-ids.md](generated-ids.md) — values filled before validation
- [behaviors/contracts.md](contracts.md) — contract composition at the JSON Schema layer
- [behaviors/geometry.md](geometry.md) — geometry marks, `x-` annotations read by tooling
- [api/sheet.md](../api/sheet.md) — `upsert`, `patch`
- [api/repository.md](../api/repository.md) — `openSheet(name, { validator? })`
- [api/store.md](../api/store.md) — `openStore(repo, { validators? })`

## Template coherence

The persisted schema also gates the sheet's **path template**: at sheet open, every static field the template names must be in a top-level `required` list (local schema or a declared contract), else `ConfigError` (`config_invalid`) — no exemption list ([principles.md](../principles.md#records-carry-their-own-path)). See [behaviors/path-templates.md](path-templates.md#template-fields-must-be-schema-required).

## Why persisted and consumer layers

What gets persisted with the data vs. what lives in consumer code:

- **Persisted** — the _shape_ of records, and the relations between their fields that must hold whoever writes them. A consumer cloning the repo without consumer code should be able to introspect what records look like.
- **Consumer-side** — _which framework_ validates them. Zod, Valibot, ArkType — application choices.

JSON Schema is the standard for "describe the shape of this data," readable by every validation framework on the planet. Standard Schema is the modern runtime interface for "call any validator framework" without coupling to one.

## Persisted format

```toml
# .gitsheets/users.toml
[gitsheet]
root = 'users'
path = '${{ slug }}'

[gitsheet.schema]
type = 'object'
required = ['slug', 'email', 'fullName']
additionalProperties = false

[gitsheet.schema.properties.slug]
type = 'string'
pattern = '^[a-z0-9][a-z0-9-]{1,49}$'

[gitsheet.schema.properties.email]
type = 'string'
format = 'email'

[gitsheet.schema.properties.fullName]
type = 'string'
minLength = 1
maxLength = 120

[gitsheet.schema.properties.bio]
type = 'string'
maxLength = 10000
```

The `[gitsheet.schema]` block IS a JSON Schema, encoded in TOML. Top-level keys map straightforwardly: `type`, `required`, `additionalProperties`, `properties.<name>`, `format`, `pattern`, `minLength`, etc.

For nested objects: `[gitsheet.schema.properties.address]` declares the address property; `[gitsheet.schema.properties.address.properties.city]` declares its nested property. Deeply nested schemas can use the JSON-file escape hatch (see below).

## TOML conventions for JSON Schema

- **Top-level table:** `[gitsheet.schema]`
- **Properties:** `[gitsheet.schema.properties.<name>]`
- **Arrays of types:** `type = ['string', 'null']` (TOML supports arrays of strings cleanly)
- **Enums:** `enum = ['draft', 'active', 'archived']`
- **`$ref`:** prefer inline definitions for record-shape schemas. For shared schemas across sheets, `$ref` to a JSON file is permitted: `$ref = './schemas/address.schema.json'` resolves relative to the `.gitsheets/<sheet>.toml` (see [Schema files](#schema-files-ref-to-a-json-file)).
- **Escape hatch:** if `[gitsheet.schema]` is awkward in TOML for a complex schema, set `[gitsheet.schema]` to `{ $ref = './schemas/<sheet>.schema.json' }` and put the full schema in a JSON file alongside.

The single-TOML-file approach is the default. Use the escape hatch sparingly.

## Schema files (`$ref` to a JSON file)

A `$ref` whose value does not start with `#` names another schema document: a JSON file **in the same git tree the sheet config was read from**.

- **Where it resolves.** Against the tree path of the document that holds the `$ref`: the sheet config (`<root>/.gitsheets/<sheet>.toml`) for a `$ref` in `[gitsheet.schema]`, or the referencing file for a `$ref` inside a schema file. The tree is the one the config came from: the commit a sheet reads (default branch, `ref`, `at`), or, for a transaction-bound sheet, the transaction's tree (so a schema file written earlier in the same transaction counts, as a config written there does — [api/transaction.md](../api/transaction.md)). The working directory, the process's current directory, and the network are never consulted, so a schema file must be committed (or written in the transaction) to take effect, and every binding resolves it identically.
- **Supported forms.** A relative path, with or without a leading `./`, that may climb with `../` (`./schemas/item.schema.json`, `schemas/item.schema.json`, `../schemas/item.schema.json`), optionally followed by a JSON-Pointer fragment (`./defs.schema.json#/definitions/address`). It may appear anywhere a `$ref` may: the whole `[gitsheet.schema]` (the escape hatch) or any subschema. A schema file may itself `$ref` further files, resolved relative to its own location; cycles are fine.
- **Refused**, as `ConfigError` (`config_invalid`) at sheet open, naming the config and the `$ref`: a reference with a URI scheme (`https:`, `http:`, `file:`, `urn:`, …; gitsheets never fetches); an absolute path (`/schemas/x.json`); a path that climbs above the tree root; a file missing from the tree; a file that is not UTF-8 JSON (an object or a boolean schema).
- **Strict mode covers schema files.** Every loaded file is walked for unknown keywords exactly like `[gitsheet.schema]`; a typo in a schema file is `ConfigError` (`config_invalid`) naming the file.
- **Template coherence follows a root `$ref`.** Under Draft 7 a `$ref` replaces its siblings, so when `[gitsheet.schema]` is a `$ref`, the top-level `required` list the [template check](#template-coherence) reads is the referenced document's (following a chain of root-level `$ref`s).
- **Contracts are unchanged.** A contract document stays self-contained ([behaviors/contracts.md](contracts.md)); file refs belong to a sheet's own `[gitsheet.schema]`. A sheet with contracts composes them with its schema as before, and its schema's file refs resolve as above.

Every place a binding compiles a sheet's schema resolves file refs the same way, in the core: sheet open and every write; the Standard Schema path's JSON-Schema step; `check` (a working-tree file, and the whole-sheet check `sheet.checkRecords()` / `check <sheet>` / Python `check_records`, which resolve against the tree they read); `contracts adopt`. The standalone `validateRecord({ record, schema })` helper resolves file refs when given `schemaSource: { gitDir, treeRef, configPath }` (the repository, the tree or commit the schema was read from, and the config's tree path); without it, a schema holding a file ref is `ConfigError` (`config_invalid`) saying the schema's location is needed. The Python `validate_batch(schema, records, git_dir=, tree_ref=, config_path=)` primitive takes the same three values. Both also take `checks`, a list in the `[[gitsheet.checks]]` form, run on each record the schema passes ([behaviors/checks.md](checks.md)); a malformed one is `ConfigError` (`config_invalid`). Neither helper knows a sheet, so neither sees its contracts or its own checks unless given them: [`sheet.validateRecord(record)`](../api/sheet.md#sheetvalidaterecordrecord) validates against everything a sheet declares.

## Validation engine

- JSON Schema validation runs in the **Rust core** through the pure-Rust [`jsonschema`](https://docs.rs/jsonschema) crate (the bytes-authority: the `[gitsheet.schema]` block is persisted with the data, so every binding must enforce it identically). The schema is compiled once per sheet and reused. Draft 7 is pinned (matching the former `ajv` default meta-schema). A schema the crate can't build surfaces as a `ConfigError` (`config_invalid`).
- Standard formats are asserted (`email`, `date-time`, `uri`, `uuid`, etc.), matching the former `ajv-formats` behavior.
- **`strict: true` mode is enabled** — unknown JSON Schema keywords produce a `ConfigError` (`config_invalid`) at sheet-open time rather than silently being ignored. The `jsonschema` crate is lenient by itself, so the core walks the schema at compile and rejects any keyword outside the known Draft-07 vocabulary, restoring the former `ajv` `strict: true` guard. Record-level validation of valid schemas is at parity with the former `ajv` pass (validity + instance path + failing-keyword `code`).
- **`x-` keywords are annotations.** Any keyword beginning with `x-` is accepted wherever a keyword may appear (the root, a property, a nested subschema, `definitions`, a schema file, a contract document) and is never evaluated: it cannot change whether a record is valid, and the strict walk does not look inside its value. This follows the JSON Schema core specification's current draft, "Implicit annotation keywords": keywords beginning with `x-` are annotations that must not affect evaluation, while other unrecognized keywords must be refused, which strict mode keeps doing (`x_foo`, `X-foo` and `xfoo` are unknown keywords). gitsheets reads two of them as tooling marks, `x-ogc-role` and `x-gitsheets-role` ([behaviors/geometry.md](geometry.md)); they still change no validation result. Every binding compiles schemas in the core, so the rule holds identically everywhere.
- `$data` references (the non-default ajv extension that lets a schema reference another field's runtime value) are **disabled** in v1.0. A `[gitsheet.schema]` block containing `$data` will fail to compile with `ConfigError` (`config_invalid`) — the `jsonschema` crate rejects a `{ "$data": … }` object wherever a concrete keyword value (a number, string, etc.) is required. This is a deliberate hardening choice; if a consumer surfaces a real need, it can be re-enabled in a follow-up.

## Standard Schema layer

Consumers pass a [Standard Schema](https://standardschema.dev)–compatible validator:

```typescript
const sheet = await repo.openSheet('users', { validator: UserZodSchema });

// or via Store
const store = await openStore(repo, { validators: { users: UserZodSchema } });
```

The validator is called as:

```typescript
const result = await validator['~standard'].validate(record);
if (result.issues) { /* ValidationError */ }
else { record = result.value; }  // validator may transform
```

The transformed `result.value` (if the validator does coercion / transforms) becomes the record that gets written.

The Standard Schema layer is optional. Without it, only the persisted layers run.

### Type-level contract: no casts required

gitsheets' exported `StandardSchemaV1<Input, Output>` type (and every result/issue type it references) mirrors the [published Standard Schema v1 interface](https://standardschema.dev) **exactly** — including the `types` input/output metadata carrier on `~standard` and issue paths typed as `ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>`. Since Standard Schema is the advertised integration point, the contract is:

- A spec-compliant validator type (Zod v4, Valibot, ArkType, Effect Schema) **assigns directly** to `openSheet({ validator })` and to a `ValidatorMap` entry in `openStore({ validators })` — no `as` cast, no consumer-side wrapper.
- This is regression-guarded by a compile-time test that assigns real Zod v4 schemas without casts (any narrowing of the declared types that breaks spec-compliant assignability fails `type-check`).

([#237](https://github.com/JarvusInnovations/gitsheets/issues/237) — the previous hand-rolled subset declared issue path keys as `string | number`, which rejected spec-compliant validators whose declared paths use `PropertyKey`.)

## Order

1. Record arrives at `Sheet.upsert(record)` (or `Sheet.patch(query, partial)` after the merge step).
2. [Generated ids](generated-ids.md): on a create, a missing field that declares `generate` is filled. Everything after sees the filled record. On a content-typed sheet, a missing body is set to `''`, the value it will read back with ([content-types.md](content-types.md#upsert-with-a-body-less-record)).
3. JSON Schema validation — the effective schema (declared contracts composed via `allOf` with `[gitsheet.schema]`; see [behaviors/contracts.md](contracts.md)). On failure: `ValidationError` with all JSON Schema issues. No transform.
4. [Checks](checks.md) — each contract's, then the sheet's own. On failure: `ValidationError` with one issue per failing check. No transform.
5. Standard Schema validation (if configured). On failure: `ValidationError` with all Standard Schema issues. Record may be transformed; steps 3 and 4 then run again on the result, so the record written satisfies them.
6. Canonical normalization (see [behaviors/normalization.md](normalization.md)).
7. Path render + write.

Each `ValidationIssue` carries a `source` field identifying which layer raised it (`'json-schema'`, `'check'` or `'standard-schema'`; `'reference'` for the commit-time check below). Validation short-circuits: a layer runs only when the ones before it passed, so a thrown `ValidationError`'s `issues` array contains issues from the failing layer only. Use the `source` field to distinguish them in consumer code.

## References: the commit-time check

A field declared as a [reference](references.md) (`[gitsheet.fields.<field>].reference`) is not checked by any layer above. Whether a value names a record of another sheet depends on the whole tree the transaction would commit, so it is checked once, at commit, after the rollup pass: a failure is `ValidationError` with code `reference_unresolved` and issues of `source: 'reference'`. It is kept out of the JSON Schema on purpose: the schema is the per-record shape contract (and what a contract composes with), and strict mode rejects keywords it does not know.

## Migration of pre-v1.0 `[gitsheet.fields]` config

| Pre-v1.0 field | v1.0 placement | Notes |
| --- | --- | --- |
| `type: 'number' \| 'string' \| 'boolean'` | `[gitsheet.schema.properties.<name>].type` | Lossless |
| `enum: [...]` | `[gitsheet.schema.properties.<name>].enum` | Lossless |
| `default: <value>` | `[gitsheet.schema.properties.<name>].default` | Lossless |
| `sort: ...` | `[gitsheet.fields.<name>.sort]` (unchanged) | Stays — different concept (canonical normalization, not validation) |
| `reference: ...` | `[gitsheet.fields.<name>].reference` (unchanged) | Stays — a store-level rule, not shape ([references.md](references.md)). Not a pre-v1.0 key, but `migrate-config` keeps it like `sort` |
| `generate: ...` | `[gitsheet.fields.<name>].generate` (unchanged) | Stays — a write-time rule, not shape ([generated-ids.md](generated-ids.md)). Not a pre-v1.0 key; kept like `sort` |
| `trueValues: [...]`, `falseValues: [...]` | Moves to CSV-ingest helper | Validation-time boolean coercion was always CSV-input-specific; surfaced separately |

The `git sheet migrate-config <sheet>` CLI command (see [api/cli.md](../api/cli.md)) performs this migration. Lossless for the first three rows; emits a warning for the fourth pointing at the CSV-ingest helper. The written schema's `required` lists the path template's static fields, so the migrated config passes the open-time template check ([Template coherence](#template-coherence)).

## Schema inference

`git sheet infer <sheet>` scans existing records and writes a starter JSON Schema:

- For each property observed, takes the union of observed types
- For string properties, conservatively _omits_ `pattern` / `format` constraints (consumer adds these manually)
- For numbers, records observed min/max as a hint
- For arrays, records the element type
- `required` = fields present on every record ∪ the path template's static fields ([Template coherence](#template-coherence))

Output is a starting point. The user reviews and tightens before committing.

## Implication for the typed Store

When `openStore(repo, { validators })` is called:

- Each sheet's JSON Schema and checks run on every write
- If `validators[sheetName]` exists, that validator runs after them
- TypeScript types flow from the consumer's validator (Zod's `z.infer`, etc.)
- Sheets without a validator in the map type as `Sheet<Record<string, unknown>>` — JSON Schema still runs at runtime; only the TS type is loose

## Coordinates with

- [api/sheet.md](../api/sheet.md)
- [api/store.md](../api/store.md)
- [api/errors.md](../api/errors.md)
- [behaviors/normalization.md](normalization.md)
- [behaviors/references.md](references.md)
- [GitHub #130](https://github.com/JarvusInnovations/gitsheets/issues/130) — the implementation issue
- [GitHub #136](https://github.com/JarvusInnovations/gitsheets/issues/136) — the error taxonomy
