---
status: in-progress
depends: []
specs:
  - specs/behaviors/validation.md
  - specs/api/python-binding.md
issues: [391]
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

- [ ] A failing test reproduces #391 first (CLI upsert into a root-`$ref` sheet), then passes.
- [ ] Core tests: root `$ref`, nested `$ref` with fragment, `../` outside `.gitsheets/`, a file referencing another file, a cycle; each refused form gives `config_invalid` naming the `$ref`; a typo'd keyword in a file is refused; template coherence reads the referenced `required`.
- [ ] Refs resolve from the commit, not the working directory (an uncommitted edit to the file has no effect).
- [ ] Node: `Sheet.upsert` with and without a Standard Schema validator, `validateRecord` with `schemaSource`, and without it (clear `config_invalid`).
- [ ] CLI `upsert` exits non-zero on a schema compile error (the issue saw exit 0).
- [ ] Python: a transaction upsert into a `$ref` sheet, and `validate_batch` with the location arguments.
- [ ] Full checks pass: `cargo test -p gitsheets-core`, clippy, napi `npm test`, `npm run build`, `npm run type-check`, `npm test`, Python `pytest`.

## Risks / unknowns

- **URI normalization.** The retriever maps the crate's resolved URI back to a
  tree path; percent-encoding and dot-segment handling must match the
  resolver's. Tested with `../` and nested directories.
- **Overlap with a sibling feature branch** touching `sheet.ts`; keep the
  edits there to the validation call sites.

## Notes

## Follow-ups
