// The falsifier for the adapter design (plans/gitsheets-api-read.md, first
// Validation item): a Fastify 5 instance, with one encapsulated plugin
// registered at a prefix, mounted in a host's middleware chain through
// `fastify.routing(req, res)` after `ready()`. Exercised over real sockets in
// a Vite dev server, in Express, and in a bare `node:http` connect-style
// chain. Synthetic data only.
//
// This file deliberately uses no gitsheets-api code: it proves the mechanism
// the adapters are built on, independently of them.

import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import multipart from '@fastify/multipart';
import express from 'express';
import Fastify, { type FastifyInstance, type FastifyPluginAsync } from 'fastify';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const PREFIX = '/api/probe';

type Next = (err?: unknown) => void;
type Handler = (req: IncomingMessage, res: ServerResponse, next?: Next) => void;

// The encapsulated plugin under test: its own multipart parser, not-found
// handler and error handler, none wrapped with fastify-plugin.
const probe: FastifyPluginAsync = async (app) => {
  await app.register(multipart, { limits: { fileSize: 64 * 1024 * 1024 } });

  app.setNotFoundHandler((request, reply) => {
    void reply.code(404).send({ code: 'route_not_found', url: request.url });
  });
  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, _request, reply) => {
    void reply.code(err.statusCode ?? 500).send({ code: err.code ?? 'internal_error', message: err.message });
  });

  app.get('/v0/ping', async (request) => ({ ok: true, url: request.url, rawUrl: request.raw.url }));

  app.post('/v0/upload', async (request) => {
    const parts: Array<{ field: string; kind: 'file' | 'field'; size: number; sha256: string; value?: string }> = [];
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        const hash = createHash('sha256');
        let size = 0;
        for await (const chunk of part.file) {
          hash.update(chunk as Buffer);
          size += (chunk as Buffer).length;
        }
        parts.push({ field: part.fieldname, kind: 'file', size, sha256: hash.digest('hex') });
      } else {
        const value = String(part.value);
        parts.push({
          field: part.fieldname,
          kind: 'field',
          size: value.length,
          sha256: createHash('sha256').update(value).digest('hex'),
          value,
        });
      }
    }
    return { parts };
  });

  app.post('/v0/json', async (request) => ({ body: request.body }));
};

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(probe, { prefix: PREFIX });
  await app.ready();
  return app;
}

/**
 * The smallest adapter: requests under the prefix go to `fastify.routing`,
 * everything else to `next()`. When a host mounted it at a path, connect and
 * Express strip that path from `req.url` and keep the original in
 * `req.originalUrl`; Fastify routes on `req.url`, so the adapter restores it.
 */
function mount(app: FastifyInstance, opts: { restoreUrl: boolean } = { restoreUrl: true }): Handler {
  return (req, res, next) => {
    const original = (req as IncomingMessage & { originalUrl?: string }).originalUrl;
    if (opts.restoreUrl && typeof original === 'string') req.url = original;
    const url = req.url ?? '/';
    if (url === PREFIX || url.startsWith(`${PREFIX}/`) || url.startsWith(`${PREFIX}?`)) {
      app.routing(req, res);
      return;
    }
    if (next) next();
    else {
      res.statusCode = 404;
      res.end('host 404');
    }
  };
}

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

const BIG = randomBytes(5 * 1024 * 1024 + 123); // a few MiB, odd length
const BIG_SHA = createHash('sha256').update(BIG).digest('hex');

async function uploadBig(base: string): Promise<{ status: number; body: unknown }> {
  const form = new FormData();
  form.append('changes', JSON.stringify({ changes: [{ op: 'upsert' }] }));
  form.append('file0', new Blob([BIG], { type: 'application/octet-stream' }), 'big.bin');
  const res = await fetch(`${base}${PREFIX}/v0/upload`, { method: 'POST', body: form });
  return { status: res.status, body: await res.json() };
}

/** The assertions every host must pass. */
function sharedCases(getBase: () => string, outside: { path: string; status: number; text?: string }): void {
  it('serves a GET under the prefix as JSON, and the plugin sees the full URL', async () => {
    const res = await fetch(`${getBase()}${PREFIX}/v0/ping?x=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await res.json()).toEqual({ ok: true, url: `${PREFIX}/v0/ping?x=1`, rawUrl: `${PREFIX}/v0/ping?x=1` });
  });

  it('answers HEAD on a GET route with headers and no body', async () => {
    const res = await fetch(`${getBase()}${PREFIX}/v0/ping`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await res.text()).toBe('');
  });

  it("answers an unknown path under the prefix from the plugin's not-found handler", async () => {
    const res = await fetch(`${getBase()}${PREFIX}/v0/nope`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: 'route_not_found', url: `${PREFIX}/v0/nope` });
  });

  it('leaves a path outside the prefix to the host', async () => {
    const res = await fetch(`${getBase()}${outside.path}`);
    expect(res.status).toBe(outside.status);
    if (outside.text !== undefined) expect(await res.text()).toContain(outside.text);
  });

  it('does not treat a sibling path that shares the prefix string as under it', async () => {
    const res = await fetch(`${getBase()}${PREFIX}x/v0/ping`);
    expect(res.headers.get('content-type') ?? '').not.toMatch(/^application\/json/);
  });

  it('streams a multipart body with a multi-MiB file part to @fastify/multipart intact', async () => {
    const { status, body } = await uploadBig(getBase());
    expect(status).toBe(200);
    expect(body).toEqual({
      parts: [
        expect.objectContaining({ field: 'changes', kind: 'field' }),
        { field: 'file0', kind: 'file', size: BIG.length, sha256: BIG_SHA },
      ],
    });
  });

  it('parses a JSON body when nothing upstream read it', async () => {
    const res = await fetch(`${getBase()}${PREFIX}/v0/json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ body: { a: 1 } });
  });
}

describe('falsifier: fastify.routing mounted in a Vite dev server (configureServer)', () => {
  let scratch: string;
  let vite: ViteDevServer;
  let fastify: FastifyInstance;
  let base = '';

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'gitsheets-api-vite-'));
    await mkdir(join(scratch, 'public'));
    await writeFile(join(scratch, 'public', 'hello.txt'), 'hello from vite\n');
    await writeFile(join(scratch, 'index.html'), '<!doctype html><title>t</title><p>vite</p>\n');
    fastify = await buildApp();
    vite = await createViteServer({
      configFile: false,
      root: scratch,
      cacheDir: join(scratch, '.vite'),
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null },
      plugins: [
        {
          name: 'probe-mount',
          configureServer(server) {
            // Registered directly (not in a returned post-hook), so it runs
            // ahead of Vite's own middlewares, as the real Vite plugin does.
            server.middlewares.use(mount(fastify));
          },
        },
      ],
    });
    await vite.listen();
    const address = vite.httpServer!.address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await vite?.close();
    await fastify?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  sharedCases(() => base, { path: '/hello.txt', status: 200, text: 'hello from vite' });

  it('still serves the app shell outside the prefix', async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<p>vite</p>');
  });

  it('when mounted at a path, connect strips it; restoring originalUrl keeps routing intact', async () => {
    // A second Vite server whose plugin mounts with a path argument.
    const v2 = await createViteServer({
      configFile: false,
      root: scratch,
      cacheDir: join(scratch, '.vite2'),
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [
        {
          name: 'probe-mount-at-path',
          configureServer(server) {
            server.middlewares.use(PREFIX, mount(fastify));
          },
        },
      ],
    });
    try {
      await v2.listen();
      const { port } = v2.httpServer!.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}${PREFIX}/v0/ping`);
      // connect sets req.originalUrl, so the full URL is recovered.
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ url: `${PREFIX}/v0/ping` });
    } finally {
      await v2.close();
    }
  });
});

describe('falsifier: fastify.routing mounted in Express', () => {
  let fastify: FastifyInstance;
  let server: Server;
  let base = '';

  beforeAll(async () => {
    fastify = await buildApp();
    const app = express();
    app.use(mount(fastify));
    app.get('/outside', (_req, res) => {
      res.type('text/plain').send('express route');
    });
    server = createServer(app);
    base = await listen(server);
  });

  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    await fastify?.close();
  });

  sharedCases(() => base, { path: '/outside', status: 200, text: 'express route' });

  it('mounted at a path (app.use(prefix, h)): req.url is stripped, the adapter must restore originalUrl', async () => {
    const appA = express();
    appA.use(PREFIX, mount(fastify, { restoreUrl: false }));
    const appB = express();
    appB.use(PREFIX, mount(fastify, { restoreUrl: true }));
    const sA = createServer(appA);
    const sB = createServer(appB);
    try {
      const a = await listen(sA);
      const b = await listen(sB);
      // Without restoring, the stripped URL ('/v0/ping') is outside the prefix:
      // the request falls through to Express's own 404.
      const ra = await fetch(`${a}${PREFIX}/v0/ping`);
      expect(ra.status).toBe(404);
      expect(ra.headers.get('content-type') ?? '').not.toMatch(/^application\/json/);
      const rb = await fetch(`${b}${PREFIX}/v0/ping`);
      expect(rb.status).toBe(200);
      expect(await rb.json()).toMatchObject({ url: `${PREFIX}/v0/ping` });
    } finally {
      sA.closeAllConnections();
      sB.closeAllConnections();
      await new Promise<void>((r) => sA.close(() => r()));
      await new Promise<void>((r) => sB.close(() => r()));
    }
  });

  it('a host body parser ahead of the mount drains a JSON body: Fastify then waits on a stream that never ends', async () => {
    const app = express();
    app.use(express.json());
    app.use(mount(fastify));
    const s = createServer(app);
    try {
      const b = await listen(s);
      const res = await fetch(`${b}${PREFIX}/v0/json`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ a: 1 }),
        signal: AbortSignal.timeout(1500),
      }).then(
        (r) => ({ status: r.status }),
        (err: Error) => ({ error: err.name }),
      );
      // The documented failure. Unguarded it is a hang (no response at all),
      // which is why the real adapter must detect a consumed body itself.
      expect(res).toEqual({ error: 'TimeoutError' });
    } finally {
      s.closeAllConnections();
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it('a host JSON parser does not touch a multipart body: the upload still arrives intact', async () => {
    const app = express();
    app.use(express.json());
    app.use(mount(fastify));
    const s = createServer(app);
    try {
      const b = await listen(s);
      const { status, body } = await uploadBig(b);
      expect(status).toBe(200);
      expect(body).toMatchObject({ parts: [{ field: 'changes' }, { field: 'file0', size: BIG.length, sha256: BIG_SHA }] });
    } finally {
      s.closeAllConnections();
      await new Promise<void>((r) => s.close(() => r()));
    }
  });
});

describe('falsifier: fastify.routing in a bare node:http connect-style chain', () => {
  let fastify: FastifyInstance;
  let server: Server;
  let base = '';

  beforeAll(async () => {
    fastify = await buildApp();
    const handler = mount(fastify);
    server = createServer((req, res) => {
      handler(req, res, () => {
        res.statusCode = 418;
        res.setHeader('content-type', 'text/plain');
        res.end('host fallthrough');
      });
    });
    base = await listen(server);
  });

  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    await fastify?.close();
  });

  sharedCases(() => base, { path: '/elsewhere', status: 418, text: 'host fallthrough' });
});
