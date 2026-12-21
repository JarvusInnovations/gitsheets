// The write half over real sockets: the client's write methods end to end,
// through createNodeHandler under node:http and Express, the Vite plugin's
// dev server and `serve`, each carrying multipart writes.
// See specs/api/http.md § Exports, § Mounting outside Fastify.

import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import express from 'express';
import { createServer as createViteServer } from 'vite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { serve } from '../src/cli.js';
import { createClient, GitsheetsApiError } from '../src/client.js';
import { localAuthorize, localBackend } from '../src/index.js';
import { createNodeHandler } from '../src/node.js';
import { gitsheetsApiVite } from '../src/vite.js';
import { exifJpeg, exifJpegStripped, FAKE_GPS, makeWriteFixture, png, type WriteFixture } from './write-fixture.js';

const PREFIX = '/api/gitsheets';

let fx: WriteFixture;

beforeEach(async () => {
  fx = await makeWriteFixture();
});

afterEach(async () => {
  await fx?.cleanup();
});

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://localhost:${(server.address() as AddressInfo).port}`;
}

async function stop(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
}

/**
 * The first consumer's flow, through the client: the public suggests a place
 * with a photo, a maintainer reviews and accepts it, rejects another, and
 * writes directly.
 */
async function roundTrip(base: string): Promise<void> {
  const api = createClient({ baseUrl: `${base}${PREFIX}` });
  const photo = await exifJpeg();

  const made = await api.submit(
    {
      message: 'Suggest a spring',
      changes: [{ op: 'upsert', sheet: 'places', record: { slug: 's1', kind: 'water', name: 'Spring' }, attachments: { 'photo.jpg': 'file0' } }],
    },
    { files: { file0: new Blob([photo as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' }) }, idempotencyKey: 'suggest-1' },
  );
  expect(made.created).toBe(true);
  const sub = made.submission!;
  expect(sub).toMatchObject({ status: 'open', subject: 'Suggest a spring', sheets: ['places'] });
  // A retry with the key returns it.
  const again = await api.submit({ changes: [{ op: 'upsert', sheet: 'tips', record: { id: 'x' } }] }, { idempotencyKey: 'suggest-1' });
  expect(again).toEqual({ submission: sub, created: false });

  const other = (await api.submit({ changes: [{ op: 'upsert', sheet: 'tips', record: { id: 't1' } }] })).submission!;
  const list = await api.submissions();
  expect(list.total).toBe(2);
  expect(list.submissions.map((s) => s.id).sort()).toEqual([sub.id, other.id].sort());

  const detail = await api.submission(sub.id);
  expect(detail.check).toMatchObject({ ok: true });
  expect(detail.changes[0]).toMatchObject({ path: 'water/s1', status: 'added', attachments: [{ name: 'photo.jpg', status: 'added' }] });

  const accepted = await api.accept(sub.id, { message: 'Welcome the spring' });
  expect(accepted).toMatchObject({ id: sub.id, status: 'accepted', target: 'refs/heads/main' });
  const c = (await fx.repo.readCommit(accepted.commit))!;
  expect(c.parents).toHaveLength(2);
  expect(c.subject).toBe('Welcome the spring');
  const stored = await api.attachment('places', 'water/s1', 'photo.jpg');
  // The library stripped it: no fake GPS, orientation kept in a minimal Exif block.
  expect(Buffer.from(stored.bytes).includes(FAKE_GPS)).toBe(false);
  expect(Buffer.from(stored.bytes).equals(Buffer.from(exifJpegStripped()))).toBe(true);

  expect(await api.reject(other.id, { reason: 'test' })).toEqual({ id: other.id, status: 'rejected' });
  expect((await api.submissions()).total).toBe(0);

  // A direct write with a file, then a refusal as a GitsheetsApiError.
  const wrote = await api.write(
    { changes: [{ op: 'upsert', sheet: 'notes', record: { id: 'n2' }, attachments: { 'a.png': 'f' } }] },
    { files: { f: { bytes: await png(), type: 'image/png' } } },
  );
  expect(wrote.changes).toEqual([{ sheet: 'notes', path: 'n2', action: 'create' }]);
  expect(await fx.tip()).toBe(wrote.commit);
  const err = await api.accept(other.id).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(GitsheetsApiError);
  expect((err as GitsheetsApiError).code).toBe('submission_not_found');
  const bad = await api.write({ changes: [{ op: 'upsert', sheet: 'places', record: { slug: 'x', kind: 'water', name: 'X' } }] }).catch((e: unknown) => e);
  expect((bad as GitsheetsApiError).status).toBe(403);
}

describe('the write half over each adapter', () => {
  it('createNodeHandler under node:http', async () => {
    const handler = await createNodeHandler({ authorize: localAuthorize, prefix: PREFIX, backend: localBackend({ gitDir: fx.gitDir }) });
    const server = createServer((req, res) => handler(req, res));
    try {
      await roundTrip(await listen(server));
    } finally {
      await stop(server);
      await handler.close();
    }
  });

  it('createNodeHandler: an anonymous actor submits but cannot accept or reject; a malformed actor is refused', async () => {
    const handler = await createNodeHandler({
      prefix: PREFIX,
      backend: localBackend({ gitDir: fx.gitDir }),
      authorize: async (request) => (request.headers['x-actor'] === 'none' ? (undefined as never) : { kind: 'anonymous' }),
    });
    const server = createServer((req, res) => handler(req, res));
    try {
      const api = createClient({ baseUrl: `${await listen(server)}${PREFIX}` });
      const sub = (await api.submit({ changes: [{ op: 'upsert', sheet: 'tips', record: { id: 't1' } }] })).submission!;
      await expect(api.accept(sub.id)).rejects.toMatchObject({ status: 403, code: 'not_authorized' });
      await expect(api.reject(sub.id)).rejects.toMatchObject({ status: 403, code: 'not_authorized' });
      await expect(api.submissions({ headers: { 'x-actor': 'none' } })).rejects.toMatchObject({ status: 500, code: 'internal_error' });
      expect((await api.submission(sub.id)).status).toBe('open');
    } finally {
      await stop(server);
      await handler.close();
    }
  });

  it('createNodeHandler in Express, ahead of express.json()', async () => {
    const handler = await createNodeHandler({ authorize: localAuthorize, prefix: PREFIX, backend: localBackend({ gitDir: fx.gitDir }) });
    const app = express();
    app.use(handler);
    app.use(express.json());
    app.post('/host', (req, res) => {
      res.json({ host: req.body });
    });
    const server = createServer(app);
    try {
      const base = await listen(server);
      await roundTrip(base);
      // The host's own JSON route still parses its body.
      const host = await fetch(`${base}/host`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' });
      expect(await host.json()).toEqual({ host: { a: 1 } });
    } finally {
      await stop(server);
      await handler.close();
    }
  });

  it('the Vite plugin in the dev server', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'gitsheets-api-vite-write-'));
    await writeFile(join(scratch, 'index.html'), '<!doctype html><title>t</title>\n');
    const vite = await createViteServer({
      configFile: false,
      root: scratch,
      cacheDir: join(scratch, '.vite'),
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [gitsheetsApiVite({ prefix: PREFIX, gitDir: fx.gitDir })],
    });
    try {
      await vite.listen();
      await roundTrip(`http://localhost:${(vite.httpServer!.address() as AddressInfo).port}`);
    } finally {
      await vite.close();
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('serve', async () => {
    const served = await serve({ port: 0, host: '127.0.0.1', prefix: PREFIX, allowRemote: false, binding: { gitDir: fx.gitDir } });
    try {
      await roundTrip(served.url.slice(0, -PREFIX.length).replace('127.0.0.1', 'localhost'));
    } finally {
      await served.close();
    }
  });
});
