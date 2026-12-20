# gitsheets-api

An HTTP API for a [`gitsheets`](https://www.npmjs.com/package/gitsheets) repository: a [Fastify](https://fastify.dev) plugin, adapters that mount it in a Node server, Express, Connect or Vite's dev server, a standalone server, and a typed client for the browser.

Every read names the commit it was read from, and a read by full commit id can be cached forever.

## Status

**Experimental.** Every route starts with `/v0`, and the surface may change before `/v1`. It serves reads (sheets, records as JSON, NDJSON, CSV or GeoJSON, and attachments), direct writes, and **submissions**: proposed writes, each on its own branch, that a reviewer accepts (a merge commit into the bound branch) or rejects.

It is released in lockstep with `gitsheets` (the same version number). Pre-releases are published under the `next` dist-tag.

## Install

```bash
npm install gitsheets-api fastify
```

`fastify` (`^5`) is a peer dependency: your application owns the Fastify instance. `vite` (`>=6`) is an optional peer, needed only for `gitsheets-api/vite`. Node.js 22 or later, or Bun 1 or later.

## Use it

The API reads a repository on disk through the library's local backend. `localBackend()` binds to a repository the way the `gitsheets` CLI does: the options you give, then `GIT_DIR` / `GITSHEETS_BRANCH` / `GITSHEETS_SUBMODULE`, then `gitsheets.*` git config, then the repository around the working directory. A bare clone works (`gitDir`).

### As a Fastify plugin

```typescript
import Fastify from 'fastify';
import { gitsheetsApi, localBackend } from 'gitsheets-api';

const app = Fastify();
await app.register(gitsheetsApi, {
  prefix: '/api/data',
  backend: localBackend({ gitDir: '.data/app-data.git', branch: 'main' }),
});
await app.listen({ port: 3000 });
// GET http://localhost:3000/api/data/v0/sheets
```

The plugin is encapsulated: its hooks, error handler and OpenAPI generator stay inside its prefix and leave your other routes alone.

### In a Node server, Express or Connect: `createNodeHandler`

```typescript
import express from 'express';
import { localBackend } from 'gitsheets-api';
import { createNodeHandler } from 'gitsheets-api/node';

const app = express();
app.use(await createNodeHandler({ prefix: '/api/data', backend: localBackend() }));
app.use(express.json()); // body parsers go after the handler, or off its prefix
app.listen(3000);
```

The handler passes requests under the prefix to the API and anything else to `next()`. With `node:http`, call it from your request listener: `createServer((req, res) => handler(req, res))`.

### In Vite's dev server: `gitsheetsApiVite`

```typescript
// vite.config.ts
import { defineConfig } from 'vite';
import { gitsheetsApiVite } from 'gitsheets-api/vite';

export default defineConfig({
  plugins: [gitsheetsApiVite({ gitDir: '.data/app-data.git' })],
});
```

The API is then at `/api/gitsheets` in `vite` and `vite preview`, served from the repository on your machine.

### Standalone: `gitsheets-api serve`

```bash
npx gitsheets-api serve --git-dir .data/app-data.git
# gitsheets-api listening on http://127.0.0.1:8484 (target: main)
curl 'http://127.0.0.1:8484/v0/sheets/places/records?filter=kind%3Dwater&perPage=2'
```

Flags: `--port` (default `8484`), `--host` (default `127.0.0.1`), `--prefix`, and the CLI's repository flags (`--git-dir`, `--branch`, `--submodule`, …). `gitsheets-api serve --help` lists them all.

## The client

`gitsheets-api/client` is a small typed client that uses `fetch` only, so it runs in the browser. The same code talks to the Vite dev server and to your production API.

```typescript
import { createClient, GitsheetsApiError } from 'gitsheets-api/client';

const api = createClient({ baseUrl: '/api/gitsheets' });

const { records, total } = await api.records<{ name: string }>('places', {
  filter: ['kind=water'],
  sort: '-rank',
  perPage: 20,
});
const map = await api.recordsGeojson('places'); // a GeoJSON FeatureCollection

try {
  await api.record('places', 'water/nope');
} catch (err) {
  if (err instanceof GitsheetsApiError && err.code === 'record_not_found') {
    // handle the missing record
  }
}
```

Every read method takes `ref` (a branch, tag or commit id), and every method takes `signal` and `headers` for that call only (sent over the client's own `headers`). An error response throws `GitsheetsApiError`; switch on its `code`. Its `problem` is a typed `ProblemDocument`, and a `422` carries `problem.issues`, each a `ValidationIssue`:

```typescript
import { createClient, GitsheetsApiError, type ValidationIssue } from 'gitsheets-api/client';

const api = createClient({ baseUrl: '/api/gitsheets' });
const body = { changes: [{ op: 'upsert' as const, sheet: 'places', record: { slug: 's1', kind: 'water' } }] };

try {
  await api.submit(body, { headers: { 'x-form-age': '5200' } });
} catch (err) {
  if (err instanceof GitsheetsApiError && err.code === 'validation_failed') {
    const issues: ValidationIssue[] = err.problem.issues ?? [];
    for (const issue of issues) {
      // issue.change: which change; issue.record: its record path; issue.path: where in the record
      console.log(issue.change, issue.record, issue.path.join('.'), issue.code, issue.message);
    }
  }
}
```

An issue's `path` holds strings only (`["tags", "0"]`). A missing required field is reported at the object that lacks it (`path: []` for a top-level field) with `code: 'required'`; the field's name is only in `message` for now, so match on `code` and show `message` rather than parsing it.

## Read routes

| Route | Answers |
| --- | --- |
| `GET /v0/health` | The package version, the bound branch and its tip commit |
| `GET /v0/openapi.json` | The OpenAPI 3.1 document for these routes |
| `GET /v0/refs/{ref}` | The commit a branch, tag or commit id names |
| `GET /v0/sheets?ref=` | Every sheet: its schema, contracts, geometry and policy |
| `GET /v0/sheets/{sheet}/records?ref=&format=&filter=&sort=&page=&perPage=` | The records, as `json` (paged), `ndjson`, `csv` or `geojson` |
| `GET /v0/sheets/{sheet}/records/{path}?ref=` | One record and its attachment list |
| `GET /v0/sheets/{sheet}/records/{path}/attachments/{name}?ref=` | One attachment's bytes |

`filter` repeats and uses the CLI's grammar (`kind=water`, `rank>=3`); a field the sheet does not have is `400 filter_unknown`. `sort=-rank` sorts descending. Every response carries `Gitsheets-Commit`; record lists carry `Gitsheets-Total-Count`. Errors are [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem documents with a stable `code`.

## Writes and submissions

| Route | Does |
| --- | --- |
| `POST /v0/records` | A direct write: one commit on the bound branch. `201`, or `200` with `commit: null` when nothing changed |
| `POST /v0/submissions` | A proposed write: one commit on a new branch `gitsheets/submissions/<branch>/<id>`; the bound branch does not move. `201`; `200` for a retry with the same `Idempotency-Key` |
| `GET /v0/submissions?page=&perPage=` | The open submissions, newest first |
| `GET /v0/submissions/{id}` | One submission: each record before and after, its attachment changes, and what an accept would find now (`check`) |
| `POST /v0/submissions/{id}/accept` | Merge it: a two-parent merge commit on the bound branch. Optional body `{ "message": "…" }` |
| `POST /v0/submissions/{id}/reject` | Delete its branch. Optional body `{ "reason": "…" }`, which the local backend does not store: keep your own record of rejects if you need one |

A write's body is `{ "message"?, "changes": [...] }`, each change one of:

```json
{ "op": "upsert", "sheet": "places", "record": { "slug": "s1", "kind": "water", "name": "Spring" },
  "attachments": { "photo.jpg": "file0" } }
{ "op": "patch", "sheet": "places", "path": "food/f1", "patch": { "hours": "9-5" } }
{ "op": "delete", "sheet": "areas", "path": "north" }
```

Without files, send it as `application/json`. With files, send `multipart/form-data`: a first part named `changes` holding that JSON, then one part per file, each with its `Content-Type`; `attachments` maps the attachment's name to its part. The client does this for you.

Everything is checked before anything is written, and a refused write leaves no commit and no branch: the body's shape (`400`), the sheet's policy (`403 sheet_not_writable`), each file (`413`, `415`), then the library's own validation of every record against the sheet's schema and contracts and of every reference (`422 validation_failed`, `422 reference_unresolved`). An accept runs the same checks on the merged records; two submissions that change the same field make the second accept `409 merge_conflict`, naming the field.

Every commit names its author by slug at a no-reply address (`jane <jane@noreply.invalid>`; one `Anonymous` author for every anonymous writer) and carries trailers saying what happened (`Action: submission.accept`, `Actor-Slug`, `Subject-Type` / `Subject-Id` per record, `Submission-Id`). It never carries an IP address, a user agent or anything else about the request.

### Policy, per sheet

A sheet is writable through the API only when its config says how:

```toml
# .gitsheets/places.toml
[gitsheet.submissions]
mode = 'submission'          # or 'direct' (POST /v0/records, signed-in actors only)
allow = ['create', 'update'] # default; add 'delete' to allow deletes

[gitsheet.attachments]       # without it, the API takes no files on this sheet
maxSize = 5_242_880          # bytes
types = ['image/jpeg', 'image/png', 'image/webp']
maxCount = 6                 # most attachments a write that adds one may leave a record with
```

`[gitsheet.attachments]` is the `gitsheets` library's attachment policy, so it binds every writer, the CLIs included. Through the API, every image is also decoded and encoded again, with its orientation applied and its metadata (EXIF, GPS position, XMP, comments) dropped, so a phone photo's location never reaches the repository.

### A submission, start to finish

```typescript
import { createClient } from 'gitsheets-api/client';

// In the public app: suggest a place, with a photo the visitor picked.
const api = createClient({ baseUrl: '/api/gitsheets' });
const photo: Blob = pickedFile; // e.g. from <input type="file">, type 'image/jpeg'
const { submission } = await api.submit(
  {
    message: 'Suggest a spring',
    changes: [{
      op: 'upsert',
      sheet: 'places',
      record: { slug: 's1', kind: 'water', name: 'Spring' },
      attachments: { 'photo.jpg': 'file0' },
    }],
  },
  { files: { file0: photo }, idempotencyKey: formId }, // a retry returns the same submission
);

// In the maintainers' app: review and decide.
const review = createClient({ baseUrl: '/api/gitsheets', headers: { authorization: `Bearer ${token}` } });
const open = await review.submissions();
const detail = await review.submission(open.submissions[0]!.id);
if (detail.check?.ok) await review.accept(detail.id, { message: 'Add the spring' });
else await review.reject(detail.id, { reason: 'duplicate' });
```

### What your application decides

- **Who may do what.** `authorize(request, action)` sees each request with its action, `read`, `write`, `submit`, `accept` or `reject`, before its body is read, and returns the actor or throws. Accepting and rejecting are the decisions that change the bound branch's history: give them only to the people who review. A public map that takes suggestions typically answers `read` and `submit` for anyone (`{ kind: 'anonymous' }`), and `accept` and `reject` for signed-in maintainers only.
- **Which sheets take which writes**, in each sheet's `[gitsheet.submissions]` (above), committed with the data.
- **Abuse.** The API bounds each request (`maxBodyBytes`, 32 MiB by default; each file's `maxSize`; 100 changes and 100 files) but does not rate-limit or screen content itself. Your application does, in two places. `authorize` sees every request before its body is read: the headers and the peer (`request.socket.remoteAddress`), so a rate limit, a honeypot header or a minimum fill time sent as a header belongs there. `beforeSubmit` sees a submission's content after it is parsed and before anything is looked up or written: the actor, a copy of the changes with their records, and each file's part name, type and size (never its bytes). Throw from either to refuse; from `beforeSubmit` the response is `403 submission_refused`, or the `status` you throw (`429` for a rate limit):

  ```typescript
  import Fastify from 'fastify';
  import { gitsheetsApi, localBackend } from 'gitsheets-api';

  const blocked = /casino|viagra/i;
  const app = Fastify();
  await app.register(gitsheetsApi, {
    prefix: '/api/data',
    backend: localBackend(),
    authorize: async (_request, action) => {
      if (action === 'read' || action === 'submit') return { kind: 'anonymous' };
      throw new Error('reviewers only');
    },
    beforeSubmit: async (_request, { body }) => {
      if (blocked.test(JSON.stringify(body.changes))) throw new Error('This suggestion looks like spam.');
    },
  });
  ```
- **Rejections.** A reject deletes the submission's branch. Its `reason` is passed to the backend, and the local backend does not store it: keep your own record of who rejected what and why if you need one.
- **Publishing.** The API commits to the repository on disk and never pushes; push with the library (`repo.push`, or its push daemon) when your application wants the commits published. A submission's files are in the repository's history from the moment it exists, whatever happens to it.

## Geometry and GeoJSON

GeoJSON comes from the library, so the API, `git sheet query --format=geojson` and `sheet.queryGeoJSON()` give the same features. A sheet marks where its geometry is in its schema or contract, on the properties themselves:

```toml
# .gitsheets/places.toml
[gitsheet.schema.properties.lat]
type = 'number'
x-gitsheets-role = 'latitude'

[gitsheet.schema.properties.lng]
type = 'number'
x-gitsheets-role = 'longitude'
```

Or one property holding a GeoJSON geometry, marked `x-ogc-role = 'primary-geometry'`. Then:

- `GET /v0/sheets` reports each sheet's `geometry`: `{ "form": "pair", "latitude": "lat", "longitude": "lng" }`, `{ "form": "field", "field": "location", "format": "geometry-point" }`, or `null`.
- `format=geojson` returns one `Feature` per record, with the route's filters, sort and paging applied. A record without usable coordinates has `"geometry": null`. A sheet with no marks is `400 geometry_undeclared`.

See [Geometry and GeoJSON](https://docs.gitsheets.com/geometry/) for the marks, the ranges to validate, and the encoding. A `[gitsheet.geometry]` table from an earlier pre-release of this package is ignored.

## Security defaults

- **Who may call is yours to decide**, through `authorize(request, action)`: return an actor or throw to refuse. Without one, the **local authorize** treats the caller as one trusted local person, and so it answers only a request from the machine it runs on: a loopback peer address, a `Host` of `localhost`, `127.0.0.1` or `[::1]`, and, for anything but a read, an `Origin` (when sent) that is that same host. `serve` listens on `127.0.0.1` and refuses another address unless you pass `--allow-remote`; even then, it still answers requests from this machine only. Behind a proxy on the same machine every peer is loopback, so give such a deployment its own `authorize`.
- **Reuse the local checks.** `localAuthorize` and its checks are exported (`isLocalRequest`, `isLoopbackAddress`, `isLoopbackHost`, `isSameOrigin`, `parseHost`), so an `authorize` can let anyone read and suggest and keep review to the person at the machine:

  ```typescript
  import { localAuthorize, type Authorize } from 'gitsheets-api';

  export const authorize: Authorize = async (request, action) => {
    if (action === 'read' || action === 'submit') return { kind: 'anonymous' };
    return localAuthorize(request, action); // 403 unless the request is from this machine
  };
  ```
- An application that serves anyone else supplies its own `authorize`:

  ```typescript
  await app.register(gitsheetsApi, {
    prefix: '/api/data',
    backend: localBackend(),
    authorize: async (request, action) => {
      const user = await signedInUser(request); // your session lookup
      if (user && (user.maintainer || (action !== 'accept' && action !== 'reject'))) {
        return { kind: 'person', slug: user.slug };
      }
      if (action === 'read' || action === 'submit') return { kind: 'anonymous' };
      throw Object.assign(new Error('sign in as a maintainer'), { status: user ? 403 : 401 });
    },
  });
  ```

- **An explicit actor, or a refusal.** `authorize` must return a well-formed actor: `{ kind: 'person', slug }`, `{ kind: 'agent', slug, grantId? }` or `{ kind: 'anonymous' }`. Anything else (`undefined` from a forgotten `return`, `null`, `true`, `{}`, an unknown `kind`, a slug with spaces) is never taken as anonymous or as allowed: the request is a `500 internal_error`, with the cause in the server log, before its body is read.
- **Anonymous callers never moderate.** An anonymous actor may read and submit, but `accept` and `reject` are `403 not_authorized` for it, whatever your `authorize` says: an accept's merge commit is always authored by a named person or agent.
- **Server errors say little.** A `5xx` response's `detail` is a generic sentence (its `code` is exact), and the full error goes to the server log, since a library message can name a path on disk. `exposeErrors: true` puts the message in the response, for development; the Vite plugin turns it on in the dev server.
- No CORS handling is registered: add it in your own scope if another origin calls the API.

### Trying your app from a phone during development

The local authorize refuses the phone's request (its address and its `Host` are not your machine's). Keep the default and give the dev server an explicit `authorize` for this, such as reads only:

```typescript
// vite.config.ts, development only
import { defineConfig } from 'vite';
import { gitsheetsApiVite } from 'gitsheets-api/vite';

export default defineConfig({
  server: { host: true }, // listen on the network
  plugins: [
    gitsheetsApiVite({
      gitDir: '.data/app-data.git',
      authorize: async (_request, action) => {
        if (action !== 'read') throw new Error('read-only over the LAN');
        return { kind: 'anonymous' };
      },
    }),
  ],
});
```

Then open `http://<your machine's address>:5173` on the phone. While it runs, anyone on the network can read the data. `serve` cannot do this: it always uses the local authorize.

## Upgrading from 2.18.0-rc.1

The first pre-release served reads only. Since then:

- **GeoJSON geometry is the full RFC 7946 union.** `recordsGeojson()` features' `geometry` is `GeoJSONGeometry | null`: `Point`, `MultiPoint`, `LineString`, `MultiLineString`, `Polygon`, `MultiPolygon` or `GeometryCollection`, not only `Point`. Narrow on `geometry.type` before reading `coordinates`.
- **Geometry is the library's.** `SheetInfo.geometry` (`{ form: 'pair', latitude, longitude }` or `{ form: 'field', field, format? }`) replaces `policy.geometry`, and a sheet marks its geometry in its schema (`x-gitsheets-role`, `x-ogc-role`). A `[gitsheet.geometry]` table is ignored.
- **Writes and submissions**, with their policy tables, `beforeSubmit`, and typed `ValidationIssue`s on a `422`. An `authorize` must return a well-formed actor (anything else is a `500`), and an anonymous actor cannot accept or reject.
- **The local authorize also requires a loopback peer address**, and is exported with its checks.
- **The client** takes `headers` and `signal` per call, and `submission<R>()` returns `SubmissionDetail<R>`. `Problem` is now `ProblemDocument` (the old name remains).
- **Node.js 22 or later**, as for `gitsheets`.
- **The `gitsheets` dependency** of a pre-release is pinned to the same pre-release, so it no longer installs a published `gitsheets` beside it.

## Specification

The full contract is [specs/api/http.md](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/api/http.md).

## License

Apache-2.0
