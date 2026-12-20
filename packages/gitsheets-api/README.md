# gitsheets-api

An HTTP API for a [`gitsheets`](https://www.npmjs.com/package/gitsheets) repository: a [Fastify](https://fastify.dev) plugin, adapters that mount it in a Node server, Express, Connect or Vite's dev server, a standalone server, and a typed client for the browser.

Every read names the commit it was read from, and a read by full commit id can be cached forever.

## Status

**Experimental.** Every route starts with `/v0`, and the surface may change before `/v1`. This version serves **reads only**: sheets, records (as JSON, NDJSON, CSV or GeoJSON) and attachments. Writes and submissions are specified and come next; until then their routes answer `404`.

It is released in lockstep with `gitsheets` (the same version number). Pre-releases are published under the `next` dist-tag.

## Install

```bash
npm install gitsheets-api fastify
```

`fastify` (`^5`) is a peer dependency: your application owns the Fastify instance. `vite` (`>=6`) is an optional peer, needed only for `gitsheets-api/vite`. Node.js 20 or later, or Bun 1 or later.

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

Every method takes `ref` (a branch, tag or commit id). An error response throws `GitsheetsApiError`; switch on its `code`.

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

- **Who may call is yours to decide**, through `authorize(request, action)`: return an actor or throw to refuse. Without one, the **local authorize** treats the caller as one trusted local person, and so it answers only requests whose `Host` is `localhost`, `127.0.0.1` or `[::1]`. `serve` listens on `127.0.0.1` and refuses another address unless you pass `--allow-remote`; even then, it still answers loopback `Host` headers only.
- An application that serves anyone else supplies its own `authorize`:

  ```typescript
  await app.register(gitsheetsApi, {
    prefix: '/api/data',
    backend: localBackend(),
    authorize: async (request, action) => {
      const user = await signedInUser(request); // your session lookup
      if (user) return { kind: 'person', slug: user.slug };
      if (action === 'read') return { kind: 'anonymous' };
      throw Object.assign(new Error('sign in'), { status: 401 });
    },
  });
  ```

- **Server errors say little.** A `5xx` response's `detail` is a generic sentence (its `code` is exact), and the full error goes to the server log, since a library message can name a path on disk. `exposeErrors: true` puts the message in the response, for development; the Vite plugin turns it on in the dev server.
- No CORS handling is registered: add it in your own scope if another origin calls the API.

### Trying your app from a phone during development

The local authorize refuses the phone's request (its `Host` is your machine's network address). Keep the default and give the dev server an explicit `authorize` for this, such as reads only:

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

## Specification

The full contract, including the write and submission routes still to come, is [specs/api/http.md](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/api/http.md).

## License

Apache-2.0
