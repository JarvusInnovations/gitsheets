---
status: done
depends: []
specs:
  - specs/behaviors/validation.md
  - specs/api/python-binding.md
issues: [391]
pr: 394
---

# Plan: schema `$ref` to a JSON file (#391)

## Scope

Make a `[gitsheet.schema]` `$ref` to a JSON file work as
[behaviors/validation.md § Schema files](../specs/behaviors/validation.md#schema-files-ref-to-a-json-file)
says: loaded from the tree the config was read from, relative to the document
holding the `$ref`, strict-checked, with the refused forms reported as
`ConfigError` (`config_invalid`). Today every such sheet fails to open with
"No base URI is available".

Out: `$ref` inside contract documents (contracts stay self-contained; closure
vendoring is deferred in `specs/deferred.md`); TOML schema files; any network
or working-directory fetch.

## Implements

- `specs/behaviors/validation.md` — Schema files: resolution base, supported
  forms, refused forms, strict mode over files, template coherence through a
  root `$ref`, every compile site resolving the same way, `validateRecord`'s
  `schemaSource`.
- `specs/api/python-binding.md` — `validate_batch(..., git_dir=, tree_ref=, config_path=)`.

## Approach

1. **Core (`gitsheets-core`).** A resolver walks the schema's `$ref`s
   (reusing `walk_schema`), resolves each non-`#` reference against the
   holding document's tree path, refuses schemes / absolute paths / climbing
   above the root, reads each blob from the tree, parses JSON, runs the
   strict keyword walk on it, and recurses into it. The loaded documents go to
   the `jsonschema` builder through a base URI for the config's tree path and
   an in-memory retriever, so `$ref` evaluation (and the reported schema
   paths) are the crate's own. A schema with no file refs compiles exactly as
   before. `Sheet::open` (and the contract composition path) compile through
   it; template coherence reads `required` through a root `$ref` chain.
2. **napi.** `validateBatch(schema, records, source?)` takes an optional
   `{ gitDir, treeRef, configPath }`; the repo is opened only when the schema
   holds a file ref.
3. **Node package.** `validateRecord` takes `schemaSource`; every host-side
   compile of a sheet schema passes it: the Standard-Schema path in
   `Sheet.upsert` / `patch` / tx-bound writes (the sheet's config tree),
   CLI `check`, CLI `contracts adopt`'s gate, and gitsheets-axi `check` /
   `contracts verify`.
4. **Python.** `validate_batch` gains keyword-only `git_dir`, `tree_ref`,
   `config_path`; sheet-level surfaces (transactions, `verify_sheet_contract`,
   `record_query(sheet=)`) get the fix through `Sheet::open`.

## Validation

- [x] A failing test reproduces #391 first (CLI upsert into a root-`$ref` sheet), then passes.
- [x] Core tests: root `$ref`, nested `$ref` with fragment, `../` outside `.gitsheets/`, a file referencing another file, a cycle; each refused form gives `config_invalid` naming the `$ref`; a typo'd keyword in a file is refused; template coherence reads the referenced `required`.
- [x] Refs resolve from the commit, not the working directory (an uncommitted edit to the file has no effect).
- [x] Node: `Sheet.upsert` with and without a Standard Schema validator, `validateRecord` with `schemaSource`, and without it (clear `config_invalid`).
- [x] CLI `upsert` exits non-zero on a schema compile error (the issue saw exit 0).
- [x] Python: a transaction upsert into a `$ref` sheet, and `validate_batch` with the location arguments.
- [x] Full checks pass: `cargo test -p gitsheets-core`, clippy, napi `npm test`, `npm run build`, `npm run type-check`, `npm test`, Python `pytest`.

## Risks / unknowns

- **URI normalization.** The retriever maps the crate's resolved URI back to a
  tree path; percent-encoding and dot-segment handling must match the
  resolver's. Tested with `../` and nested directories.
- **Overlap with a sibling feature branch** touching `sheet.ts`; keep the
  edits there to the validation call sites.

## Notes

- **Reproduced first.** The new core tests run against the unfixed core
  failed with the issue's exact "No base URI is available"; the CLI repro from
  the issue now upserts.
- **Tx-bound host step goes through the core sheet.** Approach item 3 said
  every host site passes `schemaSource`; while building it, the tx-bound
  sites turned out to read config from the transaction's tree
  (`plans/tx-sheet-config-from-tx-tree.md`), which a `treeRef` cannot name.
  So tx-bound sheets run the JSON-Schema step through
  `CoreTransaction.validateShape` (the opened core sheet's effective schema),
  and standalone sheets, CLI `check`, `contracts adopt` / `verify` and the
  AXI commands pass `schemaSource`. A side effect, in line with
  validation.md "Rule": on a tx-bound sheet with a consumer validator,
  declared contracts now run before that validator, not only in the core's
  later pass. The spec's "Where it resolves" bullet was corrected in the same
  branch to name the transaction's tree.
- **Exit code.** The issue saw exit 0; the CLI exits 64 (`ConfigError`) on a
  schema-file failure here, and a test pins non-zero. The 0 was likely the
  `npx` wrapper or the shell pipeline in the report.
- **Not supported, by design:** URI-scheme refs (no fetching), absolute
  paths, refs above the tree root, TOML schema files, and `$ref` in contract
  documents (deferred: contract closure vendoring).
- **Core change, napi release order.** `gitsheets-core` changed, so per the
  release rules a `core-napi-v*` release must precede the next JS release.

## Follow-ups

- None.
