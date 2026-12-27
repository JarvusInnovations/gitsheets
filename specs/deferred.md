# Deferred Features

Features intentionally **not in scope for v1.0**. Listed here so the omission is documented, not accidental.

## Maintenance

Every deferred item that's a viable future feature links to a tracking GitHub issue. The workflow is:

1. **When you ship a deferred item**, remove its entry from this file in the same PR that closes the issue. The spec file(s) for that feature become the source of truth — `deferred.md` only lists what's *currently* deferred.
2. **When you newly defer something during ongoing work**, add an entry here AND file an issue, then link them both ways.
3. **Speculative items** (no concrete consumer demand, no scheduled work) don't need an issue. The entry stays here until either a consumer surfaces a need (→ file an issue) or the feature is judged out-of-scope-forever (→ move to the "Dropped" section).

When in doubt about whether an entry belongs in `deferred.md`, the litmus test is: "if someone reads the spec for X and notices it's missing from the code, will this file explain why?"

## Deferred (no scheduled release)

### Watch mode — [#135](https://github.com/JarvusInnovations/gitsheets/issues/135)

- **What:** `repo.watch(callback)` API that emits events when the data tree changes externally (working-tree edits, ref updates from another process), letting consumers invalidate caches/indices live.
- **Why deferred:** Gitsheets typically operates against refs, not the working tree. The use case is real for dev/seeding workflows but not load-bearing for production consumers.

### YAML format support (input + output) — [#61](https://github.com/JarvusInnovations/gitsheets/issues/61)

- **What:** Accept and emit YAML in CLI ingest / export, alongside the existing JSON / TOML / CSV.
- **Why deferred:** Long-standing backlog request with no concrete current consumer.

### Contract source shorthand + vanity-name resolution

- **What:** Richer `contracts adopt`/`sync` source forms beyond v1's local-path and HTTPS URL: git-native refs with a host-defaulted shorthand (`owner/repo/path@ref`, GitHub Actions-style), and vanity-name resolution (a name like `gitsheets.io/meals/v1` dereferencing to a backing source, Go-modules-style). Pure resolution sugar — identity, pinning, and enforcement are already location-free ([behaviors/contracts.md](behaviors/contracts.md)).
- **Why deferred:** The kernel works with vendored files and raw URLs alone; the shorthand grammar can arrive later without breaking anything since it desugars to the same (source, bytes) pair.

### Contract registry as a gitsheet + succession metadata

- **What:** A contract registry that is itself a gitsheets repo — contracts as records in a built-in contracts sheet (validated on write by a meta-contract: `$id` present, self-contained, open), served read-only over git transport. Succession/deprecation signaling (`supersededBy`) lives here — it cannot live in contract documents, which are immutable ([behaviors/contracts.md](behaviors/contracts.md#canonical-form)).
- **Why deferred:** Speculative until multiple independent producers/consumers exist; the motivating consumer pair works with consumer-authored, repo-hosted contracts.

### Contract `$ref` closure vendoring

- **What:** Allow contract documents to `$ref` other contracts, with adoption vendoring the transitive closure and identity accounting for resolution.
- **Why deferred:** v1 requires contracts to be self-contained — closure identity semantics are subtle, and no consumer needs composition-by-reference yet.

### Contract assertions beyond record shape

- **What:** Contracts asserting sheet-level semantics — path-template/key structure (a consumer doing keyed lookups depends on `${{ slug }}` semantics), required indexes. (Relations between the fields of *one* record are built: a contract's [checks](behaviors/contracts.md#checks).)
- **Why deferred:** Record schema covers the motivating cases; key-semantics assertions are where scope creep would live. Needs concrete consumer demand first. [References](behaviors/references.md) fall here too: a contract does not carry a sheet's references, because they name sheets of the producer's repository that a consumer does not have.

### Sequential or counter ids

- **What:** A [`generate`](behaviors/generated-ids.md) kind that numbers records: 1, 2, 3, or `INV-0042`.
- **Why deferred:** The next number depends on what every other writer has done, and a branch cannot see that. Two branches that each create a record both take the next number, so ordinary parallel work ends in a conflict, or in two different things known by one id outside the repository. The kinds that exist draw from time and randomness, so branches rarely meet. A consumer with a single writer can compute a number and pass it as the record's own value. Would need an answer for who hands out numbers across branches; speculative.

### Reference expansion on read

- **What:** Reading a record with its references expanded: the organization record in place of its title, on `query` / `get` or as a CLI flag ([behaviors/references.md](behaviors/references.md)).
- **Why deferred:** v1 references are an integrity rule. Expansion is a read-shape feature with its own questions (depth, cycles, bodies, what a pinned read expands against), and a consumer can look the target up itself in one call. Speculative until a consumer asks. Following a reference *explicitly* (`sheet.follow`, `repo.readReference`, `follow` on the CLIs) is built ([behaviors/references.md § Reading through a reference](behaviors/references.md#reading-through-a-reference)); what stays deferred is expansion inside query and read results.

### Reference cascade rules

- **What:** Per-reference `on delete` behavior beyond refusing: cascade the delete, clear the field, or rewrite the referrers when a target's key or identifying field changes.
- **Why deferred:** v1 is restrict-only: a delete or re-key that would dangle is refused, and the caller rewrites the referrers in the same transaction. A cascade rewrites records the caller did not name, which is a policy a store should not pick by default ([behaviors/references.md § Principles](behaviors/references.md#principles)). Speculative.

### References across repositories

- **What:** A reference whose target sheet lives in another repository or a data submodule.
- **Why deferred:** The check needs the target's tree at the referrer's commit, which means pinning another repository's state into this one's commits. No consumer needs it yet; within one repository the check is a tree diff. Speculative. A reference into another *branch* of the same repository is built, as a [named source](behaviors/sources.md) moved by reconcile commits, which keep the source's objects reachable from the working branch; what stays deferred is a target whose objects this repository does not hold.

### Reference checks on sync

- **What:** Running the reference pass on the tree `repo.sync` produces, refusing (or reporting) a replay that leaves a reference dangling. `repo.merge` runs it ([behaviors/references.md § On merge](behaviors/references.md#on-merge)).
- **Why deferred:** Each replayed commit was checked at its own commit; only the replay over the other side's commits can dangle. A refused sync has to leave the local branch somewhere a person can act on (sync's conflict branch already does this for tree conflicts), and `checkRecords` already reports the result. Speculative until a consumer hits it.

### Prefix-scoped references

- **What:** References resolved within one `prefix` (one tenant's slice of the target), instead of the target's whole root.
- **Why deferred:** The pass works from committed configs, which carry no prefix; a per-tenant rule needs the referrer's prefix to be recoverable from its path. Speculative.

### GeoJSON import — [#398](https://github.com/JarvusInnovations/gitsheets/issues/398)

- **What:** Read an RFC 7946 `FeatureCollection` as records, the reverse of the [GeoJSON encoder](behaviors/geometry.md#geojson): each feature's `properties` become the record, its `geometry` written back to the declared fields.
- **Why deferred:** The encoder came first because a map reads; nothing writes GeoJSON into a sheet yet. Import needs its own answers (what `id` means on the way in, a point that is not a `Point`, features with no geometry) and the [field form](behaviors/geometry.md#field-form) makes a lossless round trip possible when it is wanted.

### Reading by area: bounding-box filters and spatial indexes — [#398](https://github.com/JarvusInnovations/gitsheets/issues/398)

- **What:** A query filter that keeps records whose geometry falls in a bounding box, and later a spatial index beside the existing indexes, so a map does not read a whole sheet to draw one neighborhood.
- **Why deferred:** The first consumer reads about a thousand places whole in well under a second. A box filter is cheap host-side once wanted; an index is the [persisted indexes](#persisted-indexes) question again.

### Geometry collections and other geometry forms

- **What:** A point from nested fields (`location.lat`); an altitude role in the pair form; secondary geometries (OGC's `secondary-geometry` role); checking a stored geometry against the property's OGC `format`.
- **Why deferred:** No consumer has them. Roles below the top level, other OGC roles and `format` are plain annotations today, so each can be given a meaning later without changing what today's marks mean.

### GeoJSON in the Python binding

- **What:** The GeoJSON encoder in the Python binding ([api/python-binding.md](api/python-binding.md)).
- **Why deferred:** Reading the marks and the effective-geometry accessor (`sheet_geometry`) are in the core, so Python already reads geometry; the encoder is an output format, written in the Node package next to the CLI formats. Moving it into the core (so both bindings share it) is the natural step when a Python consumer asks.

### Stripping attachment metadata without a policy

- **What:** A way to strip an attachment's metadata ([behaviors/attachments.md § Metadata stripping](behaviors/attachments.md#metadata-stripping)) on a sheet that declares no `[gitsheet.attachments]` table: a per-call option on `setAttachment(s)`, or an exported `stripAttachmentMetadata(bytes, type)` primitive in both bindings.
- **Why deferred:** The strip is a property of the sheet's data (every writer must agree on it), so it is a key of the policy table, and a sheet that wants it declares a policy. A per-call option would let two writers to one sheet disagree. An exported primitive is cheap (the core function exists) and arrives when a consumer needs to strip bytes it does not store through a sheet.

### Stripping metadata from non-image attachments

- **What:** Metadata rules for types beyond JPEG, PNG and WebP (PDF document info and XMP, office documents, HEIC/AVIF, video).
- **Why deferred:** The attachment type table holds only these three images; a type joins it with its extensions, signature and strip rule together ([behaviors/attachments.md § Attachment types](behaviors/attachments.md#attachment-types)). Container formats like PDF carry metadata inside compressed object streams, which a byte-level walk cannot reach without a parser well beyond this one.

### Persisted indexes

- **What:** Allow secondary indices (currently in-memory only) to materialize to disk under a `.gitsheets/.indexes/` tree, so consumers don't pay rebuild cost across restarts.
- **Why deferred:** At v1.0 corpus sizes, lazy rebuild is fast enough. If a consumer's corpus grows past the threshold where rebuild matters, this becomes a real concern.

### Richer query operators

- **What:** `$in`, `$or`, and other set / boolean operators on `Sheet.query`. (The ordered-comparison operators `$gt` / `$gte` / `$lt` / `$lte` are **in scope** — they shipped with range-pruned traversal of date-bucket path keys; see [api/sheet.md](api/sheet.md#sheetqueryfilter-opts) and [behaviors/path-templates.md](behaviors/path-templates.md#range-pruned-traversal).)
- **Why deferred:** Consumers can iterate `queryAll(...)` and `.filter(...)` in their own code. The whole-repo-fits-in-memory premise makes the operator richness less load-bearing. Ranges earned their place because the path template can *invert* them into a bounded tree walk; `$in` / `$or` have no comparable pruning payoff.

### Persisted in-memory cache layer

- **What:** A library-managed cache around parsed records, surviving across requests in a long-running consumer.
- **Why deferred:** Once #138 (blob-hash record cache fix) lands, the existing per-sheet-instance cache covers most needs. A richer multi-instance cache can come if a consumer shows it's needed.

### CLI `--working` global flag — [#165](https://github.com/JarvusInnovations/gitsheets/issues/165)

- **What:** Read/write the working tree's state rather than HEAD.
- **Why deferred:** Substantive library work — `Repository` needs a parallel read/write path against on-disk files (no commit). Split out of #148 during v1.1; `--prefix` shipped, `--working` tracked separately. Projects that hit the ref/working-tree split for *live* records should use a never-checked-out data branch instead ([behaviors/default-branch.md](behaviors/default-branch.md)); `--working` remains for humans editing files before committing them.

### gitsheets-api: review UI

- **What:** A screen for moderators that lists open submissions and accepts or rejects them, served by or alongside `gitsheets-api` ([api/http.md](api/http.md)).
- **Why deferred:** The submission detail route already carries each record before and after and the accept check's result, so any application can render review. A built-in UI is a product of its own; [#356](https://github.com/JarvusInnovations/gitsheets/issues/356) is where a public one would live.

### gitsheets-api: GitHub backend and hosted service — [#356](https://github.com/JarvusInnovations/gitsheets/issues/356)

- **What:** A second implementation of the API's backend interface over GitHub, where a submission is a pull request, and a hosted service that registers the same plugin as a proxy and cache over GitHub-hosted repositories ([api/http.md § Hosted mapping](api/http.md#hosted-mapping-informative)).
- **Why deferred:** The local backend proves the routes and the interface first; the hosted mapping is recorded so the interface stays shaped for it. The local backend's GitHub mirror ([api/http.md § Mirroring submissions to GitHub pull requests](api/http.md#mirroring-submissions-to-github-pull-requests)) is not this: it keeps the local repository as the source of truth and opens a pull request per submission.

### gitsheets-api: webhooks

- **What:** Events on submit, accept, and reject, delivered to a configured URL.
- **Why deferred:** No consumer needs push notification yet; the submissions list and the git refs already show the state. Speculative.

### gitsheets-api: forms generator

- **What:** Input forms generated from a sheet's schema, contracts, and write policy.
- **Why deferred:** The sheets route already returns each sheet's schema, contracts, and policy, which is what a generator would read. Speculative.

### gitsheets-api: Parquet output

- **What:** `format=parquet` on the records route.
- **Why deferred:** One more format value, with a binary encoder as its dependency; JSON, NDJSON, CSV, and GeoJSON cover the first consumers. Speculative.

### gitsheets-api: record index keyed by commit

- **What:** A read index for large sheets, built per commit, so filtered, sorted, and paged reads do not walk every record on every request.
- **Why deferred:** Reads walk the sheet, which suits the first consumers. A sheet of tens of thousands of records needs the index, and its shape (persisted or in memory, search included or not) is open. Related to [Persisted indexes](#persisted-indexes).

### gitsheets-api: inline spam filters

- **What:** Synchronous checks on a submission's content inside the API, refusing spam before a branch exists.
- **Why deferred:** Screening runs on submissions after they exist (hosted: a check on the pull request). Inline filters may come later, limited to checks that are synchronous. Speculative. The application's own checks already have a seam, `beforeWrite` ([api/http.md § beforeWrite](api/http.md#beforewrite)); what is deferred is filters the API ships.

## Dropped (no plan)

### `backend/server.js` HTTP server

- **What:** The pre-v1.0 Koa server that exposed gitsheets over HTTP.
- **Why dropped:** The old server and its routes are not coming back, and the `gitsheets` library package still ships no HTTP layer. An HTTP API does exist now, designed fresh as a separate package, `gitsheets-api` ([api/http.md](api/http.md)), released in lockstep with the library ([architecture.md](architecture.md#packaging)). This reverses the earlier "build your own HTTP layer" stance at the author's direction; a consumer may still build its own.

### gitsheets-api: runtimes without Node HTTP objects

- **What:** Running `gitsheets-api` where there is no Node `IncomingMessage` / `ServerResponse`, such as edge workers.
- **Why dropped:** The API is a Fastify plugin ([api/http.md](api/http.md)), and every adapter hands Node's request objects to Fastify. The author ruled edge runtimes out, and the planned hosted service runs on a Kubernetes cluster.

### Vue frontend

- **What:** The pre-v1.0 single-page app at `src/` that demonstrated upload/diff/commit workflows.
- **Why dropped:** Demo-grade UI tied to the dropped HTTP server. If a UI is wanted, it's a separate project on top of the library.

### Legacy `GitSheets` class

- **What:** `backend/lib/GitSheets.js` — the pre-v1.0 single-class API with ref-oriented mutation and stream-based CSV import/export.
- **Why dropped:** Early-prototype API with no current users. The modern `Sheet` / `Repository` / `Transaction` model supersedes it.

### JSON:API surface

- **What:** A built-in JSON:API-compliant HTTP layer.
- **Why dropped:** JSON:API didn't take over, the library doesn't ship an HTTP layer anyway, and consumer-side framing is more flexible. `gitsheets-api` ([api/http.md](api/http.md)) serves plain JSON resources and problem details, not JSON:API.

### Multi-package monorepo (`@gitsheets/core` + `@gitsheets/cli`)

- **What:** Split the npm package into separately-versioned core + CLI packages.
- **Why dropped:** Single-package shipping is simpler. Splitting is reversible later if a consumer wants the core without the CLI dependency surface.

## Out of scope (different responsibility)

These belong to consumers, not to gitsheets:

- **Authentication / authorization** — handled in consumer code or upstream (`gitsheets-api` takes it as an `authorize` hook — [api/http.md](api/http.md))
- **HTTP layer / request handling** for the library — Fastify, Koa, Express, Hono, etc. — consumer's choice. The `gitsheets-api` package ([api/http.md](api/http.md)) is one such layer: a Fastify plugin a consumer may register, or mount in another Node server through its adapter
- **Search index** — SQLite FTS, Meilisearch, etc. built on top
- **Migration framework** — schema migrations are one-shot scripts that commit to the data repo
- **Auth for the push daemon's git remote** — handled by the environment (SSH config, credential helper, GitHub App)
