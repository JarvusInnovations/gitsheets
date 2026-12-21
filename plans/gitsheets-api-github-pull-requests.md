---
status: done
depends: [gitsheets-api-write]
specs:
  - specs/api/http.md
issues: [356]
pr: 397
---

# Plan: gitsheets-api, GitHub pull requests for the local backend's submissions

## Scope

An optional `github` option on `localBackend` that mirrors submissions to pull
requests on a GitHub repository, with the local repository kept as the source
of truth, and the limit it depends on closed first: a submission's changes
come from its tree, not its trailers.

The repository's author asked for it on the draft pull request (#397):

> can it be an option to give it a GitHub token it can use to open pull
> requests instead and where should that live?

and then:

> guess an app makes sense but how hard or more complex would it be to accept
> simple tokens too?

and approved the plan this file carries ("hell yeah").

In scope, as slices, each whole (spec, code, tests):

0. A submission's `sheets`, detail `changes` and `check`, the accept check and
   `beforeWrite`'s `changes` from the tree difference between base and head,
   across every sheet; branches with extra commits or a merge stay listed and
   acceptable; `outside`, `commits`, `authors` in the detail;
   `submission_outside_sheets` on accept.
1. The option, the push of a submission branch, the pull request, the stored
   link (`refs/gitsheets/github/<target>/<id>`), `pullRequest` and `mirror` on
   the submission object, failure and idempotent retry.
2. Accept (`push`, and `api` for a protected base) and reject mirroring; a
   direct write pushes the target.
3. `sync()`: fetch, fast-forward or report divergence, merged or closed on
   GitHub, commits pushed to a submission branch, the timer.
4. `githubAppToken`.
5. `maxOpenPullRequests` and rate-limit backoff.

Out: the GitHub backend with no local repository and the hosted service
(`specs/deferred.md`), a webhook endpoint (a documented recipe instead), any
mirror in `serve`.

## Implements

- `specs/api/http.md` — § The submission object (a branch with more than the
  API's commit), § `GET /v0/submissions/{id}` (`changes` from the tree,
  `outside`, `commits`, `authors`), § accept step 0, § Errors
  (`submission_outside_sheets`, `mirror_pending`, `mirror_failed`),
  § Mirroring submissions to GitHub pull requests, § Hosted mapping (how the
  mirror differs).

## Approach

- **Changes from the tree.** `git diff-tree -r --no-renames base head`, each
  path mapped to the sheet with the longest root holding it (at the head or
  the base): a record file is a record change (read with `diffFrom` as
  before, so renames keep their status), a file in a record's attachment
  directory lists that record with its attachment changes, anything else is
  `outside`. The submission commit is found on the head's first-parent chain
  by its trailers instead of being assumed to be the first commit after the
  base.
- **No new runtime dependency.** `fetch` for the REST API, `node:crypto` for
  the app's JWT, git for pushes and fetches with the credentials in the
  environment (`GIT_CONFIG_COUNT`/`KEY`/`VALUE`), never on a command line.
- **Inside the queue.** Every network step runs in the slot of the operation
  that caused it, bounded by `timeoutMs`; `sync()` takes its own slot.
- **Tests** against an in-process fake of GitHub's REST API backed by a bare
  repository, plus a `git http-backend` server for the smart HTTP transport,
  so the credential path is exercised end to end with a real `Authorization`
  header and a real redirect.

## Validation

- [x] Part 0: a commit added to a submission branch outside the API shows in
  the detail's `changes`, in `sheets`, in `commits`/`authors`, and in the
  `changes` `beforeWrite` sees for accept and reject; a merge of the target
  into the branch keeps the target's own changes out of the detail; a change
  to `.gitsheets/` on the branch is `outside` and refuses the accept.
- [x] Submit opens exactly one pull request with the right head, base, title
  and body; the list and the detail carry `pullRequest` and `mirror`.
- [x] A submit whose push or pull request failed is `201` with `mirror.state:
  'pending'`; the retry (next write, or sync) neither duplicates the pull
  request nor the branch, and finds an existing open one.
- [x] Accept pushes the merge and the fake's view shows the head contained in
  `base` and the pull request merged; the remote branch is deleted once
  GitHub reports it merged. A failed push is retried without a second merge.
- [x] `acceptVia: 'api'` merges through the API with `merge_method: 'merge'`
  and `sha`, and the target fast-forwards to GitHub's merge commit.
- [x] Reject closes the pull request with the reason as a comment and deletes
  the remote branch; a failed close is finished by a later sync, the comment
  once.
- [x] A pull request merged on the remote is picked up by sync and the local
  target fast-forwards; closed unmerged drops the local branch; a commit
  pushed to a submission branch is picked up; diverged histories are reported
  and nothing is forced.
- [x] The token as a string, as an async function, and from
  `githubAppToken` (JWT verified by the fake with the public key; refreshed
  before expiry under a fake clock).
- [x] The token is in no child's argv, no repository config, no object, no
  error, no `mirror.error`; it is sent only to the API's and the remote's
  origins; a redirect to another origin is refused for both `fetch` and git;
  a crafted id cannot name another ref.
- [x] Titles and bodies neutralize mentions, references, closing keywords,
  links and HTML, and are capped.
- [x] The cap defers submissions (`mirror.state: 'deferred'`) and a later
  sync mirrors them; a `403`/`429` rate limit backs off through the pending
  path without failing writes.
- [x] Without `github`, every existing test passes unchanged and nothing
  touches the network.
- [x] `npm run build`, `npm run type-check`, `npm test`; the package under
  Bun; README snippets type-check; `git diff --check`.

- **Checks run** (2026-12-21, Node 22.23.4, published `@gitsheets/core-napi`
  0.15.0): workspace `npm run build`, `npm run type-check` and `npm test`
  (776 library, 252 api, 202 axi tests); the api package's 252 under Bun
  1.5.0 (`bun --bun x vitest run`); the three new README snippets
  type-check against the built package; the OpenAPI document carries
  `pullRequest`, `mirror`, `outside`, `commits`, `authors`;
  `git diff --check`; the test tokens appear in the diff only as the test
  constants the fakes accept, and in no test log.

## Risks / unknowns

- GitHub's indirect merge is documented as "can be marked as merged"; how
  soon after a push is not. The mirror therefore deletes a head branch only
  after GitHub reports the pull request merged.
- Nothing here has run against github.com: the fake follows the documented
  shapes. A person decides when to try it on a real repository with a real
  token.

## Notes

- **Decisions** (each in `specs/api/http.md § Mirroring submissions to GitHub
  pull requests`, with its reason):
  - *Where the link lives:* a ref per submission,
    `refs/gitsheets/github/<target>/<id>`, naming a JSON blob
    `{ number, url, state }` (plus `close` while a reject is still to mirror).
    It survives a restart, is git's own (the only-store principle), never
    lists as a submission and is never pushed. A fresh clone has none and the
    next sync rebuilds it from GitHub's open pull request for the head
    branch, the same lookup a retry makes. A trailer cannot hold it (the
    commit exists first); a git note hangs on a commit a push replaces.
    GitHub's side is tracked in `refs/gitsheets/github-remote/<target>/…`.
    Last errors and the cap's verdict are memory only.
  - *Inside the queue:* every network step runs in the slot of the
    operation that caused it, each bounded by `timeoutMs` (20 s); `sync()`
    takes its own slot. Ordering is then trivially right (a push of the
    target cannot race the next accept, a retry cannot race its write), at
    the cost of holding the slot for the round trips: right for human-scale
    write volumes.
  - *Lenient, no strict mode:* a mirror failure never fails the request; the
    submission is `201` with `mirror.state: 'pending'` and is retried at the
    next write (other submissions only, never twice in one request) and the
    next sync. Strict would need a rollback across two systems that can fail
    half-way. `acceptVia: 'api'` is strict by nature (the merge happens on
    GitHub: `409 mirror_pending`, `502 mirror_failed`, nothing moves).
  - *Push, and GitHub marks it merged:* GitHub's "About pull request merges §
    Indirect merges" says a pull request "can be marked as merged if its head
    branch commits become reachable from the base branch outside that pull
    request", including when "pushed directly to the default branch". The
    head branch is deleted only once GitHub reports the pull request merged,
    since deleting the head of one still open would close it unmerged.
    `acceptVia: 'api'` is for a base protected against the token's pushes
    ("About protected branches").
  - *Sync triggers:* a timer (60 s default, unref'd, `close()` stops it), the
    host (`backend.sync()`, e.g. from its own webhook route: a recipe in the
    README, no endpoint shipped), and every write's slot without the fetch.
    Reads never sync.
  - *`serve` has no mirror:* `GITHUB_TOKEN` is in many developers' shells.
- **Part 0, a branch with more than the API's commit:** listed and acceptable;
  the submission commit is the oldest on the head's first-parent chain with
  `Action: submission.create` and its id; `base` is the merge base with the
  target (the submission commit's parent once accepted), so a merge of the
  target into the branch keeps the target's changes out; `subject`/`actor`
  from the submission commit; the detail adds `commits`, `authors` (names,
  no email) and `outside`, and an accept with anything `outside` is `409
  submission_outside_sheets` (the API writes records and attachments only,
  so its review route merges nothing else).
- **GitHub documentation read** (read-only): REST pulls (create, list with
  `head=owner:ref`, get, update, merge with `merge_method`/`sha` and its
  405/409/422), issue comments (works for pull requests), apps (installation
  access tokens: `POST /app/installations/{id}/access_tokens`, `token`,
  `expires_at`, one hour), generating a JWT for an app (RS256, `iat` 60 s
  back, `exp` at most 10 minutes, `iss` app id or client id),
  authenticating as an installation (`x-access-token:<token>` for git over
  HTTPS), permissions for fine-grained tokens, REST rate limits
  (403/429, `retry-after`, `x-ratelimit-remaining`/`-reset`, a minute and
  doubling, 80 content-creating requests a minute and 500 an hour), about
  pull request merges, about protected branches.

- **Tested only against a fake GitHub API and local bare remotes.** Every
  Validation box above was checked against the in-process fake of GitHub's
  REST API and a `git http-backend` server over local bare repositories,
  never against github.com. The boxes say the mirror does what the spec
  says against GitHub *as the fake models it*. **Unverified**, each only as
  good as the documentation the fake follows:
  - GitHub's indirect-merge timing: how soon a pull request whose head was
    pushed into its base is marked merged (the mirror waits for it before
    deleting the head branch);
  - the `422` text GitHub returns when a pull request for the head already
    exists;
  - `git push` over HTTPS to github.com with the `extraHeader` credential;
  - a protected base with `acceptVia: 'api'`;
  - the permissions a fine-grained token needs;
  - secondary rate limits.
- **Checks at closeout** (b65f910, the branch rebased onto `develop`
  d98a015; Node 22.23.4, the published `@gitsheets/core-napi` 0.16.0):
  `npm run build` and `npm run type-check` pass, and `npm test` passes with
  782 library, 256 api, 204 axi and 168 napi node tests; CI passed on
  b65f910 on Node 22 and 24.
- **One unidentified test failure.** In four local runs of the workspace
  tests at 20c13fd, one of the 256 api tests failed once and was not
  identified. Separately, the mirror's rate-limit timing test failed once
  under load for the builder; that it was the same test is not confirmed.

## Follow-ups

- Tracked as: a person's decision, not scheduled — **a run against a real
  repository with a real token**, to verify the items listed as unverified
  in Notes (indirect-merge timing, the `422` text for an existing pull
  request, `git push` over HTTPS with the extra header to github.com, a
  protected base with `acceptVia: 'api'`, fine-grained token permissions,
  secondary rate limits).
- Tracked as: an issue to file against `gitsheets-api` — **find the api test
  that failed once in four runs at 20c13fd** (Notes), starting with the
  mirror's rate-limit timing test, and make it independent of load.
- Tracked as: if hosts want one shipped — **a webhook endpoint** (signature,
  replay); the README's recipe calls `backend.sync()` from the host's own
  route meanwhile.
