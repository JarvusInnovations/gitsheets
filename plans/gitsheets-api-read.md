---
status: in-progress
depends: [gitsheets-api-spec]
specs:
  - specs/api/http.md
  - specs/architecture.md
  - specs/behaviors/distribution.md
issues: [356, 398]
---

# Plan: gitsheets-api, the read half

## Scope

The package and everything that reads, built and tested against a small
fixture repository, so an application can read a gitsheets repository through
the API on a laptop with no accounts.

In scope:

- `packages/gitsheets-api` as a workspace package: `package.json` (unscoped
  `gitsheets-api`, ESM, `gitsheets` as a dependency, `fastify` `^5` as a peer
  dependency), build, tests, and the `gitsheets-api` bin.
- The `gitsheetsApi` Fastify plugin, encapsulated (not wrapped with
  `fastify-plugin`): route schemas, the `onRequest` authorize hook (callback
  style, deny by default), the local `authorize`, the scoped error and
  not-found handlers (problem documents, `405`), `maxBodyBytes`,
  `Gitsheets-Commit`, the caching rules, and `GET /v0/openapi.json`.
- The `Backend` interface and `localBackend`'s read methods: `binding`,
  `resolve`, `sheets`, `records`, `record`, `attachment`.
- Routes: health, refs, sheets, records (all four formats, filters, sort,
  paging, `filter_unknown`), one record, attachment bytes.
- Reading the three policy tables from the raw config (reported on
  `GET /v0/sheets`; enforced by the write half).
- `gitsheets-api/node` (`createNodeHandler` over `fastify.routing`),
  `gitsheets-api/vite` (`gitsheetsApiVite`), `gitsheets-api/client` (read
  methods), and `gitsheets-api serve` (a standalone Fastify server).
- Release wiring: root scripts build and test the package; `publish-npm.yml`
  stamps and publishes it with `gitsheets` and `gitsheets-axi`.

Out: every write route ([`gitsheets-api-write`](gitsheets-api-write.md)), the
GitHub backend and everything else in `specs/deferred.md`.

## Implements

- `specs/api/http.md` — Signature (exports, dependencies, the plugin, its
  schemas and error handler, `Authorize`, mounting outside Fastify, the
  backend's read methods, `localBackend`, `serve`); Semantics: Requests and
  responses, Refs and caching, the read routes, Sheet policy config (parsing
  and reporting); Errors (the read-side codes).
- `specs/architecture.md` — the third package and its entry points.
- `specs/behaviors/distribution.md` — `gitsheets-api` on the `v*` track.

## Approach

1. **Scaffold** with `npm init -w packages/gitsheets-api` and `npm install -w`
   for dependencies (generated changes in their own commit, per CLAUDE.md).
   Layout, after the author's Fastify conventions (`jarvus-fastify`):
   `src/plugin.ts` (the plugin: registers swagger first, then the hooks, the
   error and not-found handlers, and the routes), `src/auth.ts` (the
   `onRequest` gateway and the local authorize), `src/routes/`,
   `src/schemas/` (shared route schemas), `src/backend/local.ts`,
   `src/formats/` (json, ndjson, csv, geojson), `src/policy.ts`,
   `src/node.ts`, `src/vite.ts`, `src/client.ts`, `src/cli.ts`.
2. **Plugin.** Each route declares its `action` in route `config` and its
   static schemas. The gateway hook calls `authorize` before the body is read,
   and calls `done()` only on the allow path. `@fastify/swagger` is awaited
   before the routes, so the document is not empty. Every thrown
   `GitsheetsError` or Fastify error maps through one table to a problem
   document; anything else is `internal_error`.
3. **Local backend.** `openRepo` with the binding options; per request,
   `openSheets({ ref: commit })` (pinned, read-only). Records via
   `sheet.query` with the parsed filter (so date-bucket ranges prune), sort and
   page in the handler. Attachments via `sheet.getAttachment` and the blob
   handle's `hash`, `size` and `stream()`. Policy tables from the config blob at
   the commit (`repo.readBlob` + `parseConfigToml`), since `SheetConfig` does
   not carry them.
4. **Formats.** JSON envelope; NDJSON and CSV streamed; GeoJSON from the
   geometry hint.
5. **Adapters.** `createNodeHandler` builds a Fastify instance, registers the
   plugin at the prefix, awaits `ready()`, and passes requests under the
   prefix to `fastify.routing(req, res)`. The Vite plugin mounts that handler
   in `configureServer` and `configurePreviewServer`.
6. **serve.** A standalone Fastify server, binding flags parsed like the CLI's,
   the loopback guard, graceful shutdown (`app.close()` after in-flight writes).
7. **Tests** (Vitest, the repo's runner) against a fixture repository built in
   a temp dir per suite, through `app.inject()` for the plugin and real sockets
   for the adapters: every route, format, status code and header in the spec.

## Validation

- [x] **The falsifier for the adapter design** (passed; see Notes).
      `fastify.routing(req, res)` works as a mounted handler inside Vite's
      dev server under a path prefix, including a streamed `multipart/form-data`
      write with a file part, and with Express mounted the same way. If it
      fails, the adapters instead either proxy to a Fastify server listening on
      a loopback port, or build the instance with `serverFactory` around the
      host's server. Which of the two is a decision for that point.
- [x] The plugin registers in a host Fastify app at a prefix, and its hooks,
      parsers, error handler and not-found handler do not affect the host's
      own routes. Two registrations at two prefixes over two backends work
      side by side.
- [x] `GET /v0/openapi.json` lists every route (not an empty `paths`).
- [x] A refused `authorize` stops the request: the route handler and the
      backend are not called (asserted with a spy, not only the status code).
- [x] Clone, install, start, with no accounts: `gitsheets-api serve` in a
      fixture repository answers `GET /v0/health` with the bound branch (design
      acceptance check 1).
- [x] Records read at two refs return different `Gitsheets-Commit` values. A
      read by full commit id is `Cache-Control: public, max-age=31536000,
      immutable`; a repeat by branch name with `If-None-Match` is `304`.
      `page`, `perPage` and `sort` work, and a filter on an unknown field is
      `400` `filter_unknown` (design acceptance check 2).
- [x] Each format's `Content-Type` and body match the spec, including GeoJSON
      `null` geometry for a record without coordinates and `400` for a sheet
      without `[gitsheet.geometry]`.
- [x] An attachment is served with `ETag` its blob hash, `Content-Length` its
      size, `nosniff` and the sandbox CSP, and `304` on a matching
      `If-None-Match`.
- [x] A sheet carrying `[gitsheet.submissions]`, `[gitsheet.attachments]` and
      `[gitsheet.geometry]` opens and reads exactly as without them in the
      library, `git sheet` and `gitsheets-axi` (the unknown-table behaviour the
      spec relies on, now tested).
- [x] Bound to a bare clone (`--git-dir`, plus `--branch` for a branch other
      than the clone's `HEAD`), `serve` and the Vite plugin read exactly as over
      a checked-out repository, and never fetch or push.
- [x] A malformed policy table is reported on that sheet in `GET /v0/sheets`
      and the other sheets still list.
- [x] The local authorize refuses a non-loopback `Host` and a cross-origin
      write; `serve` refuses a non-loopback `--host` without `--allow-remote`.
- [x] `createNodeHandler` under `node:http` and Express, the Vite plugin in the
      dev server, and `serve` give the same responses as the plugin through
      `inject()`; a host body parser mounted ahead of the adapter is the
      documented failure, not a silent one. The client's read methods
      round-trip every read route.
- [x] The package runs under Bun ≥ 1 as well as Node ≥ 20, the runtimes
      `specs/architecture.md` states; no existing test or CI job runs the
      native addon under Bun, so this is checked here, not assumed.
- [ ] `npm run build`, `npm run type-check` and `npm test` pass for the
      workspace; `publish-npm.yml` stamps and publishes `gitsheets-api` in a
      dry run.

## Risks / unknowns

- **Paging walks the sheet.** Sort and `total` need every matching record, so
  each request reads the whole sheet at the commit. Fine for the fixture and
  the prototype; large sheets wait on the deferred index.
- **Datetime fidelity.** JSON carries the binding's `Date` as a UTC string, so
  a local date or an offset is not preserved in the response.
- **Workflow change.** Publishing the package edits `.github/workflows/`,
  which a maintainer reviews like any workflow change.

## Notes

- **The falsifier passed** (`packages/gitsheets-api/test/mount-falsifier.test.ts`,
  26 tests): a Fastify 5 instance with one encapsulated plugin at a prefix
  mounts through `fastify.routing(req, res)` in Vite's dev server, Express and
  a `node:http` chain, a 5 MiB streamed multipart part included. Neither
  fallback (a loopback proxy, `serverFactory`) is needed. It pinned two
  caveats the adapter now handles: a host that mounts at a path strips
  `req.url` (the adapter restores `req.originalUrl`), and a host body parser
  ahead of the mount leaves Fastify waiting on a drained stream, a hang rather
  than the malformed request the spec first said (the adapter answers `400`
  `request_invalid` itself; the spec now says so).
- **Spec settled while building** (`docs(specs)` commit on this branch):
  `SheetInfo.schema` is the effective schema, contracts composed in, so known
  fields cover a sheet that declares only contracts; `sheets()` returns
  `SheetInfo | SheetError`, and a malformed policy table keeps the schema;
  the filter clause's field ends at the first operator character, and a field
  takes one equality or one bound per side; refs are names or ids, never
  revision expressions; caching for the routes without `?ref=`; the adapter's
  two caveats; unmatched requests authorized as reads.
- **Write methods optional for now.** `Backend`'s write methods are optional
  in this half, since no route calls them; the write plan makes them required.
  Write and submission routes answer `404` `route_not_found` until then.
- **Layout** follows the Approach: `src/plugin.ts`, `src/auth.ts`,
  `src/routes/` (`read.ts`, `openapi.ts`), `src/schemas/`, `src/formats/`,
  `src/backend/local.ts`, `src/policy.ts`, `src/node.ts`, `src/vite.ts`,
  `src/client.ts`, `src/cli.ts`, plus `src/wire.ts` (the JSON shapes, free of
  Fastify and Node, which the browser client shares).
- **The client is hand-written**: generating it from the OpenAPI document
  would add a generator for seven routes, and records are open objects there
  anyway.
- **OpenAPI.** Fastify's router has no mid-path wildcard, so one route serves
  `…/records/{path}` and `…/records/{path}/attachments/{name}`; the document
  adds the second path by hand beside the generated first. It is OpenAPI
  3.1 (nullable types as type arrays).
- **Bun, checked on 2026-12-20 with Bun 1.5.0.** The built `gitsheets-api
  serve` ran under `bun` against a bare clone of a 1,029-record repository:
  health, the sheet listing, the full NDJSON and GeoJSON reads and a filtered
  read all answered as under Node, and it shut down with exit 0. The package's
  120 tests also pass with `bun --bun x vitest run`. No CI job runs under Bun
  yet, so this is a one-time check, not a standing one.
- **Unchecked: the publish dry run.** `npm run build`, `npm run type-check` and
  `npm test` pass for the whole workspace (674 library, 195 axi, 120 api
  tests, napi node tests), and `npm pack --dry-run -w gitsheets-api` lists
  `dist`, `LICENSE` and the bin. `publish-npm.yml` stamps, pins and publishes
  the package (its own `ci(release)` commit) but was not run: it needs a tag,
  and the first publish of a new package name needs the npm trusted publisher
  set up for it.
- **Real data** (not committed; a bare clone of a private repository of 1,029
  records in two sheets with contracts and a geometry hint): every count the
  filter and the formats give matched the expected ones, through `inject()`,
  the Vite plugin and `serve`. The full list read in about 250 ms cold (repo
  and sheet open included) and 110–185 ms warm, peak RSS about 130–170 MB.

## Follow-ups
