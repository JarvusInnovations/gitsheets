---
status: done
depends: []
specs:
  - specs/api/cli.md
issues: [403]
pr: 405
---

# Plan: CLI output is whole through a pipe (#403)

## Scope

`git sheet query` (and every other command) loses the end of its output when
stdout is a pipe and the reader is slower than the writer, and still exits 0
with no message; a redirect to a file is whole. Make the output whole on any
stdout and stderr, on success and on error, as
[api/cli.md "Output and exit"](../specs/api/cli.md#output-and-exit) now says,
and settle what happens when the reader closes early.

Out: backpressure in `query` (it writes without waiting for `drain`, so a slow
reader makes the process hold the queued output in memory). Whole output does
not depend on it; file an issue if it matters.

## Implements

- `specs/api/cli.md` — "Output and exit": output through a pipe is what a file
  gets; the process ends only after stdout and stderr are taken; a reader
  that closes early is not an error and the exit code is the command's own.

## Approach

1. `bin/gitsheets` sets `process.exitCode` from `main()` and lets the process
   end on its own, instead of `process.exit(code)`, which drops stdout writes
   still queued for a pipe (pipe writes are asynchronous in Node on POSIX;
   file writes are synchronous).
2. Nothing else ends the process early: `check <sheet> <file>` on a file that
   is not canonical returns exit 1 through `main` instead of calling
   `process.exit(1)`, and yargs is told not to exit after `--help` /
   `--version`.
3. A closed stdout or stderr (`EPIPE`) is handled where the binary starts:
   the rest of that stream's output is dropped, with no stack trace, and the
   command finishes with its own exit code.
4. Tests spawn the built binary with stdout as a pipe and compare the bytes
   and a hash with the same command written to a file, for each query format,
   with a slow and a fast reader; an error path; a reader that closes early,
   for `query` and for a write command.
5. Check gitsheets-axi for the same pattern.

## Validation

- [x] Reproduced first: piped `query` output is short for json, geojson, csv,
      tsv and toml with a slow reader, and the new tests fail against the
      unfixed binary.
- [x] Piped output equals the file output, byte for byte, for every query
      format, with a slow and a fast reader.
- [x] An error after streamed output: stdout whole, the error on stderr, the
      error's exit code.
- [x] A reader that closes early: `query` exits 0 with nothing on stderr but
      its own notes; `upsert` still commits and exits 0.
- [x] gitsheets-axi checked through a pipe and with a reader that closes early.
- [x] `npm run build`, `npm run type-check`, `npm test` pass; the pipe tests
      pass 20 runs in a row.

## Risks / unknowns

- **A handle that keeps the event loop alive** would now make the CLI hang
  where `process.exit` used to hide it. Every command run through the binary
  in testing ended at once; the test suite's timeouts would show a hang.
- **Exit code on a closed pipe.** Exit 0 (the command's own code), not death
  by `SIGPIPE` as git and coreutils do (141 under `pipefail`): Node ignores
  `SIGPIPE`, a write command whose reader leaves still makes the commit it was
  asked for (its transaction is not abandoned halfway through), and the SDK
  under gitsheets-axi also exits 0 on a closed stdout.

## Notes

## Follow-ups
