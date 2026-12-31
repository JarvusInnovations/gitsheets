# Behavior: Path Templates

## Rule

Every sheet declares a **path template** that determines where each record's TOML file lives in the data tree. The template serves two purposes — *where to write* a record, and *how to prune the search* when querying.

## Applies To

- [api/sheet.md](../api/sheet.md) — `upsert`, `delete`, `query`, `queryFirst`, `queryAll`, `pathForRecord`
- [`.gitsheets/<sheet>.toml`](../concepts.md#sheet) — `[gitsheet].path` config

## Syntax

The template is a slash-separated string of components. Each component is either literal text, a field reference, a date-bucket reference, or a JS expression.

| Form | Example | Meaning |
| --- | --- | --- |
| Literal | `users/by-domain/` | Static path text |
| Field reference | `${{ slug }}` | The value of `record.slug`, rendered to string |
| Date bucket | `${{ publishedAt: YYYY/MM/DD }}` | UTC date buckets of the field — expands to one path segment per format part |
| Expression | `${{ slug.toLowerCase() }}` | Arbitrary JS expression with record fields in scope |
| Recursive | `${{ path/** }}` | The value of the field, which may itself contain `/` — used for nested-path fields |
| Prefix/suffix | `user-${{ id }}.draft` | Literal prefix/suffix attached to an expression |

A template is parsed once per sheet and cached.

### Examples

```toml
# Simple unique-field key
path = "${{ slug }}"

# Composite key (two-level directory)
path = "${{ domain }}/${{ username }}"

# Date-bucketed (three-level directory: 2026/03/09/my-post.toml)
path = "${{ publishedAt: YYYY/MM/DD }}/${{ slug }}"

# Multi-variable per segment (#105 fix)
path = "${{ year }}/${{ status }}--${{ id }}"

# Nested path field (the field's value contains slashes)
path = "${{ contentPath/** }}"
```

## When a partition field changes

A template with more than one component files records in **partitions**, one directory per value of the leading components. The record's path is its key, so a change to a partition field changes the key:

- **The record moves.** An upsert of a loaded record, or a `patch`, writes the new path and removes the old one. Its attachments move with it. An upsert of a record that was not loaded writes a second file and leaves the first.
- **References to the old key no longer resolve** until they are rewritten. A [reference](references.md) by key holds the whole path, partition included. Within one tree, rewrite them in the commit that moves the record: gitsheets refuses that commit with `reference_unresolved` while a record still holds the old key. For a record in a [source](sources.md), the move is a commit on the source's branch, and the references are rewritten in the reconcile that takes it in.

So choose a partition field that rarely changes. An editable field is fine when edits are rare: a transaction's effective date is a good partition even though someone may correct one. A status that every record passes through is a poor one.

When the last component alone should identify a record, declare it [unique](unique-fields.md). Why there is no key apart from the path: [decision 0002](../decisions/0002-facts-in-the-sheet-indexes-in-the-application.md).

## Date-bucket references

A date-bucket reference partitions records by a date-typed field:

```toml
path = '${{ publishedAt: YYYY/MM/DD }}/${{ slug }}'   # day partitioning
path = '${{ publishedAt: YYYY/MM }}/${{ slug }}'      # month partitioning
path = '${{ publishedAt: YYYY/WW }}/${{ slug }}'      # ISO-week partitioning
path = '${{ day: YYYY/MM/DD }}'                       # bucket as the whole path
```

### Grammar

Inside `${{ }}`, content matching

```text
^\s*<identifier(.dotted)?>\s*:\s*<format>\s*$
```

is a date-bucket reference: a field name (optionally dot-separated for a nested
field), a colon, and a format. Everything else keeps the existing
field-reference / expression behavior. Bucket recognition runs **before** the
expression fallback.

**The format is a closed set — an enum, not a format language:**

| Format | Segments produced | Example rendering |
| --- | --- | --- |
| `YYYY` | calendar year | `2026` |
| `YYYY/MM` | calendar year / month | `2026/03` |
| `YYYY/MM/DD` | calendar year / month / day | `2026/03/09` |
| `YYYY/WW` | ISO week-based year / ISO week | `2026/11` |

Anything else in the format position (e.g. `YYYY-MM`, `MM/DD`, `YYYY/MM/DD/HH`)
throws `ConfigError` (`config_invalid`) at sheet-open. Needs beyond the closed
set fall back to the JS-expression form.

A bucket reference must stand alone in its path segment — no literal
prefix/suffix and no other references in the same segment (`posts-${{ d: YYYY }}`
is `ConfigError` (`config_invalid`)). One reference expanding into multiple
real segments composes with prefixes only ambiguously, so it is rejected
outright.

### Rendering semantics

1. **UTC always.** Bucket rendering never consults a timezone — this is a
   determinism guarantee: the same record produces the same path on every
   host. An offset datetime is converted to UTC before its date parts are
   read; offset-less values (local datetime, local date, offset-less ISO
   strings) are taken at face value. (This was the bug class the expression
   form invited: `getFullYear()` rendered host-timezone-dependent paths.
   Expressions now run in the deterministic realm
   ([rust-core.md § Determinism rule](../rust-core.md#determinism-rule-for-definition-snippets)),
   where local-time `Date` methods read UTC on every host, so
   `getFullYear()` and `getUTCFullYear()` agree — but the bucket form is
   still the supported way to partition on a date.)
2. **`YYYY/WW` is ISO-8601 week**, and its `YYYY` is the **ISO week-based
   year**, not the calendar year. January 1 can belong to week 52/53 of the
   prior ISO year: 2027-01-01 falls in ISO week 2026-W53, so
   `${{ d: YYYY/WW }}` renders it as `2026/53`. Likewise a late-December date
   can belong to week 1 of the next ISO year (2024-12-30 → `2025/01`).
3. **Zero-padding**: `MM`, `DD`, and `WW` are always two digits; `YYYY` is
   four.
4. **Accepted field values**: TOML datetime, local-datetime, and local-date
   values, and ISO 8601 strings (date-only, or datetime with or without
   offset). Any other value type (number, boolean, array, table, TOML
   local-time, unparseable string) fails the render with `PathTemplateError`
   (`path_render_failed`) at write time. A **missing** field follows the
   existing missing-field rule: the component is un-renderable — `render`
   fails, and a query walk treats the segments as wildcards.
5. **One token expands to multiple real path segments**: `YYYY/MM/DD` creates
   three directory levels. A bucket token may appear anywhere in the template
   — leading, between other components, or as the entire path
   (`path = '${{ day: YYYY/MM/DD }}'` makes the bucket the record identity,
   legitimate for daily-rollup records).

### Query traversal semantics

When a query's fields include the bucketed field (with a date-typed or ISO
8601 string value), the walk descends the exact rendered bucket path — one
subtree per bucket segment. When the field is absent from the query, the
bucket segments are wildcards, exactly like un-renderable components today.
A query value of any other type does not prune (the segments widen to
wildcards); the record-level equality filter still applies downstream, so
results are unchanged — only the walk is wider.

### Range-pruned traversal

A **range filter entry** on the bucketed field (`{ publishedAt: { $gte: a,
$lt: b } }` — see [api/sheet.md](../api/sheet.md#sheetqueryfilter-opts)) prunes
the walk to the **bounded span of partitions** between the two bounds instead
of walking every partition. This is what the declarative bucket form exists
to enable — an opaque JS expression could never be inverted this way.

1. **Bounds reduce to UTC calendar dates** by the same rules as rendering: a
   datetime bound converts to UTC, an offset-less value is taken at face
   value, and an ISO 8601 string bound is parsed in the accepted shapes. Each
   bound then renders to the bucket's segments (`2025/11/20` for
   `YYYY/MM/DD`; ISO week-year/week for `YYYY/WW`).
2. **Pruning is inclusive at the date level, always.** Both `$gt` and `$gte`
   keep the lower bound's own partition; both `$lt` and `$lte` keep the upper
   bound's. The pruned set is therefore a *superset* of the matches
   (`{ $lt: '2026-05-02T00:00:00Z' }` still visits `2026/05/02`); the
   record-level comparison applies the exact cutoff. Pruning never changes
   results, only how much of the tree is read.
3. **A one-sided range prunes one side**: `{ $gte: a }` skips everything
   before `a`'s partition and walks everything after it.
4. **Boundary partitions are scanned exactly.** Because bucket segments are
   fixed-width and zero-padded, directory names order the same as dates. At
   each bucket level the walk visits a child only if it is within the bounds
   *for the path taken so far*: the lower bound constrains a level only while
   the walk is still on the lower bound's own prefix, and likewise the upper
   bound. A range spanning a year boundary (`2025-11-20` to `2026-02-03`)
   thus visits `2025/11`, `2025/12`, `2026/01`, `2026/02` and nothing else.
5. **Widening rules carry over.** A range whose bound is not a date-typed or
   accepted-ISO value, a range on a bucket field referenced through a nested
   table, and a range on any non-bucket component do not prune — the segments
   widen to wildcards and the record-level filter still applies.
6. **Equality and range are exclusive per field** — a filter entry is one or
   the other.

### Backward compatibility

Recognizing the bucket form breaks no working config. Inside `${{ }}`,
content like `publishedAt: YYYY/MM` previously fell through to the expression
compiler, where it parses as a JS *labeled statement* dividing
ReferenceErrors — invalid inside the renderer's `return (...)` wrapper, so it
has **never rendered successfully for anyone**. The bucket grammar claims
only that dead syntax space; every currently-working template parses exactly
as before. The same reasoning covers the `ConfigError` for unknown formats:
`${{ field: ANYTHING }}` was previously a guaranteed compile failure, so
converting it into a clearer config-time error changes no working behavior.

### Rejected alternative: a field-level `bucket` declaration

A `[gitsheet.fields.<name>] bucket = 'YYYY/MM/DD'` config block (with the
path template referencing the field plainly) was considered and rejected: the
path template should tell the whole story of the tree layout. One plain-looking
reference silently expanding to three directory levels via a side declaration
hurts readability — the reader of `path` should see the shape of the tree.

A bare datetime field referenced as `${{ field }}` has no path form: the
component is un-renderable, so `render` (and every write) fails with
`PathTemplateError` (`path_render_failed`) and a query walk widens at that
level. Bucket references are the supported way to put a date field in a path;
an expression (`${{ at.toISOString().slice(0, 10) }}`) is the escape hatch.
*(Behavior change, v2.14: before then the Node `Template` export — and so
`Sheet.pathForRecord` — stringified such a field with the host's
`Date#toString()`, whose `:` then failed the render as
`path_invalid_chars`; the error code is now `path_render_failed`, as on
write.)*

## Rendering

`Template.render(record)` walks each component, calls `render(record)` on the component, and joins the results with `/`. Adds `.toml` as the final extension when writing.

If any component returns `null` or `undefined`, the render fails with `PathTemplateError` (`path_render_failed`). The error names which component couldn't render.

On a write that creates a record, a missing field that declares [`generate`](generated-ids.md) is filled before the path renders, so a template may use it. `pathForRecord` does not generate: on a record without the field it fails as for any missing field.

Rendering is the core's (`gitsheets-core`'s path-template module) in every binding and on every path: a write, `Sheet.pathForRecord`, the Node `Template` export (`render` and each `queryTree` step), and the query planner all run the same code, so a path any of them computes is the path a write commits. The record crosses into the core under the binding's marshalling rules ([rust-core.md § Type-fidelity rules](../rust-core.md#type-fidelity-rules), [normalization.md § Null / undefined handling](normalization.md#null--undefined-handling)): a `null` / `undefined` field is absent, and a record holding a value the core cannot represent anywhere in it — a function, a symbol, a `null` / `undefined` array element, an integer beyond i64 — fails the render with `PathTemplateError` (`path_render_failed`) naming the marshal failure, even when the template does not read that field (it could not be written either).

Field references render natively: a string as itself; an integer in decimal; a float exactly as ECMAScript `Number::prototype::toString()` renders it — the shortest round-tripping digits, positional below 1e21 and from 1e-6 up (`1.5`, `1e20` → `100000000000000000000`, `2**63` → `9223372036854776000`, `0.000001`), exponential outside that (`1e21` → `1e+21`, `1e-7` → `1e-7`, `5e-324`), `-0` → `0`, and `NaN` / `Infinity` / `-Infinity` (a JS `number` holding an integral value within ±(2^53−1) is an integer, so this governs larger integral numbers too) — the same string an expression `${{ String(x) }}` yields; a boolean as `true` / `false`. A datetime, array, or table field is un-renderable (above). An expression's result renders by ECMAScript `ToString` when it is a string, number, boolean, or bigint, and is un-renderable when it is `null`, `undefined`, an object (a `Date` included), a function, or a symbol.

### Expression rendering

Expressions are evaluated in the core's embedded engine — on every binding; no binding evaluates one in its host runtime — with the record's fields bound as identifiers via `with(record) { return (<expression>) }`. Undefined-identifier errors are treated as "this component is un-renderable" (returns `undefined`) rather than thrown, since they're typically expected at *query* time (see below).

The realm is **deterministic** — no clock, no randomness, local time is UTC — under the one rule every definition snippet follows ([record checks](checks.md) bind the record the same way): [rust-core.md § Determinism rule for definition snippets](../rust-core.md#determinism-rule-for-definition-snippets). Any other throw from an expression, including calling a forbidden `Date.now()` / `Math.random()` / argument-less `new Date()`, fails the render with `PathTemplateError` (`path_render_failed`) naming the `${{ … }}` expression and the error — on write and at query time alike, since an expression's calls cannot be checked at sheet open.

Because local-time `Date` methods now read UTC (v2.13), an expression such as `${{ at.getHours() }}` or `${{ publishedAt.getFullYear() }}` that ran on a non-UTC host before v2.13 may have stored records at a path the template **no longer renders**. Until they move, everything that locates a record by rendering its path misses them: a keyed query prunes to the new subtree, `delete(record)` and `patch` look at the new path, and attachments are resolved under it. `git sheet normalize <sheet>` moves them — it re-upserts every loaded record, and an upsert of a loaded record whose rendered path changed is a rename (verified: the commit shows `people/{jane.toml => x-jane.toml}`). See [docs/migration-guide.md](../../docs/migration-guide.md).

This mirrors the pre-v1.0 behavior (apart from the determinism rule, v2.13); documented here so the v1.0 TS rewrite preserves it.

### Multi-variable per segment

Components can contain multiple expressions and literal text:

```text
path = "${{ year }}/${{ status }}--${{ id }}"
```

Renders as `2026/active--12345`. The pre-v1.0 implementation had a bug where multiple expressions per segment failed to render — [#105](https://github.com/JarvusInnovations/gitsheets/issues/105). The v1.0 rewrite fixes this with a regression test.

### Template fields must be schema-required

A record the template cannot render against cannot be stored — every `upsert` of it throws `path_render_failed`, which aborts the whole transaction. When a sheet declares a persisted schema (a `[gitsheet.schema]` block, declared contracts, or both), gitsheets checks the template against it **at sheet open**, in every binding, so a config that can only ever fail does so before the first write rather than on it. A [generated](generated-ids.md) field is held to the same rule: it is filled before validation, so requiring it costs the writer nothing.

The rule: every *static* field the template names — a plain field reference `${{ field }}`, a recursive reference `${{ field/** }}`, or the base field of a date bucket `${{ field: YYYY/MM }}` (the top-level segment of a dotted reference) — must appear in the top-level `required` list of the local `[gitsheet.schema]` or of at least one declared contract. Expression components (`${{ slug || legacyId }}`) are exempt: which fields an expression needs is not statically decidable, and a scan of its identifiers would produce false positives.

There is **no exemption list**. A field the template renders is part of the record ([principles.md — Records carry their own path](../principles.md#records-carry-their-own-path)); a writer that "injects" a path field before upsert is holding data that belongs in the record and its schema. A config carrying the removed `[gitsheet].injectedFields` key fails to open with `ConfigError` (`config_invalid`) naming the key, so nobody silently loses the check.

A static template field that is not required fails the open with `ConfigError` (`config_invalid`), naming the field and the remedy. A sheet with no persisted schema and no contracts is not checked — there is nothing to check against. The check reads only the top-level `required` keyword of each document; a `required` nested inside `allOf` / `oneOf` / `if` is not consulted.

This was [#304](https://github.com/JarvusInnovations/gitsheets/issues/304): two production sheets were templated on a field their records never carried, every write 500ed, and nothing caught it because the app's tests ran against corrected copies of the configs.

### Invalid characters

The rendered path is validated against filesystem constraints. Windows is the strictest target — the characters `< > : " | ? *` and control codes are rejected.

`PathTemplateError` (`path_invalid_chars`) is thrown with the offending component named. Strategy options (omit / slugify / throw) are not implementation choices — throw is the v1.0 behavior. Consumers wanting slugification do it themselves in a `${{ slugify(name) }}` expression.

This addresses [#14](https://github.com/JarvusInnovations/gitsheets/issues/14).

## Query traversal

When a query specifies fields that the path template uses, gitsheets prunes the tree walk to only matching subtrees instead of reading every record.

### Algorithm

```text
For each component of the path template, in order:
  - If the component is a literal: walk into that named subtree.
  - If the component is a field reference and the query has a value for that field:
      - Compute the rendered value.
      - Walk into that named subtree (if it exists; else: no results).
  - If the component is a field reference and the query has NO value for that field:
      - Walk into ALL children of the current subtree.
      - Recurse the algorithm with the next component, against each child.
  - If the component is the last and is a field reference WITH a value:
      - Open `<rendered>.toml` directly. Apply the in-memory equality filter from queryMatches(query, record). Yield if it matches.
  - If the component is the last and is a field reference WITHOUT a value:
      - List all `*.toml` children. For each, parse and apply queryMatches. Yield if it matches.
  - If the component is recursive (`${{ field/** }}`):
      - Walk the subtree as a flat blob map (recursive); apply queryMatches.
```

A date-bucket segment behaves like a field reference in this algorithm: it has
a value (and prunes) when the query supplies the bucketed field with a
date-typed or ISO-string value, and is otherwise treated as un-renderable
(walk all children). See "Date-bucket references § Query traversal semantics".

A date-bucket segment whose field the query supplies as a **range** is a third
case — **bounded**: walk into each child whose name lies within the range's
rendered lower/upper segment for the path taken so far (the lower bound
applies only while on the lower bound's prefix, the upper only while on the
upper's). A bounded *last* component (the bucket is the whole path) lists the
record blobs the same way. See "Date-bucket references § Range-pruned
traversal".

### Practical implication

A sheet with `path = "${{ domain }}/${{ username }}"` and a query `{ domain: 'af.mil' }` reads only the `af.mil/` subtree. A query with no `domain` reads all subtrees but is still O(records). A query `{ domain: 'af.mil', username: 'GrandmaCOBOL' }` reads exactly one file.

### Function-valued filter entries

`query({ slug: (value) => value.startsWith('jane') })` cannot prune by the path template (the function is opaque). The traversal falls back to listing all subtrees. Equality predicates are preferred for fields used in path templates.

### Range filter entries

`query({ publishedAt: { $gte: '2026-01-01', $lt: '2026-04-01' } })` prunes only when `publishedAt` is a date-bucket component (see "Range-pruned traversal"). A range on a plain `${{ field }}` or expression component is opaque to pruning — unpadded integers and arbitrary strings don't order the same as their directory names — so the traversal lists all subtrees and the range applies record-level.

## Recursive components (`field/**`)

A `${{ field/** }}` component handles fields whose value contains `/`. Example: a CMS where `path = "${{ contentPath/** }}"` and `contentPath = "docs/guides/intro"` writes to `docs/guides/intro.toml`.

Query against a recursive component reads the full subtree as a blob map; it doesn't prune.

Only one recursive component per template (the final one). Multiple recursive components would create ambiguous paths.

## Attachments and the path template

Attachments live at `<recordPath>/<attachmentName>`. The query traversal skips them because:

- Path-template traversal only follows `.toml` files at record positions
- Sub-tree directories named `<record-without-.toml>` are treated as attachment containers, not as nested records

See [behaviors/attachments.md](attachments.md).

## Caching

Templates are parsed once per template string. Re-parsing on every render would be wasteful and is avoided. A compiled template owns a single-threaded engine context, so the cache is per thread: the Node `Template.fromString` cache is per isolate (each worker thread compiles its own, and a worker can render), and a `Sheet` compiles its own template and comparators.

## Principles

**Inherited** — project principles that especially bite on this spec:

- [Records carry their own path](../principles.md#records-carry-their-own-path) — every static template field is a required record field; path rendering is a pure function of the stored record, with no writer-side exemptions.

## Coordinates with

- [api/sheet.md](../api/sheet.md)
- [behaviors/attachments.md](attachments.md)
- [behaviors/references.md](references.md)
- [behaviors/unique-fields.md](unique-fields.md)
- [principles.md](../principles.md)
- [GitHub #105](https://github.com/JarvusInnovations/gitsheets/issues/105) — multi-variable component bug
- [GitHub #14](https://github.com/JarvusInnovations/gitsheets/issues/14) — invalid character handling
- [GitHub #252](https://github.com/JarvusInnovations/gitsheets/issues/252) — declarative date-bucket path keys
