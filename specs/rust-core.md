# Rust core & language bindings (current architecture)

**Status: implemented / current architecture.** This spec records the
architectural *decisions* behind gitsheets' Rust-core engine with thin language
bindings — and, as of the [#127](https://github.com/JarvusInnovations/gitsheets/issues/127)
cutover, the shipped reality: `gitsheets-core` owns the engine, the Node package
is a thin marshalling shell over `@gitsheets/core-napi`, and a Python binding
(`rust/gitsheets-py`) runs over the same core. A spec-drift audit should find this
implemented, not pending. The build-out landed via the (now-`done`) plan DAG in
[`plans/`](../plans/) (see [Phasing](#phasing)). It completed the substrate
evolution begun by the holo-tree migration
([#127](https://github.com/JarvusInnovations/gitsheets/issues/127),
[`architecture.md`](architecture.md)).

## Goal

gitsheets should eventually be consumable from **more than one language** (Node.js
first, **Python** next, others later). The way to get there without
re-implementing — or worse, *diverging* — the engine per language is a single
**Rust core** that owns the engine, with **thin per-language bindings** that only
adapt it to each host's idioms.

## The load-bearing principle: the bytes-authority lives in the core

> **Anything that determines on-disk bytes, or must be identical across bindings,
> lives in the Rust core. Anything that is purely a host language's API ergonomics
> or the consumer's own types lives in the binding.**

The on-disk form is a **contract every binding must agree on byte-for-byte**. If
Node and Python each owned TOML serialization, normalization, path rendering, or
validation, the *same logical write from two bindings would produce different
commits* → divergence. That is unacceptable, and it is the principle that decides
every "core vs binding" question below.

This reverses the single-binding-era guidance (which kept serialization in JS):
under multi-binding, centralizing the bytes-authority is mandatory, not optional.

## Division of labor

### Rust core (`gitsheets-core`)

Owns everything bytes-determining or consistency-critical:

- Tree / blob / commit operations (via `holo-tree`/gitoxide, linked directly into
  the core — the Node package no longer depends on `@hologit/holo-tree`).
- **TOML parse + serialize** (`toml` / `toml_edit`).
- **Normalization** — key sorting, byte-stable canonical form.
- **Path-template rendering** (record → path), including partition derivations,
  and [record titles](behaviors/titles.md), which the same evaluator renders.
- **Persisted-shape validation** (JSON Schema).
- **Record checks** — named expressions over one record
  ([behaviors/checks.md](behaviors/checks.md)), run in the embedded engine.
- **Generated ids** — the clock and entropy that make them, and the clash check
  against the tree ([behaviors/generated-ids.md](behaviors/generated-ids.md));
  see [Generated values are not snippets](#generated-values-are-not-snippets).
- **Definition-embedded logic execution** — see [Embedded code](#embedded-code-execution).
- Query traversal + filtering; secondary indexing. The query is **format-aware
  and runs over both a committed ref and a transaction's private tree**: the
  core walks (pruning by the path template), reads each candidate blob through
  the object database, and decodes it with the format codec (TOML, or markdown
  frontmatter with or without the body — the lazy-body switch). A binding
  never fetches record bytes itself.
- **Blob reads.** Reading a blob by `ref:path` (sheet configs, lazy-body
  hydration) or by object hash (attachment content, diff-side records) is a
  core primitive over gitoxide. The binding spawns no `git` process on any
  record, config, or attachment read path — subprocesses are reserved for the
  few porcelain operations the core does not own (push, `diff-tree`
  enumeration, `ls-tree` attachment listing, working-tree materialization,
  repository discovery) and for `Repository.readBlobStream`, whose contract is
  a true streaming read that never buffers the blob.
- Diff + patch semantics (RFC 7396 / RFC 6902).
- **Aggregation** — the declarative fold ([behaviors/aggregation.md](behaviors/aggregation.md));
  its results can be committed, so it is bytes-authority work.
- **Rollups** — the per-partition materialization of that fold, its tree-id
  stamp, and the commit-time rollup pass ([behaviors/rollups.md](behaviors/rollups.md)).
- The `Sheet` / `Transaction` / `Store` state machine.

**The crate's `repo` feature** (on by default) is all of this that touches a
repository, with the dependencies it brings. Without it the crate is the template
evaluator and titles over the core value type. `gitsheets-wasm` builds that half
for `wasm32-unknown-unknown`, so the npm package can title a record in a browser
([behaviors/titles.md § In a browser](behaviors/titles.md#in-a-browser)) with the
engine a commit uses.

### Language binding (thin: `node`, `python`, …)

Owns only what is genuinely host-specific:

- Idiomatic API surface (naming, async conventions).
- **Marshalling** native objects ↔ the core value type, preserving type fidelity
  (TOML datetime → JS `Date` / Python `datetime`; integer vs float).
- The **consumer-supplied runtime validator** hook (Standard Schema / Zod in JS,
  Pydantic in Python). This runs on the *native* object and is *allowed* to be
  language-specific — it is the consumer's app concern, not the store's contract.
- Error-variant → idiomatic-exception mapping.

The one real subtlety is the write order: native object → **binding** runs the
consumer validator → marshal to core value → **core** does shape-validation +
checks + normalize + serialize + write. A binding that runs a consumer validator
first asks the core to fill [generated ids](behaviors/generated-ids.md) and to
run the shape and check layers, so the validator sees a complete, valid record
([behaviors/validation.md § Order](behaviors/validation.md#order)).

## The FFI boundary

- **Records cross as a typed core value, not JSON.** JSON flattens TOML datetimes
  to strings and blurs integer/float. The core value type preserves TOML's types;
  each binding maps it idiomatically (napi-rs / pyo3 both support custom
  conversions).
- **Batch at the boundary.** Bulk APIs (`upsertMany`, `queryAll`) cross the FFI
  *once* with an array; the whole batch is parsed/serialized and the tree built
  natively in Rust. This is where the core most rewards bulk-write workloads —
  versus per-record marshalling + per-record tree writes.

### Type-fidelity rules

The core value type is the lingua franca; these mappings are the round-trip
contract every binding implements and tests against. The rule of thumb: **the
core preserves whatever determines on-disk bytes** (bytes-authority), even when a
binding's host language can't represent the distinction natively — the binding
then picks the least-lossy idiomatic surface and the core retains the precise
kind for faithful re-serialization.

- **Integers — `i64` in the core; adaptive on the Node surface.** The core stores
  every integer as `i64` (TOML's full range). The Node binding marshals to a JS
  `number` when the value fits in ±(2^53−1) and to `BigInt` above that, so common
  small ids stay ergonomic numbers while large values never lose precision.
  Inbound it accepts both `number` and `bigint`. (A future Python binding maps to
  Python's arbitrary-precision `int` directly.)
- **Floats — `f64`.** Kept distinct from integers; `1` and `1.0` are different
  core values and serialize differently.
- **Datetimes — all four TOML kinds preserved distinctly.** Offset-datetime,
  local-datetime, local-date, and local-time serialize to *different bytes*, so
  the core keeps them as distinct value kinds. The Node binding surfaces them as
  JS `Date` to match the current `@iarna`-based v1.x behavior (no consumer-visible
  change), with the precise TOML kind retained core-side for byte-faithful
  re-serialization.
- **Strings, booleans, arrays, tables** map to their obvious idiomatic
  counterparts (table ↔ plain object / dict).
- **Nulls — no core representation; resolved at the marshal boundary.** The
  core value type is TOML-faithful and TOML has no `null`, so a host null
  (JS `null`/`undefined`, Python `None`) never crosses the FFI. Each binding's
  host→core marshal applies the same rule, specced in
  [behaviors/normalization.md](behaviors/normalization.md#null--undefined-handling):
  a null-valued **table key** is dropped (recursively — nested tables, and
  tables inside arrays), restoring the 1.x `@iarna/toml` drop semantics; a
  null **array element** is a typed marshal error naming the index (dropping
  an element would silently shift data); a null in any other value position is
  an error. The shared rejection messages come from `gitsheets-core` so
  diagnostics read identically across bindings.

## Embedded code execution

Some behavior is **embedded in the sheet definition** itself — today,
path-template expression components (`${{ expr }}`,
[behaviors/path-templates.md](behaviors/path-templates.md#expression-rendering)),
raw-JS sort comparators (`[gitsheet.fields.<f>] sort = '<js body>'`,
[behaviors/normalization.md](behaviors/normalization.md#sort-rule-formats)),
aggregate `reduce` / `finalize` snippets
([behaviors/aggregation.md](behaviors/aggregation.md)), and record checks
(`[[gitsheet.checks]]`, and a contract's `checks` —
[behaviors/checks.md](behaviors/checks.md)). Embedded
code is the one thing that does **not** portability-flatten the way TOML bytes do:
a definition-embedded snippet must produce identical results under every binding.

The resolution is two-part:

1. **Declarative-first, native in the core.** The common cases stay *data, not
   code* and are evaluated natively in Rust: `${{ field }}` path substitution,
   `{field: ASC}` sort directives, JSON-Schema validation, built-in partition
   derivations (date-parts, hashing, bucketing). This already mirrors how
   `Sheet`'s sorter treats `true`/`false`/array/`{field:dir}` declaratively and
   reserves raw JS only as an escape hatch. **Declarative `sort = true`
   (locale-sensitive string-array sorting) is native — it does NOT go through the
   embedded engine.** It uses a Rust ICU collator that matches V8's
   `localeCompare`, so its order is byte-stable and identical across bindings.
   Because boa is built without `Intl`, routing locale sorting through the engine
   would diverge from V8's `localeCompare` for non-ASCII input; the engine is for
   *arbitrary* raw-JS comparators only. The ICU collator is part of the canonical-behavior
   contract — its **version is pinned** like the serializer and the engine.

2. **JS escape-hatch via an embedded engine *in the core*.** When a definition
   genuinely needs arbitrary logic, it runs in a JS engine **embedded in the Rust
   core** — *not* the host binding's JS runtime. Running it in the core is what
   keeps it portable: a Python consumer gets the *core's* engine, so Node and
   Python produce identical results. The engine + each definition's compiled
   snippets are held **persistently** on the `Sheet`/`Store` handle (compile once
   on open, reuse across every operation; no per-op re-parse).

**Engine choice: `boa_engine`** (pure-Rust). The escape-hatch snippet set is
simple and deterministic (sort comparators, partition derivations), so QuickJS's
spec-completeness edge buys little, while its C toolchain is permanent overhead
that multiplies per binding/target. Pure-Rust boa keeps the *whole* core C-free →
trivial cross-platform prebuilds across all six targets (incl. musl + windows),
clean Python wheels, and a plausible WASM binding later. Full V8 is overkill.
The accepted trade-off is boa's divergence risk vs the `node:vm` baseline it replaced
(concentrated in `Intl`/locale + exotic built-ins our snippets don't use); the
**`node:vm` parity gate is a hard validation criterion** that catches any
real divergence on actual snippets before adoption. Flip to `rquickjs` only if
parity fails on real snippets or a use case needs `Intl`/advanced built-ins. As
boa evolves quickly, its **version is pinned** (per the contract constraint
below) and upgraded deliberately.

> **Shipped status.** Both halves are live in `gitsheets-core` for every
> binding. Declarative substitution, `{field: dir}` directives, JSON-Schema
> validation, and `sort = true` (ICU collator) run natively; path-template
> expression components and raw-JS sort comparators run in the core's boa
> engine. **No definition snippet runs in a binding's host runtime** — on Node
> that includes the exported `Template` (`render`, `queryTree`), and therefore
> `Sheet.pathForRecord`, and `Sheet.normalizeRecord`: they call into the core
> through the napi addon, the same code the write path runs, so a path or an
> array order computed there is the one a write commits
> ([#373](https://github.com/JarvusInnovations/gitsheets/issues/373); the
> earlier host `node:vm` realm and its determinism shim are gone). A core
> engine holds a single-threaded (`!Send`) context, so each binding thread —
> each Node worker thread included — compiles its own.

### Determinism rule for definition snippets

Every definition-embedded snippet — a path-template expression, a raw-JS sort
comparator, an aggregate `reduce` / `finalize`, a record check — decides
committed bytes: where a record lives, the order of an array in canonical TOML,
the value a persisted rollup stores, whether a record may be stored at all. So each must be a **pure function of its inputs**, and the realm
it runs in enforces that for every source of nondeterminism it can reach. One
rule, for all four:

- **No clock, no entropy.** The realm has no `Math.random`, no `Date.now`, and
  no argument-less `Date` (`new Date()` and `Date()` alike). Calling any of them
  throws a `TypeError` whose message names the call and says it is not available
  in a gitsheets snippet.
- **No host time zone or locale.** The engine's clock is pinned to the epoch and
  its local time-zone offset to UTC, so a `Date`'s local-time methods
  (`getHours()`, `getFullYear()`, `getTimezoneOffset()`, `toString()`,
  `toDateString()`, `toTimeString()`) read **UTC** on every host and thread, and
  the multi-argument constructor (`new Date(y, m, d, …)`) and an offset-less ISO
  date-time string (`new Date('2026-01-01T05:00')`) are taken at UTC. The
  `Date` locale-formatting methods (`toLocaleString()`, `toLocaleDateString()`,
  `toLocaleTimeString()`) throw like the clock does. The other locale-sensitive
  methods are **locale-free**: `String#localeCompare` is code-unit order
  (`'a'.localeCompare('B')` is `1`, no normalization), `toLocaleUpperCase()` /
  `toLocaleLowerCase()` ignore any locale argument, `Number` / `BigInt`
  `toLocaleString()` is `String(x)`, and `Array` / typed-array
  `toLocaleString()` joins the elements' `toLocaleString()` with `', '`
  (`null` / `undefined` / holes as empty). Locale-aware ordering is the
  declarative `sort = true` ([normalization.md](behaviors/normalization.md#sort-rule-formats),
  ICU), never a raw-JS `localeCompare`. The realm has no `Intl`, no
  `WebAssembly`, no `console`, no `SharedArrayBuffer` / `Atomics`, no timers,
  and no host I/O.
- **Argument-taking `Date` forms remain**, since they are functions of their
  arguments: `new Date(ms)`, `new Date(dateOrString)` (after `ToPrimitive`,
  so a `String` object parses like a string), `new Date(y, m, …)`, `Date.UTC`,
  `Date.parse`, and the setters (`setHours`, Annex B `setYear` with its
  0–99 → 1900+ rule, all at UTC). Strings parse in exactly three forms, and
  any other string is `NaN` (implementation-defined legacy formats are outside
  the contract):
  - ISO 8601 date-time strings: `YYYY`, `YYYY-MM`, `YYYY-MM-DD`, optionally
    followed by `THH:mm`, `THH:mm:ss`, or `THH:mm:ss.sss` (**exactly three**
    fraction digits) and `Z` or `±HH:mm`; expanded years `±YYYYYY` except
    `-000000`; an offset-less form is UTC. `T24:00` (all-zero after it) is the
    end of the day.
  - The engine's own `toString()` form, `Www Mmm DD YYYY HH:mm:ss GMT±hhmm`
    (negative years as `-YYYY`), and `toUTCString()` form,
    `Www, DD Mmm YYYY HH:mm:ss GMT` — with real day and month names and the
    fields range-checked (day within the month, `HH` ≤ 23, minutes and
    seconds ≤ 59, offset minutes ≤ 59), so `String(date)` round-trips.

  *Known deviation:* boa also accepts an hour of `24` with non-zero minutes
  or milliseconds (`T24:01`, `T24:00:00.001Z`) and rolls it into the next
  day, where the contract says `NaN`. That is a boa bug; do not rely on it.
- **Arguments are copied in.** A snippet receives a copy of its inputs built
  from their own enumerable keys (a `Date` as a `Date` of the same instant),
  as the core marshals a record into the engine, so it cannot mutate the
  caller's record or array elements — a comparator that assigns to `a.x`
  changes nothing outside the call.

A snippet's throw is reported on one line: `Kind: message` for a thrown
`Error` (`TypeError: Date.now() is not available in a gitsheets snippet: …`),
and the thrown value's engine display, whitespace collapsed, for anything
else (`throw "nope"` → `"nope"`, `throw { a: 1 }` → `{ a: 1 }`). No source
positions or stack frames are included.

A violation is detected **when the snippet runs**, not at sheet open: snippets
are opaque code, and which calls a body makes is not statically decidable. Where
it surfaces depends on the snippet:

| Snippet | Surfaces as | When |
| --- | --- | --- |
| Path-template expression | `PathTemplateError` (`path_render_failed`), naming the `${{ … }}` expression and the forbidden call | Rendering the path — on write, `pathForRecord`, and query planning alike (a throw is never "un-renderable") |
| Raw-JS sort comparator | `ConfigError` (`config_invalid`), naming the field and the forbidden call — the rule is a definition defect, not a record defect | Normalizing a record with two or more elements in that array field — on write and `normalizeRecord` |
| Aggregate `reduce` / `finalize` | `AggregationError` (`aggregation_failed`) | Computing the aggregate ([behaviors/aggregation.md](behaviors/aggregation.md)) |
| Record check | `ValidationError` (`validation_failed`), an issue with `source: 'check'` whose message includes the thrown one — a throw is a failed check | Validating a record: on write, `willChange`, and `checkRecords` ([behaviors/checks.md](behaviors/checks.md)) |

#### Query-time snippets

Query filter predicates (a binding's `{"$pred": "<js expr>"}` filter value)
and index key snippets (the `keyFn` source behind `record_index_unique` /
`record_index_multi`, and an index a binding defines on a sheet) are **not** definition
snippets: their results select or look up records and are never committed. They
run in a separate **query realm** of the same engine: the local offset is still
pinned to UTC (so `getHours()` in a predicate agrees across hosts and
bindings), but the clock and `Math.random` are available and none of the
denials above apply — `value < Date.now()` is a legitimate query. The query
realm never shares globals with the definition realm, so a predicate cannot
hand the clock to a template or comparator.

#### Generated values are not snippets

A [generated id](behaviors/generated-ids.md) needs exactly what the realm
denies, a clock and entropy, and this rule does not bend for it. The boundary is
between *making* a value and *deriving* one:

- A snippet's result is **derived**, again and again: the path is re-rendered
  to find a record, the sort re-applied by `normalize`, the check re-run by
  `checkRecords`. If it could differ between two runs, a stored record would
  stop agreeing with its own definition. So snippets are pure.
- A generated id is **made once**, in the core's write path, in Rust, before
  the record enters the realm. From then on it is data, stored in the record.
  Nothing recomputes it, so nothing depends on the clock that made it.

Generation is therefore declared by naming a kind (`generate = "ulid"`), never
by an expression, and no function that generates is exposed to the realm. The
core takes its clock and entropy through an injectable source, so a test can fix
both and every binding can be shown to produce the same bytes.

**Behavior change (v2.13).** Before this rule covered path expressions and
comparators, their realm had the clock, randomness, and the host time zone: a
template like `${{ publishedAt.getFullYear() }}` or `${{ at.getHours() }}` read
the process's local time, so the same record rendered to different paths on
hosts in different zones — the wart
[path-templates.md](behaviors/path-templates.md#rendering-semantics) already
named. Those methods now read UTC on every host. A sheet whose records were
written on a non-UTC host by such a template can find an existing record at a
different path than the template now renders; the fix is the UTC accessors
(`getUTCFullYear()`) or the declarative [date-bucket
form](behaviors/path-templates.md#date-bucket-references) — see
[docs/migration-guide.md](../docs/migration-guide.md).

**One realm, no host copy.** The core engine is the only place a definition
snippet runs. A binding must not evaluate one in its own runtime, nor keep a
hand-written imitation of the core's semantics (for path rendering, date
handling, locale methods, or comparator ordering) to approximate it: a host
re-implementation can drift from the write path on every engine or runtime
upgrade. A binding that exposes path rendering or record normalization calls
the core for it. (boa exposes two non-standard globals, `TypedArray` and
`Float16Array`; a snippet should not name them.)

**Two constraints this creates:**

- **Thread-confinement.** Embedded JS contexts are single-threaded (`!Send`).
  The persistent context is pinned to the `Store`'s owning thread.
- **Tree caches are consumer-owned, never thread-implicit.** holo-tree's
  parsed-tree cache (`TreeCache`, threaded through a `Context` alongside the
  repository handle) is owned by whoever owns the logical operation: a
  `Transaction` carries one for the lifetime of its private tree, and each
  binding keeps one per thread for committed-ref reads (`recordQuery`,
  `treeReadBlob`, …). Nothing in the core reaches for a global or thread-local
  cache, so an operation that moves between threads carries its cache with it
  and the substrate counters stay the only process-wide state.
- **The engine is part of the canonical-behavior contract.** Sort order and
  partition paths depend on its JS semantics, so the **engine version is pinned**
  and an upgrade is treated like a normalization change (same discipline as the
  TOML serializer and the validator).

## Canonical-form rebaseline

Moving TOML serialization to the Rust `toml`/`toml_edit` stack changes the
canonical bytes (at minimum integer-underscore: `31_618` → `31618`). gitsheets
always serializes *fresh* from an object, so `toml_edit`'s format-preserving "0%
churn" does not apply — expect the integer normalization. This is a **deliberate
one-time re-baseline**:

- **Decision: do it, and do it while gitsheets effectively has a single user.**
  The blast radius (re-normalizing existing repos) only grows with adoption.
- It is a documented change to [`behaviors/normalization.md`](behaviors/normalization.md)
  plus a single re-normalize commit per repo.
- Measurements behind this decision:
  [#196](https://github.com/JarvusInnovations/gitsheets/issues/196).

## Phasing

The DAG in [`plans/`](../plans/) realized this in dependency order — **all three
phases are now done**. The load-bearing sequencing rule held: **the bytes-authority
landed before a second binding existed**, so Node and Python agree on bytes.

1. **Tree ops in Rust** *(done — [#203](https://github.com/JarvusInnovations/gitsheets/pull/203))* —
   `@hologit/holo-tree` binding; tree/blob/commit moved off hologit JS, TOML stays
   JS, behind the unchanged public API.
   (`holo-tree-napi-spike` → `holo-tree-migration`.)
2. **Bytes-authority core** *(done)* — established `gitsheets-core`; moved TOML +
   normalization, path templates, shape validation, and definition-embedded logic
   into it and executed the rebaseline. This was the gate for multi-binding.
   (`toml-core`, `canonical-rebaseline`, `path-template-core`, `validation-core`,
   the codec/collation/normalize plans, etc.)
3. **Engine + thin bindings** *(done — Node cutover [#216](https://github.com/JarvusInnovations/gitsheets/pull/216))* —
   record engine (CRUD/query/index/diff) and the `Sheet`/`Transaction`/`Store`
   state machine in the core; the Node binding re-thinned to a marshalling shell
   over `@gitsheets/core-napi` (`node-binding-thin`) with the direct
   `@hologit/holo-tree` dependency dropped; the Python binding
   (`rust/gitsheets-py`, pyo3) added over the same core, proven byte-identical.

## Non-negotiables (carried from the existing specs)

- **No consumer-visible public-API change** for the Node surface across the
  migration (per [`architecture.md`](architecture.md) / #127). The bytes
  re-baseline is the one deliberate, documented exception, gated on the rebaseline
  decision above.
- Parity passes are required wherever a Rust component replaces a JS one with
  observable output: the TOML serializer (#196), the JSON-Schema validator vs
  `ajv`, and the embedded engine vs `node:vm` (the adoption gate; the host
  realm has since been retired — see *Shipped status* above).
- **Markdown body normalization is native.** Content-typed (`markdown`/`mdx`)
  sheets normalize the body on write with the embedded `dprint-plugin-markdown`
  formatter rather than a host-side `markdownlint` pre-pass, so body bytes are
  identical across bindings. Its **version + config are pinned** as a
  canonical-behavior contract input (like the serializer, engine, validator, and
  collator); switching off the JS `markdownlint` pass is a one-time documented
  body re-baseline (see [`behaviors/content-types.md`](behaviors/content-types.md)).
