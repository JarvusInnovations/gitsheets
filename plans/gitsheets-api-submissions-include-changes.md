---
status: in-progress
depends: [gitsheets-api-github-pull-requests]
specs:
  - specs/api/http.md
---

# Plan: gitsheets-api, `GET /v0/submissions?include=changes`

## Scope

An opt-in on the submissions list: `include=changes` adds to each listed
submission the records it changes, as `{ sheet, path, status }`, so an
application that shows records and open submissions side by side (a map
that marks every place with a pending suggestion) needs one request instead
of the list plus one detail per submission, and runs no accept check it
does not need. The repository's maintainer asked for it as a spec-first
pull request.

In scope: the query parameter and its refusals, the backend option, the
local backend's computation and a bounded in-memory cache by
`(base, head)`, the route schema and so the OpenAPI document, the client's
typed option, the exported types, the package README.

Out: any other `include` name; changes on the detail, a submit's response or
a lookup (they are unchanged); a GitHub backend (there is none yet).

## Implements

- `specs/api/http.md` — § `GET /v0/submissions?page=&perPage=&include=`
  (`include=changes`: grammar, paging, cost and caching, authorization, the
  mirror), § The backend (`submissions`' `changes` option, `ChangeSummary`),
  § Exports (`ChangeSummary`, `SubmissionWithChanges`, the client's
  `submissions` option), § The plugin's schemas (`include` in the query
  string), the route table.

## Approach

1. **Wire types** (`src/wire.ts`): `ChangeSummary`, `SubmissionWithChanges`,
   and `SubmissionsBody<S extends Submission = Submission>`. Exported from the
   main entry and the client.
2. **Backend** (`src/types.ts`): `submissions(opts?: { page?, perPage?,
   changes?: boolean })`, each submission typed
   `Submission & { changes?: ChangeSummary[] }`. The local backend is the
   only backend; the mirror's `decorate` spreads each submission, so
   `changes` passes through it.
3. **Local backend** (`src/backend/submissions.ts`): factor the detail's
   `changes` computation into one function; the list maps its result to the
   three members, so equality with the detail holds by construction. The list
   keeps the paged `Found` objects and computes changes only for them, through
   an LRU of `Promise<ChangeSummary[]>` keyed by `base` and head, 1000 entries
   (`MAX_PER_PAGE`), moving the existing `Lru` of `src/backend/local.ts` into
   its own module so both use it. No accept check is called.
4. **Route** (`src/routes/write.ts`, `src/schemas/write.ts`): `include` as an
   array of strings in `submissionsQuery` (Fastify coerces one value to an
   array); the handler splits each value on commas and refuses an empty or
   unknown name with `400` `request_invalid` before any backend call. The
   list's response schema documents `changes` as an optional member, as
   `pullRequest` and `mirror` are.
5. **Client** (`src/client.ts`): `submissions` takes `include?: readonly
   'changes'[]` (no named type: `SubmissionsOptions<I>` carries it), sent as
   one comma-separated value; a `const` type
   parameter makes the return type `SubmissionsBody<SubmissionWithChanges>`
   only when `include` names `changes`.
6. **README**: the list row and the client section.
7. **Tests** in a new `test/submissions-include.test.ts`, in the write tests'
   style (a synthetic repository through `inject()`).

## Validation

- [x] Without `include`, the list's body is byte-for-byte what it was: equal
      as text to `{ target, total, submissions }` built from each submission's
      detail less the detail's own members, with no `changes` member anywhere,
      and the existing list tests pass unchanged.
- [x] With `include=changes`, each listed submission's `changes` deep-equals
      its detail's `changes` mapped to `{ sheet, path, status }`, for: an added
      record, a patched record, a deleted record, a submission touching two
      sheets, a branch carrying an extra commit and a merge of the target, and
      an attachment-only change.
- [x] The list runs no accept check: `Repository.prototype.merge` and
      `Sheet.prototype.checkRecords` are not called by it, with or without
      `include` (spied).
- [x] An unknown name, a name in another case, an empty `include=` and an
      empty name after a comma are `400` `request_invalid`, and the backend's
      list is not called; a repeated `include` and a repeated name are one set.
- [x] Paging with `include=changes`: `total` unchanged, each page's
      submissions carry their own `changes`, and changes are computed only for
      the page returned.
- [x] With the GitHub mirror (the fake), `pullRequest`, `mirror` and
      `changes` are all present.
- [x] The OpenAPI document lists the `include` query parameter and the
      optional `changes` member; the client sends `include=changes` and
      returns the changes.
- [x] The cache: a second list computes no changes again
      (`Sheet.prototype.diffFrom` not called); a new commit on a submission
      branch changes that submission's entry.
- [x] `npm run build`, `npm run type-check` and the package's tests pass.

Added for the review of #423:

- [ ] A submission whose changes cannot be read (a record file on its branch
      that does not parse) does not fail the page: the list is `200`, that
      submission carries `changes: null` and `changesError` (the problem its
      detail answers with, `5xx` detail generic unless `exposeErrors`), and
      every other submission's `changes` still equals its detail's.
- [ ] Such a failure, being the library's verdict on the commits, is cached
      by `(base, head)`: a second list does not recompute it. A failure that
      is not a `GitsheetsError` is not cached.
- [ ] A rejected computation removes its cache entry only while the entry is
      still that computation (tested without timing).
- [ ] `include=changes, changes` (whitespace around a name) is `400`
      `request_invalid`.
- [ ] A backend that ignores `changes: true` gets no silent `200`: each
      submission it returns without `changes` is answered `changes: null`
      with `changesError` `500` `internal_error` (a stub backend).
- [ ] The OpenAPI schema, the client types and the README carry
      `changes: … | null` and `changesError`.

## Risks / unknowns

- **Cost per submission on a cold cache.** The changes are the detail's,
  records read on both sides included, so the first list of a page with many
  large submissions costs what that many details cost without their checks.
  The cache makes repeats cheap; computing the three members alone, without
  reading records, would be a later optimization behind the same contract.

## Notes

- **Decisions written into the spec** (`docs(specs)` commit on this branch):
  `include` is a comma-separated set that may repeat, the occurrences taken
  together; an unknown name, an empty one (`include=`, `include=changes,`)
  or a known one in another case is `400` `request_invalid`, the code an
  unknown `format` gets (`filter_unknown` stays for a field a sheet does not
  have). An attachment-only record is listed with the detail's status
  (`modified`), since the list is the detail's `changes` reduced. Nothing is
  added to `AuthorizeTarget`: no response-shaping option is in it, and
  `authorize` sees the URL. The cache by `(base, head)` is allowed because it
  is derived from commits, which the "git is the only store" principle
  permits; the list never runs the accept check.
- **Equal by construction.** The detail's `changes` code moved into one
  function (`recordChanges`) that both the detail and the list call; the list
  maps its result to three members. The cost is the detail's minus the check:
  records are read on both sides, which the cache amortizes (Risks).
- **The cache** is an LRU of `MAX_PER_PAGE` (1000) promises keyed
  `<base>..<head>`, dropped on rejection, as the commit caches are. The `Lru`
  class moved from `src/backend/local.ts` to `src/backend/lru.ts`.
- **The client's typing.** `submissions<const I extends readonly 'changes'[] = []>`
  gives `SubmissionWithChanges` only when `include` names `changes`. A
  non-literal `Array<'changes'>` types as including it even when empty at run
  time; the client sends no `include` for an empty array, so such a call gets
  submissions without `changes` while typed with them.
- **Tests.** 256 package tests before, 264 after, all passing on Node
  22.23.4: eight in `test/submissions-include.test.ts`, and the GitHub
  mirror's first test extended (the list with `include=changes` carries
  `pullRequest`, `mirror` and `changes`). Mutating the store (no cache, a
  check in the list, deleted records dropped) failed three of them, as it
  should. `npm run build` and `npm run type-check` pass for the workspace;
  the README's new snippet type-checks against the package.
- **Not covered by a test:** a `renamed` status (only a writer outside the
  API makes one; the list takes it from the same function as the detail), and
  a moved merge base as the cache's new key (a new head is tested).

## Follow-ups

- None required. Computing the three members without reading records would
  cut a cold list's cost behind the same contract, if a large repository
  shows the need.
