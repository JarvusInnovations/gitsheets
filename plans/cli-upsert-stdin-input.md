---
status: done
depends: []
specs:
  - specs/api/cli.md
issues: [392]
pr: 394
---

# Plan: `upsert -` reads stdin, and JSON Lines input parses (#392)

## Scope

`git sheet upsert <sheet> -` (and `--patch -`, piped or redirected) reads
stdin as [api/cli.md](../specs/api/cli.md) and `docs/cli.md` promise; today it
fails with `ENOENT: open ''`. While there: JSON input that is JSON Lines
(`upsert users - < records.jsonl`, a `.jsonl` file) parses as one record per
line; today a JSON Lines text whose first line starts with `{` fails with
`SyntaxError ... (line 2 column 1)`.

Out: gitsheets-axi `upsert`, which has no `-` argument (it reads stdin when
`--data` is absent) and already parses NDJSON.

## Implements

- `specs/api/cli.md` — `upsert` input forms (`-` sentinel in every flag
  combination), JSON / JSON Lines parsing and which error is reported.

## Approach

1. Normalize the input positional: yargs-parser turns a bare `-` positional
   into `''`, so treat `''` as `-` (the same fix `contracts adopt` already
   carries).
2. `parseRecords` for JSON: whole-document parse first; on failure, JSON Lines;
   the reported error follows the spec rule.
3. Tests through the real CLI binary with stdin piped, for plain upsert,
   `--patch -`, and a `.jsonl` file and stdin.

## Validation

- [x] A failing test reproduces `upsert <sheet> -` with piped stdin, then passes.
- [x] `upsert --patch -` reads stdin.
- [x] JSON Lines from stdin and from a `.jsonl` file upsert one record per line.
- [x] A pretty-printed single object still parses as one record; malformed JSON Lines names the bad line.
- [x] `npm run build`, `npm run type-check`, `npm test` pass.

## Risks / unknowns

- **Empty-string input.** After the fix an explicit `''` positional reads
  stdin too; nothing documents `''` as a path, so this is acceptable.

## Notes

- **Cause.** yargs-parser maps a bare `-` positional to `''`; `readInput('')`
  then read a file named `''`. `contracts adopt` already carried the same
  normalization; `upsert` did not.
- **JSON Lines.** `parseRecords` parsed any text starting with `{` as one
  document, so JSON Lines only worked when the first line did not start with
  `{` — that is, never. `docs/cli.md` promises it (`upsert users - <
  records.jsonl`), so it is fixed here. Reproduced first: the new tests failed
  with `ENOENT: ... open ''` and the issue's `SyntaxError ... (line 2 column
  1)` before the fix.
- gitsheets-axi `upsert` has no `-` argument (stdin is read when `--data` is
  absent) and already parses NDJSON, so it is unchanged.

## Follow-ups

- None.
