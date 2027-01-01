---
status: in-progress
depends: []
specs:
  - specs/behaviors/titles.md
  - specs/behaviors/distribution.md
  - specs/api/sheet.md
  - specs/api/errors.md
  - specs/api/cli.md
  - specs/api/axi.md
  - specs/api/python-binding.md
issues: [446]
---

# Plan: an optional title template names a record to a person

## Scope

A sheet can say where a record lives but not what to call it. Add
`[gitsheet].title`, the rule for a record's title with its fallbacks, the
library functions that read titles, and titles in the CLIs and in messages that
name a record. Make the same rule run in a browser.

Out of scope: layout of any kind, and showing a reference by the title of the
record it names.

## Implements

- `specs/behaviors/titles.md`: all of it.
- `specs/behaviors/distribution.md`: the WebAssembly module ships in the npm
  package.
- The `api/` specs: `titleOf`, `titleFields`, `titles`, `ValidationIssue.title`,
  `--title`, the axi columns, `sheet_titles` in Python.

## Approach

1. **Core.** The title template is a second `path_template::Template`, rendered
   by `render_label`, which refuses no character and never fails. `title.rs`
   holds the fallback rule. `Sheet::open` validates the config.
2. **Index.** The core lists every record with its blob id, and reads only the
   blobs the caller does not already have a title for. The Node `Sheet` keeps
   the titles by blob id, for one config.
3. **Messages.** A title is made only when there is a problem to report.
4. **Browser.** The core's repository half goes behind a default `repo` feature.
   `gitsheets-wasm` builds the rest, with no imports, and `gitsheets/title`
   wraps it.

## Validation

- [ ] Each fallback, and a template that is blank, un-renderable or throws
      (`title.rs`, `sheet-titles.test.ts`).
- [ ] Every kind of expression gives the text `path` gives
      (`sheet-titles.test.ts`).
- [ ] The referenced fields, in template order.
- [ ] The index does no work when nothing moved, reads only changed records
      after a commit, and is made again when the config changes.
- [ ] A bad `title` is `config_invalid`, naming the file and the key
      (`title_tests.rs`, `sheet-titles.test.ts`).
- [ ] The `gitsheets/title` entry, bundled for a browser, holds no module but
      its own, and titles records in a realm with no Node globals
      (`title-browser.test.ts`).
- [ ] CLI output without `--title` is byte for byte what it was
      (`cli-titles.test.ts`).
- [ ] axi output for a sheet whose records have only keys is unchanged
      (`titles.test.ts`).
- [ ] The full suites, type checks and clippy pass, in CI too.

## Risks / unknowns

- **Size of the browser module.** About 3 MB (under 1 MB compressed), nearly
  all of it the JavaScript engine. A second evaluator in TypeScript would be
  small and would drift, so it is not an option.
- **The npm publish workflow now compiles Rust**, for this module only.

## Notes

## Follow-ups
