// A record's title is the record's content, and a problem may name a record the
// caller cannot read: specs/api/http.md § Validation issues.

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { gitsheetsApi, localAuthorize, localBackend } from '../src/index.js';
import { makeWriteFixture, multipart, type WriteFixture } from './write-fixture.js';

let fx: WriteFixture;
let app: FastifyInstance;

beforeEach(async () => {
  fx = await makeWriteFixture();
  await fx.repo.transact({ message: 'titles' }, async (tx) => {
    const file = '.gitsheets/places.toml';
    const config = (await fx.git('show', `HEAD:${file}`)).replace('[gitsheet]', "[gitsheet]\ntitle = '${{ name }}'");
    await tx.writeFile(file, config);
  });
  app = Fastify();
  await app.register(gitsheetsApi, { backend: localBackend({ gitDir: fx.gitDir }), authorize: localAuthorize } as never);
  await app.ready();
});
afterEach(async () => {
  await app?.close();
  await fx?.cleanup();
});

it("a refused attachment's response holds the record's title nowhere", async () => {
  const sheet = await fx.repo.openSheet('places');
  const [record] = await sheet.queryAll();
  const path = await sheet.pathForRecord(record!);
  await sheet.patch({ slug: record!['slug'] as string }, { name: 'Secret Name' });
  // The library does know it: what follows is the API holding it back.
  await expect(sheet.setAttachment(path, 'a.png', 'not a png')).rejects.toMatchObject({ issues: [{ title: 'Secret Name' }] });

  const mp = multipart(
    { changes: [{ op: 'patch', sheet: 'places', path, patch: {}, attachments: { 'a.png': 'f' } }] },
    [{ part: 'f', bytes: new TextEncoder().encode('not a png'), type: 'image/png' }],
  );
  for (const url of ['/v0/records', '/v0/submissions']) {
    const res = await app.inject({ method: 'POST', url, headers: { host: 'localhost', 'content-type': mp.contentType }, payload: mp.body });
    if (url === '/v0/records' && res.statusCode === 403) continue; // not a direct sheet
    expect(res.statusCode, res.body).toBe(415);
    expect(JSON.parse(res.body)).toMatchObject({ issues: [{ path: ['a.png'] }], detail: expect.stringContaining(path) });
    expect(res.body).not.toContain('Secret Name');
  }
});
