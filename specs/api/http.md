# API: gitsheets-api (HTTP)

## Summary

`gitsheets-api` serves a gitsheets repository over HTTP. It is its own npm package (`packages/gitsheets-api/`), published unscoped as `gitsheets-api` in lockstep with `gitsheets` on the `v*` track ([behaviors/distribution.md](../behaviors/distribution.md)), and a consumer of the `gitsheets` library like `gitsheets-axi` ([api/axi.md](axi.md)). The library package itself ships no HTTP layer.

The core of the package is a **Fastify plugin**, `gitsheetsApi`, that an application registers under a prefix of its choice. Not a framework-neutral `(Request) => Promise<Response>` handler, because Fastify validates and serializes from JSON Schema, generates the OpenAPI document and gives `authorize` a hook, and the only runtimes it rules out (edge workers) are out of scope. The package also ships adapters that mount it in a Node HTTP server, in Express or Connect, and in Vite's dev server, and a standalone server, `gitsheets-api serve`. Behind the plugin, one small **backend** interface reaches git. The package ships the **local** backend, which drives the library against a repository on disk.

What it serves:

- **Reads pinned to a commit.** Sheets, records (as JSON, NDJSON, CSV or GeoJSON) and attachment bytes, at any ref; every response names the commit it was read from, and a read by full commit id is cacheable forever.
- **Direct writes.** One request, one commit on the bound branch, for signed-in actors and sheets whose policy says `direct`.
- **Submissions.** A write that proposes instead of commits: one commit on a new branch, listed for review, then accepted (a record-level merge into the bound branch) or rejected (the branch is deleted).
- **Attachments through writes.** Files travel in the same request as the record they belong to, are checked against the sheet's policy before any git write, and land beside the record in the same commit.

Policy lives in the repository, per sheet, in the sheet's own config ([Sheet policy config](#sheet-policy-config)). Who the caller is lives outside it: an `authorize` hook the consumer supplies resolves every request to an actor or refuses it.

**Stability.** Every route starts with `/v0`, and the package is labelled **experimental** until a second backend shares the plugin; the first stable surface will be `/v1`. Until the release that first serves `/v1`, everything this spec specifies is exempt from the rule that a breaking change needs a major: such a change comes in a minor release with an "Upgrading" note in the package README instead ([api/conventions.md § Versioning](conventions.md#versioning) states the exemption and its signals exactly).

### Not in scope

- A review UI, the GitHub backend and the hosted service (the local backend's [GitHub mirror](#mirroring-submissions-to-github-pull-requests) is in scope: it is not that backend), webhooks (inbound or outbound), a forms generator, Parquet output, a persisted record index, inline spam filters: each is in [deferred.md](../deferred.md).
- Runtimes without Node's HTTP request and response objects, such as edge workers ([deferred.md](../deferred.md#gitsheets-api-runtimes-without-node-http-objects)).
- Client types generated per sheet from its schema or contract. The client is generic over the record type: `records`, `recordsNdjson`, `recordsGeojson`, `record` and `submission` take it as a type parameter (`SubmissionDetail<R>` types each change's `before` and `after` as `R | null`).
- CORS. The plugin registers no CORS handling; an application that serves the API to another origin adds it in its own scope.
- Renaming a record, removing an attachment, and writing sheet configs. The API writes records and attachments only, never anything under `.gitsheets/`.
- Reconciling a [source](../behaviors/sources.md), and reading a source's records. A reconcile writes a source file under `.gitsheets/` and is a sync tool's operation, not a record write; a source's records belong to no sheet listed at `GET /v0/sheets`, so serving them would need read policy the API does not have. What the API does do: every write and accept runs the core's reference pass, which resolves source-qualified references through each source's nearest reconcile exactly as the library does, and a reference issue into a source carries `targetSource` ([Validation issues](#validation-issues)).
- Per-record read rules. `authorize` can refuse a sheet, a record or an attachment by what the URL names ([Authorize and Actor](#authorize-and-actor)), but it cannot hide some records of a list: a records route returns every record that matches its query, and nothing masks fields in a response. A sheet some readers must not see is refused whole.
- Personal data. The API never writes an IP address, a user agent, or a request body into a commit ([Commit metadata](#commit-metadata)), and there is no per-field "public" flag: data that must not be public does not belong in the repository.

## Signature

### Exports

| Import | Exports |
| --- | --- |
| `gitsheets-api` | `gitsheetsApi` (the Fastify plugin), `localBackend(opts?)`, `githubAppToken(opts)` ([Mirroring submissions to GitHub pull requests](#mirroring-submissions-to-github-pull-requests)), `localAuthorize` and its checks (`isLocalRequest`, `isLoopbackAddress`, `isLoopbackHost`, `isSameOrigin`, `parseHost`; [The local authorize](#the-local-authorize)), and the types `GitsheetsApiOptions`, `Backend`, `Actor`, `Action`, `Authorize`, `AuthorizeTarget`, `BeforeWrite`, `WriteDraft`, `ChangeTarget`, `RequestFacts`, `LocalBackendOptions`, `LocalBackend`, `GithubMirrorOptions`, `GithubAppTokenOptions`, `GithubSyncReport`, `PullRequestLink`, `MirrorState`, `MirrorStatus`, `SheetInfo`, `SheetError`, `SheetListing`, `SheetPolicy`, `SheetGeometry`, `RecordEntry`, `AttachmentInfo`, `Attachment`, `WriteInput`, `CommitMeta`, `Change`, `ChangeFacts`, `ChangeSummary`, `Submission`, `SubmissionWithChanges`, `SubmissionDetail`, `ValidationIssue`, `MergeConflict`, `ProblemDocument` (and `Problem`, its earlier name) |
| `gitsheets-api/node` | `createNodeHandler(opts)`: builds a Fastify instance with the plugin registered at `opts.prefix`, awaits `ready()`, and resolves to a Node `(req, res, next?) => void` handler that passes a request under the prefix to `fastify.routing(req, res)` and any other request to `next()` (or answers `404` when there is no `next`). The handler also carries `fastify` (the instance) and `close()`. `opts.authorize` is required, as for the plugin: a missing one rejects. For `node:http`, Express and Connect |
| `gitsheets-api/vite` | `gitsheetsApiVite(opts?)`: a Vite plugin that mounts `createNodeHandler`'s handler under the prefix in the dev server (`configureServer`) and the preview server (`configurePreviewServer`), over a `localBackend` built from its options ([Where the repository comes from](#where-the-repository-comes-from)). Options: `prefix` (default `/api/gitsheets`), `authorize` (default `localAuthorize`, and then the server's log says so when it starts: [The local authorize](#the-local-authorize)), `beforeWrite`, `exposeErrors` (default on in the dev server, off in the preview server), and the `localBackend` options |
| `gitsheets-api/client` | `createClient({ baseUrl, fetch?, headers? })`: one method per route, returning parsed bodies; a problem response throws `GitsheetsApiError` carrying `status`, `code` and the problem document (`problem`, a `ProblemDocument` whose `issues` are `ValidationIssue`s). The client exports the same types as the main entry, without importing Fastify or the library. The read methods are `health`, `openapi`, `ref`, `sheets`, `records` (the JSON envelope), `recordsNdjson`, `recordsCsv` and `recordsGeojson` (each with the `Gitsheets-Commit` and `Gitsheets-Total-Count` values as `commit` and `total`), `record`, and `attachment` (the bytes with `commit`, `hash` and `mimeType`). The write methods are `write` (`POST /v0/records`), `submit` (`POST /v0/submissions`, with an optional `idempotencyKey`), `submissions` (with an optional `include`, an array of the names [`GET /v0/submissions`](#get-v0submissionspageperpageinclude) knows: its return type carries `changes` (`ChangeSummary[] | null`) and an optional`changesError`(`ProblemDocument`) on each submission, as`SubmissionWithChanges`, only when`include` names `changes`),`submission`,`accept` and `reject`;`write` and `submit` take the request body and an optional map of file part name to `Blob` (or bytes with a `type`), and send`multipart/form-data` with `changes` first when there are files, JSON otherwise. Every method takes an optional last argument that carries `signal` (an `AbortSignal`) and`headers`, sent with that call only, over the client's own`headers` (a per-request credential, or a check header such as a form's fill time for the host's `authorize`). Browser-safe:`fetch` only, no Node imports. It may be generated from the [OpenAPI document](#get-v0openapijson) |

ESM-only, like the library ([architecture.md](../architecture.md#stack)). No deep imports.

**Dependencies.** `fastify` is a **peer dependency**, `^5`: the host application's Fastify instance registers the plugin, so there must be exactly one Fastify in the host's tree. `vite` is an **optional peer dependency**, `>=6`, for `gitsheets-api/vite` alone, which imports only Vite's types; nothing else in the package needs it installed. `gitsheets` is a dependency, `*` in the workspace; at publish the release workflow sets it, as it does for `gitsheets-axi`, to `^<version>` for a release (that `gitsheets` release or any later one of the same major) and to exactly `<version>` for a pre-release, since no caret range admits a pre-release of another version ([behaviors/distribution.md § Pre-releases pin exactly](../behaviors/distribution.md#pre-releases-pin-exactly)). The plugin's own Fastify plugins (multipart parsing, the OpenAPI generator) are dependencies of the package, registered inside its scope.

**Runtimes.** The library's: Node.js ≥ 22 and Bun ≥ 1, as [architecture.md § Stack](../architecture.md#stack) states for the whole project; the package's `engines.node` is `>=22`. Every adapter needs Node's `IncomingMessage` / `ServerResponse`. Bun supplies them through its `node:http` compatibility; no spec or CI job yet shows the native addon running under Bun ([`gitsheets-api-read`](../../plans/gitsheets-api-read.md) checks it).

### The plugin: `gitsheetsApi`

```typescript
import Fastify from 'fastify';
import { gitsheetsApi, localBackend } from 'gitsheets-api';

const app = Fastify();
await app.register(gitsheetsApi, {
  prefix: '/api/gitsheets',      // Fastify's own register option; omitted: routes at /v0/...
  backend: localBackend(),       // required
  authorize: Authorize,          // required: who the caller is, per request (below)
  beforeWrite?: BeforeWrite,     // the host's checks on what a write, submit, accept or reject touches; default: none
  identity?: {
    noreplyHost?: string,        // host of pseudonymous author addresses; default 'noreply.invalid'
    committer?: { name: string, email: string }, // default: gitsheets-api <gitsheets-api@<noreplyHost>>
  },
  maxBodyBytes?: number,         // largest write body accepted; default 33_554_432 (32 MiB)
  exposeErrors?: boolean,        // a 5xx problem's detail carries the error's message; default false (Errors)
});
```

**Encapsulated, not wrapped with `fastify-plugin`.** The plugin is an ordinary async plugin. Fastify gives it its own scope, and everything it adds stays inside that scope: the `authorize` hook, the `beforeWrite` hook, the multipart content-type parser, the error handler, the not-found handler and the OpenAPI generator. None of them leaks into the host application, and the host's routes are unaffected by them. This is also what makes the prefix the mount: an application can register the plugin twice, at two prefixes, over two backends. The plugin inherits what the host set on its parent scope, as every Fastify child does. In particular, a host-level hook that reads or replaces the request body runs first, so it must leave requests under the prefix alone.

**Prefix.** `prefix` is the option Fastify's `register` consumes. Every route below is relative to it. A request under the prefix that matches no route is `404` `route_not_found`, from the plugin's not-found handler. A request outside the prefix is the host's.

**Schemas: what Fastify validates and what gitsheets validates.** Each route declares a static JSON Schema for what is the same on every request:

- path parameters;
- the query string (`ref`, `format` as an enum, `filter` and `include` as arrays of strings, `sort`, `page` and `perPage` as bounded integers);
- the headers the route reads (`Idempotency-Key`);
- the write body's envelope: `message`, and `changes` as an array of objects with `op` as an enum and the fields each `op` requires.

Fastify validates the first three before the handler runs. A failure is `400` `request_invalid` ([Errors](#errors)). The envelope is the route's body schema in the [OpenAPI document](#get-v0openapijson), but the plugin checks it itself, for a JSON body and a multipart `changes` part alike ([The request](#the-request)): Fastify does not validate multipart parts, and its default validator would coerce and strip a JSON body instead of refusing it.

**Records are not in any route schema.** A record's shape is the sheet's JSON Schema plus its contracts, as committed at the commit being read or written. It differs per sheet and per commit, so no schema compiled when the route is registered can express it. gitsheets itself validates records on every write ([Validation before any git write](#validation-before-any-git-write)), and checks sheet names, policy and filter fields per request.

**Response serialization.** Response schemas describe record-bearing bodies with records as open objects, and the plugin does not use schema-driven serialization for records, so no field is dropped on the way out. The [OpenAPI document](#get-v0openapijson) is generated from the route schemas and so has the same limit: records appear in it as open objects.

**Errors.** The plugin sets its own error handler in its scope. It turns every failure into a problem document ([Errors](#errors)): gitsheets errors, its own refusals, and Fastify's own errors (schema validation, a malformed or oversized body, an unsupported media type).

### `Authorize` and `Actor`

```typescript
import type { FastifyRequest } from 'fastify';

type Actor = {
  kind: 'person' | 'agent' | 'anonymous';
  slug?: string;      // required for person and agent; absent for anonymous
  grantId?: string;   // agent only: the grant the agent acts under
};

type Action = 'read' | 'write' | 'submit' | 'accept' | 'reject';

// What the matched route names, parsed by the plugin; a member the route does not name is absent.
type AuthorizeTarget = {
  sheet?: string;       // the records routes
  path?: string;        // one record, or the record an attachment belongs to
  attachment?: string;  // one attachment
  submission?: string;  // a submission's detail, accept and reject: its id
  ref?: string;         // a read's ?ref=, or the ref GET /v0/refs/{ref} resolves
};

type Authorize = (request: FastifyRequest, action: Action, target: AuthorizeTarget) => Promise<Actor>;
```

**Required, with no default.** The plugin and `createNodeHandler` have no `authorize` of their own: registering either without one, or with something that is not a function, throws (`TypeError`) with a message naming the two usual choices, `localAuthorize` for local development and the host's own function otherwise. So no route is ever served under a rule the host did not choose. `localAuthorize` ([below](#the-local-authorize)) is the ready-made choice for one trusted person at the machine; passing it is the opt-in. Only the two local development tools, `serve` and the Vite plugin, pass it themselves when given none, and say so when they start.

**How it runs.** Every route declares its action and how to read its target in its route `config` ([Routes](#routes)); a route that declares an action but no target fails at registration. One `onRequest` hook in the plugin's scope calls `authorize(request, action, target)` and attaches the actor to the request. It runs once per request, before the body is read and before any backend call, so a refused upload is never parsed.

- **Deny by default.** A route that declares no action is refused (`403`), never treated as open.
- **The target** is what the matched route names, read from the route's own parameters by the same code its handler uses, so `authorize` and the handler never disagree about which sheet or record a request is for, and the host parses neither URLs nor bodies. Per route ([Routes](#routes)): the records list, `sheet`; one record, `sheet` and `path`; one attachment, `sheet`, `path` and `attachment`; a submission's detail, accept and reject, `submission`; each read's `?ref=` as `ref`, and `GET /v0/refs/{ref}`'s ref; nothing (`{}`) for health, the OpenAPI document, the sheet list without a ref, the submissions list, and `POST /v0/records` and `POST /v0/submissions`, whose sheets and records are in the body (`beforeWrite` sees those, [below](#beforewrite)). A URL whose target does not parse is `400` without calling `authorize`: Fastify refuses a malformed percent-encoding itself, before routing, and the plugin refuses anything else its target reader cannot read (`request_invalid`). The target is a fresh frozen object per request. An `authorize` written for two arguments works unchanged.
- **A read's `ref` can name a submission's branch** (`gitsheets/submissions/<target>/<id>`), so the records it proposes are readable by ref as well as through the submission routes: a host that keeps open submissions from readers refuses both.
- **Unmatched requests.** A request under the prefix that matches no route is authorized as a `read`, with the target `{}`, before the not-found handler answers it (`404`, or `405`), so the local authorize's checks come first there too.
- **Callback-style.** The hook takes `(request, reply, done)` and calls `done()` only when the request is allowed. A refusal sends the problem and does not call `done()`, so the handler cannot run after it.

`authorize` returns the actor or throws to refuse. A throw is `not_authorized`: status `401` when the thrown value carries `status: 401` (no credentials), `403` otherwise. The actor feeds the commit author and trailers ([Commit metadata](#commit-metadata)) and the policy check ([Write semantics](#write-semantics)).

**An explicit actor, or a refusal.** What `authorize` resolves to must be a well-formed actor: an object whose `kind` is `person` (with a `slug`, without a `grantId`), `agent` (with a `slug`, and a `grantId` or none) or `anonymous` (with neither). `slug` and `grantId` are non-empty single-line strings of letters, digits, `.`, `_` and `-`. Members other than these three are ignored. Anything else is never read as anonymous, nor as allowed: `undefined`, `null`, `true`, a string, `{}`, a `kind` other than the three, a person or agent without a valid `slug`, a person with a `grantId`, an anonymous actor with a `slug` or a `grantId`. Such a request is `500` `internal_error`, for every action, before its body is read and before any backend call, and the server log names the cause (`authorize returned an invalid actor: <cause>`, never the value itself). It is a `500` and not a `403` because it is the host's bug, not a decision the host made: both refuse, but a `403` would pass for a deliberate refusal and hide a broken hook, where a `500` reaches the host's error log and monitoring.

**An anonymous actor never moderates.** `accept` and `reject` by an actor of kind `anonymous` are `403` `not_authorized`, whichever `authorize` returned it, the host's own included: an accept is recorded in history under the accepting actor's name ([Commit metadata](#commit-metadata)), and a reject destroys a submission, so both need someone to answer for them. The hook checks this right after it checks the actor, before the body is read and before any backend call. (A direct write by an anonymous actor is refused too, as a policy check: [Policy](#policy), rule 3.)

**What `authorize` sees.** The Fastify request, before its body is read: the method, URL and headers, and the connection's peer; and the action and target. `request.socket.remoteAddress` is the peer's address in every adapter (the plugin in a host's Fastify, `createNodeHandler` under `node:http`, Express or Connect, the Vite plugin in the dev and preview servers, and `serve`), because each hands Fastify the host's own Node request; `request.ip` is the same address unless the Fastify instance sets `trustProxy`, when it is the client a proxy forwarded. The plugin's host sets `trustProxy` on its own instance; `createNodeHandler` takes it in its `fastify` option; the Vite plugin and `serve` never set it.

#### The local authorize

**The local authorize** (`localAuthorize`) treats the developer as one trusted person, `{ kind: 'person', slug: 'local' }`, so everything works with no accounts. Because it trusts everyone who can reach it, it answers only a request from the machine it runs on, by three checks together, and refuses (`403`) any other:

1. The peer address (`request.socket.remoteAddress`, never a forwarded header) is a loopback address: `127.0.0.0/8`, `::1`, or `127.0.0.0/8` mapped into IPv6 (`::ffff:127.0.0.1`). This refuses another machine on the network that sends a loopback `Host` itself.
2. The `Host` header is a loopback name: `localhost`, `127.0.0.1` or `[::1]`, with any port. This refuses a web page that reaches the server through DNS rebinding.
3. A non-`read` request that carries an `Origin` header names the same host and port as `Host` (a missing port is the scheme's default; `Host`'s is `80`). This refuses cross-site form posts from a page the developer has open.

It is what `serve` and the Vite plugin use when given no `authorize`, and each says so when it starts, on one line: `gitsheets-api: authorize: localAuthorize: every request from this machine acts as the person "local", for every action; requests from anywhere else are refused`. The plugin and `createNodeHandler` use it only when the host passes it.

It substitutes the actor, never the enforcement: the same hook, policy and checks run as with any other `authorize`. Behind a proxy on the same machine every peer is loopback, so check 1 passes for everyone the proxy admits: such a deployment needs its own `authorize`. An application that serves anyone else supplies its own.

`localAuthorize`'s `target` is optional, so an `authorize` can call it as `localAuthorize(request, action)`. The checks are exported, so an `authorize` can reuse them instead of copying them: `isLocalRequest(facts, action)` is the three checks over plain request facts (`RequestFacts`: `{ remoteAddress?, host?, origin? }`), `isLoopbackAddress(address)` check 1, `isLoopbackHost(host)` check 2, `isSameOrigin(origin, host)` check 3, and `parseHost(host)` splits a `Host` value into `{ name, port }` (name lowercased; `null` when it does not parse). For example, a host that admits anyone to read and submit and only the person at the machine to review:

```typescript
import { isLocalRequest, localAuthorize, type Authorize } from 'gitsheets-api';

const authorize: Authorize = async (request, action) => {
  if (action === 'read' || action === 'submit') return { kind: 'anonymous' };
  return localAuthorize(request, action); // refuses with 403 unless the request is local
};
```

**Trying an app from another device during development** (a phone on the same network) therefore needs an explicit `authorize`; the local authorize is not loosened for it. The dev server listens on the network (Vite's `server.host: true`, or `vite --host`), and the plugin is given an `authorize` that admits what the developer means to allow from there, for example reads only:

```typescript
gitsheetsApiVite({
  gitDir: '.data/app-data.git',
  authorize: async (_request, action) => {
    if (action !== 'read') throw new Error('read-only over the LAN');
    return { kind: 'anonymous' };
  },
});
```

Such an `authorize` drops the local authorize's checks, so anyone on the network, and a web page the developer visits by DNS rebinding, can read through it while the dev server runs; it belongs in development configuration only. `serve` cannot do this: it always uses the local authorize, so `--allow-remote` lets it listen on the network but it still refuses every request from another machine.

### `beforeWrite`

```typescript
type BeforeWrite = (request: FastifyRequest, draft: WriteDraft) => void | Promise<void>;

interface WriteDraft {
  action: 'write' | 'submit' | 'accept' | 'reject';
  actor: Actor;                    // what authorize returned
  changes: ChangeTarget[];         // every record the request would change, resolved
  body?: WriteBody;                // write, submit: a copy of the checked envelope, records included
  files?: Array<{ part: string; contentType: string; size: number }>;  // write, submit: as sent; never the bytes
  idempotencyKey?: string | null;  // submit
  submission?: Submission;         // accept, reject: the submission object (Submissions)
}

interface ChangeTarget {
  op: 'upsert' | 'patch' | 'delete';
  sheet: string;
  path: string;     // the record's path: as given (patch, delete) or rendered from the record (upsert)
  exists: boolean;  // a record is at that path: at the target's tip (write, submit), at the submission's base (accept, reject)
}
```

`authorize` runs before the body is read, so it knows what the URL names and no more. Which sheets and records a write touches, and what it writes, are in its body; which ones an accept or a reject touches are in the submission. `beforeWrite` is the one seam for both kinds of rule: by sheet or record (who may write which sheet, who may accept a submission to the sheets they steward) and by content (a blocklist over the text, a rule across fields, a limit per actor and sheet). Signals that are not record data (a honeypot field, the time a form was open) travel in headers, which both hooks see. It is optional; without it nothing more is checked.

**When it runs.** Once per `POST /v0/records`, `POST /v0/submissions`, accept and reject, **inside** the request's slot of the [write queue](#concurrency), after every check the plugin makes without the host and before anything is written ([the order](#validation-before-any-git-write)):

- **Write and submit:** after the envelope, the sheet policy and the record facts at the target's tip, so `changes` are the paths the write will write, in request order, on the tip it will write on; before the attachment checks, validation and the commit. A submission retried with its `Idempotency-Key` returns the existing submission before the hook runs: it writes nothing.
- **Accept and reject:** after the submission is found open, and before the merge (accept's conflict and record checks included) or the branch's deletion. `changes` are the records the submission changes, as its detail lists them ([`GET /v0/submissions/{id}`](#get-v0submissionsid)), from the tree difference between its base and its head, so a commit added to the branch by other means is in them: `added` as an `upsert` that does not exist, `modified` as an `upsert` that exists, `deleted` as a `delete`, and `renamed` (only from a writer outside the API) as an `upsert` at its new path that does not exist.

Inside the slot, the facts it sees are the ones the write acts on: no other write through the API can move the target between the hook and the commit. The price is that the hook holds the queue while it runs, so a check that calls a slow service delays every other write behind it. After a `parent_moved` ([Concurrency](#concurrency)) the write's one retry runs it again, with the new facts.

**To refuse, it throws.** The request is then `403` `not_authorized` (or the thrown value's `status`, when that is an integer from 400 to 499, such as `429` for a rate limit), with the thrown `Error`'s message as `detail`, and nothing is written: no commit, no branch, no object. Any throw is a refusal, a bug in the hook included. Returning lets the request continue. The hook gets copies: a change it makes to `body`, `changes` or `submission` changes nothing that is written. Files are described, never passed: their bytes are held only to the policy's limits, and the library strips their metadata later, when it writes them ([behaviors/attachments.md § Metadata stripping](../behaviors/attachments.md#metadata-stripping)).

The API ships no filter of its own ([deferred.md](../deferred.md#gitsheets-api-inline-spam-filters)): what to refuse is the application's.

### Mounting outside Fastify

`createNodeHandler` and the Vite plugin hand Node's raw `req` and `res` to Fastify, which reads the body itself. **The host must not consume a request's body before the adapter does.**

- In Express or Connect, mount the handler ahead of any body-parsing middleware (`express.json()`, `urlencoded`, `multer`), or keep that middleware off the prefix.
- In Vite, no other middleware on the prefix may read the body before it. Vite's own dev-server middleware does not parse bodies.

Fastify handed a body the host already drained waits for a stream that never ends: the request hangs. So the adapter checks first: a request under the prefix that declares a body (`Content-Length` other than `0`, or `Transfer-Encoding`) which something already read (the stream was read or ended, or a body parser marked it parsed) is answered by the adapter itself with `400` `request_invalid`, and never reaches Fastify. A host body parser that does not read a request (a JSON parser and a `multipart/form-data` write) leaves it intact.

A host that mounts the handler at a path (`app.use('/api/data', handler)`) strips that path from `req.url`; the adapter restores the full URL from `req.originalUrl`, which Express and Connect set, so the prefix still matches.

### The backend

The seam between HTTP and git. Every read takes a resolved commit, so reads are pinned by construction; the plugin resolves the ref once per request and passes the commit to every read in it.

```typescript
interface Backend {
  binding(): Promise<{ kind: string; branch: string | null; submodule: string | null }>;
  resolve(ref?: string): Promise<{ ref: string; commit: string | null }>;
  sheets(commit: string): Promise<SheetListing[]>;   // sorted by name
  records(commit: string, sheet: string, filter?: QueryFilter): AsyncIterable<RecordEntry>;
  record(commit: string, sheet: string, path: string): Promise<RecordEntry | null>;
  attachment(commit: string, sheet: string, path: string, name: string): Promise<Attachment | null>;
  inspect(commit: string, changes: Change[]): Promise<ChangeFacts[]>;
  write(input: WriteInput, actor: Actor): Promise<{ commit: string | null }>;
  submit(input: WriteInput, actor: Actor, id: string): Promise<{ submission: Submission | null; created: boolean }>; // null: a no-op
  submissions(opts?: { page?: number; perPage?: number; changes?: boolean }): Promise<{ total: number; submissions: Array<Submission & { changes?: ChangeSummary[] | null; changesError?: unknown }> }>;
  lookup(id: string): Promise<Submission | null>;
  submission(id: string): Promise<SubmissionDetail | null>;
  accept(id: string, actor: Actor, commit: CommitMeta): Promise<{ commit: string }>;
  reject(id: string, actor: Actor, reason?: string): Promise<void>;   // the local backend stores no reason
}

type SheetListing = SheetInfo | SheetError;

interface SheetInfo {
  name: string;
  root: string;                    // [gitsheet].root
  path: string;                    // the path template
  format: 'toml' | 'markdown' | 'mdx';
  schema: object | null;           // the effective schema, below; null with neither a schema nor a contract
  implements: string[];            // declared contract names (behaviors/contracts.md)
  geometry: SheetGeometry | null;  // the library's effective geometry (sheet.geometry()); null when nothing is marked
  policy: {
    submissions: { mode: 'submission' | 'direct'; allow: Array<'create' | 'update' | 'delete'> } | null;
    attachments: { maxSize: number; types: string[]; maxCount: number; metadata: 'strip' | 'keep' } | null;
  };
}

type SheetGeometry =               // behaviors/geometry.md § Effective geometry
  | { form: 'field'; field: string; format?: string }
  | { form: 'pair'; latitude: string; longitude: string };

interface SheetError {             // a sheet that fails to open, or whose policy does (GET /v0/sheets)
  name: string;
  root?: string; path?: string; format?: string; implements?: string[];  // as far as the raw config gives them
  schema?: object | null;          // present when only [gitsheet.submissions] failed
  geometry?: SheetGeometry | null; // likewise
  error: { code: string; message: string };
}

interface RecordEntry { sheet: string; path: string; record: Record<string, unknown>; attachments?: AttachmentInfo[] }
interface AttachmentInfo { name: string; mimeType: string; hash: string; size: number }
interface Attachment extends AttachmentInfo { stream(): ReadableStream<Uint8Array> }

interface ChangeFacts {             // one per change, in order, at the commit inspected
  sheet: string;
  path: string;                    // the record path: as given (patch, delete) or rendered (upsert)
  exists: boolean;                 // a record is at that path
  rollup: boolean;                 // the sheet is a rollup sheet
  generated?: Record<string, string>; // upsert: the generated ids this change was given, when any
}

interface ChangeSummary {           // one record a submission changes (GET /v0/submissions?include=changes)
  sheet: string;
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
}

interface WriteInput {
  target: string;                  // the bound branch, qualified (refs/heads/<name>)
  parent: string;                  // the target's tip the plugin's checks ran against
  changes: Change[];
  files: Map<string, Uint8Array>;  // multipart part name → bytes as sent, after the API's attachment checks
  commit: CommitMeta;              // composed by the plugin; every backend writes exactly this
}
interface CommitMeta {
  message: string;
  author: { name: string; email: string };
  committer: { name: string; email: string };
  trailers: Array<{ key: string; value: string }>;   // in order; a key may repeat
}
```

**The effective schema.** `SheetInfo.schema` is the schema a write is checked against: the sheet's `[gitsheet.schema]` composed with its declared contracts as [behaviors/contracts.md § Composition and enforcement](../behaviors/contracts.md#composition-and-enforcement) states (`allOf`, every contract and then the sheet's own schema), as one self-contained JSON Schema document. Schema files the sheet's schema references ([behaviors/validation.md § Schema files](../behaviors/validation.md#schema-files-ref-to-a-json-file)) and the vendored contract documents are bundled under its `definitions`, each contract with its `$id`, its `$schema` and its [`checks`](../behaviors/contracts.md#checks) dropped and its local `$ref`s rewritten to its place in the bundle. A sheet with contracts and no schema of its own reports the composed contracts; a sheet with neither reports `null`.

**Geometry.** `SheetInfo.geometry` is the sheet's effective geometry as the library reports it (`sheet.geometry()`, [behaviors/geometry.md § Effective geometry](../behaviors/geometry.md#effective-geometry)): where its schema and contracts mark a record's geometry, with `x-ogc-role = 'primary-geometry'` on one field or `x-gitsheets-role = 'latitude'` / `'longitude'` on two. The API reads no geometry setting of its own.

`Change`, `Submission` and `SubmissionDetail` are the JSON shapes of [Write semantics](#write-semantics) and [Submissions](#submissions). The plugin owns HTTP, authorization, policy, the attachment checks and the commit metadata; the backend owns git. A backend never chooses an author, a trailer or a message.

The write methods, as the plugin uses them:

- **`inspect`** gives the plugin the facts its policy needs, read at `commit` (the target's tip) and writing nothing: for each change, its record path and whether a record is there, and whether its sheet is a rollup sheet. An upsert's path is the one its record renders to; when it creates a record on a sheet with [generated ids](../behaviors/generated-ids.md) and lacks them, `inspect` draws them (`sheet.generateFields`, over all of the write's records of that sheet together, so no two clash) and returns them as `generated`, and the plugin puts them in the record of the change it then writes; a patch's is the path given, after the backend has checked that a record is there (`404` `record_not_found`) and that the patched record renders to the same path (`400` `request_invalid`); a delete's is the path given, with a record there. An unknown sheet is `sheet_not_found`, and the library's own errors (a record whose path cannot be rendered) keep their codes.
- **`write`** makes one commit on `input.target` from `input.parent`, and **`submit`** one commit on the new branch of submission `id` from `input.parent`. Each writes exactly `input.changes`, `input.files` and `input.commit`. When the target is not at `input.parent` as the write opens or as it commits, `write` refuses with the library's `parent_moved` and writes nothing, so the facts and checks the plugin ran still describe the commit that lands. `submit` with an `id` whose branch already exists returns that submission with `created: false`, without writing. A no-op returns `commit: null` / `submission: null`. A `ValidationError` raised while one change is applied (its record's schema and contracts, its attachments) carries that change's index as `change` on each of its issues; the plugin adds `sheet` and `record` ([Validation issues](#validation-issues)). The plugin derives `id` ([`POST /v0/submissions`](#post-v0submissions)); the backend only names the branch with it.
- **`submissions`** lists the open submissions, paged. With `changes: true` it adds `changes` (`ChangeSummary[]`) to each submission of the page it returns, and to no other, as [`GET /v0/submissions`](#get-v0submissionspageperpageinclude) defines them; without it no submission carries `changes`. It never runs the accept check. A submission whose changes it cannot read carries `changes: null` and `changesError`, the value `submission(id)` would throw for the same reason; the plugin turns that into a problem document, and the rest of the page stands. A submission returned without a `changes` member when `changes: true` was asked (a backend that ignores the option) is the backend's bug, and the plugin never answers it with a silent `200`: it gives that submission `changes: null` and `changesError` `500` `internal_error`, and logs it.
- **`lookup`** finds a submission by id, open or accepted, without the review detail; **`submission`** adds it. `accept` and `reject` refuse an unknown id (`submission_not_found`) and an accepted submission (`submission_not_open`) themselves too, since the plugin's lookup and the backend's write are separate calls.

**`localBackend(opts?)`** opens a repository with `openRepo` and implements every method with the library. Its options are `openRepo`'s binding options, with the same resolution: `gitDir`, `branch`, `submodule`, `stagePointer` ([api/repository.md § Construction](repository.md#construction), [behaviors/default-branch.md § Resolution](../behaviors/default-branch.md#resolution)). The bound default branch is the **target**: the only branch the API writes and the one submissions are made against. It is never stored in the repository ([Sheet policy config](#sheet-policy-config)). Its `github` option mirrors submissions to pull requests on GitHub ([Mirroring submissions to GitHub pull requests](#mirroring-submissions-to-github-pull-requests)); it returns a `LocalBackend`, a `Backend` with `sync()` and `close()`. A `github` backend, the same interface over GitHub's API with no local repository, is future work ([Hosted mapping](#hosted-mapping-informative)).

#### Where the repository comes from

The local backend binds to a git dir by the existing repository-binding rules and by nothing else: an explicit option, then `GIT_DIR` / `GITSHEETS_BRANCH` / `GITSHEETS_SUBMODULE`, then `gitsheets.*` git config, then discovery from the working directory ([behaviors/default-branch.md § Resolution](../behaviors/default-branch.md#resolution), [api/cli.md § Global flags](cli.md#global-flags)). Every layout [behaviors/default-branch.md § Bootstrapping](../behaviors/default-branch.md#bootstrapping) lists works. That includes the separate data repository held as a **bare clone**, bound with `gitDir`, plus `branch` when the records are not on the clone's `HEAD` branch.

An application may therefore keep its data repository as a bare clone it initialized itself from an upstream URL and a ref named in its own environment, under a gitignored directory of each checkout, and point the backend at it (`localBackend({ gitDir, branch })`, or `serve --git-dir … --branch …`). Each checkout then has its own data repository, with its own submissions.

Without the [`github` option](#mirroring-submissions-to-github-pull-requests) the API does not fetch, sync or push. Bringing the clone up to date with its upstream is `repo.fetch` / `repo.sync`, and publishing local commits is `repo.push` or the push daemon. Both use explicit refspecs and work in a bare clone with no configured fetch refspec ([api/repository.md § sync](repository.md#reposyncopts), [behaviors/push-sync.md](../behaviors/push-sync.md)). They are the application's to call.

That the Vite plugin and `serve` will perform that bootstrap themselves (read an upstream and a ref from the environment and initialize the bare clone under a gitignored directory on first start) is decided, and planned but not built ([`gitsheets-api-data-bootstrap`](../../plans/gitsheets-api-data-bootstrap.md)). Until it lands, the binding rules above are the whole of how the backend finds its repository.

#### Mirroring submissions to GitHub pull requests

`localBackend({ …, github })` keeps the local repository the source of truth and **mirrors** what the API does to it onto a repository on GitHub: each submission branch is pushed and gets a pull request, an accept pushes the target, a reject closes the pull request, and a sync brings back what people did on GitHub. Without `github` the backend never touches the network, as before.

This is not the [GitHub backend](#hosted-mapping-informative). That backend would have no local repository: GitHub's would be the only copy, and every read and write would go through GitHub's API. The mirror is the local backend plus a second copy kept in step: reads never leave the machine, every write lands locally first and is mirrored after, and the repository on disk can always answer even when GitHub cannot. It is the smaller step that lets a team review suggestions on GitHub as pull requests while the application keeps serving from git.

```typescript
interface LocalBackendOptions {
  /* …the binding options… */
  github?: GithubMirrorOptions;
}

interface GithubMirrorOptions {
  repo: string;                       // 'owner/name'
  token: string | (() => string | Promise<string>);
  apiUrl?: string;                    // default 'https://api.github.com'
  remote?: string;                    // git URL; default 'https://github.com/<repo>.git'
  base?: string;                      // the branch pull requests target; default the bound branch
  acceptVia?: 'push' | 'api';         // default 'push'
  deleteMergedBranches?: boolean;     // default true
  maxOpenPullRequests?: number;       // default none
  syncIntervalMs?: number;            // default 60_000; 0 turns the timer off
  timeoutMs?: number;                 // each network operation; default 20_000
}

function githubAppToken(opts: { appId: string; privateKey: string | KeyObject; installationId: number | string; apiUrl?: string }): () => Promise<string>;

interface LocalBackend extends Backend {
  sync(): Promise<GithubSyncReport | null>;   // null without `github`
  close(): void;                              // stops the sync timer
}
```

**Options.** `repo` is `owner/name` (each part `[A-Za-z0-9_.-]+`). `token` is a string, or a function called each time a token is needed, so an application can hand out short-lived tokens; `githubAppToken` is that function for a GitHub App installation. `apiUrl` and `remote` are host configuration (a GitHub Enterprise server, or tests); nothing in a request can name either. `remote` is an `https://` URL, an `http://` URL whose host is a loopback address (tests), or a local path; a URL with a user name or a password in it is refused when the backend is built, since that is a token stored where it can be logged. `base` names the branch on GitHub that the bound target mirrors (they are the same branch under two names when they differ). `github` with submodule mode is refused (`config_invalid`): the mirror moves the target ref, and a submodule's pointer would not follow.

**What the token needs.** On the one repository, and nothing else: **Contents: read and write** (push the submission branches and the target, delete merged or rejected submission branches, fetch) and **Pull requests: read and write** (open, read, close and comment on pull requests, and merge through the API with `acceptVia: 'api'`). A fine-grained personal access token or a GitHub App installation limited to that repository gives exactly that; a classic token's `repo` scope gives much more and is not recommended. The token belongs in the server's environment or secret store: never in the repository, a commit, the browser or a command line.

**`githubAppToken`.** Signs a JSON Web Token for the app with `node:crypto` (`RS256`; `iat` 60 s in the past, `exp` 9 minutes ahead, `iss` the app's id or client id, as [Generating a JSON Web Token for a GitHub App](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app) requires), exchanges it at `POST /app/installations/{installation_id}/access_tokens` ([REST: apps](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app)) for an installation token, which expires after an hour, and caches it until 5 minutes before its `expires_at`. Concurrent calls share one exchange. A failed exchange rejects; the mirror treats that as any other network failure.

##### Where each thing lives

- **The submission** is its branch, as without the mirror. On GitHub it is the branch of the same name, `gitsheets/submissions/<target>/<id>`, and a pull request from it into `base`.
- **The pull request's number and URL** are kept in the local repository, in a ref per submission: `refs/gitsheets/github/<target>/<id>` names a blob holding `{ "number", "url", "state" }` as JSON (plus, while a reject is still to be mirrored, `close: { reason, commented }`). A ref survives a restart and is git's own, so the [only-store principle](#principles) holds; it is not a branch, so it never lists as a submission and is never pushed. It is a record of GitHub's answer, not an authority: a fresh clone has none, and the next sync rebuilds each one by asking GitHub for the open pull request whose head is the submission's branch, exactly as a retry does. A trailer cannot hold it (the commit exists before the pull request does), and a git note hangs on a commit, which a push to the branch replaces.
- **What GitHub has** is fetched into `refs/gitsheets/github-remote/<target>/base` and `…/submissions/<id>` (fetch with explicit refspecs and `--prune`, set again after each push), so "what is not mirrored yet" is a comparison of refs and survives a restart too.
- **The last error** of each submission, and whether the cap is reached, are kept in memory only: after a restart a submission still to be mirrored shows `pending` with `error: null` until the next attempt.

##### The submission object, mirrored

With `github`, the [submission object](#the-submission-object) (in the list, with or without `include=changes`, the detail, a submit's response and a lookup) carries two more members; without it, neither is present.

```json
{ "…": "the submission object",
  "pullRequest": { "number": 42, "url": "https://github.com/owner/data/pull/42", "state": "open" },
  "mirror": { "state": "ok", "error": null } }
```

- `pullRequest` is `null` until a pull request is known; `state` is `open`, `closed` or `merged`, as last seen.
- `mirror.state`: `ok` when GitHub has everything this submission has locally; `pending` when something is still to be mirrored (the branch push, the pull request, the push of an accept's merge), with the last attempt's `error` (redacted, [Credentials](#credentials-never-leave-the-process)) or `null`; `deferred` when the cap kept its pull request from being opened ([Abuse](#what-the-public-can-cause)); `diverged` when its branch, or the target, has commits on both sides that neither contains, which the mirror never resolves by itself.

##### What each operation does

Every network step runs **inside the operation's own slot of the write queue** ([Concurrency](#concurrency)), after the local write succeeded, each step bounded by `timeoutMs`. The queue keeps the order simple to reason about (a push of the target can never race the next accept, a retry never races the write it retries, a sync never races a write) at the cost of holding the slot for the round trips, which is the right trade for human-scale write volumes; the timeout keeps a hung network from holding it long. A mirror failure **never fails the request**: the local write stands, the response is the one it would be without the mirror, and the submission shows `mirror.state: 'pending'` with the error. There is no strict mode: failing a submit after its branch exists would need a rollback across two systems that can itself fail half-way (the remote branch pushed, its deletion refused), trading a visible pending state for a hidden inconsistent one. A host that must not take suggestions while GitHub is down checks `mirror` in the response and says so to the person.

- **Submit.** After the submission commit: push the branch to `remote` (never forced), then find the **open** pull request whose head is that branch (`GET /repos/{repo}/pulls?head=<owner>:<branch>&state=open`) and use it, or open one (`POST /repos/{repo}/pulls` with `head`, `base`, and the [title and body below](#pull-request-title-and-body)). Then record its number and URL in the ref. The lookup first is what makes a retry idempotent: a push of the same branch is a no-op, and an existing pull request is found instead of a second one opened; a `422` from the create (GitHub's answer for an existing pull request) is followed by the lookup again. A closed pull request for the same branch (a rejected submission's id used again by its `Idempotency-Key`) is not reused.
- **Direct write.** After the commit, push the target to `base`. The local target moves only through the API's own writes and through a sync, so a push that is not a fast-forward means GitHub's `base` moved meanwhile: see Sync.
- **Accept, `acceptVia: 'push'` (the default).** The local accept exactly as without the mirror (check, merge commit), then push the target to `base`. GitHub marks the pull request merged by itself: "A pull request can be marked as merged if its head branch commits become reachable from the base branch outside that pull request. This can happen when the same commits are merged through another pull request or pushed directly to the default branch" ([About pull request merges § Indirect merges](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/about-pull-request-merges)); no merge call is made. The mirror then reads the pull request once: when GitHub reports it `merged`, the ref says so and the remote branch is deleted (`deleteMergedBranches`); when it does not yet (GitHub processes pushes asynchronously), both are left to the next sync, because deleting the head of a pull request GitHub still considers open would close it unmerged. A failed push leaves the accept done locally and the push pending; it is retried as it is, never by merging again.
- **Accept, `acceptVia: 'api'`.** For a `base` the token cannot push to: branch protection that requires a pull request, approvals or checks, and does not let the app or token bypass it ("collaborators can only push changes to a protected branch via a pull request that is approved by the required number of reviewers", [About protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches); the same page notes that "manually creating the merge commit for a pull request and pushing it directly to a protected branch will fail" under some of its rules). The local check runs (steps 0 to 2 of the [accept](#post-v0submissionsidaccept)); then, instead of the local merge, `PUT /repos/{repo}/pulls/{number}/merge` with `merge_method: 'merge'`, `sha` the submission's head (GitHub refuses if the branch moved), and the accept's message as `commit_title` (its first line) and `commit_message` (the rest, then the accept's trailers); then fetch `base` and fast-forward the target to GitHub's merge commit, which is the accept's `commit`. The submission must be mirrored first (its pull request known, its branch and the target in step with GitHub), else the accept is `409` `mirror_pending`; a refusal or a failure from GitHub is `502` `mirror_failed` and nothing moved; as for every `5xx`, `detail` is generic and GitHub's reason, redacted, is in the server's log ([Errors](#errors)). Here the mirror is strict because the merge happens on GitHub: there is nothing local to keep. GitHub's merge is a git merge, not the library's record-level merge, so a change both sides made to one record file is GitHub's conflict (`405`), and its merge commit is authored by the token's account or app; the accepting actor is in the `Actor-Slug` trailer. Use `push` wherever the token may push to `base`.
- **Reject.** The local reject as before (the branch deleted by compare-and-swap), then on GitHub: comment the reason on the pull request when one was given (`POST /repos/{repo}/issues/{number}/comments`), close it (`PATCH /repos/{repo}/pulls/{number}` with `state: 'closed'`), and delete the remote branch. **This gives the reject reason a home**: on the pull request, publicly, as a comment by the token's account, `Rejected in the application: <reason>`, with the reason given the title's replacements ([below](#pull-request-title-and-body)) and cut to 4000 characters. Until the remote side is done, the submission's ref keeps `close` with the reason, so a retry finishes it (the comment at most once) and a sync does not bring the branch back.

##### Sync

`backend.sync()` runs in its own queue slot:

1. **Fetch** `base` and every submission branch of the target from `remote` into the remote-tracking refs above. A failed fetch ends the sync with the error; nothing else runs.
2. **The target.** Equal to GitHub's `base`: nothing. Behind it (a pull request merged on GitHub, a commit pushed there): fast-forward the target, by compare-and-swap under the library's write lock ([behaviors/transactions.md § Single-writer model](../behaviors/transactions.md#single-writer-model)); it is never reset or forced. Ahead of it (an accept or a direct write not pushed yet): push. **Diverged** (each has commits the other lacks): report `target: 'diverged'`, push nothing to `base` and fast-forward nothing until a person resolves it (by merging one into the other with git, so that one side contains the other); every accepted submission whose merge is not on GitHub shows `mirror.state: 'diverged'`. Writes keep landing locally meanwhile.
3. **Pull requests.** List the open pull requests into `base` (`GET /repos/{repo}/pulls?state=open&base=<base>`, every page). For each submission ref whose pull request was open and is no longer listed, read it: **merged** on GitHub, the ref says so, the target already fast-forwarded in step 2 so the submission reads as accepted, and the remote branch is deleted if `deleteMergedBranches` and GitHub has not (a pull request squashed or rebased on GitHub leaves a head the target does not contain: once the target is in step with GitHub's `base`, its local branch is deleted, since GitHub's `base` now holds its changes); **closed** unmerged, the local branch is deleted (compare-and-swap on its head, as a reject does) and the ref kept as `closed` while the remote branch exists, so the branch is not brought back; it is dropped once the remote branch is gone. A pull request reopened on GitHub is listed again and its branch comes back.
4. **Submission branches.** For each branch GitHub has: none locally and no `closed` ref, create it (a fresh clone, or a branch made on GitHub under the prefix); behind GitHub (commits pushed to the pull request), fast-forward it; ahead (a push still to do), push it; diverged, leave both and show `diverged`.
5. **Pending work.** Finish every reject still to mirror, then mirror every open submission without an open pull request, as submit does, under the cap.

The result is a report: `{ ok, target: 'up-to-date' | 'fast-forwarded' | 'pushed' | 'diverged' | 'unknown', opened, merged, closed, imported, updated, pending: string[] (submission ids), error: string | null, retryAt: string | null }`.

**Who calls it.** A timer, every `syncIntervalMs` (default a minute; the timer does not keep the process alive, and `close()` stops it); the host, whenever it likes, for instance from a webhook route it adds itself; and, without the fetch, every write: after a submit, direct write, accept or reject, its slot also retries what is pending (step 2's push, and step 5) for every other submission, so a failure is retried at the next write as well as at the next sync, and never twice in one request. Reads never sync and never wait for GitHub: the list and the detail answer from git with what the last sync saw.

**Webhooks.** The API ships no webhook endpoint. A host that wants GitHub's pull request events to trigger a sync at once adds a route that verifies `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with the webhook secret, compared in constant time), ignores a delivery id it has seen (replay), and calls `backend.sync()`. The sync reads GitHub's state itself, so the event's content is never trusted: the worst a forged event can do is cause a sync.

##### Pull request title and body

The title and body are public, on GitHub, and a suggestion's message is anyone's input. They are built only from the submission as git holds it:

- **Title**: the submission's `subject`, with every control character and line break turned into a space, runs of spaces made one, `@` replaced by `＠` (U+FF20, so no one is mentioned), `#` by `＃` (U+FF03, so no issue or pull request reference forms, and so no closing keyword such as `fixes #12` acts), `<` and `>` by `‹` and `›`, the `//` after a `:` by `∕∕` (U+2215, so no link forms and no cross-reference to another repository's issue is made), and `GH-` before a digit spelled with a non-breaking hyphen (U+2011); then cut to 100 characters, ending in `…` when cut. Empty after all that: `Submission <id>`.
- **Body**, generated: a line naming the submission id; one line per record changed (sheet, record path, `added` / `modified` / `deleted` / `renamed`, and how many attachments changed), at most 50, then `…and <n> more`; and a closing line that the application opened it on behalf of a suggestion and that it can be reviewed in the application or here. Sheet names and record paths are inside code spans, after the same replacements and with any backtick replaced by `ˋ` (U+02CB). The submission's message beyond its subject, the records' contents, the actor, and anything about the request (address, user agent, headers) are never in it.

##### Credentials never leave the process

- The token reaches git **only through the environment of the git process it is meant for**: `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` set `http.<remote origin>/.extraHeader` to `Authorization: Basic <base64 of x-access-token:<token>>` (the form [GitHub documents for installation tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation), which a personal access token accepts too). It is never in a command line (`ps`), never in a URL, never in the repository's config, and never in a commit or any object. The same environment empties `credential.helper`, sets `http.followRedirects=false`, `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1` and `GIT_CONFIG_GLOBAL=/dev/null`, so neither the host's own git credentials nor its config are used, and git never follows a redirect with the header. The library's `repo.push` is not used for this: it takes credentials from the host's git configuration ([behaviors/push-sync.md § Authentication](../behaviors/push-sync.md#authentication)).
- The token is sent **only to `apiUrl`'s origin and `remote`'s origin**. API requests use `fetch` with `redirect: 'manual'`: a redirect is a failure, never followed with the `Authorization` header.
- Every error text that wraps git or `fetch` output has the token, its Basic form and any JWT replaced by `[redacted]` before it is stored, logged or returned; `mirror.error` and the sync report carry only redacted text. The backend logs nothing itself.
- Only two kinds of ref are ever pushed to or deleted on `remote`: `refs/heads/<base>`, and `refs/heads/gitsheets/submissions/<target>/<id>` where `<id>` is 20 lowercase hex digits (checked again where each refspec is built). Nothing a request carries becomes a ref name.

##### What the public can cause

With the mirror, **every accepted submit opens a pull request on the GitHub repository**. Where anonymous visitors may submit, the public can open pull requests there through the form, each one public with its title, and each one a notification to the repository's watchers. The host's levers:

- `beforeWrite` and `authorize`: refuse before anything is written (a rate limit per actor or address, a honeypot, a sign-in).
- `maxOpenPullRequests`: when GitHub already has that many open pull requests from submission branches into `base`, a new submission stays local, valid and reviewable in the application, with `mirror.state: 'deferred'`, and is mirrored by a later sync once the count is below the cap.
- GitHub's own limits: a `403` or `429` with `x-ratelimit-remaining: 0`, or with `retry-after`, is a **rate limit**, never a failed write: the mirror stops calling GitHub until the time GitHub gives (`retry-after` seconds, else `x-ratelimit-reset`, else one minute, doubling while it repeats, at most an hour, as [Rate limits for the REST API](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) asks), the work stays pending, and the sync report gives `retryAt`. GitHub also caps content creation (80 requests a minute, 500 an hour), which a flood of suggestions can reach.

### `gitsheets-api serve`

```text
gitsheets-api serve [--port <n>] [--host <addr>] [--prefix <path>] [--allow-remote]
                    [--git-dir <path>] [--branch <name> | --no-branch]
                    [--submodule <path> | --no-submodule] [--stage-pointer | --no-stage-pointer]
```

A standalone Fastify server for local development: `Fastify()`, `register(gitsheetsApi, { prefix, backend: localBackend(...), authorize: localAuthorize })`, then `listen`. It opens the repository before listening, and prints the URL it listens on, prefix included, and the target, then the [local authorize's line](#the-local-authorize), which says who is trusted and from where. It takes no other `authorize`. Its log, on stderr, is Fastify's at level `error`: each 5xx's full error ([Errors](#errors)).

| Flag | Default | Meaning |
| --- | --- | --- |
| `--port <n>` | `8484` | TCP port; `0` picks a free one |
| `--host <addr>` | `127.0.0.1` | Listen address |
| `--prefix <path>` | none | The plugin's `prefix` |
| `--allow-remote` | off | Required to listen on a non-loopback address. Without it `serve` refuses to start there (exit 2), because the local authorize trusts every caller; with it, the local authorize still refuses every request that is not from this machine (a non-loopback peer or `Host`), so remote use needs a mounting application with its own `authorize` |
| `--git-dir`, `--branch`, `--no-branch`, `--submodule`, `--no-submodule`, `--stage-pointer`, `--no-stage-pointer` | as the CLI | The repository binding, exactly as [api/cli.md § Global flags](cli.md#global-flags) defines them, with the same environment and git config tiers ([principles.md](../principles.md#behave-like-a-first-party-git-extension)) |

`--at` and `--ref` are not accepted: the API serves live refs and takes the ref per request. `serve` has no GitHub mirror: it is for local development, and reading `GITHUB_TOKEN` from the environment, where many developers' shells already hold a personal token, would open real pull requests from a dev server by accident. The mirror is the plugin's, configured in code. Exit `0` on `SIGINT` / `SIGTERM` after in-flight writes finish; `2` for a usage error; `1` when the repository cannot be opened or the port cannot be bound.

## Semantics

### Requests and responses

- JSON bodies are UTF-8 `application/json`. A write with files is `multipart/form-data` ([Write semantics](#write-semantics)).
- Every response that read or wrote a commit carries `Gitsheets-Commit: <full commit id>`, an error response included once its ref has resolved (a `404` `record_not_found` names the commit it looked in).
- Record values are JSON as the Node binding surfaces them: TOML datetimes are `Date`s ([api/conventions.md § I/O](conventions.md#io)) and serialize as ISO 8601 strings in UTC; integers and floats are JSON numbers.
- A write body larger than `maxBodyBytes` is `413` `request_too_large`, refused before it is parsed. It is the write routes' Fastify `bodyLimit` and the multipart parser's total limit.
- An unknown path under the prefix is `404` `route_not_found`; a known path with another method is `405` `method_not_allowed` with an `Allow` header. Fastify alone answers a wrong method with `404`, so the plugin's not-found handler checks the other methods first.

### Refs and caching

Every read route takes `?ref=`: a branch, tag or commit id, resolved once at the start of the request. Without it the read is at the target's tip. A ref is a name or an id, not a revision expression: a value git would read as one (`main~1`, `HEAD^`, `main@{1}`, `:/text`), or that `git check-ref-format` would refuse as a name, does not resolve.

| `ref` is | Response `Cache-Control` | Revalidation |
| --- | --- | --- |
| A **full commit id** (40 or 64 lowercase hex digits) that names a commit | `public, max-age=31536000, immutable` | never needed: the content cannot change |
| Anything else (a branch, a tag, a short id), or absent | `no-cache` | `ETag` / `If-None-Match`: a repeat costs one ref resolution, and answers `304` when the resolved commit and the request are unchanged |

The `ETag` of a read is a strong validator derived from the resolved commit and the request's normalized query parameters (format, filters in any order, sort, page), equal for equal inputs. An attachment's `ETag` is its blob hash ([Attachments](#attachments-through-the-api)). A `304` carries `ETag`, `Cache-Control` and `Gitsheets-Commit` and no body. Write, submission and error responses are `Cache-Control: no-store`.

The routes that take no `?ref=`: `GET /v0/refs/{ref}` follows the table with `{ref}` as the ref; `GET /v0/health` is `no-store`; `GET /v0/openapi.json` is `no-cache` with an `ETag` over the document.

A ref that does not resolve is `404` `ref_not_found`. A read at an unborn target is `404` `ref_not_found` too; `health` reports it as `commit: null`.

### Routes

`{path}` is a record's path under its sheet's root, without the extension, the string `sheet.get` takes ([api/sheet.md](sheet.md#sheetgetpath-opts)); its `/` separators stay literal in the URL and each segment is percent-encoded. `{ref}` may contain `/` the same way. In `.../records/{path}/attachments/{name}`, the last two segments are always read as the attachment form, so a record whose path has `attachments` as its next-to-last segment is reached through the list route.

| Method | Path | Action | Target | Success |
| --- | --- | --- | --- | --- |
| GET | `/v0/health` | `read` | `{}` | `200` |
| GET | `/v0/openapi.json` | `read` | `{}` | `200` |
| GET | `/v0/refs/{ref}` | `read` | `ref` | `200` |
| GET | `/v0/sheets?ref=` | `read` | `ref`? | `200` |
| GET | `/v0/sheets/{sheet}/records?ref=&format=&filter=&sort=&page=&perPage=` | `read` | `sheet`, `ref`? | `200` |
| GET | `/v0/sheets/{sheet}/records/{path}?ref=` | `read` | `sheet`, `path`, `ref`? | `200` |
| GET | `/v0/sheets/{sheet}/records/{path}/attachments/{name}?ref=` | `read` | `sheet`, `path`, `attachment`, `ref`? | `200` |
| POST | `/v0/records` | `write` | `{}` | `201`, or `200` for a no-op |
| POST | `/v0/submissions` | `submit` | `{}` | `201`, or `200` for a retry or a no-op |
| GET | `/v0/submissions?page=&perPage=&include=` | `read` | `{}` | `200` |
| GET | `/v0/submissions/{id}` | `read` | `submission` | `200` |
| POST | `/v0/submissions/{id}/accept` | `accept` | `submission` | `200` |
| POST | `/v0/submissions/{id}/reject` | `reject` | `submission` | `200` |

`ref`? is present when the request carries `?ref=`. A record path with no record segments (`…/records/`) names only `sheet`.

#### `GET /v0/health`

```json
{ "status": "ok", "api": "v0", "version": "2.18.0", "backend": "local",
  "branch": "main", "submodule": null, "commit": "9f3e…" }
```

`branch` is the target's short name (`null` on a detached `HEAD`), `submodule` the data submodule's path in submodule mode, `commit` the target's tip (`null` while unborn). `version` is the package version.

#### `GET /v0/openapi.json`

The OpenAPI 3 document for the routes under this prefix, generated from the route schemas (`@fastify/swagger`, registered in the plugin's scope). It is static per package version, except for its `servers` entry, which names the prefix. Records appear in it as open objects ([Schemas](#the-plugin-gitsheetsapi)). The plugin serves no documentation UI; a host that wants one serves it from this document.

#### `GET /v0/refs/{ref}`

`{ "ref": "<as given>", "commit": "<full commit id>" }`. Resolves any branch, tag or commit id, submission branches included.

#### `GET /v0/sheets?ref=`

`{ "commit": "…", "sheets": [SheetInfo, …] }`, sorted by name: every sheet configured under `.gitsheets/` at the commit, with its schema, declared contracts, [geometry](#the-backend) (`null` when nothing is marked) and [policy](#sheet-policy-config) (each policy table `null` when absent). A sheet whose config fails to open is listed with `"error": { "code", "message" }` in place of `schema`, `geometry` and `policy`, with whatever `root`, `path`, `format` and `implements` its raw config gives, so one broken config does not hide the rest. A sheet whose config opens but whose `[gitsheet.submissions]` is malformed is listed with its schema and geometry and with `error` in place of `policy`; a malformed `[gitsheet.attachments]` is a config that fails to open ([Sheet policy config](#sheet-policy-config)).

#### `GET /v0/sheets/{sheet}/records?…`

The records of `{sheet}` at the commit. An unknown sheet is `404` `sheet_not_found`.

**Filters.** `filter` is repeatable and ANDed; each value is one clause in the grammar of the CLI's `--filter` ([api/cli.md § query](cli.md#git-sheet-query-sheet)): `field=value` for equality, `field>=value`, `field<=value`, `field>value`, `field<value` for a range (operators matched longest-first). Where the sheet's schema gives the field a scalar `type`, the value is read as that type (`integer` / `number` as a JSON number, `boolean` as `true` / `false`); otherwise it is a string, and ranges follow the string-bound rules of [api/sheet.md § query](sheet.md#sheetqueryfilter-opts), including chronological comparison of ISO 8601 bounds and range-pruned traversal on date-bucket path fields. The field is the text before the clause's first `=`, `<` or `>`, so a value may itself hold those characters (`url=https://x.example/?a=b`). A field takes one equality, or at most one bound on each side (`rank>=2&rank<9`); a second equality, or an equality beside a range, on the same field contradicts itself. A clause that does not parse, a value that does not read as the schema's type, or a contradictory pair is `400` `request_invalid`.

**Known fields.** A filter or sort on a field the sheet does not have is refused with `400` `filter_unknown`, never ignored. A sheet's fields are the top-level `properties` of its [effective schema](#the-backend) (its own schema's and every declared contract's, through `allOf`) plus its path template's static fields. A field's type for filters is the scalar `type` the schema layers give it; layers that give it two different types leave it a string. A sheet with neither a schema nor a contract declares no fields, so every field is accepted there.

**Sort.** `sort=<field>` ascending, `sort=-<field>` descending; at most one. Records missing the field sort last either way. Values compare by kind in the order boolean (`false` before `true`), number (numerically), string (by Unicode code point), datetime (chronologically), then anything else (by its JSON text); ties break by record path. Without `sort`, records are in record-path order.

**Paging.** `page` (1-based, default `1`) and `perPage` (default `100`, at most `1000`). Out-of-range or non-integer values are `400` `request_invalid`. A page past the end is empty, not an error. Every format reports the total in `Gitsheets-Total-Count` and pages the same way, except that NDJSON, CSV and GeoJSON return every matching record when neither `page` nor `perPage` is given.

**Formats.** `format` selects the representation; default `json`.

| `format` | `Content-Type` | Body |
| --- | --- | --- |
| `json` | `application/json` | `{ "commit", "sheet", "page", "perPage", "total", "records": [{ "path", "record" }] }` |
| `ndjson` | `application/x-ndjson` | One verbatim record per line, no injected fields, so it round-trips into a write ([principles.md](../principles.md#records-carry-their-own-path): the record renders its own path) |
| `csv` | `text/csv; charset=utf-8; header=present` | A header row of the union of the records' top-level fields, sorted by code point, then one row per record; nested values JSON-encoded. Flat and lossy, as `gitsheets-axi query --csv-out` ([api/axi.md § query](axi.md#query)) |
| `geojson` | `application/geo+json` | An RFC 7946 `FeatureCollection` from the library's encoder ([behaviors/geometry.md § GeoJSON](../behaviors/geometry.md#geojson)): one `Feature` per record, one per line, with `id` the record path, `geometry` from the sheet's geometry marks (`null` when the record holds no usable geometry), and `properties` the record (less the field form's geometry field) |

The filters, `sort` and paging above select and order the records, and each is encoded with the library's `toGeoJSONFeature` under the sheet's effective geometry, framed as the library's encoder frames a collection. So the body is byte for byte what `git sheet query --format=geojson` writes for the same records in the same order, final newline included. Integers beyond 2^53 are written exactly, as in the other formats; the library's own encoder cannot write them today.

`geojson` on a sheet that marks no geometry is `400` `geometry_undeclared`, the library's error, before any record is read. `geojson` on a sheet whose config fails to open (a malformed `[gitsheet.attachments]` included) is `500` `config_invalid`. A malformed `[gitsheet.submissions]` does not affect it. An unknown `format` is `400` `request_invalid`.

#### `GET /v0/sheets/{sheet}/records/{path}?ref=`

`{ "commit", "sheet", "path", "record", "attachments": [AttachmentInfo, …] }`, through one `sheet.get(path)`. `attachments` lists the record's attachments sorted by name (empty when it has none), with `mimeType` inferred from the extension as the attachment iterator does ([behaviors/attachments.md § Iterator API](../behaviors/attachments.md#iterator-api)). No record at the path is `404` `record_not_found`, and so is a path with an empty, `.` or `..` segment, or a segment that decodes to something holding `/`: none names a record.

#### `GET /v0/sheets/{sheet}/records/{path}/attachments/{name}?ref=`

The attachment's bytes ([Attachments](#attachments-through-the-api)). Absent is `404` `record_not_found`, the code the library uses for a missing attachment ([behaviors/attachments.md § API](../behaviors/attachments.md#sheetdeleteattachmentrecord-name)); so is an attachment of a path that holds no record, since only a record's own directory holds its attachments.

#### Writes and submissions

`POST /v0/records`, `POST /v0/submissions`, and the submission routes are specified in [Write semantics](#write-semantics) and [Submissions](#submissions).

### Write semantics

#### The request

A write is one request. With files it is `multipart/form-data`: a first part named `changes` holding the JSON body below, then one part per file, each with a `Content-Type`. Without files it may be the JSON body alone, as `application/json`. Any other content type is `415` `media_type_unsupported`.

**Reading a multipart body.** The parts are streamed, and each limit is enforced as the body is read, so no file is held whole beyond its limit:

- `changes` must be the first part, and the only part that is not a file; a file part before it, a second non-file part, or more than 100 file parts is `400` `request_invalid`, refused as soon as that part arrives. With `changes` read first, the plugin knows, before it reads any file, which change and sheet each part belongs to.
- The whole body is at most `maxBodyBytes`, counted over every part as it streams; past it the request is `413` `request_too_large` at once.
- Each file part is kept only up to the `maxSize` of its sheet's [attachment policy](#gitsheetattachments) at the target's tip. Bytes past it, and every byte of a part whose sheet has no policy, no such sheet, or no change that references the part, are read and discarded (they still count toward `maxBodyBytes`). The part is then refused in its place among the checks below (`413` `attachment_too_large`, `415`, `404`, `400`), so the order of refusals is the same as for a body held whole.

```json
{
  "message": "Add Fairmount Park fountain",
  "changes": [
    { "op": "upsert", "sheet": "resources", "record": { "name": "…" },
      "attachments": { "photo-1.jpg": "file0" } },
    { "op": "patch", "sheet": "resources", "path": "water/abc123",
      "patch": { "hours": "9-5" } },
    { "op": "delete", "sheet": "events", "path": "2026/old-meetup" }
  ]
}
```

| Change | Fields | Effect |
| --- | --- | --- |
| `upsert` | `sheet`, `record`, optional `attachments` | `sheet.upsert(record)`: written at the path its template renders ([behaviors/path-templates.md](../behaviors/path-templates.md)). A field the sheet [generates](../behaviors/generated-ids.md) may be left out to create a record; the response gives its value |
| `patch` | `sheet`, `path`, `patch`, optional `attachments` | An RFC 7396 merge patch on the record at `path` ([behaviors/patch-semantics.md](../behaviors/patch-semantics.md)). No record there is `404` `record_not_found`. A patch whose result renders to a different path is `400` `request_invalid`: renames are not part of `/v0` |
| `delete` | `sheet`, `path` | `sheet.delete(path)`; its attachments go with it ([behaviors/attachments.md § Cascade](../behaviors/attachments.md#cascade-on-record-delete)). No record there is `404` `record_not_found` |

`attachments` maps an attachment name to the name of a file part. `message` is optional (at most 4096 bytes); its first line is the commit subject, and an empty or all-whitespace message counts as absent. Without it the subject is `<op> <sheet>/<path>` for one change, or `<n> changes to <sheets, comma-separated>`.

The request is refused with `400` `request_invalid`, before anything else, when: the body is not a JSON object with `changes` and an optional string `message`, and nothing else; `changes` is missing, empty, longer than 100, or not JSON; a change has an unknown `op`, a missing or extra field, or a field of the wrong JSON type (`sheet` and `path` non-empty strings, `record` and `patch` objects, `attachments` an object of strings); an attachment name is not a [simple filename](#attachments-through-the-api); a file part is referenced twice, or not at all; or a referenced part is missing. The plugin checks this envelope itself, for a JSON body and a multipart `changes` part alike, rather than through Fastify's validator: Fastify's default validator coerces types and drops unknown properties, which would accept, silently changed, a body this section refuses. The OpenAPI document still describes the envelope as the route's body.

A `path` (patch, delete) with an empty, `.` or `..` segment, or one that is not a string of `/`-separated segments, names no record: `404` `record_not_found`, as for a read. A record whose path renders to such a segment (an upsert whose path field holds `..`) is refused with the library's `422` `path_invalid_chars` before anything is written, so no record and no attachment directory is ever placed outside its sheet's root. Two changes that name the same record of the same sheet, by the path given or the path rendered, are `400` `request_invalid`.

A write may touch several sheets; it is always **one** commit.

#### Policy

For every change, against the sheet's config at the target's tip, with the record facts the backend's `inspect` reads there ([The backend](#the-backend)):

1. The sheet must exist (`404` `sheet_not_found`) and have a `[gitsheet.submissions]` table whose `mode` matches the route: `direct` for `POST /v0/records`, `submission` for `POST /v0/submissions`. Otherwise `403` `sheet_not_writable`. A rollup sheet ([behaviors/rollups.md](../behaviors/rollups.md)) is never writable through the API, whatever its config says.
2. The change's action must be in the table's `allow`: an `upsert` whose rendered path holds no record at the tip is `create`, any other `upsert` and every `patch` is `update`, a `delete` is `delete`. Otherwise `403` `sheet_not_writable`.
3. `POST /v0/records` also requires a signed-in actor: `kind` `person` or `agent`. An anonymous actor is `403` `not_authorized`.
4. Attachments pass the [attachment policy](#attachments-through-the-api).

#### Validation before any git write

A request that fails a check makes **no commit and no branch**, and writes no object. Every check runs before anything is written. In order, for `POST /v0/records` and `POST /v0/submissions`:

1. **`authorize`** (`onRequest`, before the body is read; [Authorize and Actor](#authorize-and-actor)): `401` / `403` `not_authorized`; an invalid actor `500`.
2. **The body, as it streams** ([The request](#the-request)): the content type (`415`), `maxBodyBytes` (`413`), the multipart part rules (`400`). A file part over its sheet's `maxSize` is cut there and refused at step 9, in its place.
3. **The envelope** and the file parts it references (`400` `request_invalid`).
4. The request takes its **slot in the write queue** ([Concurrency](#concurrency)); steps 5 to 10 run in it.
5. **The idempotent lookup** (`POST /v0/submissions` with an `Idempotency-Key`): an existing submission by that key is returned, `200`, and nothing below runs.
6. **Sheet policy** ([Policy](#policy), rule 1): the sheet exists (`404`), its config opens, and its mode takes this route (`403` `sheet_not_writable`).
7. **Resolve** each change at the target's tip (the backend's `inspect`): the path an upsert renders (`422` `path_invalid_chars`), the record a patch or delete names (`404` `record_not_found`; a patch that would move it, `400`), two changes on one record (`400`), a rollup sheet and the action against `allow` (`403` `sheet_not_writable`), then a direct write's signed-in actor (`403` `not_authorized`).
8. **[`beforeWrite`](#beforewrite)**, with the changes resolved at step 7: `403` `not_authorized`, or its 4xx.
9. **Attachments**: the API's own checks ([below](#attachments-through-the-api)): a policy table on the sheet, and each part's `Content-Type` against its name's extension (`415`). The library's checks of the files, and its metadata stripping, run at step 10.
10. **Validate and write** in one `repo.transact` whose parent is the target's tip that steps 6 to 9 ran against (a target that has moved since is `parent_moved`, [Concurrency](#concurrency)): change by change, each record against the sheet's effective JSON Schema and [checks](../behaviors/checks.md), contracts included ([behaviors/validation.md](../behaviors/validation.md), [behaviors/contracts.md](../behaviors/contracts.md)), then that change's files through `setAttachments` against the sheet's [attachment policy](../behaviors/attachments.md#what-is-checked) (type, size as sent, signature, structure, count: `415`, `413`, `422`), stripped of their metadata as they are stored ([Metadata](#attachments-through-the-api)), then, at commit, the reference pass ([behaviors/references.md § Integrity at commit](../behaviors/references.md#integrity-at-commit)). A failure is the library's error (`422` `validation_failed` or `reference_unresolved`, or an attachment code) with its `issues`, each naming its change and record ([Validation issues](#validation-issues)), and the transaction commits nothing ([behaviors/transactions.md § Commit-on-success-only](../behaviors/transactions.md#commit-on-success-only)). Blobs written while staging may stay in the object database, unreferenced, until git's garbage collection removes them.

An accept runs step 1, its optional body (`400`, `415`), then in its queue slot: the submission is found open (`404`, `409`), `beforeWrite`, the merge's dry run (`409` `merge_conflict`), the accept check (`422`) and the merge commit ([accept](#post-v0submissionsidaccept)). A reject runs the same up to `beforeWrite`, then deletes the branch.

No consumer validator runs: the API checks what the repository itself declares.

#### Direct writes: `POST /v0/records`

One commit on the target. `201` with:

```json
{ "commit": "…", "ref": "refs/heads/main",
  "changes": [{ "sheet": "resources", "path": "water/def456", "action": "create" }] }
```

A change that was given [generated ids](../behaviors/generated-ids.md) also carries `generated`, each field and its value: `{ "sheet": "notes", "path": "3q1rkm8f", "action": "create", "generated": { "id": "3q1rkm8f" } }`.

When nothing changed (every change was already true), there is no commit: `200` with `"commit": null` ([behaviors/transactions.md § Commit-on-success-only](../behaviors/transactions.md#commit-on-success-only)).

`Idempotency-Key` is ignored on this route. A retried upsert or patch is a no-op, except an upsert that leaves out a [generated id](../behaviors/generated-ids.md), which creates another record: a client that may retry sends its own id. A retried delete is `404` `record_not_found`.

#### Commit metadata

Every write is one commit, and the commit is the audit log ([concepts.md § Commits as audit log](../concepts.md#commits-as-audit-log)). The plugin composes it; the backend writes it unchanged.

- **Author.** A person or agent is `<slug> <<slug>@<noreplyHost>>`. Every anonymous writer shares one author, `Anonymous <anonymous@<noreplyHost>>`: an anonymous actor writes only submissions (and direct writes are refused to it, [Policy](#policy)). An accept's merge commit is always authored by a person or an agent, never `Anonymous`, because an anonymous actor cannot accept ([Authorize and Actor](#authorize-and-actor)).
- **Committer.** The service: `identity.committer`.
- **Message.** The subject and body above, then one blank line, then the trailers, so the API's trailers are always the message's last paragraph and text in a caller's message is never read back as a trailer ([behaviors/transactions.md § Reading a commit back](../behaviors/transactions.md#reading-a-commit-back)).
- **Trailers,** HTTP-header style ([behaviors/transactions.md § Trailer convention](../behaviors/transactions.md#trailer-convention)), in this order:

| Trailer | Value | On |
| --- | --- | --- |
| `Action` | `record.write` for a direct write, `submission.create` for a submission's commit, `submission.accept` for an accept's merge commit | every commit |
| `Actor-Slug` | The actor's slug | person and agent actors |
| `Actor-Kind` | `agent` | agent actors |
| `Grant-Id` | The actor's `grantId` | agent actors that have one |
| `Subject-Type` | The change's sheet name | each change, in request order, paired with the next |
| `Subject-Id` | The change's record path | each change, in request order |
| `Submission-Id` | The submission's id | a submission's commit, and its accept |

A write with several changes repeats `Subject-Type` / `Subject-Id` once per change. The trailers go to `repo.transact` and `repo.merge` in the ordered array form, which keeps repeated keys and their order through to `readCommit` ([behaviors/transactions.md § Repeated keys and order](../behaviors/transactions.md#repeated-keys-and-order)). The request-context trailers of [behaviors/transactions.md § Semantic vs. request trailers](../behaviors/transactions.md#semantic-vs-request-trailers) (`User-Agent`, `User-Ip`, `Host`, …) are **never** written, nor is any part of the request body beyond `message` and the records themselves.

#### Concurrency

The plugin keeps one FIFO **write queue** per backend. Direct writes, submission creates, accepts and rejects each run alone in one slot; reads never queue. The queue is the API's own, outside the library's write lock: `repo.merge` takes that lock itself and is `lock_held` inside `repo.withLock` or a transaction handler ([api/repository.md § merge](repository.md#repomergeopts)), so an accept cannot hold the lock across its check and its merge.

Within one process the queue makes the API the only writer of the target. A writer outside it (another process, a `git` command) that moves the target while a write is open surfaces as `parent_moved` from the library ([behaviors/transactions.md § Optimistic concurrency](../behaviors/transactions.md#optimistic-concurrency)). The API then re-runs the write once from the new tip, policy and validation included; a second `parent_moved` is `409` `parent_moved`. The library's single-writer model ([behaviors/transactions.md § Single-writer model](../behaviors/transactions.md#single-writer-model)) applies to the API as a whole: out-of-process writers are detected, not coordinated with.

### Submissions

A submission is a commit on its own branch, proposing a write to the target.

#### `POST /v0/submissions`

The body is the same as `POST /v0/records`, and it passes the same shape, policy and validation checks against the target's tip ([Write semantics](#write-semantics)), except that the sheets must be in `submission` mode and any actor the `authorize` hook admits may submit.

[Generated ids](../behaviors/generated-ids.md) are drawn when the submission is made, against the target's tip, and are part of its commit: accepting it keeps them. An id another record took on the target in the meantime is a merge conflict at accept (`409` `merge_conflict`).

On success the write lands as one commit on a new branch, **`gitsheets/submissions/<target>/<id>`**, where `<target>` is the target's short name, created by the commit (`repo.transact({ parent: <target tip>, branch })`, [api/repository.md § repo.transact](repository.md#repotransactopts-handler)). The target does not move. `201` with `{ "submission": <the submission object> }` ([below](#the-submission-object)).

- **The id** is 20 lowercase hex digits. With an `Idempotency-Key` header it is the first 20 hex digits of the SHA-256 of `<kind>\n<slug>\n<grantId>\n<key>` (absent parts empty), so the same actor sending the same key names the same branch. Without one it is random.
- **A retry** with the same key finds the branch and answers `200` with that submission, in the same shape, whatever the retried body holds: the key names the submission, not its content. The lookup runs first in the request's queue slot, before policy and validation; the body is still read within the limits above. Nothing is stored outside git. A key is 1 to 255 characters from `A-Z a-z 0-9 . _ : -`; anything else is `400` `request_invalid`. A rejected submission's branch is gone, so a later request with its key makes a new one.
- **A no-op** (the changes are already true at the tip) makes no branch: `200` with `"submission": null`.

#### The submission object

```json
{ "id": "3f9c0a1b2d4e5f607182", "ref": "refs/heads/gitsheets/submissions/main/3f9c0a1b2d4e5f607182",
  "target": "refs/heads/main", "status": "open", "commit": "…", "base": "…",
  "created": "2026-12-20T15:04:05Z", "subject": "Add Fairmount Park fountain",
  "actor": { "kind": "person", "slug": "jane" }, "sheets": ["resources"] }
```

`commit` is the branch's head and `created` the head's author date. The **submission commit** is the commit the API wrote: the oldest commit on the head's first-parent chain whose trailers carry `Action: submission.create` and the branch's own id as `Submission-Id` ([Commit metadata](#commit-metadata)). `subject` is its subject and `actor` is read back from its trailers. `base` is, for an open submission, the merge base of the target and the head; for an accepted one, the submission commit's first parent (the tip it was made from), since its head is now in the target. `sheets` are the sheets whose records or attachments the tree differs in from `base` to the head, sorted: what the branch changes, not what the submission commit's `Subject-Type` trailers say. `status` is `open` while the head is not reachable from the target, `accepted` once it is.

**A branch with more than the API's commit.** A submission branch is a branch: anyone with access to the repository can add commits to it (a fix pushed on top, a merge of the target into it to bring it up to date, as GitHub's "Update branch" does). Such a branch is still a submission, listed and acceptable, as long as its submission commit is found. Everything about it that matters for review comes from the tree, never from trailers: `sheets`, the detail's `changes` and `check`, the [accept check](#post-v0submissionsidaccept), and the `changes` `beforeWrite` sees for an accept or a reject. `subject` and `actor` still come from the submission commit, and the detail says how many commits the branch carries over `base` and who wrote them ([below](#get-v0submissionsid)). Only the API's own commit vouches for the actor; the detail's `authors` is what git says about the rest.

#### `GET /v0/submissions?page=&perPage=&include=`

`{ "target", "total", "submissions": [Submission, …] }`: every **open** submission against the target, newest `created` first, paged as the records route. `created` is to the second, so submissions made in the same second are ordered by `id`, ascending (by code point): the order is the same on every request, and a page boundary never splits or repeats one. A branch under the submissions branch prefix whose submission commit does not carry `Action: submission.create` and its own id as `Submission-Id`, or whose name after the prefix is not an id, is not a submission and is skipped (and its id, if any, is `404`).

**`include=changes`: which records each submission changes.** With it, each submission in the page also carries `changes`: every record the submission changes (or `null` when they cannot be read, below), each as `{ "sheet", "path", "status" }` with exactly the values its [detail](#get-v0submissionsid)'s `changes` gives for that record, in the same order, and nothing else: no `before`, `after` or `attachments`, and no `outside`, `commits`, `authors` or `check`. It is the detail's `changes` with each entry reduced to those three members. So a record whose only change is to its attachments is listed, with the status the detail gives it (`modified` when its file did not change), and commits added to the branch by other means count, as in the detail ([A branch with more than the API's commit](#the-submission-object)). An application that shows records and open submissions side by side (a map that marks every place with a pending suggestion) reads them in one request instead of one detail per submission.

```json
{ "target": "refs/heads/main", "total": 1,
  "submissions": [ { "…": "the submission object",
                     "changes": [{ "sheet": "resources", "path": "water/def456", "status": "added" }] } ] }
```

- **Grammar.** `include` is a set of names, comma-separated; `/v0` knows one, `changes`. It may repeat (`include=changes&include=changes`): the names of every occurrence are taken together as one set, and a name given twice is the same as once. A name it does not know, an empty name (`include=`, `include=changes,`) or a known name in another case (`Changes`) is `400` `request_invalid`; names are not trimmed, so whitespace around one makes it unknown (`include=changes, changes` is `400`). Each is refused as an unknown `format` is: never ignored, so a client that asks for a member the server does not give learns it at once instead of waiting for a member that never comes. `filter_unknown` stays for fields a sheet does not have.
- **Without `include`** the response is exactly what it is without the parameter: no submission carries `changes`.
- **A submission whose changes cannot be read** does not fail the page. When reading one submission's changes fails (a commit added to its branch outside the API holds a record file the library cannot parse, say), that submission carries `"changes": null` and `"changesError"`, the problem document (`type`, `title`, `status`, `code`, `detail`, as in [Errors](#errors)) that its own detail answers with for the same reason: [`GET /v0/submissions/{id}`](#get-v0submissionsid) is that error for it (here `500` `config_invalid`). A `5xx`'s `detail` is the generic sentence unless `exposeErrors`, and the full error is logged, as for any `5xx`. The response stays `200` and every other submission is unaffected. So `"changes": []` means the submission changes no record, and `"changes": null` that its changes could not be read; `changesError` is present only beside `null`.

  ```json
  { "…": "the submission object", "changes": null,
    "changesError": { "type": "urn:gitsheets:problem:config_invalid", "title": "Sheet config invalid", "status": 500,
                      "code": "config_invalid", "detail": "The server could not complete the request. Its log has the details." } }
  ```

- **Paging** is unchanged. `total` counts every open submission, and `changes` is computed only for the submissions of the page returned.
- **Cost.** A submission's changes depend only on its `base` and its head (`commit`), two commit ids, so an implementation may cache them keyed by that pair: a commit added to the branch, or a target that moves the merge base, makes a new key, never a stale answer. Such a cache is derived from git, and any clone computes the same, so it is not a store in the sense of [Principles](#principles). Only a success is cached. A failure is never cached, whatever its class: the core reports a failed object read (a repack in progress, no file descriptor left) with the same error classes as a verdict on the commits (`config_invalid`, `ref_not_found`, `commit_failed`), so a cached failure could pin a passing fault to the pair, and the submission would show `"changes": null` on every list while its detail worked. A failed computation is computed again on the next request, which costs at most `perPage` computations a request, and is logged only by the requests that computation answers, never again from a cache. Concurrent requests for the same pair share one computation in flight; a computation that fails is removed from the cache only while the entry is still that computation, never a newer one under the same key. The list never runs the [accept check](#post-v0submissionsidaccept) (no dry-run merge, no `checkRecords`), with `include` or without: `check` is the detail's, against the target's tip of the moment. The local backend keeps the changes of the last 1000 pairs in memory, a full page at the largest `perPage`.
- **Authorization** is the list's: the `read` action and the target `{}`. Nothing is added to the target for `include`: the target names what a route addresses, and no option that shapes a response (`format`, `filter`, `sort`, paging) is in it; `authorize` sees the request's URL, `include` in it, as it sees those. What `include=changes` shows, the sheet and path of each record an open submission changes, is what each submission's detail shows under the same action, so a host that refuses some readers a submission's detail while letting them list submissions refuses them `include` on the list as well, from the URL.
- **With the [GitHub mirror](#mirroring-submissions-to-github-pull-requests)** each submission carries `pullRequest` and `mirror` too, with `include` or without.

#### `GET /v0/submissions/{id}`

The submission plus what review needs: `404` `submission_not_found` when no branch has that id.

```json
{ "…": "the submission object",
  "changes": [
    { "sheet": "resources", "path": "water/def456", "status": "added",
      "before": null, "after": { "name": "…" },
      "attachments": [{ "name": "photo-1.jpg", "status": "added",
                        "before": null, "after": { "hash": "…", "size": 48213 } }] } ],
  "outside": [], "commits": 1, "authors": ["Anonymous"],
  "check": { "target": "…", "ok": false,
             "conflicts": [{ "path": "resources/water/abc123.toml", "kind": "field", "field": "hours" }],
             "issues": [] } }
```

- **`changes`**: every record the submission changes, from its base to its head, in every sheet: the tree difference between the two commits (`git diff-tree -r`) mapped onto the sheets open at the head and at the base. A changed record file is a record change, read with `sheet.diffFrom` on the sheet pinned at the head ([api/sheet.md](sheet.md#sheetdifffromsrccommithash-opts)), with `status` `added` / `modified` / `deleted` / `renamed` and the record before and after (`null` on the missing side). A changed file in a record's attachment directory (`<sheetRoot>/<recordPath>/<name>`) lists that record with its attachment changes, compared by blob hash; a record whose file did not change is listed as `modified` with the same record before and after. A path is mapped to the sheet with the longest root that contains it. Records are listed sheet by sheet in name order, by path within a sheet; attachments by name.
- **`outside`**: every path the submission changes that is neither a record nor an attachment of a sheet, sorted by code point: a sheet's config or anything under `.gitsheets/`, a schema file, a file no sheet's root holds. A submission the API made has none; a commit added to the branch by other means can. `[]` when there are none.
- **`commits`** and **`authors`**: how many commits the branch carries from `base` to its head (`1` for a branch only the API wrote, more when commits were added or a merge brought the target in), and the author names of those commits, each once, in the order they first appear from the oldest. Names only: an author's email is not shown.
- **`check`**: what an accept would find right now against the target's current tip (`target`): the conflicts a merge would report (`MergeConflict`s), and the [accept check](#post-v0submissionsidaccept)'s issues (`ValidationIssue`s, [Validation issues](#validation-issues)). `ok` is `true` when both are empty and `outside` is empty. An `accepted` submission has `"check": null`.

#### `POST /v0/submissions/{id}/accept`

Merges an open submission into the target, as one slot of the write queue. An anonymous actor is `403` `not_authorized` before anything is read ([Authorize and Actor](#authorize-and-actor)), and `beforeWrite`, when the host has one, runs in the slot before step 1 ([beforeWrite](#beforewrite)). Optional body: `{ "message": "…" }` (at most 4096 bytes, as a write's), as `application/json`; any other key, or a body that is not a JSON object, is `400` `request_invalid`. An unknown id, or one that is not 20 lowercase hex digits, is `404` `submission_not_found`; an accepted one is `409` `submission_not_open`.

0. **Records only.** A submission whose detail has any `outside` path is `409` `submission_outside_sheets`, naming the paths, and nothing moves. The API writes records and attachments only ([Not in scope](#not-in-scope)), and an accept through it is held to the same: a change to a sheet's config, its policy or anything else in the repository is merged by a person with git (or on GitHub), never by the review route.
1. **Merge, dry run.** `repo.merge({ theirs: <head>, ours: <target>, prefer: 'fail', commit: false, fastForward: false })` ([behaviors/merge.md](../behaviors/merge.md)). Any conflict is `409` `merge_conflict` carrying the merge's `conflicts` (path, kind, field), and nothing moves. The dry run also runs the library's [reference pass on merge](../behaviors/references.md#on-merge) and returns what it found in `issues`, relative to the target's tip.
2. **Check.** The dry run's `issues`, plus, on the merged tree, `checkRecords` for every sheet the submission changes (its `sheets`, from the tree) ([api/sheet.md § checkRecords](sheet.md#sheetcheckrecordsopts)), less the issues `checkRecords` already reports at the target's tip (compared by record, sheet, field path and value, and for a [check](../behaviors/checks.md) issue, whose path is always empty, by contract and check name; a duplicate in a [unique field](../behaviors/unique-fields.md) by sheet, field and value alone, so a submission is refused for a value it makes a duplicate and not for one the target already holds twice). Any issue left refuses the accept with `422`: `reference_unresolved` when any has `source: 'reference'`, otherwise `validation_failed`, with those issues. Issues the target already had do not block, as at commit ([behaviors/references.md § Principles](../behaviors/references.md#principles): refuse at the write that breaks it). `checkRecords` is needed beside the merge's own pass because a record-level merge does not re-run schema validation: a field merge of two valid records can produce an invalid one ([behaviors/merge.md § Details](../behaviors/merge.md#details)).
3. **Commit.** `repo.merge({ theirs: <head>, ours: <target>, prefer: 'fail', fastForward: false, message, trailers, author, committer })`: a **merge commit** with parents `[target tip, submission head]`, also when the target has not moved since the submission's base ([behaviors/merge.md § Merge commits](../behaviors/merge.md#merge-commits)), with the [commit metadata](#commit-metadata) of an accept: the accepting actor as author, `Action: submission.accept`, the actor trailers and `Submission-Id`, the trailers in the ordered array form. Message default: `Accept submission <id>: <submission subject>`. A `message` given replaces the default whole, subject included, as a write's `message` does: the reviewer's words are the reviewer's. The submission stays identified without it, by the `Submission-Id` trailer and by the merge commit's second parent, the submission's head. The merge runs the reference pass again on what it lands, so a reference left dangling by a writer outside the API between the check and the merge is refused by the library (`422` `reference_unresolved`), and nothing moves.

`200` with `{ "id", "status": "accepted", "commit": "<merge commit>", "target" }`. The submission's branch stays; its head is now reachable from the target, so it no longer lists as open.

The check and the merge run in one queue slot against the same tip. A writer outside the API that moves the target inside that slot is outside the schema half of the check, as in [Concurrency](#concurrency); the reference half holds, because the merge runs the pass itself.

#### `POST /v0/submissions/{id}/reject`

Deletes an open submission's branch, as one slot of the write queue, by compare-and-swap on the head it looked up: a branch that something outside the API moved in between is not deleted, and the reject is `409` `submission_not_open`. An anonymous actor is `403` `not_authorized`, and `beforeWrite` runs before the deletion, as for an accept. Optional body: `{ "reason": "…" }` (at most 4096 bytes, the same rules as accept's), passed to the backend as `reject`'s `reason`. **The local backend does not store it**: the branch is deleted and git keeps no record of the reject, its actor or its reason, so a host that needs one records it itself. A backend that has a place for it keeps it there: with the [GitHub mirror](#mirroring-submissions-to-github-pull-requests) the reason is a comment on the pull request it closes, and the GitHub backend would do the same. `200` with `{ "id", "status": "rejected" }`; the response does not echo the reason. An unknown id is `404` `submission_not_found`; an accepted one is `409` `submission_not_open`. A rejected submission is gone: its detail is then `404`.

### Attachments through the API

**Storage.** An attachment is written with `setAttachment` beside its record, in the same transaction and commit, so the on-disk layout is exactly [behaviors/attachments.md § Storage layout](../behaviors/attachments.md#storage-layout): `<sheetRoot>/<recordPath>/<name>`. A record does not name its attachments; they belong to it by location. A name is a simple filename ([behaviors/attachments.md § Naming](../behaviors/attachments.md#naming)): at most 255 bytes, with no `/` or `\`, no control character, and no leading `.`; anything else is `400` `request_invalid`.

**Policy, before any commit.** The sheet's `[gitsheet.attachments]` table is the library's [attachment policy](../behaviors/attachments.md#attachment-policy): the library checks every attachment write against it, for every writer, and the API does not check again what the library checks, except the type, which it reads from the name to compare with the part's `Content-Type`. For every change that carries attachments, against the sheet's config at the target's tip:

| Check | By | Refused with |
| --- | --- | --- |
| The sheet has a `[gitsheet.attachments]` table (without one the library sets no limits, but the API accepts no files) | the API, before reading the file | `415` `attachment_type_refused` |
| The part's `Content-Type` is the type the name's extension gives in the [type table](#gitsheetattachments) (extensions compared case-insensitively), and that type is in `types` | the API, before the transaction | `415` `attachment_type_refused` |
| The file as sent is at most `maxSize` bytes | the API, while reading the part | `413` `attachment_too_large` |
| The type is in `types`, and the bytes as sent begin with its signature | the library, at `setAttachments` | `415` `attachment_type_refused` |
| The bytes as sent are at most `maxSize` (the core's rule: before stripping) | the library, at `setAttachments` | `413` `attachment_too_large` |
| Under `metadata = 'strip'`, the file's structure can be walked by its type's strip rule | the library, at `setAttachments` | `422` `attachment_malformed` |
| A write that adds a name the record does not have leaves it with at most `maxCount` attachments; a write that only replaces names never fails this | the library, at `setAttachments` | `422` `attachment_count_exceeded` |

All four codes are the library's ([api/errors.md](errors.md#code-table)), with its statuses and its `issues` shape (`source: 'attachment'`), whichever side refused. The library's checks run inside the write's transaction, before it commits, so a refusal there also leaves no commit and no branch.

**Metadata.** The library strips each file's metadata as it stores it, under the sheet's policy: [behaviors/attachments.md § Metadata stripping](../behaviors/attachments.md#metadata-stripping) is the rule, and the API adds none of its own. `metadata = 'strip'` is the default whenever the table is present: Exif and GPS, XMP, IPTC, comments, thumbnails and trailing bytes are cut from the container, the image data is copied byte for byte, and an orientation of 2 to 8 is kept as a minimal Exif block, so a photo stays upright and its location never reaches the repository. Nothing is decoded or re-encoded, so no pixel bound applies: a file is bounded by `maxSize` only. `metadata = 'keep'` stores the bytes exactly as sent. Location data is removed by the library on every attachment write to such a sheet, whoever writes it, the CLIs and the Python binding included, not only through the API. What is stored, and what every route reports afterwards (a submission's detail, a record's `attachments`, an attachment's `ETag` and `Content-Length`), is the stored blob: its hash and size differ from the bytes sent whenever stripping changed them.

**Serving.** `GET …/attachments/{name}` reads the blob at the resolved commit and answers with:

- `Content-Type` from the name's extension ([behaviors/attachments.md § Iterator API](../behaviors/attachments.md#iterator-api)), `Content-Length` from the blob's size, and `ETag: "<blob hash>"` ([behaviors/attachments.md § Blob metadata](../behaviors/attachments.md#blob-metadata-and-bounded-buffering)), so each file is cacheable by its content: `If-None-Match` with the hash is `304` whatever the ref.
- `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`. `Content-Disposition: inline` for the image types of the [type table](#gitsheetattachments), `attachment` for anything else.
- The bytes streamed from the blob handle without buffering a large blob whole.

**Hosted, a file is public once its submission exists.** It is a blob on the submission's branch and stays in the repository's history whatever happens to the submission.

### Sheet policy config

Policy lives per sheet, in the sheet's own config file, as tables under `[gitsheet]`. Of the two, the library reads one: `[gitsheet.attachments]` is its [attachment policy](../behaviors/attachments.md#attachment-policy), parsed and checked when the sheet is opened and enforced on every attachment write, and the API takes it as the library parsed it (`SheetConfig.attachments`). `[gitsheet.submissions]` is the API's alone: the library ignores every key of `[gitsheet]` it does not read ([concepts.md § Sheet](../concepts.md#sheet)), so that table does not change how the library, either CLI or the Python binding read a sheet. The API reads it from the raw config TOML at the commit it serves.

A malformed `[gitsheet.submissions]` (a wrong type, an unknown key, a missing required key) makes the sheet unwritable through the API: every write to it is `500` `config_invalid`, whose message names the key (in the server log, and in `detail` with `exposeErrors`). Reads are unaffected, and `GET /v0/sheets` reports the error, key named, on that sheet, in place of its `policy`.

A malformed `[gitsheet.attachments]` is a malformed sheet config: the library refuses to open the sheet. The API treats it as any config that fails to open: `GET /v0/sheets` lists the sheet with `error` (the library's `config_invalid`, key named) in place of its `schema`, `geometry` and `policy`, and reads of its records and every write to it are `500` `config_invalid`.

The target branch is not part of the policy: it is the repository's default-branch binding ([behaviors/default-branch.md](../behaviors/default-branch.md)). A repository-wide file such as `.gitsheets/api.toml` is not used, because every `.gitsheets/<name>.toml` is a sheet named `<name>`.

#### `[gitsheet.submissions]`

```toml
# .gitsheets/resources.toml
[gitsheet.submissions]
mode = 'submission'
allow = ['create', 'update']
```

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `mode` | `'submission'` \| `'direct'` | required | `submission`: writes go through `POST /v0/submissions`. `direct`: through `POST /v0/records`, from signed-in actors only. A sheet takes one mode |
| `allow` | array of `'create'`, `'update'`, `'delete'` | `['create', 'update']` | The actions the API may perform on the sheet's records |

**Absent: the API cannot write this sheet** (`403` `sheet_not_writable`). It can still read it.

#### `[gitsheet.attachments]`

```toml
[gitsheet.attachments]
maxSize = 5_242_880
types = ['image/jpeg', 'image/png', 'image/webp']
maxCount = 6
metadata = 'strip'   # the default; 'keep' stores files as sent
```

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `maxSize` | positive integer (bytes) | required | Largest file accepted, as sent (before stripping) |
| `types` | non-empty array of MIME types from the table below | required | The types accepted |
| `maxCount` | positive integer | required | Most attachments a write that adds one may leave a record with |
| `metadata` | `'strip'` \| `'keep'` | `'strip'` | Whether the library strips each file's [metadata](../behaviors/attachments.md#metadata-stripping) before storing it, or stores the bytes as sent |

These are the keys and rules of the library's [attachment policy](../behaviors/attachments.md#attachment-policy), which binds every writer (the library, both CLIs and the Python binding), not only the API.

**Absent: the API accepts no attachments on this sheet.** Without the table the library and both CLIs write attachments of any size and type ([behaviors/attachments.md § Size limits](../behaviors/attachments.md#size-limits)); the API, which takes files from anyone its `authorize` admits, does not.

The types `/v0` accepts, each with its metadata rule in the library (the library's [type table](../behaviors/attachments.md#attachment-types)):

| Type | Extensions | First bytes |
| --- | --- | --- |
| `image/jpeg` | `.jpg`, `.jpeg` | `FF D8 FF` |
| `image/png` | `.png` | `89 50 4E 47 0D 0A 1A 0A` |
| `image/webp` | `.webp` | `52 49 46 46` (`RIFF`), any four bytes, `57 45 42 50` (`WEBP`) |

A name's type is the one its extension gives, compared case-insensitively (`PHOTO.JPG` is `image/jpeg`). A type outside this table in `types` is a malformed table: the library's `config_invalid`.

#### Geometry is not policy

Which fields hold a record's geometry is part of the record's shape, so it is marked in the sheet's schema or contract ([behaviors/geometry.md](../behaviors/geometry.md)), not in a policy table. The API has no geometry table of its own. A `[gitsheet.geometry]` table, which an earlier draft of this spec defined, is ignored like any other key under `[gitsheet]` that neither the library nor the API reads: it is never an error, and it never affects `SheetInfo.geometry` or `format=geojson`.

## Errors

Every failure is a problem document (RFC 9457), `Content-Type: application/problem+json`, `Cache-Control: no-store`:

```json
{ "type": "urn:gitsheets:problem:validation_failed", "title": "Record failed validation",
  "status": 422, "code": "validation_failed",
  "detail": "changes[1]: resources/water/def456: \"name\" is a required property (and 1 more)",
  "issues": [
    { "path": [], "message": "\"name\" is a required property", "source": "json-schema",
      "schemaPath": "#/required", "code": "required",
      "change": 1, "sheet": "resources", "record": "water/def456" },
    { "path": ["tags", "0"], "message": "7 is not of type \"string\"", "source": "json-schema",
      "schemaPath": "#/properties/tags/items/type", "code": "type",
      "change": 1, "sheet": "resources", "record": "water/def456" } ] }
```

`code` is the stable switch, as in the library ([api/errors.md](errors.md)): never switch on `detail` or `title`. `issues` (validation) and `conflicts` (merge) appear when the error carries them, in the library's shapes ([api/errors.md § ValidationIssue](errors.md#validationissue), [api/repository.md § merge](repository.md#repomergeopts)), with the members below added.

### Validation issues

An issue is the library's `ValidationIssue`, as JSON, plus `change`:

```typescript
interface ValidationIssue {
  path: string[];        // where in the record: JSON Pointer segments, every one a string
  message: string;       // human-readable; never parse it
  source: 'json-schema' | 'check' | 'standard-schema' | 'reference' | 'attachment' | 'unique';
  schemaPath?: string;   // json-schema: the failing keyword's location in the schema
  code?: string;         // json-schema: the keyword ('required', 'type', …); the check's name; 'reference'; 'unique'; or the attachment policy key
  contract?: string;     // the declared contract whose branch or check failed
  sheet?: string;        // the sheet of the record the issue is about
  record?: string;       // that record's path
  target?: string;       // reference issues: the sheet referred to
  targetSource?: string; // reference issues: the target's source, for a reference into a named source
  value?: string;        // reference issues: the unresolved value; a duplicate: the shared value
  records?: string[];    // a duplicate in a unique field: every record that holds it
  change?: number;       // a write's issues: the index in `changes` of the change it belongs to
}
```

- **`path`** is the instance location as JSON Pointer segments, so an array index is a string: `["tags", "0"]`, never `["tags", 0]`. `[]` is the record itself. An attachment issue's `path` is `[<attachment name>]`.
- **A missing required property is not in `path`.** For the `required` keyword the library reports the location of the object that lacks the property (`[]` for a top-level field) with `code: 'required'`, and names the property only in `message`. The same holds for `additionalProperties` (the extra property) and `dependencies`. No structured member carries the property today, and the API does not recover it from `message`, which is prose and may change: a client that places such an issue beside a field has no stable way to do so until the library adds one (an open library issue).
- **A write's issues name their change and record.** For `POST /v0/records` and `POST /v0/submissions`, every issue that belongs to one change carries `change` (its index in `changes`, from `0`), `sheet` (the change's sheet) and `record` (the change's record path: as given for a patch or a delete, as rendered for an upsert). That covers the schema and contract issues of a record, the attachment issues of a change's files, and a reference issue whose referring record is one the write wrote. A reference issue about a record the write did not touch (a delete that leaves another record's reference dangling) carries that record's `sheet` and `record` and no `change`.
- **An accept's issues** (its `422` and `check.issues` of [`GET /v0/submissions/{id}`](#get-v0submissionsid)) carry `sheet` and `record`, and no `change`.
- **`detail` of a `422` with issues** names the first issue: `changes[<i>]:` when it has a change, then `<sheet>/<record>:`, then its `path` joined with `.` and `:` when the path is not empty, then its message, then `(and <n> more)` when there are more. It is for people; `issues` is for programs.

**Library errors keep their code and status** ([api/errors.md § Code table](errors.md#code-table)). Those a route can reach:

| Code | Status | From |
| --- | ---: | --- |
| `validation_failed` | 422 | a record fails its schema, a [check](../behaviors/checks.md) or a contract on write, or the accept check finds a new schema issue or a new duplicate in a [unique field](../behaviors/unique-fields.md) |
| `reference_unresolved` | 422 | the commit-time reference pass, or the accept check finds a new reference issue |
| `record_not_found` | 404 | a read, patch or delete at a path with no record; a missing attachment |
| `ref_not_found` | 404 | `?ref=` or `/v0/refs/{ref}` does not resolve; a read at an unborn target |
| `parent_moved` | 409 | an out-of-process writer moved the target twice during one write |
| `id_generation_failed` | 409 | a create found no free [generated id](../behaviors/generated-ids.md#clashes) |
| `index_unique_conflict` | 409 | a unique index would be violated |
| `path_render_failed`, `path_invalid_chars` | 422 | a record's path cannot be rendered |
| `config_invalid` | 500 | a sheet config, or one of its policy tables, is malformed |
| `geometry_undeclared` | 400 | `format=geojson` on a sheet that marks no geometry |
| `attachment_type_refused` | 415 | no attachment policy, a type not allowed, or a mismatch of type, extension and content |
| `attachment_too_large` | 413 | a file over `maxSize`, as sent |
| `attachment_malformed` | 422 | under `metadata = 'strip'`, a file whose structure the strip rule cannot walk ([behaviors/attachments.md § Malformed files](../behaviors/attachments.md#malformed-files)) |
| `attachment_count_exceeded` | 422 | a write that adds an attachment would leave a record with more than `maxCount` |

Any other `GitsheetsError` surfaces with its own code and status. One exception: an unknown sheet name in a URL or a change is `404` `sheet_not_found`, not the library's `500` `config_missing`, because the caller named it.

**What `detail` carries.** A `4xx` problem's `detail` is the error's own message: it is about the request, and the caller needs it to fix the request. A `5xx` problem's `detail` is the fixed sentence "The server could not complete the request. Its log has the details.", whatever the code, because a library message about the server's side can name a path on disk (a repository that will not open is `500` `config_missing` with its git dir in the message). `type`, `title`, `status` and `code` are unchanged, so `code` stays the switch. The full error is logged at level `error` on the request's logger (Fastify's), for every `5xx`. With the plugin's `exposeErrors: true`, a `5xx` `detail` is the error's message too; it is for development, and the Vite plugin turns it on in the dev server. `GET /v0/sheets` still reports each sheet's config error, message included, in its `200` body: those messages are about the repository's own files.

**The API's own codes**, in the same snake_case style:

| Code | Status | When |
| --- | ---: | --- |
| `request_invalid` | 400 | A malformed request: a body, query or header that fails the route schema, unparseable JSON, a filter clause, an attachment name, a renaming patch |
| `filter_unknown` | 400 | A filter or sort on a field the sheet does not have |
| `not_authorized` | 401 / 403 (or `beforeWrite`'s 4xx) | `authorize` or `beforeWrite` refused, or an anonymous actor attempted a direct write, an accept or a reject |
| `sheet_not_writable` | 403 | The sheet has no `[gitsheet.submissions]`, is in the other mode, does not allow the action, or is a rollup sheet |
| `sheet_not_found` | 404 | No sheet of that name at the commit |
| `submission_not_found` | 404 | No submission with that id |
| `route_not_found` | 404 | No route at that path |
| `method_not_allowed` | 405 | The route exists with another method |
| `merge_conflict` | 409 | Accept: the merge has conflicts; carries `conflicts` |
| `submission_not_open` | 409 | Accept or reject of an accepted submission |
| `submission_outside_sheets` | 409 | Accept of a submission that changes a path that is no record or attachment of a sheet; carries `paths` |
| `mirror_pending` | 409 | Accept with the GitHub mirror's `acceptVia: 'api'` of a submission GitHub does not have in step yet |
| `mirror_failed` | 502 | Accept with `acceptVia: 'api'`: GitHub refused the merge or could not be reached, and nothing moved; the log has GitHub's reason, redacted |
| `request_too_large` | 413 | A body over `maxBodyBytes` |
| `media_type_unsupported` | 415 | A write body that is neither `multipart/form-data` nor `application/json` |
| `internal_error` | 500 | Anything unexpected, an `authorize` that resolved to something that is not an actor among them; `detail` is generic, as for every `5xx`, and even with `exposeErrors` never carries a stack or an unexpected error's message |

`type` is `urn:gitsheets:problem:<code>`.

**Types.** The package exports the problem document's shape as `ProblemDocument`: `type`, `title`, `status`, `code` and `detail`, then `issues?: ValidationIssue[]` and `conflicts?: MergeConflict[]` (`{ path, kind, field? }`), and any other member as `unknown`. The [OpenAPI document](#get-v0openapijson) describes `issues` and `conflicts` with the same members.

## Hosted mapping (informative)

*Not part of the first version; recorded so the backend interface stays shaped for it.* The [GitHub mirror](#mirroring-submissions-to-github-pull-requests) is not this backend: it is the local backend plus a copy on GitHub, with the local repository still the one every read and write goes to. A `github` backend registers the same plugin at the prefix `/github/<owner>/<repo>` ([#356](https://github.com/JarvusInnovations/gitsheets/issues/356)), acting only as a proxy and cache over the repository on GitHub.

| | Local backend | GitHub backend (future) |
| --- | --- | --- |
| Direct write | One commit on the target | The same commit, made through GitHub's API |
| Submit | A commit on a new branch `gitsheets/submissions/<target>/<id>` | The same branch and commit, then a pull request; the id is the pull request number |
| List | Branches under that prefix whose head is not in the target | Open pull requests whose head has that prefix |
| Detail | Diff from the merge base | The same shapes, from the pull request's head and base |
| Accept | Record merge plus the accept check, as a merge commit | The same check, then merge the pull request as a merge commit |
| Reject | Delete the branch | Close the pull request |
| Conflict | `409` `merge_conflict` naming the fields | The same |

Spam screening is a process on the pull requests (for example a workflow), not part of the API.

## Examples

```typescript
// vite.config.ts: the dev server serves this checkout's data repository, a bare clone
// the app initialized under a gitignored directory ('.data/app-data.git' is a placeholder)
import { gitsheetsApiVite } from 'gitsheets-api/vite';
export default defineConfig({
  plugins: [react(), gitsheetsApiVite({ prefix: '/api/gitsheets', gitDir: '.data/app-data.git' })],
});

// in the app: the same client in development and production
import { createClient } from 'gitsheets-api/client';
const api = createClient({ baseUrl: import.meta.env.VITE_GITSHEETS_API ?? '/api/gitsheets' });
const { records } = await api.records('resources', { filter: ['kind=water'], sort: 'name' });
```

```typescript
// register in a Fastify app, with its own sign-in
import { gitsheetsApi, localBackend } from 'gitsheets-api';
await app.register(gitsheetsApi, {
  prefix: '/api/data',
  backend: localBackend({ branch: 'data' }),
  authorize: async (request, action) => {
    const user = await session(request);
    if (!user) {
      if (action === 'read' || action === 'submit') return { kind: 'anonymous' };
      throw Object.assign(new Error('sign in'), { status: 401 });
    }
    return { kind: 'person', slug: user.slug };
  },
});
```

```typescript
// public reads, except one private sheet: authorize sees the sheet the URL names
import type { Authorize } from 'gitsheets-api';
const authorize: Authorize = async (request, action, target) => {
  const user = await session(request);
  if (user) return { kind: 'person', slug: user.slug };
  if (action === 'read' && target.sheet !== 'contacts') return { kind: 'anonymous' };
  throw Object.assign(new Error('sign in'), { status: 401 });
};
```

The private sheet's name and config still appear in `GET /v0/sheets`; its records do not. A sheet a reader must not see is refused whole: no rule hides some of its records ([Not in scope](#not-in-scope)).

```typescript
// anyone may suggest places; maintainers write anything; a moderator accepts only what they steward
import { gitsheetsApi, localBackend } from 'gitsheets-api';
const stewards: Record<string, string[]> = { kat: ['places'], travis: ['places', 'areas'] };
await app.register(gitsheetsApi, {
  prefix: '/api/data',
  backend: localBackend({ branch: 'data' }),
  authorize: async (request) => {
    const user = await session(request);
    return user ? { kind: 'person', slug: user.slug } : { kind: 'anonymous' };
  },
  beforeWrite: async (_request, { action, actor, changes }) => {
    const mine = actor.slug === undefined ? [] : stewards[actor.slug] ?? [];
    if (action === 'submit' && changes.every((c) => c.sheet === 'places')) return;
    if (action === 'write' && actor.slug !== undefined && maintainers.has(actor.slug)) return;
    if ((action === 'accept' || action === 'reject') && changes.every((c) => mine.includes(c.sheet))) return;
    throw new Error(`not yours to ${action}`);
  },
});
```

```typescript
// mount in an Express app: ahead of any body parser
import { createNodeHandler } from 'gitsheets-api/node';
const gitsheets = await createNodeHandler({ prefix: '/api/data', backend: localBackend({ branch: 'data' }), authorize });
app.use(gitsheets);
app.use(express.json());
```

```text
$ gitsheets-api serve --git-dir .data/app-data.git
gitsheets-api listening on http://127.0.0.1:8484 (target: main)
$ curl -s http://127.0.0.1:8484/v0/sheets/resources/records?filter=kind%3Dwater\&perPage=2
$ curl -s -F changes='{"changes":[{"op":"upsert","sheet":"resources","record":{"slug":"f1","kind":"water"},"attachments":{"f1.jpg":"file0"}}]}' \
       -F 'file0=@fountain.jpg;type=image/jpeg' -H 'Idempotency-Key: 7d1c…' http://127.0.0.1:8484/v0/submissions
```

## Principles

**Inherited:**

- [Behave like a first-party git extension](../principles.md#behave-like-a-first-party-git-extension): `serve` binds the repository through the same flags, environment variables and git config as both CLIs, so a clone's `gitsheets.*` binding (`gitsheets.branch`, `gitsheets.submodule`) applies to the API too.
- [Records carry their own path](../principles.md#records-carry-their-own-path): NDJSON and CSV exports carry no injected path; a record renders its own.

**Local:**

- **Git is the only store.** A submission is a branch, its id is in a trailer, idempotency is a branch name, policy is a table in the sheet's config, and the GitHub mirror's pull request link and remote state are refs. The API keeps no database, queue file or cache that a clone does not reproduce. When a feature seems to need one, it is a feature for another layer.
- **Refuse before writing.** Every check that can run before git is touched runs before git is touched, and a refused write leaves no commit and no branch. A reviewer never sees a submission the repository's own rules would refuse.
- **The plugin decides, the backend writes.** Authorization, policy, attachment checks and commit metadata are the plugin's, so every backend produces the same commits for the same request; a backend only maps them onto its git.
- **Pseudonymous by construction.** Commits name actors by slug at a no-reply address and carry nothing about the request. The audit trail says who acted and what changed, never where a request came from.

## Coordinates with

- [architecture.md](../architecture.md) — the third package; the library ships no HTTP layer
- [behaviors/distribution.md](../behaviors/distribution.md) — lockstep publishing on `v*`
- [api/repository.md](repository.md) — `openRepo` bindings, `transact`, `merge`, `readBlob`, `readCommit`
- [api/sheet.md](sheet.md) — `query`, `get`, `checkRecords`, `diffFrom`, attachments, `geometry`
- [behaviors/geometry.md](../behaviors/geometry.md) — geometry marks, the effective geometry and the GeoJSON encoder that `SheetInfo.geometry` and `format=geojson` use
- [api/errors.md](errors.md) — the library codes this API keeps
- [api/cli.md](cli.md) — the repository-binding flags and the filter grammar `serve` and the records route reuse
- [behaviors/attachments.md](../behaviors/attachments.md), [behaviors/references.md](../behaviors/references.md), [behaviors/merge.md](../behaviors/merge.md), [behaviors/transactions.md](../behaviors/transactions.md), [behaviors/default-branch.md](../behaviors/default-branch.md)
- [deferred.md](../deferred.md) — what the first version leaves out
- [#356](https://github.com/JarvusInnovations/gitsheets/issues/356) — the hosted UI and API over GitHub-hosted repositories
