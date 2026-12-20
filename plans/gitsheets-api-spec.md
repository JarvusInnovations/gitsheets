---
status: in-progress
depends: []
specs:
  - specs/api/http.md
  - specs/deferred.md
  - specs/architecture.md
  - specs/behaviors/distribution.md
  - specs/behaviors/attachments.md
  - specs/behaviors/geometry.md
awaits:
  - "the author's answers to the open questions below — on this draft planning PR"
issues: [356, 398]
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

- [ ] Every claim the spec makes about existing behaviour cites the spec it
      rests on, and the links resolve (checked offline with a relative-link
      and anchor checker over the changed files).
- [ ] Each open question below is answered by the author, and the spec says
      what was decided.
- [ ] The downstream plans' `specs:` and Validation match the spec as merged.

## Risks / unknowns

### Open questions

For the author. The spec states one answer for each so it is complete and
testable; each is a default to confirm or change, not a decision taken.

1. **Error format.** The spec answers every failure with an RFC 9457 problem
   document (`application/problem+json`, `type` `urn:gitsheets:problem:<code>`).
   The design recommends it; it is not yet confirmed. The author's Fastify
   conventions (`jarvus-fastify`, `references/api-design.md`) say to pick one
   convention per API. They offer a `{ success, data, error }` envelope as one
   option, and "structured domain-specific bodies" as equally valid: the
   resource itself on success, and on error a body with a branchable `error`
   discriminator and domain fields beside it. "If a spec defines error
   contracts like these, follow the spec." The spec's choice fits that second
   form, with two differences to confirm:
   - The discriminator is `code` (with the RFC 9457 members `type`, `title`,
     `status`, `detail`) rather than `error`.
   - Successes return the resource unwrapped, with no envelope.

   Smaller differences from the same file:
   - Paging uses `page` / `perPage` (from `codeforphilly-ng`, default 100, at
     most 1000), not the house `page` / `limit` (default 20, at most 100).
   - `health` answers `{ status: "ok", … }`, not the house
     `{ status: "healthy", timestamp, service, version, environment }`.
2. **Who owns the data-repo bootstrap?** With the layout settled (below), is the
   bootstrap part of `gitsheets-api`, meaning its Vite plugin and `serve` read
   an upstream and a ref from the environment and initialize a bare clone under
   a gitignored directory on first start? Or is it each application's own code?
   **Recommendation: `gitsheets-api` owns it**, so every app gets the same
   per-checkout data repository with no code of its own. The spec as written
   only binds to a git dir by the existing rules, and says an application may
   point it at such a clone
   ([api/http.md § Where the repository comes from](../specs/api/http.md#where-the-repository-comes-from)).
   If the API owns it, its knobs follow
   [principles.md § Behave like a first-party git extension](../specs/principles.md#behave-like-a-first-party-git-extension):
   a flag, a `GITSHEETS_<KEY>` environment variable that a `.env` file can set,
   and a `gitsheets.<key>` git config name. No names are chosen yet.
3. **Reference check on merge.** `repo.merge` does not run the reference pass
   ([behaviors/references.md § Where the pass does not run](../specs/behaviors/references.md#where-the-pass-does-not-run));
   the API's accept checks itself. Should `repo.merge` gain it
   ([`merge-reference-check`](merge-reference-check.md))? Until it does, an
   out-of-process writer that moves the target between the accept's check and
   its merge is outside the guarantee.
4. **Attachment limits in core.** Should `[gitsheet.attachments]` bind every
   writer (library and both CLIs), not only the API
   ([`attachment-policy-core`](attachment-policy-core.md))?
5. **The two domains.** Do gitsheets.app (UI and API) and gitsheets.io
   (contracts, [#271](https://github.com/JarvusInnovations/gitsheets/issues/271))
   split that way? The spec avoids depending on either (problem `type` is a URN;
   the default author host is `noreply.invalid`).
6. **The branch prefix.** Is `gitsheets/submissions/<target>/<id>` the right
   name?
7. **Staleness.** When direct writes and open submissions share a target, the
   target moves often. Accept already merges, so it works; how should review
   show a submission as stale? The detail's `check` is computed against the
   current tip, which is one answer.
8. **Reads at scale.** A sheet of tens of thousands of records needs an index
   keyed by commit (deferred). What shape, once in scope?
9. **Experimental versus the versioning rule.** The design marks `/v0`
   experimental; [api/conventions.md § Versioning](../specs/api/conventions.md#versioning)
   says a breaking change to speced surface needs a major. The spec keeps the
   existing rule. Should `/v0` be exempt until `/v1`?
10. **The accept commit needs two library changes.** The spec makes accept a
    two-parent merge commit with trailers (the design's acceptance check 6). Today
    `repo.merge` fast-forwards when the target has not moved
    ([behaviors/merge.md § Classification](../specs/behaviors/merge.md#classification))
    and takes no trailers (`MergeOptions` in `packages/gitsheets/src/repository.ts`).
    Proposed: [`merge-commit-shape`](merge-commit-shape.md). The alternative is to
    let a fast-forward stand and record the accept some other way.
11. **Repeated trailer keys.** The spec repeats `Subject-Type` / `Subject-Id`
    per change; `repo.transact` takes one value per key (`trailers:
    Record<string, string>`, [api/repository.md](../specs/api/repository.md#repotransactopts-handler)),
    though `readCommit` already keeps repeats. Proposed:
    [`trailers-repeated-keys`](trailers-repeated-keys.md).

### Settled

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
  bootstrap is the new open question 2.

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
- `/v0` accepts only `image/jpeg`, `image/png` and `image/webp`, all
  re-encoded; every key of `[gitsheet.attachments]` is required.
- A patch that would rename a record is refused; renames and attachment
  removal are not part of `/v0`.
- Nine API codes beyond the design's list: `request_invalid`, `sheet_not_found`,
  `route_not_found`, `method_not_allowed`, `request_too_large`,
  `media_type_unsupported`, `attachment_count_exceeded`, `submission_not_open`,
  `internal_error`.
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

- The core ignores unknown keys under `[gitsheet]`: `parse_config` in
  `rust/gitsheets-core/src/config.rs` reads `path`, `root`, `fields`,
  `schema`, `format`, `implements`, `rollup` and rejects only `injectedFields`;
  the Node binding's `parseConfigEntry` in `packages/gitsheets/src/sheet.ts`
  likewise. No spec states this; the HTTP spec now cites it. A test that the
  policy tables leave a sheet's behaviour unchanged belongs in
  [`gitsheets-api-read`](gitsheets-api-read.md).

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

## Follow-ups

- **Masking output** (later work, not designed): the author's idea, "some way
  to mask its output records/fields either at call time or with a sheet
  config".
