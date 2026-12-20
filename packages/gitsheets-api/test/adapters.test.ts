// The adapters over real sockets: createNodeHandler under node:http and
// Express, the Vite plugin in Vite's dev server, each giving the same answers
// as the plugin through inject(); the two caveats the falsifier pinned; and
// the client's read methods round-tripping every read route.
// See specs/api/http.md § Exports, § Mounting outside Fastify.

import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import express from 'express';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { serve, type Served } from '../src/cli.js';
import { createClient, GitsheetsApiError } from '../src/client.js';
import { gitsheetsApi, localAuthorize, localBackend } from '../src/index.js';
import { LOCAL_AUTHORIZE_NOTICE } from '../src/auth.js';
import { createNodeHandler, type NodeHandler } from '../src/node.js';
import { gitsheetsApiVite } from '../src/vite.js';
import { makeFixture, PHOTO, type Fixture } from './fixture.js';

const PREFIX = '/api/gitsheets';

let fx: Fixture;
let reference: FastifyInstance;

const URLS = [
  '/v0/health',
  '/v0/refs/v1',
  '/v0/sheets',
  '/v0/sheets/places/records?sort=-rank&perPage=2&page=2',
  '/v0/sheets/places/records?format=ndjson&filter=kind%3Dwater',
  '/v0/sheets/places/records?format=csv',
  '/v0/sheets/places/records?format=geojson',
  '/v0/sheets/places/records/water/w1',
  '/v0/sheets/places/records/water/w1/attachments/photo.jpg',
  '/v0/sheets/places/records?filter=colour%3Dred',
  '/v0/sheets/nope/records',
  '/v0/nope',
  '/v0/openapi.json',
];

const HEADERS = ['content-type', 'cache-control', 'etag', 'gitsheets-commit', 'gitsheets-total-count', 'content-disposition'];

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://localhost:${(server.address() as AddressInfo).port}`;
}

async function stop(server: Server | undefined): Promise<void> {
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
}

/** Every URL answers over the socket exactly as through inject(). */
async function sameAsInject(base: string): Promise<void> {
  for (const url of URLS) {
    const want = await reference.inject({ url: `${PREFIX}${url}`, headers: { host: 'localhost' } });
    const got = await fetch(`${base}${PREFIX}${url}`);
    const body = new Uint8Array(await got.arrayBuffer());
    expect(got.status, url).toBe(want.statusCode);
    expect(body, url).toEqual(new Uint8Array(want.rawPayload));
    for (const h of HEADERS) expect(got.headers.get(h) ?? undefined, `${url} ${h}`).toBe(want.headers[h] as string | undefined);
  }
}

beforeAll(async () => {
  fx = await makeFixture();
  reference = Fastify();
  await reference.register(gitsheetsApi, { authorize: localAuthorize, prefix: PREFIX, backend: localBackend({ gitDir: fx.gitDir }) });
  await reference.ready();
});

afterAll(async () => {
  await reference?.close();
  await fx?.cleanup();
});

describe('createNodeHandler under node:http', () => {
  let handler: NodeHandler;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    handler = await createNodeHandler({ authorize: localAuthorize, prefix: PREFIX, backend: localBackend({ gitDir: fx.gitDir }) });
    server = createServer((req, res) =>
      handler(req, res, () => {
        res.statusCode = 418;
        res.end('host fallthrough');
      }),
    );
    base = await listen(server);
  });

  afterAll(async () => {
    await stop(server);
    await handler?.close();
  });

  it('answers as inject()', async () => {
    await sameAsInject(base);
  });

  it('passes other paths to next(), a sibling path included', async () => {
    for (const path of ['/', '/other', `${PREFIX}x/v0/health`]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(418);
      expect(await res.text()).toBe('host fallthrough');
    }
  });

  it('without next, answers 404 outside the prefix', async () => {
    const bare = createServer((req, res) => handler(req, res));
    try {
      const b = await listen(bare);
      expect((await fetch(`${b}/other`)).status).toBe(404);
      expect((await fetch(`${b}${PREFIX}/v0/health`)).status).toBe(200);
    } finally {
      await stop(bare);
    }
  });

  it('a non-loopback Host is refused by the default local authorize', async () => {
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const { port } = server.address() as AddressInfo;
      import('node:http').then(({ request }) => {
        const req = request({ host: '127.0.0.1', port, path: `${PREFIX}/v0/health`, headers: { host: 'evil.example' } }, (res) => {
          let body = '';
          res.on('data', (c: Buffer) => (body += c.toString()));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on('error', reject);
        req.end();
      }, reject);
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).code).toBe('not_authorized');
  });
});

describe('createNodeHandler in Express', () => {
  let handler: NodeHandler;
  const servers: Server[] = [];

  beforeAll(async () => {
    handler = await createNodeHandler({ authorize: localAuthorize, prefix: PREFIX, backend: localBackend({ gitDir: fx.gitDir }) });
  });

  afterAll(async () => {
    for (const s of servers) await stop(s);
    await handler?.close();
  });

  const serve = async (app: express.Express): Promise<string> => {
    const s = createServer(app);
    servers.push(s);
    return listen(s);
  };

  it('mounted with app.use(handler): answers as inject(), and the host keeps its routes', async () => {
    const app = express();
    app.use(handler);
    app.get('/outside', (_req, res) => void res.type('text/plain').send('express route'));
    const base = await serve(app);
    await sameAsInject(base);
    expect(await (await fetch(`${base}/outside`)).text()).toBe('express route');
  });

  it('mounted at the prefix with app.use(prefix, handler): the stripped URL is restored', async () => {
    const app = express();
    app.use(PREFIX, handler);
    const base = await serve(app);
    await sameAsInject(base);
  });

  it('a host body parser ahead of the adapter is a 400 request_invalid, not a hang', async () => {
    const app = express();
    app.use(express.json());
    app.use(handler);
    const base = await serve(app);
    const res = await fetch(`${base}${PREFIX}/v0/sheets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ changes: [] }),
      signal: AbortSignal.timeout(5000),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
    const body = (await res.json()) as { code: string; detail: string };
    expect(body.code).toBe('request_invalid');
    expect(body.detail).toMatch(/body parser/);
    // A GET with no body is unaffected by the parser.
    expect((await fetch(`${base}${PREFIX}/v0/health`)).status).toBe(200);
  });

  it('a body nobody read still reaches Fastify (405 for a POST to a read route)', async () => {
    const app = express();
    app.use(handler);
    const base = await serve(app);
    const res = await fetch(`${base}${PREFIX}/v0/sheets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(5000),
    });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, HEAD');
  });
});

describe('gitsheetsApiVite in the Vite dev server', () => {
  let scratch: string;
  let vite: ViteDevServer;
  let base: string;

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'gitsheets-api-vite-'));
    await writeFile(join(scratch, 'index.html'), '<!doctype html><title>t</title><p>vite app</p>\n');
    vite = await createViteServer({
      configFile: false,
      root: scratch,
      cacheDir: join(scratch, '.vite'),
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [gitsheetsApiVite({ prefix: PREFIX, gitDir: fx.gitDir })],
    });
    await vite.listen();
    base = `http://localhost:${(vite.httpServer!.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await vite?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  it('answers as inject() under the prefix', async () => {
    await sameAsInject(base);
  });

  it('leaves the app to Vite outside the prefix', async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('vite app');
  });
});

/** A GET with a given Host header (fetch will not send one). */
function getWithHost(port: number, path: string, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    import('node:http').then(({ request }) => {
      const req = request({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.end();
    }, reject);
  });
}

describe('a phone on the LAN, in development (the README recipe)', () => {
  let scratch: string;
  let vite: ViteDevServer;
  let port: number;

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'gitsheets-api-lan-'));
    await writeFile(join(scratch, 'index.html'), '<!doctype html><title>t</title>\n');
    vite = await createViteServer({
      configFile: false,
      root: scratch,
      cacheDir: join(scratch, '.vite'),
      logLevel: 'silent',
      // The recipe says `host: true`; the test stays on loopback and sends the LAN Host header itself.
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [
        gitsheetsApiVite({
          prefix: PREFIX,
          gitDir: fx.gitDir,
          authorize: async (_request, action) => {
            if (action !== 'read') throw new Error('read-only over the LAN');
            return { kind: 'anonymous' };
          },
        }),
      ],
    });
    await vite.listen();
    port = (vite.httpServer!.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await vite?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  it('an explicit read-only authorize answers a LAN Host; the default still refuses it', async () => {
    const lan = `192.168.1.20:${port}`;
    const res = await getWithHost(port, `${PREFIX}/v0/sheets/places/records?format=geojson`, lan);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).features).toHaveLength(5);
    const handler = await createNodeHandler({ authorize: localAuthorize, prefix: PREFIX, backend: localBackend({ gitDir: fx.gitDir }) });
    const refused = await handler.fastify.inject({ url: `${PREFIX}/v0/health`, headers: { host: lan } });
    expect(refused.statusCode).toBe(403);
    await handler.close();
  });
});

describe('gitsheetsApiVite and exposeErrors', () => {
  // The hooks called with a stand-in server, over a repository that will not open (500 config_missing).
  async function detailIn(hook: 'configureServer' | 'configurePreviewServer', exposeErrors?: boolean): Promise<string> {
    const plugin = gitsheetsApiVite({
      prefix: PREFIX,
      gitDir: join(fx.dir, 'no-such-repo.git'),
      ...(exposeErrors !== undefined ? { exposeErrors } : {}),
    });
    let handler: NodeHandler | undefined;
    const logged: string[] = [];
    const server = { middlewares: { use: (h: NodeHandler) => void (handler = h) }, httpServer: null, config: { logger: { info: (m: string) => void logged.push(m) } } };
    await (plugin[hook] as unknown as (s: typeof server) => Promise<void>)(server);
    const res = await handler!.fastify.inject({ url: `${PREFIX}/v0/sheets`, headers: { host: 'localhost' } });
    await handler!.close();
    expect(res.statusCode).toBe(500);
    // Given no authorize, it uses localAuthorize and says so.
    expect(logged).toEqual([LOCAL_AUTHORIZE_NOTICE]);
    return (JSON.parse(res.body) as { detail: string }).detail;
  }

  it('says nothing about authorize when given one', async () => {
    const plugin = gitsheetsApiVite({ prefix: PREFIX, gitDir: fx.gitDir, authorize: async () => ({ kind: 'anonymous' }) });
    const logged: string[] = [];
    let handler: NodeHandler | undefined;
    const server = { middlewares: { use: (h: NodeHandler) => void (handler = h) }, httpServer: null, config: { logger: { info: (m: string) => void logged.push(m) } } };
    await (plugin.configureServer as unknown as (s: typeof server) => Promise<void>)(server);
    expect(logged).toEqual([]);
    await handler!.close();
  });

  it('is on in the dev server and off in the preview server, unless given', async () => {
    expect(await detailIn('configureServer')).toContain('no-such-repo.git');
    expect(await detailIn('configurePreviewServer')).not.toContain('no-such-repo.git');
    expect(await detailIn('configureServer', false)).not.toContain('no-such-repo.git');
    expect(await detailIn('configurePreviewServer', true)).toContain('no-such-repo.git');
  });
});

describe('what authorize sees: the peer address, in every adapter', () => {
  type Seen = { remoteAddress: string | undefined; ip: string };
  const watcher = () => {
    const seen: Seen[] = [];
    const authorize = async (request: FastifyRequest) => {
      seen.push({ remoteAddress: request.socket.remoteAddress, ip: request.ip });
      return { kind: 'anonymous' as const };
    };
    return { seen, authorize };
  };
  const expectLoopback = (seen: Seen[]) => {
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) {
      expect(s.remoteAddress).toMatch(/^(?:::ffff:)?127\.0\.0\.1$/);
      expect(s.ip).toBe(s.remoteAddress);
    }
  };

  it('the plugin in a host Fastify listening on a socket', async () => {
    const w = watcher();
    const app = Fastify();
    await app.register(gitsheetsApi, { prefix: PREFIX, backend: localBackend({ gitDir: fx.gitDir }), authorize: w.authorize });
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      expect((await fetch(`${url}${PREFIX}/v0/health`)).status).toBe(200);
      expectLoopback(w.seen);
    } finally {
      await app.close();
    }
  });

  it('createNodeHandler under node:http and in Express', async () => {
    const w = watcher();
    const handler = await createNodeHandler({ prefix: PREFIX, backend: localBackend({ gitDir: fx.gitDir }), authorize: w.authorize });
    const plain = createServer((req, res) => handler(req, res));
    const app = express();
    app.use('/api', handler);
    const viaExpress = createServer(app);
    try {
      expect((await fetch(`${await listen(plain)}${PREFIX}/v0/health`)).status).toBe(200);
      expect((await fetch(`${await listen(viaExpress)}${PREFIX}/v0/health`)).status).toBe(200);
      expect(w.seen).toHaveLength(2);
      expectLoopback(w.seen);
    } finally {
      await stop(plain);
      await stop(viaExpress);
      await handler.close();
    }
  });

  it('the Vite plugin in the dev and preview servers', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'gitsheets-api-peer-'));
    await writeFile(join(scratch, 'index.html'), '<!doctype html><title>t</title>\n');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(scratch, 'dist'));
    await writeFile(join(scratch, 'dist', 'index.html'), '<!doctype html><title>t</title>\n');
    const w = watcher();
    const config = {
      configFile: false as const,
      root: scratch,
      cacheDir: join(scratch, '.vite'),
      logLevel: 'silent' as const,
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      preview: { host: '127.0.0.1', port: 0 },
      plugins: [gitsheetsApiVite({ prefix: PREFIX, gitDir: fx.gitDir, authorize: w.authorize })],
    };
    const dev = await createViteServer(config);
    await dev.listen();
    const { preview } = await import('vite');
    const prev = await preview(config);
    try {
      const devPort = (dev.httpServer!.address() as AddressInfo).port;
      const prevPort = (prev.httpServer.address() as AddressInfo).port;
      expect((await fetch(`http://localhost:${devPort}${PREFIX}/v0/health`)).status).toBe(200);
      expect((await fetch(`http://localhost:${prevPort}${PREFIX}/v0/health`)).status).toBe(200);
      expect(w.seen).toHaveLength(2);
      expectLoopback(w.seen);
    } finally {
      await dev.close();
      await new Promise<void>((r) => prev.httpServer.close(() => r()));
      await rm(scratch, { recursive: true, force: true });
    }
  });
});

describe('serve', () => {
  let served: Served;

  beforeAll(async () => {
    served = await serve({ port: 0, host: '127.0.0.1', prefix: PREFIX, allowRemote: false, binding: { gitDir: fx.gitDir } });
  });

  afterAll(async () => {
    await served?.close();
  });

  it('answers as inject()', async () => {
    const base = served.url.slice(0, -PREFIX.length).replace('127.0.0.1', 'localhost');
    await sameAsInject(base);
  });
});

describe('bound to a bare clone', () => {
  let bare: string;
  let vite: ViteDevServer;
  let served: Served;

  beforeAll(async () => {
    await fx.git('branch', 'data', fx.first);
    bare = join(fx.dir, 'adapters-clone.git');
    await promisify(execFile)('git', ['clone', '-q', '--bare', fx.dir, bare]);
    vite = await createViteServer({
      configFile: false,
      root: fx.dir,
      cacheDir: join(fx.dir, '.vite-bare'),
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [gitsheetsApiVite({ prefix: PREFIX, gitDir: bare })],
    });
    await vite.listen();
    served = await serve({ port: 0, host: '127.0.0.1', prefix: '', allowRemote: false, binding: { gitDir: bare, branch: 'data' } });
  });

  afterAll(async () => {
    await vite?.close();
    await served?.close();
  });

  it('the Vite plugin reads as over the checked-out repository', async () => {
    await sameAsInject(`http://localhost:${(vite.httpServer!.address() as AddressInfo).port}`);
  });

  it('serve --branch reads the named branch of the clone', async () => {
    const base = served.url.replace('127.0.0.1', 'localhost');
    expect(served.target).toBe('data');
    expect(await (await fetch(`${base}/v0/health`)).json()).toMatchObject({ branch: 'data', commit: fx.first });
    const records = (await (await fetch(`${base}/v0/sheets/places/records`)).json()) as { total: number };
    expect(records.total).toBe(3);
  });
});

describe('the client', () => {
  let handler: NodeHandler;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    handler = await createNodeHandler({ authorize: localAuthorize, prefix: PREFIX, backend: localBackend({ gitDir: fx.gitDir }) });
    server = createServer((req, res) => handler(req, res));
    base = await listen(server);
  });

  afterAll(async () => {
    await stop(server);
    await handler?.close();
  });

  it('round-trips every read route', async () => {
    const api = createClient({ baseUrl: `${base}${PREFIX}/` });
    expect(await api.health()).toMatchObject({ status: 'ok', branch: 'main', commit: fx.second });
    expect(await api.ref('refs/heads/main')).toEqual({ ref: 'refs/heads/main', commit: fx.second });
    expect(await api.ref('v1')).toEqual({ ref: 'v1', commit: fx.first });
    const sheets = await api.sheets({ ref: 'v1' });
    expect(sheets.commit).toBe(fx.first);
    expect(sheets.sheets.map((s) => s.name)).toEqual(['notes', 'odd', 'places', 'zones']);
    expect(sheets.sheets.find((s) => s.name === 'places')?.geometry).toEqual({ form: 'pair', latitude: 'lat', longitude: 'lng' });

    const page = await api.records<{ name: string }>('places', { filter: ['kind=water'], sort: '-rank', perPage: 1 });
    expect(page).toMatchObject({ total: 2, perPage: 1, records: [{ path: 'water/w2', record: { name: 'Spring A' } }] });
    const nd = await api.recordsNdjson('places', { filter: ['rank>=3'] });
    expect(nd.total).toBe(3);
    expect(nd.commit).toBe(fx.second);
    expect(nd.records).toHaveLength(3);
    const csv = await api.recordsCsv('notes');
    expect(csv.csv.split('\r\n')[0]).toBe('at,id,nested,text');
    const geo = await api.recordsGeojson('places', { ref: 'v1' });
    expect(geo.type).toBe('FeatureCollection');
    expect(geo.features).toHaveLength(3);
    expect(geo.features.find((f) => f.id === 'food/f1')?.geometry).toEqual({ type: 'Point', coordinates: [-75.2, 39.96] });
    expect(geo.commit).toBe(fx.first);

    const one = await api.record('places', 'water/w1');
    expect(one.record).toMatchObject({ slug: 'w1' });
    expect(one.attachments.map((x) => x.name)).toEqual(['photo.jpg', 'readme.txt']);
    const file = await api.attachment('places', 'water/w1', 'photo.jpg');
    expect(file.bytes).toEqual(PHOTO);
    expect(file.hash).toBe(one.attachments[0]!.hash);
    expect(file.mimeType).toBe('image/jpeg');

    const openapi = await api.openapi();
    expect(Object.keys(openapi['paths'] as object)).toContain('/v0/sheets/{sheet}/records/{path}/attachments/{name}');
  });

  it('throws GitsheetsApiError with the problem', async () => {
    const api = createClient({ baseUrl: `${base}${PREFIX}` });
    const err = await api.record('places', 'water/none').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitsheetsApiError);
    expect(err).toMatchObject({ status: 404, code: 'record_not_found' });
    expect((err as GitsheetsApiError).problem.type).toBe('urn:gitsheets:problem:record_not_found');
    await expect(api.records('places', { filter: ['colour=red'] })).rejects.toMatchObject({ code: 'filter_unknown', status: 400 });
    await expect(api.sheets({ ref: 'nope' })).rejects.toMatchObject({ code: 'ref_not_found' });
  });

  it('sends per-call headers over the client\'s own, on every method', async () => {
    const sent: Array<{ url: string; headers: Headers; signal: AbortSignal | null }> = [];
    const fetchSpy: typeof fetch = async (input, init) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers), signal: init?.signal ?? null });
      return fetch(input, init);
    };
    const api = createClient({ baseUrl: `${base}${PREFIX}`, fetch: fetchSpy, headers: { 'x-client': 'c', 'x-both': 'client' } });
    const call = { headers: { 'x-call': 'k', 'x-both': 'call' }, signal: new AbortController().signal };
    await api.health(call);
    await api.openapi(call);
    await api.ref('v1', call);
    await api.sheets(call);
    await api.records('places', call);
    await api.recordsNdjson('places', call);
    await api.recordsCsv('places', call);
    await api.recordsGeojson('places', call);
    await api.record('places', 'water/w1', call);
    await api.attachment('places', 'water/w1', 'photo.jpg', call);
    await api.submissions(call);
    await api.submission('0123456789abcdef0123', call).catch(() => undefined);
    await api.accept('0123456789abcdef0123', call).catch(() => undefined);
    await api.reject('0123456789abcdef0123', call).catch(() => undefined);
    await api.write({ changes: [{ op: 'delete', sheet: 'places', path: 'water/none' }] }, call).catch(() => undefined);
    await api.submit({ changes: [{ op: 'delete', sheet: 'places', path: 'water/none' }] }, { ...call, idempotencyKey: 'k' }).catch(() => undefined);
    expect(sent).toHaveLength(16);
    for (const s of sent) {
      expect([s.url, s.headers.get('x-client'), s.headers.get('x-call'), s.headers.get('x-both')]).toEqual([s.url, 'c', 'k', 'call']);
      expect(s.signal).toBe(call.signal);
    }
    // The call's headers are its own: the next call does not carry them.
    await api.health();
    expect(sent.at(-1)!.headers.get('x-call')).toBeNull();
    expect(sent.at(-1)!.headers.get('x-both')).toBe('client');
  });
});
