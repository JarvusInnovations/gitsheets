---
status: done
depends: [gitsheets-api-spec]
specs:
  - specs/api/http.md
  - specs/architecture.md
  - specs/behaviors/distribution.md
  - specs/behaviors/geometry.md
issues: [356, 398]
pr: 397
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
- Reading the policy tables (`[gitsheet.submissions]`,
  `[gitsheet.attachments]`) from the raw config (reported on
  `GET /v0/sheets`; enforced by the write half). Geometry is not one of them:
  `SheetInfo.geometry` and `format=geojson` use the library's
  (`sheet.geometry()`, `toGeoJSONFeature`).
- `packages/gitsheets-api/README.md`, the package's npm page.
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
- `specs/behaviors/geometry.md` — consumed, not changed: the API reports the
  effective geometry and encodes GeoJSON with the library's encoder.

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
4. **Formats.** JSON envelope; NDJSON and CSV streamed; GeoJSON through the
   library: the route filters, sorts and pages the records, then encodes each
   with `toGeoJSONFeature` under the sheet's effective geometry (id: the
   record path), framed as `encodeGeoJSON` frames them. Not `queryGeoJSON()`,
   which encodes in query order and so cannot follow the route's sort and
   paging, and not `encodeGeoJSON` directly, which reads the id from the
   record's path annotation (the backend strips it) and throws on a BigInt.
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
      `null` geometry for a record without usable coordinates, the field form
      (its geometry field out of `properties`), and `400` `geometry_undeclared`
      for a sheet that marks no geometry. GeoJSON follows `filter`, `sort` and
      paging, and gives the same features as the library's
      `sheet.queryGeoJSON()`.
- [x] An attachment is served with `ETag` its blob hash, `Content-Length` its
      size, `nosniff` and the sandbox CSP, and `304` on a matching
      `If-None-Match`.
- [x] A sheet carrying `[gitsheet.submissions]`, `[gitsheet.attachments]` and
      a leftover `[gitsheet.geometry]` opens and reads exactly as without them
      in the library, `git sheet` and `gitsheets-axi` (the unknown-table
      behaviour the spec relies on, now tested); the API ignores the leftover
      table, well-formed or not, and `GET /v0/sheets` reports the library's
      geometry.
- [x] Bound to a bare clone (`--git-dir`, plus `--branch` for a branch other
      than the clone's `HEAD`), `serve` and the Vite plugin read exactly as over
      a checked-out repository, and never fetch or push.
- [x] A malformed policy table is reported on that sheet in `GET /v0/sheets`
      and the other sheets still list.
- [x] The local authorize refuses a non-loopback `Host` and a cross-origin
      write; `serve` refuses a non-loopback `--host` without `--allow-remote`.
      The spec's LAN recipe (an explicit read-only `authorize` in the Vite
      plugin) answers a request with a LAN `Host`.
- [x] A `5xx` problem's `detail` is generic unless `exposeErrors`, and the
      full error is logged: a repository that will not open (`500`
      `config_missing`) leaves no path in the body. The Vite plugin's dev
      server turns `exposeErrors` on and its preview server does not.
- [x] Every snippet in the package README type-checks against the built
      package, and all but the `authorize` example ran against a synthetic
      repository; `npm pack --dry-run -w gitsheets-api` lists `README.md`.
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
  yet, so this is a one-time check, not a standing one. Repeated after the
  rebase onto v2.18.0 and the geometry change: 131 tests under Bun, and
  `bun dist/bin/gitsheets-api.js serve` over a synthetic repository answered
  health, the sheet listing (geometry included) and `format=geojson`.
- **Node 20.** CI's Node 20 job caught `toJson` quoting integers beyond
  2^53: it relied on `JSON.rawJSON`, which Node 20 lacks. It now writes them
  without it on every runtime. The package's 139 tests pass under Node
  20.19.5 (asdf's install, run through `PATH`), Node 22.23.4 and Bun 1.5.0,
  and a search of `src`, `bin` and `test` found no other built-in newer than
  Node 20. This check is history: after the rebase onto v2.19.0 the floor
  is Node 22 (#406) and `engines.node` is `>=22`. The writer keeps its one
  path without `JSON.rawJSON` on every runtime.
- **Client changes from the first consumer's findings** (typed problem
  documents and issues, per-call `headers` and `signal`,
  `SubmissionDetail<R>`) are recorded with the rest of those findings in
  [`gitsheets-api-write`](gitsheets-api-write.md) Notes.
- **Unchecked at closeout: the publish dry run; the rest of that item holds.**
  At b65f910 (the branch rebased onto `develop` d98a015), on Node 22.23.4
  against the published `@gitsheets/core-napi` 0.16.0, `npm run build` and
  `npm run type-check` pass and `npm test` passes with 782 library, 256 api,
  204 axi and 168 napi node tests; CI passed on b65f910 on Node 22 and 24.
  The workflow's stamping steps were run by hand for `2.20.0-rc.1`, with
  `npm ci` after ([`gitsheets-api-write`](gitsheets-api-write.md) Notes,
  finding 7); its publish step was never run, dry or not. The box stays
  unchecked for that, and it
  closes with the first `v*` release that publishes `gitsheets-api` from
  the workflow (Follow-ups). Earlier: `npm run build`, `npm run type-check` and
  `npm test` pass for the whole workspace (after the rebase onto v2.18.0: 738
  library, 198 axi, 131 api and 164 napi node tests), and `npm pack --dry-run -w gitsheets-api` lists
  `dist`, `LICENSE`, `README.md` and the bin. `publish-npm.yml` stamps, pins and publishes
  the package (its own `ci(release)` commit) but was not run: it needs a tag,
  and the first publish of a new package name needs the npm trusted publisher
  set up for it.
- **Real data** (not committed; a bare clone of a private repository of 1,029
  records in two sheets with contracts and a geometry hint): every count the
  filter and the formats give matched the expected ones, through `inject()`,
  the Vite plugin and `serve`. The full list read in about 250 ms cold (repo
  and sheet open included) and 110–185 ms warm, peak RSS about 130–170 MB.
  Repeated on 2026-12-20 after the geometry change, with the geometry now
  marked in the resources contract (`x-gitsheets-role`) and the old
  `[gitsheet.geometry]` table still in the sheet config: `/v0/sheets` lists
  both sheets without error and the resources geometry as the pair form;
  `format=geojson` gives 1,029 features, all Points, byte-identical to
  `git sheet query resources --format=geojson --ref <commit>` (the same
  record-path order); filters by `resourceType` give 316 / 269 / 269 / 175.

- **The Bun item's "Node ≥ 20"** was true when checked; the floor is now
  Node 22 (#406), which CI runs, with Node 24.

## Follow-ups

- Tracked as: the first `v*` release after this pull request merges — the
  first publish of `gitsheets-api` by `publish-npm.yml` is the check this
  plan's last Validation item could not run. The only published version,
  `2.18.0-rc.1`, was not made by the workflow (it carries
  `gitsheets: ^2.17.0`); whether npm trusted publishing is set up for the
  `gitsheets-api` name was not checked here.
- Tracked as: an issue to file against the library — **`encodeGeoJSON`
  throws on a BigInt** (an integer beyond
  2^53, which the binding surfaces as one): `JSON.stringify` cannot write it,
  so `sheet.queryGeoJSON()` and `git sheet query --format=geojson` fail on
  such a record, against geometry.md's "output never fails on stored data".
  The API frames features itself with its BigInt-exact JSON and is not
  affected. An issue for the library.
