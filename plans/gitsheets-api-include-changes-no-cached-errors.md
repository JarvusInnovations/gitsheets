---
status: done
depends: [gitsheets-api-submissions-include-changes]
specs:
  - specs/api/http.md
pr: 425
---

# Plan: gitsheets-api, never cache an error result for `include=changes`

## Scope

A fix found in review of #423. The list's changes cache kept any
`GitsheetsError` by `(base, head)`, as the library's verdict on the
commits. The Rust core reports a failed object read with the same classes
(`gix::open` failures become `config_invalid`, `find_object` failures
`ref_not_found`, other substrate errors `commit_failed`), so a transient
read failure was cached: the submission showed `changes: null` on every
list while its detail worked, and the cached error was logged again on
every request.

In scope: the spec's caching sentences, the changes cache, the tests of
# 423 that asserted the old rule, and the local backend's per-commit sheet
and listing caches, which #423's follow-ups named as having the same
removal race.

## Implements

- `specs/api/http.md` — § `GET /v0/submissions?page=&perPage=&include=`,
  *Cost*: only a success is cached; a failure is computed again on the next
  request and logged only by the requests that computation answers;
  concurrent requests share one computation in flight; a failed one is
  removed only while it is still the cached entry.

## Approach

1. Spec first (`docs(specs)`).
2. `src/backend/submissions.ts`: the cache holds `Promise<ChangeSummary[]>`;
   a failure rejects and `memo()` drops it; the list's existing `catch`
   answers that submission `changes: null` with `changesError`.
3. `src/backend/local.ts`: `sheetsAt` and `sheets()` use `memo()` in place
   of `p.catch(() => cache.delete(key))`.
4. Tests in `test/submissions-include.test.ts`.

## Validation

- [x] A failing computation followed by a succeeding one returns the
      changes, for a library error (`ConfigError` `config_invalid`) and for
      any other error; the error is logged once; the success is then cached.
- [x] A submission whose branch holds a record that does not parse is
      computed again on the next list (only it), to the same answer.
- [x] Concurrent lists share one failing computation in flight (seen
      through the cache's own lookups, no timing); the next list computes
      again.
- [x] The local backend's per-commit caches keep a newer entry when an
      evicted, older one rejects (`openSheets` settled by hand, no timing).
- [x] The new tests fail against the previous code (four of them).
- [x] `npm run build`, `npm run type-check` and the package's tests pass.

## Notes

- **Tests.** 269 package tests before, 272 after. Four full runs: three
  all green, one with a single failure the summary did not name and that
  did not recur.
- **Logging.** With nothing cached, a failure is logged by each request it
  answers: once per computation, except that requests sharing one
  computation in flight each log it. The spec says so.
- **The README** did not mention the caching rule; unchanged.

## Follow-ups

- None.
