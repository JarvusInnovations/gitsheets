---
status: done
depends: []
specs:
  - specs/api/http.md
  - specs/api/conventions.md
  - specs/README.md
  - specs/deferred.md
  - specs/architecture.md
  - specs/behaviors/distribution.md
  - specs/behaviors/attachments.md
  - specs/behaviors/geometry.md
issues: [356, 398]
pr: 397
---

# Plan: specify gitsheets-api, the HTTP face

## Scope

The spec for `gitsheets-api`, a third package in this monorepo that serves a
gitsheets repository over HTTP, written ahead of any code at the author's
direction ("starting with the spec"). This plan is the first node of the
gitsheets-api arc; it rides a **draft planning PR** with the rest of the plan
set and is done when that PR merges with the open questions settled.

In scope:

- `specs/api/http.md` (new): the Fastify plugin, its adapters, the backend interface, the
  routes, formats, caching, write and submission semantics, attachments
  through the API, the per-sheet policy tables, and the error mapping.
- `specs/deferred.md`: the dropped `backend/server.js` entry and the
  out-of-scope HTTP entry amended (the library still ships no HTTP layer;
  `gitsheets-api` does), JSON:API kept dropped, and the API's first-version
  exclusions recorded.
- `specs/architecture.md`, `specs/behaviors/distribution.md`: the third
  package, lockstep on `v*`.
- `specs/behaviors/attachments.md`: a pointer from the library's size-limit
  rules to the API's policy table.

Out: all code (the downstream plans), docs-site pages (written with the
code), and the core changes the spec leans on, which are separate proposal
plans: [`trailers-repeated-keys`](trailers-repeated-keys.md),
[`merge-commit-shape`](merge-commit-shape.md),
[`merge-reference-check`](merge-reference-check.md),
[`attachment-policy-core`](attachment-policy-core.md).

## Implements

- `specs/api/http.md` — the whole surface (new).
- `specs/deferred.md` — the reversal of "the library doesn't ship one" as a
  stance, and seven new deferrals.
- `specs/architecture.md`, `specs/behaviors/distribution.md` — packaging.
- `specs/behaviors/attachments.md` — the cross-link.
- `specs/behaviors/geometry.md` — the API named among the GeoJSON surfaces.

## Approach

1. Spec commits first (`docs(specs):`), one for the new spec and one for the
   edits to existing specs, then this plan set (`docs(plans):`).
2. Open the draft planning PR with the open questions below in its body.
3. Fold the author's answers into the spec in further `docs(specs):` commits;
   amend the downstream plans to match.
4. Merge when the questions are settled, with this plan `done` and the
   downstream plans `planned` (a bootstrap batch, drained promptly) or the
   core proposals `blocked` where the author wants them gated.

## Validation

- [x] Every claim the spec makes about existing behaviour cites the spec it
      rests on, and the links resolve (checked offline with a relative-link
      and anchor checker over the changed files).
- [x] Each open question below is answered by the author, and the spec says
      what was decided.
- [x] The downstream plans' `specs:` and Validation match the spec as merged.

## Risks / unknowns

### Open questions

None remain. All eleven were answered by the author: 1, 3, 4, 10 and 11 on
2026-12-20, and 2, 5, 6, 7, 8 and 9 on 2026-12-21, each recorded under
Settled below with what changed.

### Settled

- **Errors stay RFC 9457 problem documents with gitsheets codes** (formerly
  open question 1), decided by the author on 2026-12-20 ("yes to all five").
  Every failure is `application/problem+json` with `type`
  `urn:gitsheets:problem:<code>` and `code` as the switch; successes return
  the resource unwrapped. The spec already said so
  ([api/http.md § Errors](../specs/api/http.md#errors)); nothing changed.
  The smaller differences from the house conventions that question listed
  (`page` / `perPage` paging, the `health` body) stay as the spec has them.
- **The reference check on merge is the library's** (formerly open question
  3), decided by the author on 2026-12-20. `repo.merge` runs the reference
  pass before it moves a branch, and a dry run returns what it found in
  `issues`: plan [`merge-reference-check`](merge-reference-check.md) (done,
  #407), spec
  [behaviors/references.md § On merge](../specs/behaviors/references.md#on-merge).
  The accept uses the dry run's `issues`, and the committing merge refuses a
  dangling reference itself, which closes the check-then-merge window for
  references ([api/http.md § accept](../specs/api/http.md#post-v0submissionsidaccept)).
- **Attachment limits are the library's: size, type and count** (formerly
  open question 4), decided by the author on 2026-12-20. `[gitsheet.attachments]`
  binds every writer: plan [`attachment-policy-core`](attachment-policy-core.md)
  (done, #407), spec
  [behaviors/attachments.md § Attachment policy](../specs/behaviors/attachments.md#attachment-policy).
  The three codes are library codes with the same statuses; the API keeps
  only what the library does not do (no table means no files through the
  API, the part's `Content-Type`, the size as sent; decoding and re-encoding
  too until 2026-12-21, when metadata stripping became the library's, #411)
  ([api/http.md § Attachments through the API](../specs/api/http.md#attachments-through-the-api)).
- **Merge takes a message and trailers and makes a real merge commit**
  (formerly open question 10), decided by the author on 2026-12-20.
  `repo.merge({ fastForward: false, message, trailers, author, committer })`
  writes parents `[ours, theirs]` even when `ours` has not moved: plan
  [`merge-commit-shape`](merge-commit-shape.md) (done, #407), spec
  [behaviors/merge.md § Merge commits](../specs/behaviors/merge.md#merge-commits).
- **Repeated trailer keys** (formerly open question 11), decided by the
  author on 2026-12-20. `trailers` takes an ordered array of `{ key, value }`
  pairs that may repeat a key, for `repo.transact` and `repo.merge`: plan
  [`trailers-repeated-keys`](trailers-repeated-keys.md) (done, #407), spec
  [behaviors/transactions.md § Repeated keys and order](../specs/behaviors/transactions.md#repeated-keys-and-order).

- **A Fastify plugin**, decided by the author on 2026-12-20, replacing the
  framework-neutral `(Request) => Promise<Response>` handler of the design.
  Fastify mounts in any Node or Bun server through `fastify.routing(req, res)`.
  It rules out only runtimes without Node request objects (edge workers, which
  the author has ruled out; the hosted service runs on Kubernetes). It earns its
  place because contracts are JSON Schema and Fastify validates and serializes
  from JSON Schema, OpenAPI comes from its swagger plugin, an encapsulated
  plugin at a prefix is the mount, hooks give `authorize` a home, and it is the
  author's house stack.

- **Layout** (formerly open question 2), decided by the author on 2026-12-20:
  "for the data repo, I think `.env` controls it (upstream, ref) and the app
  handles automatically initializing a bare clone under a gitignored directory".
  So the data repository is a bare clone per checkout, made from an upstream and
  a ref named in the application's environment, not a data submodule. Each
  checkout, and each linked worktree, has its own data repository and its own
  submissions. This is the existing bare-clone layout
  ([behaviors/default-branch.md § Bootstrapping](../specs/behaviors/default-branch.md#bootstrapping),
  `docs/recipes/headless-data.md` § Bare data clone). Who performs the
  bootstrap became the new question 2, settled on 2026-12-21 (below).

The last six (questions 2, 5, 6, 7, 8 and 9) were settled by the author on
2026-12-21. Shown a recommendation and the alternatives for each, he
answered: "your picks all sound right".

- **`gitsheets-api` owns the data-repo bootstrap** (formerly open question
  2), decided by the author on 2026-12-21. Its Vite plugin and `serve` will
  read an upstream and a ref from the environment and initialize a bare
  clone under a gitignored directory on first start, so every application
  gets the same per-checkout data repository with no code of its own.
  Decided, **not built**: the spec still describes binding by the existing
  rules and says the bootstrap is planned
  ([api/http.md § Where the repository comes from](../specs/api/http.md#where-the-repository-comes-from)),
  and the work is plan
  [`gitsheets-api-data-bootstrap`](gitsheets-api-data-bootstrap.md)
  (`planned`). No setting names are chosen; they will follow
  [principles.md § Behave like a first-party git extension](../specs/principles.md#behave-like-a-first-party-git-extension)
  (a flag, a `GITSHEETS_<KEY>` environment variable, a `gitsheets.<key>` git
  config name). The alternatives, each application's own code and a
  separate export an application calls, are recorded in that plan.
- **gitsheets.app for the UI and the API, gitsheets.io for contracts**
  (formerly open question 5,
  [#271](https://github.com/JarvusInnovations/gitsheets/issues/271)), decided
  by the author on 2026-12-21. Recorded only: the spec depends on neither
  domain (a problem's `type` is a URN; the default author host is
  `noreply.invalid`), and nothing changed.
- **The branch prefix stays `gitsheets/submissions/<target>/<id>`** (formerly
  open question 6), decided by the author on 2026-12-21. A ref outside
  `refs/heads/` (`refs/gitsheets/…`) was considered and loses: a GitHub pull
  request needs a branch for its head, which the
  [mirror](../specs/api/http.md#mirroring-submissions-to-github-pull-requests)
  pushes. Nothing changed.
- **Staleness as built** (formerly open question 7), decided by the author
  on 2026-12-21. A submission's detail computes `check` against the target's
  current tip, and accept merges, so a submission whose base the target has
  moved past is merged into the moved target (or refused with the conflicts
  the check already showed), and its review shows what an accept would find now
  ([api/http.md § `GET /v0/submissions/{id}`](../specs/api/http.md#get-v0submissionsid)).
  "Commits behind its base" in the detail is a possible later addition, not
  planned. Nothing changed.
- **Reads at scale are deferred** (formerly open question 8), decided by the
  author on 2026-12-21. No index in this work and nothing measured at that
  size; the index keyed by commit stays in
  [deferred.md § gitsheets-api: record index keyed by commit](../specs/deferred.md#gitsheets-api-record-index-keyed-by-commit),
  its shape open. Nothing changed.
- **`/v0` is exempt from the major-bump rule until `/v1`** (formerly open
  question 9), decided by the author on 2026-12-21. The spec changed
  (`docs(specs)` commit on this branch):
  [api/conventions.md § Versioning](../specs/api/conventions.md#versioning)
  states the exemption (everything `api/http.md` specifies, until the
  release that first serves `/v1`, and nothing else) and how a break is
  signalled instead (at least a minor release, an "Upgrading from" section
  in the package README and the release notes, the commit body without the
  breaking mark), and
  [api/http.md § Summary](../specs/api/http.md#summary) agrees.

### Choices the spec makes that the design left open

Flagged for review; each is easy to change before code exists.

- Accepted submissions keep their branch (status `accepted`, no longer
  listed as open); rejected ones are deleted, and the local backend keeps no
  record of the rejection or its reason.
- Filters reuse the CLI's `--filter` clause grammar as a repeatable `filter`
  query parameter, typed by the schema; sort is `sort=field` / `sort=-field`.
- The local `authorize` refuses non-loopback `Host` headers and cross-origin
  writes; `serve` binds `127.0.0.1:8484` and needs `--allow-remote` for
  anything else.
- `/v0` accepts only `image/jpeg`, `image/png` and `image/webp`, each
  stripped of its metadata by the library (re-encoded by the API until
  2026-12-21); every key of `[gitsheet.attachments]` but `metadata` is
  required.
- A patch that would rename a record is refused; renames and attachment
  removal are not part of `/v0`.
- Eight API codes beyond the design's list: `request_invalid`, `sheet_not_found`,
  `route_not_found`, `method_not_allowed`, `request_too_large`,
  `media_type_unsupported`, `submission_not_open`, `internal_error`. A ninth,
  `attachment_count_exceeded`, is now the library's (with
  `attachment_type_refused` and `attachment_too_large`), since #407.
- `/records/{path}/attachments/{name}` wins over a record path whose
  next-to-last segment is `attachments`.
- The plugin is **encapsulated**, not wrapped with `fastify-plugin`, so its
  hooks, multipart parser, error and not-found handlers and OpenAPI generator
  stay in its scope and it can be registered twice at two prefixes.
- `fastify` is a **peer dependency, `^5`**; the plugin's own Fastify plugins
  (`@fastify/multipart`, `@fastify/swagger`) are ordinary dependencies.
- An **OpenAPI route**, `GET /v0/openapi.json`, versioned with the other
  routes, with no documentation UI. The house setup serves the document at
  `/docs/json` beside a Swagger UI at `/docs`.
- `authorize` runs in an **`onRequest`** hook, before the body is read, so a
  refused upload is never parsed. The house gateway uses `preHandler`. The
  house rules are kept: callback style with `done()` only on allow, and deny by
  default for a route with no declared action.
- `Authorize` takes a `FastifyRequest` instead of a Web `Request`.
- Names: the plugin `gitsheetsApi`, the Node adapter `createNodeHandler`, the
  Vite plugin `gitsheetsApiVite`, and `prefix` in place of the design's `base`
  (`serve --prefix`).
- After the first app built on the pre-release (2026-12-20):
  - A `5xx` problem's `detail` is a fixed sentence unless the new plugin
    option `exposeErrors` is set; the full error is logged. A library message
    can name a path on disk (a repository that will not open is `500`
    `config_missing` with its git dir). The Vite plugin turns `exposeErrors`
    on in its dev server, and `serve` logs to stderr.
  - Trying an app from a phone on the LAN takes an explicit `authorize` (the
    spec's example allows reads only); the local authorize is not loosened,
    and `serve` cannot do it.
  - The spec's Dependencies text now matches the release workflow (`gitsheets`
    at `^<version>`, as for `gitsheets-axi`) and names `vite` as an optional
    peer.
  - `format=geojson` on a sheet that marks no geometry is the library's own
    `400` `geometry_undeclared`, not `request_invalid`, following the rule
    that library errors keep their code and status.

### Facts checked against the code (not run)

- After #407 the core reads `[gitsheet.attachments]` and still ignores every
  other unknown key under `[gitsheet]`: `parse_config` in
  `rust/gitsheets-core/src/config.rs` reads `path`, `root`, `fields`,
  `schema`, `format`, `implements`, `rollup` and `attachments` (parsed and
  checked at open, `config_invalid` naming the key), and rejects only
  `injectedFields`; the Node binding surfaces the policy as
  `SheetConfig.attachments`. [concepts.md § Sheet](../specs/concepts.md#sheet)
  states the rule. So `[gitsheet.submissions]` and a leftover
  `[gitsheet.geometry]` still change nothing in the library, and a malformed
  `[gitsheet.attachments]` now makes the sheet fail to open.
- `repo.merge` (`packages/gitsheets/src/repository.ts`) takes `fastForward`,
  `trailers` (either shape, checked before the lock), `author` and
  `committer`, and returns `issues` from a dry run; `repo.transact` takes the
  ordered trailer array (`normalizeTrailers` in
  `packages/gitsheets/src/transaction.ts`).
- The library's error table (`packages/gitsheets/src/errors.ts`) gives
  `attachment_type_refused` 415, `attachment_too_large` 413 and
  `attachment_count_exceeded` 422, as `ValidationError` with
  `source: 'attachment'` issues.

## Notes

- **The Fastify decision held up against its falsifier**
  ([`gitsheets-api-read`](gitsheets-api-read.md), first Validation item):
  `fastify.routing(req, res)` mounts an encapsulated plugin at a prefix in
  Vite's dev server, Express and a `node:http` chain, a streamed multipart
  write with a 5 MiB file part included
  (`packages/gitsheets-api/test/mount-falsifier.test.ts`, 26 tests, passing).
  Neither fallback the read plan named is needed. One spec sentence was wrong:
  a body a host parser already drained hangs Fastify rather than failing as a
  malformed request; the adapter now refuses it with `400` itself, and
  `specs/api/http.md § Mounting outside Fastify` says so.
- **Geometry belongs with the shape (#398): resolved.** Geometry is the
  library's, released in v2.18.0: marks on the schema's or contract's own
  properties, `sheet.geometry()`, and one GeoJSON encoder
  ([behaviors/geometry.md](../specs/behaviors/geometry.md)). The
  `[gitsheet.geometry]` policy table is gone from the spec; `SheetInfo.geometry`
  and `format=geojson` read the library, and a leftover table is ignored.

- **Closeout checks** (2026-12-21, at the closeout's parent commit):
  - *Citations and links.* A relative-link and anchor checker (GitHub's
    heading slugs, fenced code and code spans skipped) over every spec, plan
    and README file this pull request changes: 0 broken. Then every line of
    `specs/api/http.md` that states the library's behaviour (55 lines naming
    the library, the core, `repo.*`, `sheet.*`, `openRepo`, `git sheet` or
    `gitsheets-axi`) was checked for a citation in the line or its section:
    four had none (metadata stripping in § beforeWrite, the write lock in
    § Sync, `repo.push`'s credentials, `repo.transact` with a branch in
    § `POST /v0/submissions`) and now cite their specs, in the
    `docs(specs)` commit of 2026-12-21. A line-by-line scan, not a proof:
    a claim worded without those names would not have been found.
  - *Questions.* All eleven answered (Settled above). The spec says each
    outcome where it has one: the bootstrap as planned in § Where the
    repository comes from, the branch prefix in § `POST /v0/submissions`,
    `check` against the current tip in the detail, the index in
    `deferred.md`, the exemption in `api/conventions.md § Versioning`;
    the domains need nothing in the spec.
  - *Downstream plans.* Every path in the four plans' `specs:` exists. Each
    spec file this pull request changes is claimed by a plan; two were not
    listed where they were changed: `specs/README.md` and
    `specs/api/conventions.md` (now in this plan's `specs:`), and
    `specs/behaviors/distribution.md`, changed by
    [`gitsheets-api-write`](gitsheets-api-write.md) (its `specs:` amended
    in its own commit before the closeouts). The edits by the write and
    mirror plans to `deferred.md` and `behaviors/attachments.md` are
    cross-references, claimed here. Each Validation item of the three
    downstream plans was read against the spec as merged; one is out of
    date and was left as written, since it was true when checked:
    [`gitsheets-api-read`](gitsheets-api-read.md)'s Bun item names
    "Node ≥ 20", and the floor is now Node 22 (#406, recorded in that
    plan's Notes).
- **The `awaits:` entry is resolved**: the author's answers are in.
- **Not the draft planning PR the Approach describes.** The downstream
  plans were built on the same pull request (#397) instead of merging
  `planned`, so all four close together.
- **The choices listed under "Choices the spec makes that the design left
  open"** were not part of the 2026-12-21 answer, which covered the six
  questions. They stand as the spec states them, open to this pull
  request's review like the rest of the spec.

## Follow-ups

- Deferred to [`gitsheets-api-data-bootstrap`](gitsheets-api-data-bootstrap.md)
  — the Vite plugin and `serve` bootstrap the bare data clone (question 2),
  with the setting names chosen in its spec change.
- Tracked as: later work, not designed — **masking output**, the author's
  idea, "some way to mask its output records/fields either at call time or
  with a sheet config".
- Tracked as: a possible later addition, not planned — "commits behind its
  base" in a submission's detail (question 7).
- Tracked as: [deferred.md § gitsheets-api: record index keyed by commit](../specs/deferred.md#gitsheets-api-record-index-keyed-by-commit)
  — reads at scale (question 8); nothing was measured at tens of thousands
  of records.
