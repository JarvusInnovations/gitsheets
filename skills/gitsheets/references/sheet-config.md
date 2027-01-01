# gitsheets sheet config reference

A sheet is declared by a TOML file at `.gitsheets/<sheet-name>.toml` in the data repo. The file holds the sheet's identity (root, path template), validation (schema), per-field rules (sort), and optional storage format (TOML / markdown / mdx).

## Table of contents

- [Minimal config](#minimal-config)
- [Top-level `[gitsheet]`](#top-level-gitsheet) — root, path, title
- [Path template syntax](#path-template-syntax) — `${{ field }}`, expressions, recursive `**`
- [Record titles: `title`](#record-titles-title) — a human label for each record
- [`[gitsheet.schema]`](#gitsheetschema) — JSON Schema validation
- [`[gitsheet.fields.<name>]`](#gitsheetfieldsname) — per-field rules (sort, reference)
- [`[gitsheet.format]`](#gitsheetformat) — TOML (default) / markdown / mdx
- [Body field collision](#body-field-collision) — markdown sheets
- [`[gitsheet.rollup]`](#gitsheetrollup) — rollup sheets (stored per-partition aggregates)
- [Common patterns](#common-patterns)
- [Template fields must be schema-required](#template-fields-must-be-schema-required)
- [Validation behavior](#validation-behavior)
- [Canonical normalization](#canonical-normalization)

## Minimal config

```toml
[gitsheet]
root = 'users'
path = '${{ slug }}'
```

That's it. Records live at `users/<slug>.toml`. No validation, no normalization rules, default TOML format.

## Top-level `[gitsheet]`

| Key | Type | Notes |
| --- | --- | --- |
| `root` | string | Sub-directory under the data root where this sheet's records live. Required. |
| `path` | string | Path template — see below. Required. Non-empty string. |
| `title` | string | Title template: what to call a record when showing it to a person. Same syntax as `path`. Optional — see [Record titles](#record-titles-title). |

The sheet's full storage location is `<data-root>/<root>/<rendered-path>.<ext>`, where:

- `<data-root>` comes from the CLI `--root` flag or `GITSHEETS_ROOT` (default: repo root)
- `<root>` is from this config
- `<rendered-path>` is the result of evaluating the path template against the record
- `<ext>` is `.toml`, `.md`, or `.mdx` depending on `[gitsheet.format]`

## Path template syntax

Templates render record paths from record fields. The template is a string with one or more components separated by `/`. Each component can mix literal text with field references and expressions.

### Field reference: `${{ field }}`

```toml
path = '${{ slug }}'                          # → users/jane
path = '${{ domain }}/${{ username }}'        # → users/af.mil/jane
path = '${{ year }}-${{ slug }}'              # → posts/2024-hello-world
```

A field reference must evaluate against the record. If the field is missing or `undefined`, the render fails (`PathTemplateError`).

Fields render as strings: strings as-is, numbers as JS `String(n)` would (`1.5`, `100000000000000000000`, `1e+21`), booleans as `true`/`false`. A datetime, array, or table is un-renderable — put a date in a path with a date bucket (below) or an expression.

### Expressions: `${{ <js-expression> }}`

Any JavaScript expression is allowed. Bare identifiers resolve from the record:

```toml
path = '${{ slug.toLowerCase() }}'                  # → 'janedoe'
path = '${{ id || legacy_id }}'                     # fallback to legacy_id when id missing
```

Expressions run in the core's embedded JS engine (on every binding — never in your Node process), in a deterministic realm: no `Date.now()`, `Math.random()`, or argument-less `new Date()`, and local-time `Date` methods read UTC. Expressions that throw `ReferenceError` for a missing identifier are treated as "un-renderable" (so queries with partial fields can walk the tree). Other thrown errors fail the render with `PathTemplateError` (`path_render_failed`).

**Don't use expressions to partition by date** (`${{ publishedAt.getUTCFullYear() }}/…`). Use the declarative date-bucket form below — it's shorter, timezone-safe by construction, and it's the only form whose queries can be range-pruned.

### Date-bucket partitioning: `${{ field: FORMAT }}` (v2.4+)

The idiomatic way to partition records by time. A field name, a colon, and one of a **closed set** of formats:

```toml
path = '${{ publishedAt: YYYY/MM/DD }}/${{ slug }}'   # posts/2026/03/09/hello.toml  (day partitions)
path = '${{ publishedAt: YYYY/MM }}/${{ slug }}'      # posts/2026/03/hello.toml     (month partitions)
path = '${{ publishedAt: YYYY }}/${{ slug }}'         # posts/2026/hello.toml        (year partitions)
path = '${{ publishedAt: YYYY/WW }}/${{ slug }}'      # posts/2026/11/hello.toml     (ISO-week partitions)
path = '${{ day: YYYY/MM/DD }}'                       # rollups/2026/03/09.toml      (bucket IS the identity — daily rollups)
```

| Format | Segments | Notes |
| --- | --- | --- |
| `YYYY` | calendar year | |
| `YYYY/MM` | year / month | `MM` zero-padded |
| `YYYY/MM/DD` | year / month / day | `MM`, `DD` zero-padded |
| `YYYY/WW` | ISO week-based year / ISO week | the `YYYY` here is the ISO **week-year**: 2027-01-01 renders `2026/53`; 2024-12-30 renders `2025/01` |

Rules worth knowing:

- **One token expands to multiple real directory levels** (`YYYY/MM/DD` is three), so the token must stand alone in its segment — `posts-${{ d: YYYY }}` is a `ConfigError`. It can sit anywhere in the template, including as the entire path.
- **UTC always.** Offset datetimes convert to UTC before the date parts are read; offset-less values are taken at face value. The same record renders the same path on every host — the bug class `getFullYear()` invites.
- **Accepted values**: `Date`s, TOML datetime / local-datetime / local-date, and ISO 8601 strings (`2026-03-09`, `2026-03-09T12:00:00Z`, `…-05:00`). Anything else (a number, an unparseable string) fails the write with `PathTemplateError`; a *missing* field is un-renderable like any other missing path field.
- **Anything outside the four formats** (`YYYY-MM`, `MM/DD`, `YYYY/MM/DD/HH`) is `ConfigError('config_invalid')` at sheet-open. Needs beyond the set (hour buckets, quarters) fall back to the expression form, but then nothing prunes.
- Pair it with a schema: `[gitsheet.schema.properties.publishedAt] type = 'string' format = 'date-time'` so the field is validated and normalized as a datetime. Without a schema, a JSON upsert stores the ISO string as a string (which still buckets correctly, but range filters then compare lexicographically rather than as instants).

### How queries use the template

A query that supplies path-template fields reads only the matching subtrees instead of every record — this is what makes partitioned sheets scale. On a date-bucketed sheet:

- **Equality** on the bucket field (`{ publishedAt: new Date('2026-03-09T12:00:00Z') }`) descends the exact `2026/03/09/` partition.
- **A range** on the bucket field (`{ publishedAt: { $gte: '2025-11-20', $lt: '2026-02-03' } }`) walks only the partitions between the bounds — whole years / months / days outside the range are never opened. See `api.md` → "Range filters" for the operator grammar, `axi.md` for the `--filter 'publishedAt>=2025-11-20'` form.
- **Absent** from the query → the bucket segments are wildcards (full walk, still correct).

Ranges prune **only** on bucket components. A `${{ year }}` string field or an expression component doesn't order like its directory names, so a range on it still filters correctly but reads every record.

### Multi-variable segments

Multiple references in one component are supported (this was fixed in v1.0 — earlier versions choked on it):

```toml
path = '${{ year }}-${{ month }}/${{ slug }}'      # → posts/2024-05/hello-world
```

### Recursive: `**`

A component of `**` matches arbitrary tree depth. Useful for free-form folder hierarchies that don't constrain a structured field:

```toml
path = '**/${{ slug }}'                            # any depth, slug as the leaf name
```

Only the leaf component is a record file; intermediate `**` matches subdirectories.

### Invalid characters

Per the spec, rendered segments reject Windows-invalid characters: `< > : " | ? *` and control chars (0x00–0x1f). For non-recursive segments, `/` is also rejected (preventing accidental path-structure expansion). Recursive segments allow `/`.

## Record titles: `title`

```toml
path  = '${{ slug }}'
title = '${{ last_name }}, ${{ first_name }}'   # → "Hollowbrook, Ines"
```

- Same grammar and expressions as `path`. A label, **not a key**: never unique-checked, never used to find a record.
- A record's title is the first that gives text: the `title` template; on a markdown sheet, the `# heading` the body *opens* with; the record's key. A blank or un-renderable template (one missing or empty field is enough) falls through — it never errors on a record.
- Don't set `title = '${{ slug }}'` or repeat the H1: the fallbacks already do that.
- With a schema, a plain `${{ field }}` must be declared (`properties` or `required`); it need not be required. An undeclared one is `ConfigError` at open. Expressions are exempt.
- A bare date field has no text form: use a bucket (alone between `/`s) or an expression.
- Issues and merge conflicts carry it as `title`, beside the key; `message` never holds it.
- Not `[gitsheet.format].title`, which copies a markdown body's first H1 into a record field.
- Read with `sheet.titleOf(record)`, `sheet.titles()`, `sheet.titleFields()`; `git sheet query|read --title`; in a browser, `createTitler` from `gitsheets/title`, or `createSandboxedTitler` when its `needsSandbox` is true (the template has an expression). A template of plain fields and date buckets is the cheaper one to edit against.

## `[gitsheet.schema]`

A standard JSON Schema validated on every write. Validation runs in this order:

1. JSON Schema (this block) via the Rust core's `jsonschema` validator (Draft-07, formats asserted, strict — an unknown/typo'd keyword fails to compile with `ConfigError('config_invalid')` at sheet-open)
2. Standard Schema (consumer-supplied via `openSheet({validator})` or `openStore({validators})`) — Zod, Valibot, ArkType, Effect Schema

The Standard Schema layer can **transform** the record; the transformed value is what gets normalized and written.

```toml
[gitsheet.schema]
type = 'object'
required = ['slug', 'email']

[gitsheet.schema.properties.slug]
type = 'string'
pattern = '^[a-z0-9-]+$'

[gitsheet.schema.properties.email]
type = 'string'
format = 'email'

[gitsheet.schema.properties.accountLevel]
type = 'string'
enum = ['user', 'staff', 'admin']
default = 'user'
```

Notes:

- `$data` references (a schema referencing another field's runtime value) are **disabled** — a `[gitsheet.schema]` containing `$data` fails to compile with `ConfigError('config_invalid')`.
- Reads don't validate. Only writes.
- Default values from `default:` apply on write if the field is unset.
- **Annotations and geometry**: any keyword beginning with `x-` is an annotation, accepted anywhere and never evaluated. Mark a record's geometry on a top-level property: `x-ogc-role = 'primary-geometry'` (optionally `format = 'geometry-point'` etc.) on a GeoJSON field, or `x-gitsheets-role = 'latitude'` / `'longitude'` on two number fields. Ranges and shapes stay ordinary schema (`minimum`/`maximum`, a geometry subschema). Enables `query --format=geojson` / `sheet.queryGeoJSON()`.

## `[[gitsheet.checks]]`

Rules between the fields of **one record** that JSON Schema cannot express:

```toml
[[gitsheet.checks]]
name = 'balanced'
expr = 'lines.reduce((s, l) => s + l.amount, 0) === 0'
message = 'lines must sum to zero'    # optional
```

- A JS expression bound like a path-template expression: top-level fields by name, `record` for the whole. Truthy passes. A throw fails, and naming an absent field throws: write `typeof ends === 'undefined' || ends >= starts`.
- Runs after the JSON Schema passes and before the Standard Schema validator. Every failing check is an issue with `source: 'check'`, `code: <name>`, `path: []`.
- Deterministic: no clock, no randomness, UTC. No other record is visible (use `reference` or a rollup).
- Changing a check rewrites nothing; `gitsheets check <sheet>` lists the records that fail it.
- A contract may carry the same list in a top-level `checks` array.

## `[gitsheet.fields.<name>]`

Per-field rules that are not record shape. Independent of `[gitsheet.schema]`. Three keys: `sort` (array order on write), `reference` (the field names records of another sheet, of one of several sheets, or of a sheet in a named source; checked at commit) and `generate` (fill an id on create).

### `generate`

```toml
[gitsheet.fields.id]
generate = 'microid'   # 8 chars, minute + 15 random bits; or 'ulid', 26 chars
```

- Filled only when a write creates a record whose field is absent, `null` or `""`, before validation and path rendering, so keep the field in `required` with `type = 'string'`. A supplied value is kept; an update never generates.
- `upsert` returns the full record (`result.record`). Upserting the same id-less input twice creates two records.
- `willChange` / `pathForRecord` / `normalizeRecord` do not generate; `sheet.generateFields(records)` gives ids ahead of a write.
- A taken path is drawn again; running out is `TransactionError('id_generation_failed')`. Across branches a clash is a merge conflict: use `ulid` where branches create independently.
- No sequential ids, by design: two branches would pick the same number.

### `reference`

```toml
[gitsheet.fields.organization]
reference = { sheet = 'organizations', field = 'title' }   # matches organizations' `title`

[gitsheet.fields.maintainer]
reference = { sheet = 'people' }                          # by key: the record path under people's root (the slug for `${{ slug }}`)
```

- A string or integer is one reference; an array is one per element; an absent field is none; `""` must resolve like any value.
- Checked when a transaction commits, against the resulting tree: records it writes must resolve; a target it deletes, renames or re-identifies must not still be referenced. Failure: `ValidationError` code `reference_unresolved`, issues with `source: 'reference'`, `record`, `sheet`, `target`, `value`. No cascades: rewrite the referrers in the same transaction.
- Untouched records are not checked, so references can be added over existing data; `sheet.checkRecords()` / `gitsheets check <sheet>` (no file) lists what dangles.
- Never put a reference in `[gitsheet.schema]` — strict mode rejects unknown keywords. `repo.merge` runs the check; sync and plain `git commit` don't.

**Several possible targets** — never one field per possible parent, never an unchecked string like `"invoice:2026-014"`:

```toml
[gitsheet.fields.subject]
reference = { targets = ['invoices', 'estimates'] }   # also '*' (any sheet), 'crm:accounts', 'crm:*'
```

A value holds **exactly the parts the declaration leaves open**, one canonical form, no default among alternatives:

| Declaration fixes | Value |
| --- | --- |
| source and sheet (`{ sheet }`, `{ source, sheet }`) | bare key `"a1"` |
| one place (`['invoices', 'estimates']`, `['crm:*']`) | `{ sheet, key }` |
| several places (`['crm:*', 'invoices']`, `['crm:*', 'erp:items']`) | `{ source, sheet, key }`; no `source` for a sheet of this tree |

A list is an array of them (`[[links]]`). Fixed parts given on input are checked and dropped on write; a mismatching one is `reference_unresolved`, as are a disallowed sheet, a missing `key`, an unknown key. Reads (`follow`, `usage`, issues) always give the full `{ source, sheet, key }`. **Widening or narrowing** a declaration changes the stored form: the config change alone is refused naming the records; rewrite them in the same commit with `tx.sheet(name).migrateReferences()` after `tx.writeFile(config)`, or `git sheet migrate-references <sheet> <config-file>` / `gitsheets-axi migrate-references …`.

**Sources** — records on another branch (a mirror a sync tool maintains), never resolved by branch name:

- Declared in `.gitsheets/sources/<name>.toml`: `[source]` with `ref` (the channel: a full ref like `refs/heads/mirror/crm`, or a tag or full commit id for a frozen import) and optional `description`. No commit is stored there. Name: letters, digits, `_ . -`. `refs/heads/<b>` also finds `refs/remotes/origin/<b>`.
- Referenced as `reference = { source = 'crm', sheet = 'accounts' }` (bare key values) or via `targets` (tables, per the forms above).
- The commit a source stands at is the **nearest reconcile**: the first `Reconciled: crm=<id>` trailer on the working commit's first-parent chain. → that commit's tree → its own `.gitsheets/<sheet>.toml` → key. Records added upstream don't resolve until the next reconcile.
- A source moves only by a **reconcile**: `repo.reconcile(['crm'])` (to what the declared ref names now), `repo.reconcile({ crm: '<commit on that ref>' })`, `transact({ reconcile: ['crm'] }, …)`, `git sheet reconcile crm`, `gitsheets-axi reconcile crm`. One commit: source commit as extra parent + `Reconciled` trailer. First reconcile of an undeclared source: `reconcile crm=refs/heads/mirror/crm` writes the file too. Already there: commits nothing. A commit off the declared ref, or a hand-written `Reconciled` trailer: `reconcile_invalid`. Never merge the source's files into the working tree.
- A reconcile that loses a referenced record is refused (`reference_unresolved`, naming the referrers); fix them in the same transaction, or `allowUnresolved: true` / `--allow-unresolved` to land it and get the issues back in `result.issues`. `repo.merge` keeps the later of two reconciles; divergent ones (rewritten mirror) are `not_an_ancestor`.
- **Shallow clones** work until a source is needed: reads, writes without source references, same-tree references, and rewrites that leave source references unchanged all succeed. Adding/changing a source reference, `checkRecords`, `follow`/`usage` on a source and reconcile throw `RefError` `source_history_incomplete` (deepen: `git fetch --deepen=<n>`) or `source_objects_missing` (fetch the named commit).
- `repo.checkSources()` / `git sheet sources --check` verifies every `Reconciled` trailer names an extra parent of a declared source, on any commit. Read through with `sheet.follow(path, field)` / `repo.readReference(...)` / `follow <sheet> <path> <field>`; prove coverage of a mirror with `repo.referenceUsage({ source, sheet })` / `usage crm:accounts` (unreferenced / once / multiple).

### `sort`

For array-valued fields:

```toml
[gitsheet.fields.tags]
sort = true                # alphabetical ascending

[gitsheet.fields.attendees]
sort = ['lastName', 'firstName']        # sort by these fields, ASC each

[gitsheet.fields.priorities]
sort = { 'priority' = 'DESC', 'updatedAt' = 'ASC' }    # explicit directions
```

`sort` values:

- `true` — natural sort, ASC (the core's pinned ICU collator: numeric collation, case/punct-insensitive — like `localeCompare` with those options, identical on every binding)
- `false` — no sort (default)
- `string[]` — list of field names to sort by, ASC each
- `Record<string, 'ASC' | 'DESC'>` — explicit per-field directions
- `string` — the body of a comparator `(a, b) => { … }`, run in the core's deterministic embedded engine (no clock or randomness; `localeCompare` there is plain code-unit order — use `sort = true` for human ordering)

The sort is applied on canonical normalization (every write goes through this, and `sheet.normalizeRecord` runs the same code). Array order on disk is byte-stable.

`fields` and `schema` are different concepts: `fields` holds per-field store rules (sort order on disk, references to other sheets, generated ids), `schema` controls per-record *validity* (type/required/pattern/etc.).

## `[gitsheet.format]`

Optional. Switches the sheet's on-disk storage from `.toml` to markdown-with-frontmatter (`.md` or `.mdx`).

```toml
[gitsheet.format]
type = 'markdown'      # default: 'toml'. 'mdx' is an alias with .mdx extension.
body = 'body'          # required for markdown/mdx — field that holds the body text
title = 'title'        # optional — denormalize body's first H1 into this field
normalize = true       # default true — reformat the body on write (see below)
```

Bodies are normalized on write by the native `dprint-plugin-markdown` formatter embedded in the core (the same bytes across every binding). It runs aggressive with `textWrap: never`: each paragraph is unwrapped to one logical line, tables are column-aligned, and list/emphasis/heading/code-fence styles are made consistent (unordered lists become `-`, headings ATX). There is no per-rule config; it is on or off. (Before v2 this was a host-side `markdownlint --fix` pass with a `[gitsheet.format.markdownlint]` rule table — both are gone.)

When `title` is set, the library enforces `record[<title>] === <body's first H1, or undefined>` on every write. `Sheet.upsert` with disagreeing input throws `ValidationError`; `Sheet.patch({title: 'X'})` rewrites the body's H1; `Sheet.patch({body: '# Y\n…'})` re-derives the title. The on-disk file remains a standalone markdown document — the H1 stays in the body verbatim.

Disable normalization entirely (bodies written verbatim):

```toml
[gitsheet.format]
type = 'markdown'
body = 'body'
normalize = false
```

### On-disk layout (markdown / mdx)

```markdown
+++
publishedAt = 2026-05-16T10:00:00Z
slug = "hello-world"
tags = [ "intro", "meta" ]
title = "Hello, world"
+++

# Hello, world

This is the body. Normalized on write by the core's native markdown formatter.
```

- Frontmatter is canonical TOML (deep-sorted keys via the existing `stringifyRecord` path).
- Delimiter is `+++` (Hugo-style; YAML-style `---` is rejected to preserve TOML Date types).
- **File always ends with one `\n`.** That final newline is the file's, not the body's — a body value of `'hi\n'` round-trips as `'hi'` (idempotent across serialize/parse).

### Format types

| `type` | Extension | Notes |
| --- | --- | --- |
| `'toml'` | `.toml` | Default. Whole record as TOML. |
| `'markdown'` | `.md` | TOML frontmatter + designated body field. |
| `'mdx'` | `.mdx` | Alias of markdown with `.mdx` extension. |

## Body field collision

For markdown / mdx sheets: the `body` field name **must not** appear in the path template. A sheet with `path = '${{ body }}'` + `body = 'body'` raises `ConfigError('config_invalid')` at sheet-open — the body field can't also identify the record (it would render the same path for any body content).

## `[gitsheet.rollup]`

Declares a **rollup sheet**: one record per partition of a source sheet, holding aggregates, written by gitsheets in the same commit as the record changes and stamped with the partition's tree id.

```toml
# .gitsheets/transactions-monthly.toml   (source: path = '${{ postedAt: YYYY/MM }}/${{ id }}')
[gitsheet]
root = 'transactions-monthly'          # must not overlap the source's root
path = '${{ postedAt: YYYY/MM }}'      # a PROPER prefix of the source's path

[gitsheet.rollup]
from = 'transactions'                  # same .gitsheets/ dir; not itself a rollup

[gitsheet.rollup.aggregates]           # the sheet.aggregate grammar, in TOML
count      = { count = true }
total      = { sum = 'amountCents' }
posted     = { sum = 'amountCents', where = { status = 'posted' } }
byCategory = { sum = 'amountCents', groupBy = 'category' }
```

- Partition components: literal, plain field (`${{ domain }}`), date bucket (cut `YYYY/MM/DD` at `YYYY` or `YYYY/MM`; `YYYY/WW` only whole). `path = 'all'` (literals only) = one whole-sheet record.
- Generated record: the key fields (bucket → period-start local date, e.g. `postedAt = 2026-03-01`), `sourceTree`, `configTree`, one field per aggregate. Aggregate names can't be a key field or a stamp field. The root must not overlap any rollup source's or other rollup's root; a source rooted at `.` can't have a rollup.
- TOML format only; `[gitsheet.schema]` optional (validates generated records). Aggregates can't reference a markdown source's body field.
- Every violation → `ConfigError('config_invalid')` at sheet open.

## Common patterns

### Slug-keyed records, simple TOML

```toml
[gitsheet]
root = 'users'
path = '${{ slug }}'

[gitsheet.schema]
type = 'object'
required = ['slug', 'email']

[gitsheet.schema.properties.slug]
type = 'string'
pattern = '^[a-z0-9-]+$'

[gitsheet.schema.properties.email]
type = 'string'
format = 'email'
```

### Multi-tenant via composite key

```toml
[gitsheet]
root = 'memberships'
path = '${{ org }}/${{ user }}'

# Patches auto-derive the query from path-template fields:
#   gitsheets upsert memberships '{"org":"acme","user":"jane","role":"admin"}' --patch
```

### Year-partitioned content

```toml
[gitsheet]
root = 'posts'
path = '${{ publishedAt.getUTCFullYear() }}/${{ slug }}'
```

### Markdown CMS

```toml
[gitsheet]
root = 'posts'
path = '${{ slug }}'

[gitsheet.format]
type = 'markdown'
body = 'body'
# normalize = false   # optional: write bodies verbatim (default is native reformat)

[gitsheet.schema]
type = 'object'
required = ['slug', 'title', 'body', 'publishedAt']

[gitsheet.schema.properties.slug]
type = 'string'
pattern = '^[a-z0-9-]+$'

[gitsheet.schema.properties.title]
type = 'string'
minLength = 1

[gitsheet.schema.properties.body]
type = 'string'

[gitsheet.schema.properties.publishedAt]
type = 'string'
format = 'date-time'

[gitsheet.schema.properties.tags]
type = 'array'
items.type = 'string'

[gitsheet.fields.tags]
sort = true       # alphabetize tags on every write
```

### Sort + index combination

```toml
[gitsheet]
root = 'tasks'
path = '${{ id }}'

[gitsheet.fields.assignees]
sort = ['lastName', 'firstName']     # canonical assignee order
```

```typescript
// In consumer code, register a secondary index on top:
sheet.defineIndex('byOwner', { unique: false }, (task) => task.owner);
const aliceTasks = await sheet.findByIndex('byOwner', 'alice');
```

## Template fields must be schema-required

When a sheet has a persisted schema (`[gitsheet.schema]` and/or `implements`), every *static* template field — `${{ field }}`, `${{ field/** }}`, or a date bucket's base field — must be in a top-level `required` list of the local schema or a declared contract. Otherwise `openSheet` (and every CLI command that opens the sheet, including `contracts verify`) fails with `ConfigError('config_invalid')` naming the field. Expression components are exempt; schemaless sheets are not checked. **There is no exemption list** (the 2.8.0 `injectedFields` key was removed in 2.9.0 and is rejected by name).

Why: a record carries every field its path renders — path rendering is a pure function of the stored record (specs/principles.md "Records carry their own path"). A path field the service "injects" before upsert (a tenant key, a parent's slug) belongs on the record and in `required`; when a child's path is keyed by its parent's handle, that handle *is* the reference to the parent. Don't suggest stripping or injecting path fields in consumer code — put them in the schema.

```toml
[gitsheet]
root = 'roles'
path = '${{ projectSlug }}/${{ slug }}'

[gitsheet.schema]
type = 'object'
required = ['projectSlug', 'slug']
```

## Validation behavior

- Validation runs **on writes only**. Reads return whatever's on disk.
- Failures throw `ValidationError` with `issues: ValidationIssue[]`. Each issue carries `path`, `message`, `source` ('json-schema' or 'standard-schema'), and optionally `schemaPath` / `code`.
- The Standard Schema layer can transform the record (lowercasing, defaulting, parsing). The transformed value is what gets normalized + written.
- To pre-validate without writing, use `sheet.validateRecord(record)`, or `validateRecord({ record, schema, checks?, validator? })` from the package root.

## Canonical normalization

Independent of validation. Applied on every write:

1. **Deep-sort object keys** (alphabetical, recursive).
2. **Per-field sort rules** from `[gitsheet.fields.<name>.sort]`.
3. **Format-specific normalization** — for markdown sheets (unless `normalize = false`), the body is reformatted by the core's native `dprint-plugin-markdown` formatter.

Bytes on disk are deterministic per logical-record state. Logically-equal records produce byte-identical files. This makes git diffs meaningful and enables content-hash-based caching.

The `gitsheets normalize <sheet>` CLI command re-runs the canonical write pipeline on every record (one transaction). For a single file, `gitsheets check <sheet> <file> --fix` does the working-tree-only equivalent.

## Sheet config location and the CLI

A config at `.gitsheets/<name>.toml` in the data repo is what `repo.openSheet(<name>)` looks for. The CLI's `--root` flag (or `GITSHEETS_ROOT`) changes where `.gitsheets/` is resolved — useful when gitsheets data lives in a subdirectory of a larger repo. `--prefix` (or `GITSHEETS_PREFIX`) scopes records further within the sheet for multi-tenant setups; the sheet config file is unaffected by `--prefix`.

## When in doubt

The behavior specs in [the gitsheets repo](https://github.com/JarvusInnovations/gitsheets/tree/develop/specs/behaviors) are the source of truth for edge cases:

- `path-templates.md` — template grammar + tree walk semantics
- `validation.md` — JSON Schema + Standard Schema pipeline
- `normalization.md` — canonical-write rules
- `content-types.md` — markdown/mdx format + lazy body loading
- `attachments.md` — sibling-blob storage
- `transactions.md` — single-writer, commit-on-success-only
- `push-sync.md` — push daemon
- `patch-semantics.md` — RFC 7396 merge details
- `indexing.md` — secondary index build + invalidation
