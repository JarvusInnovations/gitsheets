---
status: done
depends: []
specs:
  - specs/behaviors/titles.md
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
4. **Browser.** The rule again in JavaScript, in two layers: one that runs no
   code and answers at once, and one that runs expressions in a sandboxed frame.
   A parity table holds both to the core.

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
- [x] The browser titlers give the core's title for every row of the parity
      table, the sandboxed one in a real Chrome (`title.test.ts`,
      `sandbox-browser.test.ts`).
- [x] An expression cannot reach the network or the page, and one that does not
      end is stopped (`sandbox-browser.test.ts`).
- [x] The browser build evaluates no text outside its frame's source, and loads
      no file but its own (`title.test.ts`).
- [x] CLI output without `--title` is byte for byte what it was
      (`cli-titles.test.ts`).
- [x] axi output without `--title` holds no title, with a template or a heading
      (`titles.test.ts`).
- [x] No API response holds a title (`issue-titles.test.ts`, by route).
- [x] The full suites, type checks and clippy pass, in CI too.

## Risks / unknowns

- **Two implementations can drift.** The parity table is the guard, and each
  side's source names the other.
- **The sandbox runs on the browser's engine**, which is not the core's. The
  spec lists the known differences. Only Chrome is tested.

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
- The browser entry was first the core compiled to WebAssembly: exact, but 3 MB,
  and releases of the JavaScript package needed a Rust toolchain. The owner chose
  plain JavaScript before it shipped.
- The sandbox's realm is the one the Node binding had for snippets before the
  core ran them (`sandbox.ts`, removed in 8ec0422), and its date corpus is the
  one that guarded it.
- A frame made from a string inherits the page's content security policy, so a
  page with a strict one would have to allow `unsafe-eval` everywhere. `frameUrl`
  is there for that.

## Follow-ups

- Show a reference field by the title of the record it names (spec, "Not
  here"). Not tracked: no consumer yet.
