# Behavior: Canonical Normalization

## Rule

Records are written to disk in a **canonical form** so that logically-equal records produce byte-identical TOML. This makes git diffs meaningful (changes show real changes, not key reorderings) and makes byte-level merging viable for propose-review flows.

Normalization is separate from validation:

- **Validation** (see [validation.md](validation.md)) decides *whether* a record is acceptable.
- **Normalization** decides *how* that record's bytes are written.

Both run on every write.

## Applies To

- [api/sheet.md](../api/sheet.md) — `upsert`, `patch`, `normalizeRecord`
- [`.gitsheets/<sheet>.toml`](../concepts.md#sheet) — `[gitsheet.fields.<name>]` config

## Rules

### Object keys

All object keys are alphabetically sorted, **deep**. A record like:

```javascript
{ slug: 'jane', email: 'jane@x.org', fullName: 'Jane' }
```

writes as TOML with keys in alphabetical order:

```toml
email = 'jane@x.org'
fullName = 'Jane'
slug = 'jane'
```

This applies recursively to nested objects (TOML tables).

### Numbers

A **whole float is written as the integer**: a float with no fractional part, within ±(2^53 − 1), has one canonical form, `lat = 0` and never `lat = 0.0`. It applies to every number in a record, at any depth, `-0.0` included (written `0`). Any other float keeps its float form: `2.5`, a magnitude of 2^53 or more (`100000000000000000000.0`), `inf`, `nan`.

The core applies it, to the record as it arrives (so validation, checks and references see the number that will be stored) and again when it serializes. Every binding therefore writes the same bytes: Python's `0.0` and `0`, and JavaScript's one `0`, are one record. Integer and float are still different TOML, and the core still reads each as what it is; `0.0` in a file is valid, and `check` reports it as not canonical.

- **Not the float form (`0.0`), because** JavaScript has one number type: a Node writer cannot tell `0.0` from `0`, so it could never produce that form reliably, and every read and rewrite from Node would undo it.
- **Not by the schema's `type`, because** a field need not have a schema, `number` allows both, and the bytes of a record would then change when its schema did.

What a reader sees: Python reads such a field back as an `int` (`0 == 0.0` is true; `isinstance(x, float)` is not). Equality filters compare numbers by value, so `{"lat": 0.0}` finds a stored `0`, and the reverse.

A [contract document](contracts.md#canonical-form) is not a record and keeps its numbers as authored, because its bytes are its identity.

### Array element order

By default, **arrays preserve insertion order**. This is the right default — many arrays are intrinsically ordered (a list of steps, a timeline).

For arrays whose order is *not* significant, a sheet declares a sort rule:

```toml
[gitsheet.fields.tags.sort]
# ...spec below
```

When a sort rule is declared, the array is sorted before write.

### Sort rule formats

Three equivalent forms:

**Array of field names** (most concise):

```toml
[gitsheet.fields.tags]
sort = ['namespace', 'slug']
```

Sorts an array of objects by `namespace` then `slug`, ascending.

**Table of field → direction:**

```toml
[gitsheet.fields.tags.sort]
namespace = 'ASC'
slug = 'ASC'
```

Same as above, but lets you declare descending order per field:

```toml
[gitsheet.fields.audit.sort]
timestamp = 'DESC'
```

**Inline JS expression** (most flexible):

```toml
[gitsheet.fields.relationships]
sort = '''
  if (a.priority !== b.priority) return b.priority - a.priority;
  return a.label.localeCompare(b.label);
'''
```

The string is the *body* of a sort comparator — `(a, b) => { <body> }`. Used when the comparison is non-trivial.

The comparator decides canonical bytes, so it runs in the deterministic realm every definition snippet shares — no clock, no randomness, local time is UTC: [rust-core.md § Determinism rule for definition snippets](../rust-core.md#determinism-rule-for-definition-snippets). A comparator that throws — including one calling a forbidden `Date.now()` / `Math.random()` / argument-less `new Date()` — fails the normalization with `ConfigError` (`config_invalid`) naming the field, on write and in `normalizeRecord` alike. It is only called for an array of two or more elements, so the failure appears with the first such record, not at sheet open. A body that does not compile is also `config_invalid` naming the field, at sheet open. Comparators run only in the core engine, in every binding — `normalizeRecord` included. Raw-JS `localeCompare` in a comparator is code-unit order in every realm (no locale); locale-aware ordering is `sort = true` below.

**Bare boolean** (sort scalars):

```toml
[gitsheet.fields.aliases]
sort = true
```

Sorts an array of strings using locale-aware comparison — the core's pinned ICU collator, configured as V8's `localeCompare` with `sensitivity: 'base'`, `numeric: true`, `ignorePunctuation: true`. The sort is stable (base-equal elements keep their input order) and is the same in every binding and on every path (write and `normalizeRecord` alike); no binding sorts with its host runtime's `localeCompare`.

### TOML serialization details

- The **canonical serializer** is the Rust core's `gitsheets-core::canonical::serialize` — the [`toml` crate](https://docs.rs/toml)'s default formatting applied to a deep-key-sorted value. It defines the canonical bytes: a value is lowered to `toml::Value` (whose `Table` is a `BTreeMap`, so the deep key sort happens structurally) and emitted with the crate's default rendering (triple-quoted multiline strings, literal-quoted strings where possible). Parsing is the same crate's parser. See [architecture.md](../architecture.md) and [rust-core.md](../rust-core.md#canonical-form-rebaseline).
- Dates, datetimes, and date-times round-trip by native TOML datetime type — all four kinds (offset date-time, local date-time, local date, local time) parse to the core `Datetime` and serialize back to the matching TOML type byte-faithfully.
- Multi-line string formatting follows the `toml` crate's defaults — strings with newlines emit as triple-quoted (`"""…"""`); the library imposes no length threshold of its own.
- Null values are *omitted* from the output — see [Null / undefined handling](#null--undefined-handling) below for the full rule.
- Empty arrays and empty objects are preserved (they have semantic meaning distinct from absent).

### Null / undefined handling

TOML has no `null`. A cleared optional field and an absent key are the **same
state** — there is exactly one on-disk representation for "this field has no
value", and that is the key not existing. The rules, applied at the host-value
marshal boundary in **every** binding (JS `null`/`undefined`, Python `None`),
before the record reaches validation or serialization:

1. **Table keys — dropped, recursively.** A key whose value is null/undefined
   is dropped as if it were never set. This applies at every depth: top-level
   fields, keys inside nested tables, and keys inside objects that live inside
   arrays. Consequently the standard consumer pattern — `.nullable().optional()`
   schemas with `?? null` normalization on write — serializes identically to
   never setting the field, and a record round-trips as: write `{ bio: null }`,
   read back `{}` (the field is `undefined`).
2. **Array elements — rejected.** A null/undefined **element** of an array is
   an error (a typed marshal error naming the element index). TOML arrays
   cannot contain nulls, and silently dropping an element — unlike dropping a
   key — shifts sibling indices and changes data. Consumers must remove the
   element host-side if that is what they mean. *(Deliberate divergence from
   1.x: `@iarna/toml` silently dropped null array elements. That was a silent
   data mutation, not a semantics-preserving omission, and is not carried
   forward.)* A JS sparse-array hole (`[1, , 2]`) reads as `undefined` and is
   rejected the same way.
3. **A null where a value itself is required** — a whole record, a scalar in
   any other value position — is an error, as before.

Because keys are dropped *before* validation, a required field set to `null`
fails JSON-Schema validation as **missing** (exactly as if it were never set),
and `null` for an optional field validates as absent. This preserves the
equivalence: absent key == cleared optional field.

These rules are part of the cross-binding bytes-authority contract: dropping
the same keys in every binding is what keeps a record with cleared optionals
byte-identical whether written from Node or Python (and byte-identical to what
1.x `@iarna/toml` produced, which dropped null keys at serialize time).

> **Substrate note.** The canonical form above is now in effect on the Node binding: TOML serialization (and the whole tree/commit substrate) runs through `gitsheets-core`, and the `@iarna/toml` / `smol-toml` dependencies are dropped (`node-binding-thin`). Existing repos re-normalize once via `git sheet normalize` per the [Canonical-form re-baseline](#canonical-form-re-baseline-the-rust-serializer).

### Normalization runs on the marshalled record

Normalization (array sorts, then the deep key sort) is the core's, applied to
the record **after** it crosses the binding's marshal boundary — on write and
in `Sheet.normalizeRecord` alike, which run the same code on the same
compiled sort plan. What `normalizeRecord` returns is therefore the core's
value marshalled back to the host, never the caller's objects; on Node:

- a fresh plain object; table keys in sorted order (a JS object still lists
  integer-like keys such as `"2"`, `"10"` first, in numeric order — a property
  of JS objects, not of the canonical form, whose TOML bytes sort them as
  strings);
- `null` / `undefined`-valued keys are absent (rule 1 above), at every depth;
- a `Date` comes back as a new `Date` of the same instant (millisecond
  precision) — an invalid `Date` currently marshals as the epoch
  (`1970-01-01T00:00:00Z`) on every path, writes included, a known defect
  that is to become a marshal error; an integer within ±(2^53−1) as a `number` (a `bigint` input
  included), beyond that as a `bigint`; `-0` as `0`; `NaN` / `Infinity` stay
  floats;
- a non-plain object is copied as a table of its enumerable string-keyed
  properties, inherited ones included (a class instance becomes a plain
  object; a `Map`, `Set`, or `RegExp` becomes `{}`; a typed array or `String`
  object becomes an index-keyed table); symbol-keyed properties are dropped;
- a value the core cannot represent anywhere in the record — a function, a
  symbol, a `null` / `undefined` array element (rule 2), a `bigint` outside
  i64 — makes the record un-normalizable: `normalizeRecord` throws
  `ValidationError` (`validation_failed`, empty `issues`) carrying the
  marshal failure as its message and `cause`. (The write path rejects the
  same records; see [rust-core.md § Type-fidelity rules](../rust-core.md#type-fidelity-rules).)

Only top-level fields with a declared `sort` rule are array-sorted; nested
arrays keep their order.

### File bytes

After all of the above:

1. Apply array sort rules (if declared)
2. Sort object keys (deep)
3. Serialize via the canonical serializer (`gitsheets-core::canonical::serialize`)
4. The resulting bytes are what's written to the blob

The same record always produces the same bytes, regardless of the order fields were set on the input object.

## Canonical-form re-baseline (the Rust serializer)

Adopting the Rust core's `gitsheets-core::canonical::serialize` **re-baselines the canonical bytes once**: a value that was already canonical under the previous `@iarna/toml` serializer may now serialize to different — but *value-identical* — bytes. This is a deliberate, one-time change, decided while gitsheets effectively has a single consumer (the blast radius of re-normalizing existing repos only grows with adoption). See [rust-core.md](../rust-core.md#canonical-form-rebaseline) and [#196](https://github.com/JarvusInnovations/gitsheets/issues/196).

The decision is backed by a full-corpus parity run in [PR #205](https://github.com/JarvusInnovations/gitsheets/pull/205): the Rust serializer was run over the entire 29,556-record CodeForPhilly corpus with **0 data-loss, 0 non-idempotent serializations, and 0 parse errors**. Every byte divergence from the old `@iarna/toml` bytes falls into one of three reformat classes below.

### The three sanctioned reformat classes

[#196](https://github.com/JarvusInnovations/gitsheets/issues/196) originally predicted a *single* change (integer underscores). The corpus parity run proved that prediction incomplete: there are **three** value-preserving reformat classes relative to the old `@iarna/toml` bytes. All three are proven data-lossless (re-parsing the fresh bytes yields the same value) and idempotent (a second serialization is a no-op), and all move *toward* the readable form #196 endorses — never the single-line re-escaping it rejects.

1. **Integer digit-group underscores dropped.** `legacyId = 31_618` → `legacyId = 31618`. gitsheets serializes fresh from a value, so digit-group separators are never re-emitted. This is the dominant class and the one #196 predicted.

2. **String requote.** A string containing *both* `"` and `'` (so it cannot be a TOML literal string) moves from `@iarna`'s escaped single-line basic string (`"…\"…"`) to the `toml` crate's readable triple-quoted form (`"""…"""`). For example, a bio with embedded HTML — `<a href=\"…\">` inside a single-line basic string — becomes `<a href="…">` inside a `"""…"""` block, with the apostrophes and quotes no longer escaped.

3. **Multiline trailing-quote layout.** A multiline string whose content ends in a `"` character: `@iarna` emits the `"` followed by a `\`-line-continuation and then the closing `"""` (two physical lines); the `toml` crate places adjacent quotes before the delimiter (`…UAE""""`, one line). Same string value, fewer lines.

Because all three preserve the value, the canonical invariant — *logically-equal records produce byte-identical TOML* — still holds; only the specific byte image changed, once.

### A later change: whole floats

Until [#389](https://github.com/JarvusInnovations/gitsheets/issues/389) the serializer kept `1.0` as `1.0`, while every write from Node produced `1`. The [Numbers](#numbers) rule makes the second form the only one. Records that hold a whole float on disk (written from Python, by a rollup's `avg` or float `sum`, or by hand) are no longer canonical: `check` reports them, `git sheet rollup --check` reports such a rollup record as stale, and the next write of the record changes the line once. The value is the same number. A repository written only from Node has none, apart from rollup records.

### Re-normalizing an existing repo (consumer recipe)

Adopting the new canonical form across an existing repo is a single re-serialize-everything commit. The routine reads every record, parses it, re-serializes it through the canonical serializer, and writes the result back. It is **idempotent** — a second run produces zero diff, which is the adoption check.

The repo ships a minimal one-shot for this over a checked-out tree:

```bash
# Re-normalize every *.toml record under a directory, in place.
cargo run -p gitsheets-core --example normalize_tree -- path/to/records

git add path/to/records
git commit -m "chore: re-baseline records to the Rust canonical form"

# Verify idempotence — a second pass must report 0 files re-normalized:
cargo run -p gitsheets-core --example normalize_tree -- path/to/records
```

The example refuses to write any file whose fresh bytes don't re-parse to the same value (a data-loss guard), so a parse or serialize bug can never silently rewrite a record's meaning.

## Validation order vs. normalization order

Per [validation.md](validation.md):

1. JSON Schema validation
2. Standard Schema validation (may transform the record)
3. **Normalization** (key sort, array sort)
4. TOML serialize
5. Write to tree

Normalization runs after the Standard Schema transform — so if a Zod schema transforms `tag: 'TYPESCRIPT'` to `tag: 'typescript'`, the normalized output reflects the transform.

## Hash determinism

Because the on-disk bytes are deterministic, the git blob hash is deterministic per logical-record state. Two writes of the same record from different code paths produce the same blob hash — meaning git sees no change to commit.

This is load-bearing for:

- Reproducible imports (`upsert` of identical input is idempotent in the commit graph)
- Reliable propose-review flows (a "proposal" branch that re-writes the same records doesn't show as different)
- Hash-based caching (e.g., the parsed-record cache in #138)

## Limits

- **Float precision** — the canonical serializer preserves IEEE-754 doubles; a whole one is written as an integer of the same value ([Numbers](#numbers)). For decimal arithmetic, consumers should use string representation or a decimal library; the canonical form is still byte-stable for any given input.
- **Custom classes** — only TOML-representable types round-trip. Anything else (functions, symbols, class instances beyond Date) should be omitted from records or stringified by the consumer's Standard Schema layer.

## Coordinates with

- [api/sheet.md](../api/sheet.md)
- [behaviors/validation.md](validation.md)
- [behaviors/content-types.md](content-types.md) — markdown body normalization layers on top of this pipeline
