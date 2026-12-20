---
status: in-progress
depends: [gitsheets-api-read]
specs:
  - specs/api/http.md
issues: [356, 398]
---

# Plan: gitsheets-api, the write half

## Scope

Everything that writes, in the local backend: direct writes, submissions with
attachments, list, detail, accept and reject, with policy, validation before
any git write, the commit metadata and the write queue.

In scope:

- `POST /v0/records`, `POST /v0/submissions` (with `Idempotency-Key`),
  `GET /v0/submissions`, `GET /v0/submissions/{id}`,
  `POST /v0/submissions/{id}/accept`, `POST /v0/submissions/{id}/reject`.
- The request parser: JSON through the route schema, and multipart through
  `@fastify/multipart` registered in the plugin's scope (streamed parts, with
  `maxBodyBytes` and per-file `maxSize` limits). The `changes` part is checked
  against the envelope schema by the plugin. Then the policy checks, the
  attachment checks and re-encoding.
- The commit metadata: author rule, committer, message, trailers.
- The accept check (dry-run merge, `checkRecords` on the merged tree against
  the target's existing issues) and the merge commit.
- The write queue and the single `parent_moved` retry.
- `localBackend`'s write methods and the client's write methods.

Out: the GitHub backend, a review UI, webhooks, inline spam filters
(`specs/deferred.md`).

## Implements

- `specs/api/http.md` — Write semantics, Submissions, Attachments through the
  API, Sheet policy config (enforcement), Commit metadata, Concurrency, and the
  write-side error codes.

## Approach

0. **Backend write methods become required.** The read half
   ([`gitsheets-api-read`](gitsheets-api-read.md)) declares `write`, `submit`,
   `submissions`, `submission`, `accept` and `reject` optional on `Backend`,
   since it registers no route that calls them; make them required as the
   routes land, as `specs/api/http.md § The backend` states.
1. **Read** the body within its limits: JSON through Fastify's parser with
   the write routes' `bodyLimit`; multipart streamed with `changes` first,
   every part counted toward `maxBodyBytes`, each file kept only up to its
   sheet's `maxSize` (the rest discarded), at most 100 file parts. The
   envelope is checked by the plugin's own checker for both.
2. **Check** the request (shape, then policy per change against the
   target's tip, then attachments: type, extension and signature, size,
   count), then re-encode images, all before opening a transaction.
3. **Write** in one `repo.transact` with the composed author, committer,
   message and trailers (the ordered array). A direct write opens on the
   target ref and refuses with `parent_moved` unless the transaction's
   parent is the tip the checks ran against (the backend's `inspect` read
   the record facts there); a submission opens on that tip's commit with
   `branch: gitsheets/submissions/<target>/<id>`. Library validation and the
   commit-time reference pass refuse in the same call.
4. **Submissions as refs.** The library has no ref listing or deletion, so the
   local backend lists `refs/heads/gitsheets/submissions/<target>/` and deletes
   a rejected branch (compare-and-swap on its head) with git plumbing, naming
   the git dir explicitly as the library does for its own subprocesses
   ([behaviors/default-branch.md § Submodule mode](../specs/behaviors/default-branch.md#submodule-mode)).
5. **Detail.** `diffFrom(base, { records: true })` on each sheet pinned at the
   head; attachment changes by comparing the record's attachment hashes at base
   and head; `check` as the accept's steps 1 and 2 against the current tip.
6. **Accept.** In one queue slot: the dry-run merge
   (`repo.merge({ commit: false, fastForward: false })`, whose `issues` are
   the library's reference pass), `checkRecords` on the merged tree against
   the target's existing issues, then the merge commit with the accept's
   metadata (`repo.merge({ fastForward: false, message, trailers, author,
   committer })`, from [`merge-commit-shape`](merge-commit-shape.md), done).
7. **Re-encoding.** Pick an image library that decodes and re-encodes JPEG,
   PNG and WebP, applies orientation and drops metadata, and bounds decoded
   pixels. A native dependency (for example `sharp`) has to ship prebuilt for
   the platforms the package supports; record the choice in Notes.

## Validation

- [x] One submission with a new record and a photo, plus a patch to another
      record, answers `201`. The submission's branch holds the record file and
      the re-encoded photo beside it; the target has not moved (design
      acceptance check 3).
- [x] The same submission sent again with the same `Idempotency-Key` returns
      the same submission (`200`) and makes no second branch (check 4).
- [x] The submission lists as open; its detail shows before and after for both
      records (check 5).
- [x] Accepting one gives the target a two-parent merge commit; rejecting
      another removes it from the open list (check 6).
- [x] A direct write spanning two `direct` sheets makes one commit on the
      target; the same write to a `submission` sheet is `403`
      `sheet_not_writable` (check 7).
- [x] Every commit carries the author rule and the trailers of the spec's
      Commit metadata, read back with `repo.readCommit`, and no IP address,
      user agent or request body (check 8).
- [x] Each checkout has its own data repository: with the backend bound to a
      bare clone under a gitignored directory of the checkout, `git status` is
      clean in that checkout and in a second one (a linked worktree with its own
      clone), and the second checkout's API does not list these submissions
      (check 9, for the bare-clone layout settled in
      [`gitsheets-api-spec`](gitsheets-api-spec.md)).
- [x] A record missing a required field is `422` `validation_failed`, a
      reference to nothing is `422` `reference_unresolved`, and neither makes a
      branch (check 10).
- [x] A photo over `maxSize` is `413` `attachment_too_large`; a file of the
      wrong type, or whose bytes do not match its type, is `415`
      `attachment_type_refused`; the re-encoded photo carries no EXIF; two
      submissions changing the same field make the second accept `409`
      `merge_conflict` naming the field (check 11).
- [x] After every accept, `git sheet check <sheet>` on the target passes for
      each sheet (check 12), and an accept whose merge would leave a new
      dangling reference or an invalid merged record is refused with nothing
      moved.
- [x] Concurrent writes run one at a time through the queue; a target moved by
      another process during a write is retried once and then `409`
      `parent_moved`.
- [x] The checks above pass through the plugin registered in a Fastify app and
      through the Vite plugin's dev server (multipart writes included), not
      only through `inject()`.
- [x] `npm run build`, `npm run type-check` and `npm test` pass.

## Risks / unknowns

- **Library changes, landed.** Repeated trailer keys, the accept's commit
  shape, the reference pass on merge and the attachment policy are the
  library's since #407 ([`trailers-repeated-keys`](trailers-repeated-keys.md),
  [`merge-commit-shape`](merge-commit-shape.md),
  [`merge-reference-check`](merge-reference-check.md),
  [`attachment-policy-core`](attachment-policy-core.md), all done). The
  published `@gitsheets/core-napi` (0.14.0) predates them, so a
  `core-napi-v*` release must precede the JS release that carries this plan
  (CLAUDE.md, Releases); until then tests run against the addon built from
  the branch, as CI does.
- **Check-then-merge window.** `repo.merge` runs the reference pass itself,
  so only the schema half of the accept's check can be outrun by a writer
  outside the API that moves the target inside the queue slot.
- **Image decoding is an attack surface.** Bound pixel counts and file sizes
  before decoding; keep the decoder current.
- **Ref name clash.** A repository with a branch named `gitsheets` cannot hold
  `gitsheets/submissions/...` branches; submission creation then fails at
  commit.

## Notes

- **What building showed, now in the spec** (two `docs(specs)` commits on
  this branch, ahead of the code): the backend gained `inspect`, `lookup`,
  `WriteInput.parent` and `reject`'s reason; `repo.transact({ parent:
  <commit>, branch })` moves a branch to a commit that need not descend from
  its tip, so a direct write opens on the target ref and compares the
  transaction's parent with the tip the checks used; the plugin checks the
  write envelope itself (Fastify's default validator coerces and strips);
  multipart is streamed with `changes` first and per-part caps; unsafe
  record paths and attachment names are refused; images are signature-gated
  and bounded at 50 megapixels before decoding; a submission's `base`,
  subject, actor and sheets are read from the submission commit.
- **Re-encoding: `sharp` 0.35** (libvips), a hard dependency, loaded on
  first use so the reads work where its binary is missing. Chosen because the
  spec requires decoding and re-encoding every accepted image with its
  orientation applied and its metadata dropped (`specs/api/http.md § Attachments
  through the API`, "Re-encoding"), for JPEG, PNG and WebP, with a pixel bound.
  It ships prebuilt binaries for linux x64/arm64 (glibc and musl), macOS
  x64/arm64 and Windows x64, loads under Node 22 and Bun 1.5 (and loaded
  under Node 20 before the floor rose to 22), and
  adds about 21 MB installed on linux x64 (sharp 1.1 MB, `@img/sharp-linux-x64` plus
  `@img/sharp-libvips-linux-x64` 19 MB). libvips also decodes SVG, TIFF, HEIF and
  more, so the API checks the declared type's signature before sharp sees a
  byte. JPEG is re-encoded at quality 90, WebP at 90, PNG losslessly.
- **The library does the rest**: type, signature, size after re-encoding and
  count at `setAttachments`; the reference pass at commit and on merge;
  repeated trailers; the merge commit. The API adds only what the library
  does not: no table means no files, the part's `Content-Type`, the size as
  sent, decoding.
- **Checks run** (2026-12-20/21): the package's tests (181) pass on Node
  22.23.4, Node 20.19.5 (history: the floor is now Node 22, #406) and Bun
  1.5.0 (`bun --bun x vitest run`); the
  workspace's `npm run build`, `npm run type-check` and `npm test` pass (768
  library, 202 axi, 181 api, 167 napi node tests), first against the addon
  built from the branch and, after the rebase onto #409, against the
  published `@gitsheets/core-napi` 0.15.0 with the local build moved aside;
  `bun dist/bin/gitsheets-api.js serve` made a direct write and a
  submission-accept round trip over a synthetic repository and exited 0 on
  `SIGTERM`; `npm pack --dry-run -w gitsheets-api` lists `dist`, `LICENSE`,
  `README.md` and the bin. Every README snippet type-checks against the built
  package.
- **Left open, not invented:** rate limiting and abuse screening of
  `submit` (the host application's, as the README says; inline filters are
  deferred), and whether `serve` should take a non-local `authorize`. The
  50-megapixel bound, the 100-file limit, `changes`-first, and accept/reject
  body limits are choices for the author to confirm.
- **Library observations for the author:** `repo.transact` with a commit
  `parent` and a `branch` whose tip differs moves the branch to a commit that
  does not descend from its tip (as specified, but easy to misuse); a path
  template renders a field holding `..` or `.` to a record path of that
  segment (`p/...toml`), and attachments set on such a record would land
  outside the sheet's root; the API refuses both, the library does not.
- **Closeout** waits for the PR to be marked ready, with
  [`gitsheets-api-read`](gitsheets-api-read.md), in one closeout per plan at
  the branch tip.

## Follow-ups
