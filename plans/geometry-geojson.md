---
status: done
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
pr: 399
---

# Plan: geometry marked on the schema, and GeoJSON out

## Scope

Steps 1 to 3 of [#398](https://github.com/JarvusInnovations/gitsheets/issues/398):
say where a record's geometry is, in its schema or contract; keep coordinates
valid; and read a sheet out as GeoJSON from one encoder.

In scope:

- **`x-` keywords are annotations** everywhere a schema is strictly compiled:
  accepted at any depth, never evaluated (core).
- **Geometry marks** on the record schema's top-level properties: OGC API
  Features Part 5's `x-ogc-role: primary-geometry` (field form, with OGC's
  informational `format`) and gitsheets' `x-gitsheets-role: latitude` /
  `longitude` (pair form); the config errors for a mark gitsheets cannot use;
  agreement across a sheet's documents (core).
- The effective-geometry accessor in every binding: `Sheet::geometry` (core),
  `sheetGeometry` / `CoreTransaction.geometry` (napi), `sheet_geometry`
  (Python), `sheet.geometry()` (Node).
- One GeoJSON encoder in the Node package (`encodeGeoJSON`,
  `toGeoJSONFeature`, `geometryOf`, `readGeometryDeclaration`,
  `noGeometryMessage`), `sheet.queryGeoJSON()`, `ConfigError`
  `geometry_undeclared`, `query --format=geojson` (CLI),
  `query --geojson-out` and `GEOMETRY_UNDECLARED` (axi).
- Docs, with copyable subschemas, and the bundled skill references.

Out of scope, in [deferred.md](../specs/deferred.md): GeoJSON import (#398 step
4); bounding-box filters and spatial indexes (step 5); nested-field points, an
altitude role, secondary geometries, checking a value against its OGC
`format`; the GeoJSON encoder in Python.

**`gitsheets-api`** (unmerged, #397, its own branch): its provisional
`[gitsheet.geometry]` table and its own `formats/geojson.ts` are to be replaced
by `sheet.geometry()` and `encodeGeoJSON` / `toGeoJSONFeature` once both land.
For a pair-marked sheet the output is byte-for-byte what its formatter writes
(`id` the record path, `properties` the record, `null` for an unusable
coordinate). Nothing on that branch is touched here.

## Implements

- `specs/behaviors/geometry.md` — the whole behavior (new).
- `specs/behaviors/validation.md` — `x-` keywords are annotations.
- `specs/behaviors/contracts.md` — annotations in requirement 1; annotations are part of identity; the disagreement failure mode.
- `specs/api/errors.md` — `geometry_undeclared`.
- `specs/api/sheet.md` — `sheet.geometry()`, `sheet.queryGeoJSON()`, the exported encoder.
- `specs/api/cli.md`, `specs/api/axi.md` — GeoJSON output.
- `specs/api/python-binding.md` — `sheet_geometry`.
- `specs/deferred.md` — import, area reads, other geometry forms, Python encoder.

## How the design got here

The first design (this branch's earlier commits) was a root keyword,
`x-gitsheets-geometry = { latitude, longitude }` or `{ field }`, that gitsheets
registered, checked against its document and **asserted** on records (range and
shape issues with `code: 'x-gitsheets-geometry'`). In review the author
pointed at two conventions:

- the JSON Schema core specification's current draft, "Implicit annotation
  keywords": keywords beginning with `x-` are annotations, must be collected as
  such, must not affect evaluation, and extension keywords must not begin with
  `x-`; other unrecognized keywords must be refused;
- OGC API Features Part 5 (Schemas), which marks a geometry property on the
  property itself: `"x-ogc-role": "primary-geometry"`,
  `"format": "geometry-point"` and the like.

So the keyword that triggered validation went, and the settled shape is: the
mark is an annotation on the property; validation is ordinary schema. The
assertion code, the root-only walk exception and the schema-file special case
were removed (nothing had been released). The `contracts adopt` / `verify`
change that validated each effective document separately was reverted: it
existed only because the root keyword failed strict compilation once nested
under the host-side `allOf`, and property-level `x-` annotations compile at any
depth.

## Where schemas are compiled

Only in the Rust core; Node and Python marshal to it. Every strict compile runs
`reject_unknown_keywords` over `walk_schema` with the table `keyword_descent`
in `rust/gitsheets-core/src/validation.rs`: sheet open and transactions
(`contract::compile_effective_schema`), contract documents (`load_contract`,
`check_contract_document`), schema files (`schema_refs::load_schema_files`),
and standalone compiles (`CompiledSchema::compile*`: `validateRecord`,
`validate_batch`, a consumer's document in `verify_sheet_contract`). The one arm
`k if k.starts_with("x-") => Descent::None` makes `x-` keywords known in all of
them at once; the `jsonschema` crate ignores keywords it does not know, so they
cannot affect evaluation, and the walk never descends into their values.

## Design questions

1. **Where the mark lives.** *Chosen:* on the property, as an annotation:
   OGC's `x-ogc-role: primary-geometry` for a GeoJSON field, gitsheets'
   `x-gitsheets-role: latitude` / `longitude` for a pair. *Why:* the JSON
   Schema draft makes `x-` keywords annotations, and OGC already names this
   exact fact; an OGC-aware tool recognizes the field without knowing
   gitsheets. *Alternatives:* a root keyword (the first design, retired); a
   `[gitsheet.fields]` entry (cannot travel in a contract).
2. **Validation.** *Chosen:* none from the mark. Ranges are `minimum` /
   `maximum`; a geometry's shape is a subschema on the property (the docs give
   a copyable Point). *Why:* the draft's rule, and any validator can run it.
3. **Config errors.** *Chosen:* refuse a mark gitsheets could not use (several
   primary geometries; several latitudes or longitudes; half a pair; both
   forms; an unknown `x-gitsheets-role` value; a role on a property whose
   `type` cannot hold it; a sheet's documents disagreeing). These are tooling
   refusals at the time marks are read, never record evaluation. The type rule
   is the closest to "an annotation affecting evaluation" and is the one to
   make a warning if the author prefers.
4. **Where marks are read.** *Chosen:* the top-level properties of the record's
   root schema only (through a root `$ref` chain for `[gitsheet.schema]`).
   Roles elsewhere are plain annotations.
5. **Contract identity.** *Chosen:* annotations are part of the canonical bytes,
   so two documents differing only in an annotation are different contracts
   (rung 1 misses; rung 2 passes whenever records conform, since annotations
   change no result). No exception to content identity.
6. **Canonical form.** Nothing changes; #389 (whole-valued floats) affects disk
   bytes, not encoded features.
7. **Feature `id`, `properties`, invalid geometry, the error.** Unchanged from
   the first design: `id` the record path; `properties` the record minus a
   field-form geometry field, pair fields kept; implausible stored geometry is
   `null` and counted; `ConfigError` `geometry_undeclared` (400) before
   reading. The field form's geometry is emitted when it is *structurally* a
   GeoJSON geometry (type and coordinate nesting), since ranges and closure are
   the author's schema.

## Choices for review

Each is overruled in one place.

- [ ] **Borrow OGC's keywords, stay on Draft-07.** gitsheets takes OGC's
  `x-ogc-role` / `primary-geometry` and its `format` values, nothing else of
  OGC's dialect. (`geometry.rs` constants; spec "Field form".)
- [ ] **A `type` on the spatial property is allowed and usual.** OGC's logical
  schemas carry no `type` on a spatial property; gitsheets schemas validate
  storage, so they usually say `type = 'object'`. Both open. A declared `type`
  that cannot hold the value is refused (could be a warning instead).
- [ ] **One primary geometry per sheet.** Several `primary-geometry` marks, or
  both forms at once, are refused rather than one being picked.
- [ ] **Pair role names** `x-gitsheets-role = 'latitude'` / `'longitude'`
  (vs. e.g. `x-gitsheets-geometry-role`, or `lat` / `lon`). (`geometry.rs`
  constants.)
- [ ] **`properties` keeps the pair fields** (and drops a field-form geometry
  field). (`toGeoJSONFeature`.)
- [ ] **Unknown `x-gitsheets-role` values are refused**, unknown `x-ogc-role`
  values are plain annotations.
- [ ] **Annotations are part of contract identity** (no normalization that
  strips them before hashing).
- [ ] `geometry_undeclared` is a `ConfigError` with status 400.

## Status of this branch

Implemented and tested at every level, against a locally built core. Per the
plan protocol the closeout commit (`status: done`, `pr: <n>`) is made once the
pull request has a number; until then the plan stays `in-progress` with every
box below ticked.

## Validation

- [x] Core: `x-` keywords accepted at the root, on a property, nested
  (`items`), inside `definitions`, in a schema file, in a contract document;
  results identical to the same schema without them; `x_foo`, `X-foo`,
  `xgeometry`, `frobnicate` still refused
- [x] Core: an unknown `format` on a `type = 'object'` property compiles and
  changes no result
- [x] Core: both forms read (field with `format`; OGC's own example with no
  `type`); roles below the top level and other OGC roles are plain annotations;
  a root `$ref` schema file's marks are read
- [x] Core: every config error, with its message and the document named;
  `contract_invalid` for a contract at open and at `check_contract_document`;
  disagreement across documents; equal marks and a contract with none open
- [x] Core: a contract's ranges come from `minimum`/`maximum`, attributed to
  the contract; a document differing only in an annotation hashes differently
- [x] napi: `sheetGeometry` / `CoreTransaction.geometry` shapes, the typed
  error, annotations changing no `validateBatch` result
- [x] Python: `sheet_geometry`, `ConfigError`, ranges from `maximum` in a write
  and in `check_records`, annotations changing no `validate_batch` result
- [x] Node: `readGeometryDeclaration` (both forms, every refusal),
  `geometryOf` (pair ranges; field plausibility for every type and
  `GeometryCollection`; no range or closure checks), `toGeoJSONFeature`,
  `encodeGeoJSON` (RFC 7946 structure by hand, empty, limit, fields,
  streaming, invalid count)
- [x] Node: `sheet.geometry()` from a sheet schema, a contract, a transaction,
  the field form and OGC's example; refusals; `queryGeoJSON` refusal before
  reading; encoding both forms; a validated Point subschema
- [x] CLI: `query --format=geojson` output, `--filter` / `--fields` /
  `--limit`, the stderr count, exit 64 unmarked; the contract journey (adopt
  refused on breaking data, vendored canonically with the roles, `implements`,
  `contracts verify`, GeoJSON, an enforced write, `check`)
- [x] axi: `--geojson-out` file and counts, `GEOMETRY_UNDECLARED`
- [x] Every existing test passes; build, type-check, clippy and the core tests
  clean (results in Notes)
- [x] Docs, copyable subschemas, skill references

## Release

`rust/gitsheets-core` changed, so the core ships first (CLAUDE.md "Releases"):

1. Merge this PR into `develop`. CI's `ci.yml` builds the napi addon from
   source before the JS suite, and `rust-core.yml` runs the core tests, clippy,
   the napi suite and the Python suite, so every test here runs against this
   branch's core in CI.
2. Tag `core-napi-v0.14.0` on `develop` with the manifests **un-bumped**
   (`core-napi.yml` stamps the version from the tag).
3. Wait for the seven `@gitsheets/core-napi*` packages on npm.
4. Sync PR in the pattern of #396: `rust/gitsheets-napi/package.json` version
   and platform `optionalDependencies`, `npm/*/package.json`, the
   `packages/gitsheets` dependency range to `^0.14.0` (a `^0.13.0` range does
   not accept 0.14), and the lockfiles. Merge.
5. Run the `jarvus-release-flow` skill on the auto-opened `Release: v*` PR
   (`publish-npm.yml` tests against the published binaries, which is why
   steps 2 to 4 come first).
6. Python, independently: bump `rust/gitsheets-py/Cargo.toml` (0.10.0 → 0.11.0)
   on `develop`, then tag `py-v0.11.0` from a commit where `rust-core.yml` is
   green.

## Risks / unknowns

- **Config cache.** `parseConfigEntry` memoizes sheet configs by blob hash and
  skips the core's open-time check on a hit, so a byte-identical config opened
  earlier is not re-checked when its vendored contract changes. Existing
  behavior, not from this branch; one test uses distinct config bytes because
  of it.
- **`properties` with bigint or datetime values.** The encoder uses the same
  `JSON.stringify` as `query --format=json`.

## Notes

Checks run on the final shape (host: Linux x64, Node 22, Rust 1.99.1 via
asdf, the napi addon built locally with `npm run build -w @gitsheets/core-napi`
so the workspace link loads it instead of the published 0.13.0):

- `cargo build --workspace --all-targets`; `cargo test -p gitsheets-core`:
  419 passed, 5 ignored (plus the 4 corpus-parity tests);
  `cargo clippy --workspace --all-targets -- -D warnings`: clean.
- napi suite (`npm test -w @gitsheets/core-napi`): 164 passed (160 before, 4
  new in `test/geometry.mjs`).
- Workspace `npm run build`, `npm run type-check`, `npm test`: `gitsheets` 738
  passed, `gitsheets-axi` 198 passed.
- Python, CI's `python` job steps in a scratch virtualenv with the host's
  `uv` (CPython 3.12; CI uses 3.11): `maturin build --release`, install the
  wheel, `pytest tests/`: 146 passed, including `test_geometry.py` and the
  cross-binding parity suite.
- `cargo fmt --check` is not clean on `develop` (31 files) and CI does not run
  it; the new files are rustfmt-clean.
- Real data, a scratch clone of a 1,029-record places sheet with the pair
  roles added to its adopted contract (which already bounds the fields with
  `minimum`/`maximum`): `check` and `contracts verify` pass;
  `query --format=geojson` writes 1,029 features, all non-null `Point`s, 0
  invalid, 838,123 bytes, in 0.37–0.46 s end to end (the plain JSON query:
  0.37 s). A throwaway out-of-range latitude is reported by `check` through
  the contract's `maximum`, and the GeoJSON run counts it on stderr.
- Earlier, on the first design, the encoder's output passed
  `@placemarkio/check-geojson` with no issues (run once from scratch, not a
  dependency); the encoder's output for the pair form is unchanged since.

## Follow-ups
