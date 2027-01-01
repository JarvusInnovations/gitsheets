---
status: done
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
pr: 447
---

# Plan: an optional title template names a record to a person

## Scope

A sheet can say where a record lives but not what to call it. Add
`[gitsheet].title`, the rule for a record's title with its fallbacks, the
library functions that read titles, titles on issues and conflicts, and
`--title` in the CLIs. Make the same rule run in a browser.

Out of scope: layout of any kind, and showing a reference by the title of the
record it names.

## Implements

- `specs/behaviors/titles.md`: all of it.
- `specs/behaviors/distribution.md`: the WebAssembly module ships in the npm
  package.
- The `api/` specs: `titleOf`, `titleFields`, `titles`, `ValidationIssue.title`,
  `--title` in both CLIs, `sheet_titles` in Python.

## Approach

1. **Core.** The title template is a second `path_template::Template`, rendered
   by `render_label`, which refuses no character and never fails. `title.rs`
   holds the fallback rule. `Sheet::open` validates the config.
2. **Index.** The core lists every record with its blob id, and reads only the
   blobs the caller does not already have a title for. The Node `Sheet` keeps
   the titles by blob id, for one config.
3. **Issues.** A title is made only when there is a problem to report. It is a
   field of the issue, never part of its message.
4. **Browser.** The core's repository half goes behind a default `repo` feature.
   `gitsheets-wasm` builds the rest, with no imports, and `gitsheets/title`
   wraps it.

## Validation

- [x] Each fallback, and a template that is blank, un-renderable or throws
      (`title.rs`, `sheet-titles.test.ts`).
- [x] Every kind of expression gives the text `path` gives
      (`sheet-titles.test.ts`).
- [x] The referenced fields, in template order.
- [x] The index does no work when nothing moved, reads only changed records
      after a commit, and is made again when the config changes.
- [x] A bad `title` is `config_invalid`, naming the file and the key
      (`title_tests.rs`, `sheet-titles.test.ts`).
- [x] The `gitsheets/title` entry, bundled for a browser, holds no module but
      its own, and titles records in a realm with no Node globals
      (`title-browser.test.ts`).
- [x] CLI output without `--title` is byte for byte what it was
      (`cli-titles.test.ts`).
- [x] axi output without `--title` holds no title, with a template or a heading
      (`titles.test.ts`).
- [x] No API response holds a title (`issue-titles.test.ts`, by route).
- [x] The full suites, type checks and clippy pass, in CI too.

## Risks / unknowns

- **Size of the browser module.** About 3 MB (under 1 MB compressed), nearly
  all of it the JavaScript engine. A second evaluator in TypeScript would be
  small and would drift, so it is not an option.
- **The npm publish workflow now compiles Rust**, for this module only.

## Notes

- The index follows the existing mechanism (in memory, per handle, by tree
  hash). It can also rebuild from changed records alone, because a title
  depends only on the record blob and the config blob. A persistent index would
  need a store outside the data tree and a pruning rule; the spec says what it
  would hold.
- Adding `title` to an issue reached the HTTP API, where an issue may name a
  record the caller cannot read. `gitsheets-api` leaves it out. Review found
  that titles in `message` text reached the API's `detail` all the same, and
  changed CLI output for markdown sheets that had asked for nothing, so titles
  are data only and the CLIs show them on request.
- The publish workflow's new steps run for the first time at the next `v*` tag.

## Follow-ups

- Show a reference field by the title of the record it names (spec, "Not
  here"). Not tracked: no consumer yet.
