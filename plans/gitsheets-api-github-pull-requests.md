---
status: in-progress
depends: [gitsheets-api-write]
specs:
  - specs/api/http.md
issues: [356]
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

- [ ] Part 0: a commit added to a submission branch outside the API shows in
  the detail's `changes`, in `sheets`, in `commits`/`authors`, and in the
  `changes` `beforeWrite` sees for accept and reject; a merge of the target
  into the branch keeps the target's own changes out of the detail; a change
  to `.gitsheets/` on the branch is `outside` and refuses the accept.
- [ ] Submit opens exactly one pull request with the right head, base, title
  and body; the list and the detail carry `pullRequest` and `mirror`.
- [ ] A submit whose push or pull request failed is `201` with `mirror.state:
  'pending'`; the retry (next write, or sync) neither duplicates the pull
  request nor the branch, and finds an existing open one.
- [ ] Accept pushes the merge and the fake's view shows the head contained in
  `base` and the pull request merged; the remote branch is deleted once
  GitHub reports it merged. A failed push is retried without a second merge.
- [ ] `acceptVia: 'api'` merges through the API with `merge_method: 'merge'`
  and `sha`, and the target fast-forwards to GitHub's merge commit.
- [ ] Reject closes the pull request with the reason as a comment and deletes
  the remote branch; a failed close is finished by a later sync, the comment
  once.
- [ ] A pull request merged on the remote is picked up by sync and the local
  target fast-forwards; closed unmerged drops the local branch; a commit
  pushed to a submission branch is picked up; diverged histories are reported
  and nothing is forced.
- [ ] The token as a string, as an async function, and from
  `githubAppToken` (JWT verified by the fake with the public key; refreshed
  before expiry under a fake clock).
- [ ] The token is in no child's argv, no repository config, no object, no
  error, no `mirror.error`; it is sent only to the API's and the remote's
  origins; a redirect to another origin is refused for both `fetch` and git;
  a crafted id cannot name another ref.
- [ ] Titles and bodies neutralize mentions, references, closing keywords,
  links and HTML, and are capped.
- [ ] The cap defers submissions (`mirror.state: 'deferred'`) and a later
  sync mirrors them; a `403`/`429` rate limit backs off through the pending
  path without failing writes.
- [ ] Without `github`, every existing test passes unchanged and nothing
  touches the network.
- [ ] `npm run build`, `npm run type-check`, `npm test`; the package under
  Bun; README snippets type-check; `git diff --check`.

## Risks / unknowns

- GitHub's indirect merge is documented as "can be marked as merged"; how
  soon after a push is not. The mirror therefore deletes a head branch only
  after GitHub reports the pull request merged.
- Nothing here has run against github.com: the fake follows the documented
  shapes. A person decides when to try it on a real repository with a real
  token.

## Notes

- Decisions are recorded in the spec; the report on #397 gives the reasons.

## Follow-ups

- A webhook endpoint (signature, replay) if hosts want one shipped.
