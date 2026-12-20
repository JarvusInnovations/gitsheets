---
status: in-progress
depends: []
specs:
  - specs/behaviors/geometry.md
  - specs/behaviors/validation.md
  - specs/behaviors/contracts.md
  - specs/api/errors.md
  - specs/api/sheet.md
  - specs/api/cli.md
  - specs/api/axi.md
  - specs/api/python-binding.md
  - specs/deferred.md
issues: [398]
---

# Plan: geometry declared with the schema, and GeoJSON out

## Scope

Steps 1 to 3 of [#398](https://github.com/JarvusInnovations/gitsheets/issues/398):
a geometry declaration gitsheets knows, in `[gitsheet.schema]` and in contract
documents; the validation that follows from it; and one GeoJSON encoder behind
the library, `git sheet query --format=geojson` and
`gitsheets-axi query --geojson-out`.

In scope:

- The `x-gitsheets-geometry` keyword: accepted by strict compilation at a
  document's root, checked against its document, composed across a sheet's
  contracts and local schema, asserted on every write as a layer-1 issue
  (core, so Node and Python agree).
- Both declaration forms: a point from two number fields, and a field holding
  a GeoJSON geometry object (validated as one).
- `sheet.geometry()`, `sheet.queryGeoJSON()` and the exported encoder
  (`geometryOf`, `toGeoJSONFeature`, `encodeGeoJSON`, `GEOMETRY_KEYWORD`).
- `ConfigError` `geometry_undeclared`; `query --format=geojson` (CLI);
  `query --geojson-out` and `GEOMETRY_UNDECLARED` (axi).
- Docs and the bundled skill references.

Out of scope, specified in [deferred.md](../specs/deferred.md):

- GeoJSON import (#398 step 4).
- Bounding-box filters and spatial indexes (#398 step 5).
- `GeometryCollection`, nested-field points, an altitude field.
- The GeoJSON encoder and a geometry accessor in the Python binding.
- **`gitsheets-api`** (unmerged, #397, its own branch): its provisional
  `[gitsheet.geometry]` config table and its own `formats/geojson.ts` are to be
  replaced by this declaration (`sheet.geometry()`) and this encoder
  (`toGeoJSONFeature` / `encodeGeoJSON`) once both land. Its output already
  matches this encoder's (`id` the record path, `properties` the record,
  `null` geometry for an unusable coordinate), so the swap changes no bytes
  for a point sheet. Nothing on that branch is touched here.

## Implements

- `specs/behaviors/geometry.md` — the whole behavior (new).
- `specs/behaviors/validation.md` — the one gitsheets keyword in strict mode; the assertion in layer 1.
- `specs/behaviors/contracts.md` — the keyword in document requirement 1; geometry is part of a contract; the conflict failure mode.
- `specs/api/errors.md` — `geometry_undeclared`; `code: 'x-gitsheets-geometry'`.
- `specs/api/sheet.md` — `sheet.geometry()`, `sheet.queryGeoJSON()`, the exported encoder.
- `specs/api/cli.md` — `query --format=geojson`.
- `specs/api/axi.md` — `query --geojson-out`, `GEOMETRY_UNDECLARED`.
- `specs/api/python-binding.md` — the core enforces geometry for Python too.
- `specs/deferred.md` — import, area reads, other geometry forms, Python encoder.

## Where schemas are compiled

Established before choosing the keyword's form (it must be known to every
implementation that compiles a schema strictly, or a contract carrying it
fails to open there):

- **Only in the Rust core.** `ajv` was dropped at the Rust-core cutover; the
  Node package (`packages/gitsheets/src/validation.ts`) and the Python binding
  only marshal to the core. Every compile goes through
  `rust/gitsheets-core/src/validation.rs`:
  - `CompiledSchema::compile` / `compile_with_files` / `compile_at`
    (standalone `validateRecord`, napi/py `validate_batch`, the consumer's
    document in `verify_sheet_contract`);
  - `contract::compile_effective_schema` (sheet open in `sheet.rs`, the
    transaction's `open_sheet`, `sheetConfigCheck`, `checkRecords`), which runs
    `reject_unknown_keywords` on the local schema and composes
    `allOf: [contracts…, local]` through `CompiledSchema::compile_composed`;
  - `contract::check_contract_document` and `contract::load_contract`
    (`contracts adopt`, `contracts verify`, `contractLoad`, sheet open), which
    run the same walk on each contract document;
  - `schema_refs::load_schema_files`, which walks each schema file with the
    same strict check.
- The strict check is one function, `reject_unknown_keywords` over
  `walk_schema` with the Draft-07 table `keyword_descent`. The `jsonschema`
  crate itself is lenient (it ignores unknown keywords), so the validator
  build needs no change; only the walk rejects.
- **No precedent** for a custom or `x-` keyword or a registered vocabulary:
  the table is Draft-07 plus the `$`-core and annotation keywords `ajv`
  accepted. This is the first.
- Issue #389 (whole-valued floats) is a serialization difference between the
  two writers, not a compile difference; it does not touch the keyword.

## Design questions

Each recommendation is one place to change.

1. **The declaration's name and form.** *Chosen:* a schema-level keyword at the
   root of the record's object schema, `x-gitsheets-geometry`, valued
   `{ latitude, longitude }` or `{ field }`. The name lives in one constant
   (`GEOMETRY_KEYWORD` in `packages/gitsheets/src/geometry.ts`; the core's
   twin is a `const` beside `keyword_descent`). *Why:* the author wants it
   with the contract, and a contract is a JSON Schema document: only a keyword
   can ride it through `contracts adopt`, canonical TOML, `allOf` composition
   and rung-1 identity with no new machinery. `x-` marks it as an extension to
   any other JSON Schema tool (the OpenAPI convention), and `gitsheets-` says
   whose, so it cannot collide with a future JSON Schema keyword or another
   tool's `x-geometry`. Root-only keeps "the record's geometry" from meaning
   something inside a nested object. *Alternatives:* `x-geometry` (shorter,
   less owned); a plain `geometry` (reads best, but takes a name JSON Schema
   or another vocabulary may want); `format: 'latitude'` / `'longitude'` on
   the two properties (accepted by today's core with no change, since unknown
   formats are ignored, but cannot express the object form, cannot pair two
   lat/lon fields unambiguously, and overloads `format`); a
   `[gitsheet.fields.<field>]` entry as references use (references stay out
   of contracts because they name this repository's other sheets; geometry
   names only the record's own fields, so that reason does not apply, and a
   fields entry could not travel in a contract at all). *To overrule:* the
   constant, the core's table entry, and the spec's examples.
2. **Two number fields vs a geometry-object field.** *Chosen:* both, now, as
   two forms of one declaration. The object form costs a fixed shape check
   (types, position arity and range, ring closure, minimum lengths) and
   nothing in the encoder (it re-emits the object), and it is what lines and
   areas need (#398 step 2). Specifying both now also fixes the grammar so
   the point form cannot paint it into a corner. *Alternative:* point only,
   object form later as a new key (the reserved keys allow it without a
   breaking change). *To overrule:* drop the "Object form" section of
   geometry.md and the `field` branch of the declaration type.
3. **Required or not.** *Chosen:* the declaration does not make its fields
   required; absent coordinates are valid with `null` geometry; exactly one
   of the pair present is an issue. *Alternative:* imply `required` (a
   placeless record could not be stored, which the first consumer's data
   argues against). *To overrule:* geometry.md "Compile-time rules", last
   paragraph.
4. **Where range issues report.** *Chosen:* the existing issue shape, layer 1:
   `source: 'json-schema'`, `code: 'x-gitsheets-geometry'`, `schemaPath` at
   the keyword, `contract` when it came from one. It needs no new `source`
   value and reads as "this keyword failed", as every other layer-1 issue
   does. *Alternative:* a new `source: 'geometry'`. *To overrule:*
   geometry.md "The issue".
5. **Canonical form.** *Found:* nothing needs to change. Coordinates are
   ordinary numbers; an object-form geometry is an ordinary table (keys
   sorted, arrays in order). #389 (a whole-valued float written `0.0` by
   Python and `0` by Node) matters for coordinates on disk, since `40.0` is a
   common latitude, but not for the GeoJSON output, where JSON has one number
   type. Number canonicalization is unchanged here, as asked. No rounding is
   applied on output (RFC 7946 §11.2 suggests six decimals; that would be
   lossy and is a consumer's choice).
6. **Contract composition.** *Chosen:* every declaration in a sheet's
   effective schema must be equal (same form, same fields); equal ones are one
   declaration, unequal ones are `ConfigError` `config_invalid` at sheet open
   naming both documents. A local declaration with a contract that declares
   none is fine (producer-local growth). Each declaring branch asserts on
   records, so a bad coordinate under a contract and an identical local
   declaration reports twice, attributed to each, as a duplicated `minimum`
   would. *Alternative:* local wins, or first contract wins (silent
   disagreement between two parties' maps). *To overrule:* geometry.md rule 4.
7. **`contracts verify` and consumer verification.** *Chosen:* no new rule.
   The declaration is in the canonical bytes, so rung 1 covers it; rung 2
   compiles the consumer's document, keyword included, so it asserts
   coordinates; `contracts verify` re-checks every record against the
   effective schema, which includes the assertion.
8. **Where consumers read it.** *Chosen:* `sheet.geometry()` returns the
   effective declaration (or `null`). The Node binding reads it from the
   documents it already has (the config's `[gitsheet.schema]`, and each
   implemented contract's vendored document), as it already carries a field's
   `reference` for introspection while the core validates; rule 4 makes the
   first declaration found the answer. *Alternative:* a core accessor
   (`sheetGeometry` in napi, `sheet_geometry` in Python), which the Python
   encoder will want; see "Core work" step 6.
9. **Feature `id`.** *Chosen:* the record's path (rendered template, no
   extension), the string `query` annotates and `get`/`read` take, and what
   the `gitsheets-api` spec already uses. Unique within a sheet.
10. **`properties`.** *Chosen:* the record as `query`'s JSON writes it; in
    the object form minus the geometry field (it would duplicate a possibly
    large polygon); in the point form the coordinate fields stay (small, and
    a popup wants them). *Alternative:* always the whole record, or always
    without the geometry fields.
11. **Invalid stored geometry on output.** *Chosen:* `null`, never an error,
    with a count on stderr (CLI) or in the result (axi) pointing at `check`.
    *Alternative:* fail the read.
12. **Error for GeoJSON without a declaration.** *Chosen:* `ConfigError`
    `geometry_undeclared`, status 400 (the request does not fit the sheet;
    CLI exit 64, axi `GEOMETRY_UNDECLARED`), raised before any record is read.
    No per-call geometry option. *Alternative:* `config_invalid` (it is not a
    malformed config), or a usage error (exit 2) in the CLI.

## Choices for review

The author's decisions, each overruled in one place:

- [ ] Keyword name `x-gitsheets-geometry` (vs `x-geometry`, `geometry`) — `GEOMETRY_KEYWORD`.
- [ ] Both forms now (vs point only) — geometry.md "Object form".
- [ ] Object form members: exactly `type` + `coordinates` (no `bbox`, no foreign members), no `GeometryCollection`, no empty coordinate arrays.
- [ ] Point fields may be `'integer'` as well as `'number'`.
- [ ] Not required; one-of-the-pair is an issue.
- [ ] Issues are `source: 'json-schema'`, `code: 'x-gitsheets-geometry'`.
- [ ] Unequal declarations across contracts / local schema fail open (vs a precedence rule).
- [ ] `properties` keeps the point fields and drops the object field.
- [ ] Invalid stored geometry becomes `null` on output (vs an error).
- [ ] `geometry_undeclared` is a `ConfigError` with status 400.
- [ ] Node reads the effective declaration host-side (vs a core accessor now).

## Approach

TypeScript (this branch):

1. `packages/gitsheets/src/geometry.ts`: `GEOMETRY_KEYWORD`, the
   `GeometryDeclaration` type, `readGeometryDeclaration(doc)` (the root
   keyword of one document, shape-checked), `effectiveGeometry(docs)`,
   `geometryOf(record, declaration)`, `toGeoJSONFeature`, `encodeGeoJSON`
   (async generator of text chunks).
2. `ConfigError` `geometry_undeclared` (status 400) in `errors.ts`.
3. `Sheet.geometry()` (config `[gitsheet.schema]` plus each `implements`
   contract's vendored document, read from the sheet's snapshot or
   transaction tree) and `Sheet.queryGeoJSON(filter, opts)` over `query`.
4. Exports in `index.ts`.
5. CLI `query --format=geojson`: streams `encodeGeoJSON` over `sheet.query`,
   honoring `--fields` and `--limit`; stderr count of invalid geometry.
6. axi `query --geojson-out[=path]`: writes the collection from the full
   matched set; reports `rows`, `cols`, `columns`, `with_geometry`,
   `invalid_geometry`; `GEOMETRY_UNDECLARED` mapping.
7. Docs (`docs/`) and `skills/gitsheets/references/`.

Core work (Rust; see "Status of this branch"):

1. `validation.rs`: `pub const GEOMETRY_KEYWORD: &str = "x-gitsheets-geometry";`
   accept it in the strict walk only at depth 0. `walk_schema` visits keys
   with no depth, so either give `reject_unknown_keywords` a root-aware
   wrapper (skip the key in the root map's own iteration, reject it in every
   recursive call) or add a `depth` argument to `walk_schema`. Schema files
   (`schema_refs::load_schema_files`) walk each file as a nested document:
   the keyword at a file's root must still be rejected (rule 1), so the file
   walk uses the non-root variant.
2. A `geometry` module: `Declaration { Point { latitude, longitude }, Object { field } }`,
   `parse(&Json) -> Result<Option<Declaration>>` (rule 2), and
   `check_fields(&decl, doc_properties)` (rule 3) where the local schema's
   properties are read through the root `$ref` chain
   (`schema_refs::root_required` has the chain walk to reuse).
   `ConfigInvalid` for `[gitsheet.schema]`, `ContractInvalid` from
   `check_contract_document` / `load_contract`.
3. `CompiledSchema` gains `geometry: Vec<(Option<usize>, Declaration)>`
   (`None` = bare schema, `Some(i)` = `allOf` branch). `compile`,
   `compile_with_files`, `compile_at` fill it from the root;
   `compile_effective_schema` fills it per branch and enforces rule 4
   (`ConfigInvalid`, naming the contract names or `[gitsheet.schema]`).
   `validate()` appends geometry issues after the `jsonschema` errors, with
   `code: "x-gitsheets-geometry"`, `schema_path` `#/x-gitsheets-geometry` or
   `#/allOf/<i>/x-gitsheets-geometry`, and `contract` from
   `contract_for_schema_path`, so attribution needs no new code.
4. The assertions (geometry.md "Point form", "Object form") on the core
   `Value` (not the JSON view, so `nan`/`inf` are seen as non-finite). The
   message strings are the spec's.
5. Rust tests beside `validation.rs` and `contract.rs`, and napi
   `test/validation-parity.mjs` / `test/contracts.mjs` cases; Python
   `tests/` cases for a write, `validate_batch` and `check_records`.
6. Optional: `sheetGeometry(gitDir, treeRef, name, configPath, openRoot, prefix)`
   in napi and `sheet_geometry` in Python, returning the effective
   declaration; then `Sheet.geometry()` calls it instead of reading host-side.
7. Release order per `CLAUDE.md`: core-napi release first, manifest sync,
   then the JS release.

## Status of this branch

**Paused for a design review (2026-12-20).** The core half was built with a
Rust toolchain on a later pass: the strict walk accepts `x-gitsheets-geometry`
at a document root only, a `geometry` module checks the declaration and asserts
it on records, composition enforces rule 4, `Sheet::geometry` feeds
`sheetGeometry` (napi), `CoreTransaction.geometry` and `sheet_geometry`
(Python), `Sheet.geometry()` reads from the core, and `contracts adopt` /
`verify` validate each effective document at its own root. Core unit tests,
the napi geometry test and the Node geometry, CLI, contract-journey and axi
tests pass against a locally built addon; the full suites, clippy and the
Python tests were not run before the pause.

The review: the current JSON Schema core draft makes `x-`-prefixed keywords
annotations that must not affect evaluation, and OGC API Features Part 5
marks a geometry property on the property itself (`x-ogc-role:
primary-geometry`, `format: geometry-point`). Under that reading the keyword
should only say where the geometry is, and ranges and geometry shape should be
ordinary schema. If the author settles there, the assertion half of the core
work (`geometry::record_problems` and the issues `CompiledSchema::validate`
appends) goes, the root-only exception becomes "any `x-` keyword is an
annotation", and the spec's Validation section is rewritten; the declaration
reader, the accessors, the encoder and the CLI/axi surfaces carry over.

## Validation

TypeScript side:

- [x] `readGeometryDeclaration` / `effectiveGeometry`: both forms, absent, malformed shapes (`ConfigError` `config_invalid`), conflicting documents (`config_invalid` naming both), equal documents (one declaration)
- [x] `geometryOf`: point in range, absent (`null`), one of the pair (`null`), out of range, non-finite, non-number (`null`); object form for each geometry type, unclosed ring, short line, bad position, extra member (`null`)
- [x] `toGeoJSONFeature`: member order, `id` from the record path, point fields kept, object field dropped, `--fields`-style projection
- [x] `encodeGeoJSON`: parses as one JSON document; empty collection; RFC 7946 structure asserted by hand for every feature; streams (yields before the input ends)
- [x] `sheet.queryGeoJSON` on a sheet with no declaration throws `ConfigError` `geometry_undeclared` before reading
- [x] `sheet.geometry()` is `null` for a sheet without the keyword (contract-implementing sheet included)
- [x] CLI `query --format=geojson`: collection on a synthetic sheet (declaration stubbed), `--limit`, `--fields`, invalid-geometry stderr line, exit 64 with no declaration
- [x] axi `query --geojson-out`: file contents, reported counts, `GEOMETRY_UNDECLARED`
- [x] Every existing test passes unchanged (workspace `npm test`); type-check and build clean
- [x] Docs and the bundled skill references updated

Core (not on this branch yet):

- [ ] Strict walk accepts the keyword at a document root only; rejects it nested and at a schema file's root
- [ ] Rules 2 and 3 in `[gitsheet.schema]` (`config_invalid`) and in a contract document (`contract_invalid` at adopt and open)
- [ ] Rule 4 across contracts and local schema
- [ ] Point and object assertions with the spec's issue shape, attributed to a contract
- [ ] The same in Python (write, `validate_batch`, `check_records`)
- [ ] A contract carrying the declaration through `contracts adopt` → canonical TOML → `implements` → `contracts verify`, and rung 2 against a consumer document carrying it
- [ ] `sheet.geometry()` returns the declaration end to end; CLI and axi GeoJSON on a real declared sheet
- [ ] `cargo test`, `cargo clippy -D warnings`, napi and Python suites

## Risks / unknowns

- **Untested core sketch.** The core steps above are a reading of the code,
  not a build. The depth-aware walk is the subtle part: the same walker
  serves the contract document checks (`plans/contracts-core.md` "Openness
  detection depth").
- **Messages are spec text.** The geometry messages are fixed in the spec so
  Node and Python print the same thing; the `jsonschema` crate's own messages
  are not, so tests should assert codes and paths, and the geometry messages
  only where the spec fixes them.
- **`properties` with bigint or datetime values.** The encoder uses the same
  `JSON.stringify` as `query --format=json`, so it fails or converts exactly
  where that output does.

## Notes

Checked so far (the TypeScript side, against the published core 0.13.0):

- The workspace suite passes: `gitsheets` 738 tests (674 before), `gitsheets-axi`
  198 (195 before), the napi suite's 160 unchanged.
- Encoder output, synthetic (every geometry type) and real, passes
  `@placemarkio/check-geojson` with no issues; it was run once from a scratch
  directory, not added as a dependency. The unit tests assert RFC 7946
  structure by hand.
- Real data: a scratch clone of a 1,029-record places sheet (numeric
  `latitude` / `longitude`, required and range-bounded by its contract)
  encoded through `encodeGeoJSON` with the point declaration supplied: 1,029
  features, 1,029 unique ids, 1,029 non-null `Point` geometries, 0 invalid,
  838,123 bytes, about 110 ms to encode (the plain JSON query of the same sheet
  takes about 0.4 s end to end in the CLI). `check` on the sheet passes.
- The same sheet carries a provisional `[gitsheet.geometry]` table (from
  `gitsheets-api`); the current core tolerates unknown `[gitsheet.*]` tables, so
  it opens and checks clean with it present.
- Adding `x-gitsheets-geometry` to that sheet's contract (written in canonical
  form: it renders as an `[x-gitsheets-geometry]` table, sorted last) makes
  `check` and `contracts verify` fail with `contract_invalid` "unknown JSON
  Schema keyword 'x-gitsheets-geometry'", which is the core work this plan
  still needs.

## Follow-ups
