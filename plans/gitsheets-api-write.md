---
status: done
depends: [gitsheets-api-read]
specs:
  - specs/api/http.md
  - specs/behaviors/distribution.md
issues: [356, 398]
pr: 397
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
  against the envelope schema by the plugin. Then the policy checks and the
  API's own attachment checks; the library checks the files and strips
  their metadata as it writes them.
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
- `specs/behaviors/distribution.md` — § Pre-releases pin exactly, from the
  first consumer's finding 7 (the publish workflow pins `gitsheets` exactly
  for a pre-release).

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
   count), all before opening a transaction. (Images were re-encoded here
   until 2026-12-21; the library strips their metadata now, see Notes.)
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
7. **Metadata.** ~~Pick an image library that decodes and re-encodes JPEG,
   PNG and WebP~~ (done with `sharp`, then removed): the library strips each
   attachment's metadata under the sheet's policy
   ([`attachment-metadata-strip`](attachment-metadata-strip.md), #411), and
   the API relies on it (Notes, *Metadata stripping moves to the core*).

## Validation

- [x] One submission with a new record and a photo, plus a patch to another
      record, answers `201`. The submission's branch holds the record file and
      the photo beside it, stripped of its metadata; the target has not moved (design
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
      `attachment_type_refused`; the stored photo carries none of the fake
      GPS and comment bytes sent and keeps its orientation; two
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
- **~~Image decoding is an attack surface.~~** Gone with re-encoding: nothing
  in the API or the library decodes an image. The library's strip walker is
  linear in the file's size and never allocates from a length field
  ([behaviors/attachments.md § Malformed files](../specs/behaviors/attachments.md#malformed-files)).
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
  and bounded at 50 megapixels before decoding (both removed with
  re-encoding, 2026-12-21); a submission's `base`,
  subject, actor and sheets are read from the submission commit.
- **Re-encoding: `sharp` 0.35** (superseded on 2026-12-21: removed, see
  *Metadata stripping moves to the core* below; kept here as the record of
  what was built) (libvips), a hard dependency, loaded on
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
- **The library does the rest**: type, signature, size (now as sent),
  structure, metadata stripping and count at `setAttachments`; the reference pass at commit and on merge;
  repeated trailers; the merge commit. The API adds only what the library
  does not: no table means no files, the part's `Content-Type`, the size as
  sent while streaming (decoding, until 2026-12-21).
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
  `submit` (the host application's, through `authorize` and, since the first
  consumer's findings, `beforeSubmit`; inline filters are deferred), and whether `serve` should take a non-local `authorize`. The
  100-file limit, `changes`-first, and accept/reject
  body limits are choices for the author to confirm.
- **Library observations for the author:** `repo.transact` with a commit
  `parent` and a `branch` whose tip differs moves the branch to a commit that
  does not descend from its tip (as specified, but easy to misuse); a path
  template renders a field holding `..` or `.` to a record path of that
  segment (`p/...toml`), and attachments set on such a record would land
  outside the sheet's root; the API refuses both, the library does not.
- **The first consumer's findings** (CodeForPhilly/phlask-ng#4, a map
  app's suggest-and-review on this package; 2026-12-20, after the rebase
  onto v2.19.0). Each was read against the code first; spec commits lead.
  1. *Required-field issues carry `path: []`.* Confirmed, and it is the
     library's shape: the core (`rust/gitsheets-core/src/validation.rs`,
     `CompiledSchema::validate`) maps every `jsonschema` error to
     `{ path: <instance path>, message, schemaPath, code: <keyword> }`, and
     for `required` the instance path is the object that lacks the
     property; the property is only in `message`. No structured member
     carries it, and deriving it in the API would mean resolving
     `schemaPath` through the bundled schema's `$ref`s and `allOf` and
     pairing several `required` issues by order, which is guessing. Not
     fixed here; the spec (§ Validation issues) now documents the shape
     honestly, and the library issue to file is below.
  2. *The 422 example did not match.* Confirmed (an upsert's issues had no
     `record`, `detail` was "record failed JSON Schema validation", nothing
     named the change). Fixed in the API layer: the local backend marks a
     `ValidationError` raised while applying change *i* with `change: i`,
     the routes add the change's `sheet` and `record`, map a commit-time
     reference issue to the change that wrote its referring record, and
     build the detail from the first issue. Path elements are strings
     (JSON Pointer segments), now specified.
  3. *Untyped issues.* Confirmed. `ValidationIssue`, `MergeConflict` and
     `ProblemDocument` are exported (`Problem` kept as an alias); the
     client's error and `SubmissionDetail.check` use them; the OpenAPI
     document describes them.
  4. *No content seam.* Confirmed: `authorize` runs in `onRequest`.
     Chose a `beforeSubmit` hook (option (a)): after the envelope check,
     before the idempotent lookup, policy and any write; a copy of the
     envelope and the files described, never their bytes; a throw is `403`
     `submission_refused` or the thrown 4xx. For a multipart body the
     sheet listing has already been read to cap the files; the spec says
     so rather than "before any backend call".
  5. *`localAuthorize` not exported; no remote address.* The export was
     missing (confirmed). The peer address was always reachable
     (`request.socket.remoteAddress`, and `request.ip` without
     `trustProxy`), which is what the consumer read; it is now specified
     and tested in the plugin on a socket, `createNodeHandler` under
     `node:http` and Express, and the Vite dev and preview servers. The
     checks are exported over plain facts. **Changed behavior:** the local
     authorize now also requires a loopback peer. Without it, another
     machine could send `Host: localhost` to a dev server listening on the
     network (`vite --host`, `serve --allow-remote`) and pass as the local
     person; the Host check only ever stopped DNS rebinding. Cost: `serve`
     in a container reached through a published port sees the bridge
     address, not loopback, and now refuses; such a setup needs a mounting
     application with its own `authorize`. For the author to confirm.
  6. *Reject reason discarded.* Confirmed, and as specified. No storage
     invented: the spec, `Backend.reject`, the client and the README now
     say the local backend does not store it. Durable storage is a
     follow-up.
  7. *`*` does not match a pre-release.* Confirmed in a sharper form: the
     publish workflow pinned `^<major.minor.patch>`, and no caret range
     admits another version's pre-release (`semver.satisfies('2.19.0-rc.1',
     '^2.19.0')` is false). A dry run of the workflow's stamping steps for
     `2.20.0-rc.1` followed by `npm ci` failed with `notarget gitsheets@^2.20.0`;
     with the exact pin it installed and linked the workspace `gitsheets`.
     Fixed in `.github/workflows/publish-npm.yml` (its own `ci(release)`
     commit) and `specs/behaviors/distribution.md`. (The published
     `gitsheets-api@2.18.0-rc.1` was not made by this workflow: it carries
     `gitsheets: ^2.17.0`.)
  8. *GeoJSON geometry union.* Correct as is; the README has an "Upgrading
     from 2.18.0-rc.1" section saying so (rc.1 typed it `Point` only), with
     the other changes since rc.1.
  9. *Per-call headers.* Done: every client method takes `CallOptions`
     (`signal`, `headers`).
  10. *A custom accept message replaces the default subject.* Kept, and
      specified: the reviewer's message is theirs, as a write's is; the
      `Submission-Id` trailer and the merge's second parent identify the
      submission. Pinned by a test.
  11. *`SubmissionDetail` not generic.* Done: `SubmissionDetail<R>`,
      `submission<R>()`.
  12. *Ties in the submissions list.* Not confirmed in the code: the local
      backend has broken ties by id (ascending) since the write routes
      landed. The spec did not say so; it does now, and a test pins the
      order and paging.

  Checks after these changes (2026-12-20, Node 22.23.4, the published
  `@gitsheets/core-napi` 0.15.0, no local addon build): the workspace's
  `npm run build`, `npm run type-check` and `npm test` pass (776 library,
  192 api, 202 axi, 167 napi node tests); the package's 192 tests pass under
  Bun 1.5.0 (`bun --bun x vitest run`); `bun dist/bin/gitsheets-api.js
  serve` over a synthetic repository made a direct write, a `422` naming
  `changes[0]`, a submission and its accept (a two-parent merge), and exited
  0 on `SIGTERM`; `npm pack --dry-run -w gitsheets-api` lists `dist`,
  `LICENSE`, `README.md` and the bin; every README snippet type-checks
  against the built package.
- **Moderation and the actor** (2026-12-20). The author asked: "can we make
  it to moderation requests are denied by default unless an authorize
  function is provided and returns an explicit value?" Then, on what the
  default should be: "I feel like they [writes and moderation] should be
  treated the same, but now I'm wondering if we've opened a whole can of
  worms like why should reads be any different and then per sheet... what's
  a good balance?" The default is open, so this pass builds only what holds
  under any default (spec first, `docs(specs)`):
  - *An explicit value.* `authorize` must resolve to a well-formed actor;
    `undefined`, `null`, `true`, `{}`, an unknown `kind` or an invalid
    `slug` is refused for every action. The spec already made this a `500`
    `internal_error` ("the hook's bug"), and that stays: it fails closed as
    a `403` would, but does not pass for a refusal the host meant, and it
    reaches the host's error log. The log now names the cause, never the
    value.
  - *An anonymous actor never moderates.* `accept` and `reject` by
    `{ kind: 'anonymous' }` are `403` `not_authorized` in the gateway,
    whichever `authorize` returned it, so an accept's merge commit always
    has a named author. Before, an anonymous accept would have merged
    under `Anonymous <anonymous@…>` with no `Actor-Slug`.
  - *The default itself:* decided the same day, below.
  - *Reading open submissions.* `GET /v0/submissions` and
    `GET /v0/submissions/{id}` are `read` routes: whoever may read sees
    every open submission, its records, attachments and submitting actor,
    before review, and so does a read whose `?ref=` names a submission's
    branch. A host that must hide them refuses both in its own `authorize`
    (the route, and `target.ref`). A separate `review` action
    would let the plugin name the split instead, at the cost of a sixth
    action every `authorize` must answer: a hook that admits by name
    (`read`, `submit`) would refuse it, breaking review screens until
    updated, and one that refuses only `accept` and `reject` would let it
    through. For the author to decide; not built.
- **`authorize` required; its target; `beforeWrite`** (2026-12-20). Offered
  a required `authorize` with `serve` and the Vite plugin as the only local
  defaults, the author said: "that sounds good! will the authorize callback
  get context on the sheet/record?" Built, spec first:
  - *Required.* `gitsheetsApi` and `createNodeHandler` throw without an
    `authorize`, naming `localAuthorize` and the host's own function.
    `serve` and the Vite plugin pass `localAuthorize` when given none and
    print one line saying who is trusted and from where. `localAuthorize`
    keeps every action for the person at the machine; its target is
    optional, so `localAuthorize(request, action)` still type-checks inside
    a host's own function. Twenty-two registrations in the tests now pass it
    explicitly; README snippets do too.
  - *The target.* `authorize(request, action, target)`: `sheet`, `path`,
    `attachment`, `submission`, `ref`, read by each route's own declared
    reader (the record route's handler and its target share one parser), so
    the host parses no URL. A route that declares an action and no target
    fails at registration; a test checks a target for every OpenAPI path.
    The submissions list names nothing; a host tells it apart by
    `request.routeOptions.url`. Fastify refuses a malformed percent-encoding
    before routing (`400` `FST_ERR_BAD_URL`, its own JSON, not a problem
    document), so `authorize` never sees one.
  - *One hook, `beforeWrite`, replacing `beforeSubmit`.* The two would have
    differed only in which actions call them, and a host would have had to
    learn both; `beforeSubmit` was not released. It runs for write, submit,
    accept and reject, **inside** the write-queue slot, after policy and the
    record facts and before attachments, validation and any
    write, so `changes` (`{ op, sheet, path, exists }`) are exactly what the
    write will act on. The cost: it holds the queue while it runs. Accept
    and reject get the submission and its detail's changes (computed only
    when the hook is set; the detail also runs the merge check, so an accept
    with a hook does that check twice). A throw is `403` `not_authorized`,
    or its 4xx; `submission_refused` is gone, so a content refusal and an
    authorization refusal share a code (their `detail` differs). An
    idempotent retry returns the existing submission without running it.
    Passing `beforeSubmit` throws with the new name.
  - *Order of checks* on a write, as built and specified (one list in
    `specs/api/http.md § Validation before any git write`): authorize, the
    body as it streams, the envelope, the queue slot, the idempotent
    lookup, sheet policy, resolve, `beforeWrite`, attachments, validate and
    write. Tests pin the hook after envelope, policy and resolve, and before
    attachments and validation, and that a refusal leaves refs, tip and the
    object count unchanged.

  Checks (2026-12-20, Node 22.23.4, the published `@gitsheets/core-napi`
  0.15.0, no local addon build): the workspace's `npm run build`,
  `npm run type-check` and `npm test` pass (776 library, 207 api, 202 axi,
  167 napi node tests); the package's 207 tests pass under Bun 1.5.0
  (`bun --bun x vitest run`); `gitsheets-api serve` under Node and under Bun
  printed the `localAuthorize` line, took a multipart submission, refused
  its accept with a non-loopback `Host` (`403`), accepted it from this
  machine as `local` (a two-parent merge), and exited 0 on `SIGTERM`;
  every README snippet and every new spec example type-checks against the
  built package (13 and 7).
- **Metadata stripping moves to the core** (2026-12-20, landed 2026-12-21).
  Asked where location data should be removed, the author answered "yeah
  let's put it in the core and add the option" and, on how to keep a photo
  upright, "rewriting a minimal orientation metadata sounds ideal vs
  manipulating pixels". The core now strips under the sheet's policy
  (`metadata = 'strip' | 'keep'` in `[gitsheet.attachments]`, default
  strip; a byte-level container edit, orientation kept as a minimal Exif
  block, no pixel work): [`attachment-metadata-strip`](attachment-metadata-strip.md),
  #411. This branch was rebased onto it (no conflicts), and the API now
  relies on it (spec first, its own `docs(specs)` commit):
  - *Removed:* the `sharp` dependency (and from the lockfile `sharp`, its
    `@img/*` binaries, `@img/colour`, `@emnapi/runtime`, `tslib`;
    `detect-libc` and `semver` stay as dev-only), `src/write/images.ts`
    (the lazy import, the quality settings, the decode, the 50-megapixel
    bound and the API's own signature check), and the per-request map that
    kept re-encoded bytes across a `parent_moved` retry. About 20.4 MB less
    installed on linux x64 glibc (sharp 0.97 MB, `@img/sharp-linux-x64`
    0.43 MB, `@img/sharp-libvips-linux-x64` 18.9 MB, `@img/colour` 0.07 MB,
    by the registry's unpacked sizes).
  - *Relied on:* the files go to `setAttachments` as sent, the library's
    policy (with `metadata`) is the one `GET /v0/sheets` reports, `maxSize`
    applies to the bytes as uploaded (the core's rule), and
    `attachment_malformed` (`422`) passes through as a problem document as
    the other attachment codes do. Every route already reported the stored
    blob (detail, record `attachments`, attachment `ETag` and
    `Content-Length` read the tree), so none had to change; tests now pin
    that they report the stripped hash and size.
  - *Kept, the API's own:* no `[gitsheet.attachments]` table means no files;
    each part's declared `Content-Type` against its name's extension (and
    that type in `types`, which it needs to compare); the per-part and
    whole-body streaming limits; the 100-file limit; the attachment name
    rules.
  - *The signature check is gone from the API.* It existed to keep the
    decoder from seeing a format it would sniff (libvips reads SVG, TIFF,
    HEIF), and it ran inside the queue slot, so it refused nothing earlier
    than the queue. The core checks the same first bytes under the policy
    with the same code (`attachment_type_refused`, issue `code: 'types'`).
    One observable difference, now in the spec's order of checks: the
    library checks a change's record before its files, so a request whose
    record is invalid **and** whose file has the wrong first bytes is now
    `422` `validation_failed`, not `415` (pinned by a test). Neither writes
    anything.
  - *No pixel bound.* Nothing decodes, so a PNG whose header declares
    100 megapixels is stored if it fits `maxSize` (pinned by a test).
    Whether a product wants a dimension limit anyway is a follow-up, not
    built.
  - *Behaviour that changes for a stored photo:* the image data is the
    uploaded data (no quality-90 re-encode), the ICC profile and an
    animation are kept (sharp dropped the first and kept one frame), and
    orientation is a tag, not applied to the pixels.
  - *Tests:* the sharp-made fixtures are replaced by synthetic bytes (a
    plain 8 × 4 JPEG, 4 × 4 PNG and WebP made once with an image tool and
    kept as hex, and an EXIF JPEG built from the JPEG byte by byte, with
    orientation 6, a fake GPS string in a GPS IFD and after EOI, and a
    comment); the read fixture's fake `PHOTO`, which the core now refuses
    as malformed, is the smallest JPEG the strip walks.
- **Checks at closeout** (b65f910, the branch rebased onto `develop`
  d98a015; Node 22.23.4, the published `@gitsheets/core-napi` 0.16.0):
  `npm run build` and `npm run type-check` pass, and `npm test` passes with
  782 library, 256 api, 204 axi and 168 napi node tests; CI passed on
  b65f910 on Node 22 and 24.
- **`beforeWrite`, the name,** was offered to the author and he did not
  object; no explicit approval of it is recorded (Follow-ups).
- **Staleness** (the spec plan's question 7, settled 2026-12-21) is as
  built here: the detail's `check` runs against the target's current tip,
  and accept merges.

## Follow-ups

- Tracked as: for the author to decide — **a dimension limit as a product
  rule?** With no decoding there is no pixel bound: a small file whose
  header declares a huge image is stored (a browser that shows it decodes
  it). If the author wants one, it would be a policy key read from the
  image header by the core, for every writer; not built.
- Tracked as: for the author to confirm before `/v1` — **the name
  `beforeWrite`**, offered with the hook and not objected to (Notes). Under
  the `/v0` exemption
  ([api/conventions.md § Versioning](../specs/api/conventions.md#versioning))
  a rename is a minor release with an "Upgrading" note, not a major.
- Tracked as: for the author to confirm — the choices this plan's Notes
  leave to him: the 100-file limit, `changes` first, the accept and reject
  body limits, whether `serve` should take a non-local `authorize`, and the
  local authorize's loopback-peer requirement (which refuses `serve` in a
  container reached through a published port).
- Tracked as: an issue to file against the library — `repo.transact` with a
  commit `parent` and a `branch` whose tip differs moves the branch to a
  commit that does not descend from it, and a path template renders a
  field holding `..` or `.` to a record path of that segment (Notes,
  *Library observations*); the API refuses both, the library does not.
- Tracked as: an issue to file against the library — **name the property in
  `required` issues** (finding 1). Issue text:

  > **Validation issues for `required`, `additionalProperties` and
  > `dependencies` name the property only in prose.** For a record missing
  > a required field, `ValidationError.issues` holds `{ path: [],
  > code: 'required', schemaPath: '#/required', message: '"state" is a
  > required property' }`: `path` is the object that lacks the property,
  > and the property itself is only in `message`. A form that places each
  > issue beside its field has to parse English, and `message` is the one
  > field the specs say may differ between validators. ajv reported it as
  > `params.missingProperty`. Proposal: in `rust/gitsheets-core`
  > (`validation.rs`, `CompiledSchema::validate`), read the property from
  > the `jsonschema` error's kind (`Required { property }`,
  > `AdditionalProperties { unexpected }`, and the `dependencies` kinds;
  > names to check against the crate's 0.46 API)
  > and set a new optional member, `property?: string`, on
  > `ValidationIssue` (one issue per property, as now), keeping `path` the
  > object's location so existing consumers do not move; spec it in
  > `specs/api/errors.md § ValidationIssue`, mirror it in the Node and
  > Python bindings, and add parity tests. gitsheets-api then passes it
  > through unchanged.
- Tracked as: later work, with the spec plan's masking follow-up —
  **masking reads per record.** `authorize` can refuse a sheet, a record or
  an attachment, not hide some records of a list or some fields of a
  record. If a consumer needs rows or fields hidden from some readers, that
  is an output filter over the read routes, later work.
- Tracked as: for the author to decide — **a `review` read action** for the
  submissions routes and submission refs (see *Reading open submissions*).
- Tracked as: an issue to file against `gitsheets-api` — **Fastify's own
  400 for a malformed URL** is plain JSON, not a problem
  document: the plugin's error handler does not see it. A
  `frameworkErrors` handler on the instances `createNodeHandler` and `serve`
  build could answer `request_invalid`; a host's own Fastify decides for
  its own instance.
- Tracked as: for the author to decide — **durable reject reasons**
  (finding 6): where a local backend could keep
  a reviewer's reason (a note on the submission's head before the branch is
  deleted, a `gitsheets/rejected/...` ref, or nothing), for the author to
  decide; the GitHub backend has the closed pull request.
