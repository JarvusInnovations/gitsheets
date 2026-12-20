// The plugin's scope: authorize (deny by default, refusals stop the
// request), the local authorize, host isolation, two registrations, and the
// local backend over a bare clone. See specs/api/http.md § The plugin,
// § Authorize and Actor, § Where the repository comes from.

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { gateway, isLocalRequest, isLoopbackAddress, isLoopbackHost, isSameOrigin, localAuthorize, parseHost } from '../src/auth.js';
import { gitsheetsApi, localBackend, type Actor, type Authorize, type Backend } from '../src/index.js';
import { createNodeHandler } from '../src/node.js';
import { makeFixture, type Fixture } from './fixture.js';

const exec = promisify(execFile);

let a: Fixture;
let b: Fixture;

beforeAll(async () => {
  [a, b] = await Promise.all([makeFixture({ label: 'A' }), makeFixture({ label: 'B' })]);
});

afterAll(async () => {
  await a?.cleanup();
  await b?.cleanup();
});

/** A backend whose every method is a spy over the real one. */
function spied(gitDir: string): { backend: Backend; calls: () => number } {
  const real = localBackend({ gitDir });
  const spies = {
    binding: vi.fn(() => real.binding()),
    resolve: vi.fn((ref?: string) => real.resolve(ref)),
    sheets: vi.fn((c: string) => real.sheets(c)),
    records: vi.fn((c: string, s: string, f?: never) => real.records(c, s, f)),
    record: vi.fn((c: string, s: string, p: string) => real.record(c, s, p)),
    attachment: vi.fn((c: string, s: string, p: string, n: string) => real.attachment(c, s, p, n)),
    inspect: vi.fn((...args: Parameters<Backend['inspect']>) => real.inspect(...args)),
    write: vi.fn((...args: Parameters<Backend['write']>) => real.write(...args)),
    submit: vi.fn((...args: Parameters<Backend['submit']>) => real.submit(...args)),
    submissions: vi.fn((...args: Parameters<Backend['submissions']>) => real.submissions(...args)),
    lookup: vi.fn((id: string) => real.lookup(id)),
    submission: vi.fn((id: string) => real.submission(id)),
    accept: vi.fn((...args: Parameters<Backend['accept']>) => real.accept(...args)),
    reject: vi.fn((...args: Parameters<Backend['reject']>) => real.reject(...args)),
  };
  const calls = (): number => Object.values(spies).reduce((n, s) => n + s.mock.calls.length, 0);
  return { backend: spies as unknown as Backend, calls };
}

describe('authorize', () => {
  it('runs once per request with the route action, and the handler sees the actor', async () => {
    const authorize = vi.fn<Authorize>(async () => ({ kind: 'person', slug: 'jane' }));
    const app = Fastify();
    await app.register(gitsheetsApi, { backend: localBackend({ gitDir: a.gitDir }), authorize });
    const res = await app.inject({ url: '/v0/sheets', headers: { host: 'example.org' } });
    expect(res.statusCode).toBe(200);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(authorize.mock.calls[0]![1]).toBe('read');
    await app.close();
  });

  it('a refusal stops the request: no backend call, no handler', async () => {
    const { backend, calls } = spied(a.gitDir);
    const app = Fastify();
    await app.register(gitsheetsApi, {
      backend,
      authorize: async () => {
        throw new Error('no entry');
      },
    });
    for (const url of ['/v0/health', '/v0/sheets', '/v0/sheets/places/records', '/v0/sheets/places/records/water/w1']) {
      const res = await app.inject({ url, headers: { host: 'localhost' } });
      expect(res.statusCode, url).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({ code: 'not_authorized', status: 403, detail: 'no entry' });
      expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    }
    expect(calls()).toBe(0);
    await app.close();
  });

  it('a thrown value with status 401 is 401', async () => {
    const app = Fastify();
    await app.register(gitsheetsApi, {
      backend: localBackend({ gitDir: a.gitDir }),
      authorize: async () => {
        throw Object.assign(new Error('sign in'), { status: 401 });
      },
    });
    const res = await app.inject({ url: '/v0/sheets', headers: { host: 'localhost' } });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body).code).toBe('not_authorized');
    await app.close();
  });

  it('an actor that breaks the slug rules is the hook\'s bug: 500 internal_error', async () => {
    for (const actor of [
      { kind: 'person' },
      { kind: 'person', slug: 'a b' },
      { kind: 'agent', slug: 'bot', grantId: 'x\ny' },
      { kind: 'anonymous', slug: 'x' },
      { kind: 'robot', slug: 'x' },
      null,
    ]) {
      const { backend, calls } = spied(a.gitDir);
      const app = Fastify();
      await app.register(gitsheetsApi, { backend, authorize: async () => actor as Actor });
      const res = await app.inject({ url: '/v0/sheets', headers: { host: 'localhost' } });
      expect(res.statusCode, JSON.stringify(actor)).toBe(500);
      const body = JSON.parse(res.body);
      expect(body.code).toBe('internal_error');
      expect(calls()).toBe(0);
      await app.close();
    }
  });

  it('deny by default: a route that declares no action is refused before its handler runs', async () => {
    const handler = vi.fn(async () => ({ ran: true }));
    const authorize = vi.fn<Authorize>(async () => ({ kind: 'person', slug: 'jane' }));
    const app = Fastify();
    app.addHook('onRequest', gateway(authorize, (_request, reply, err) => void reply.code(403).send({ refused: String(err) })));
    app.get('/undeclared', handler);
    app.get('/declared', { config: { gitsheetsAction: 'read' } }, handler);
    const refused = await app.inject({ url: '/undeclared' });
    expect(refused.statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect((await app.inject({ url: '/declared' })).statusCode).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    await app.close();
  });
});

describe('the local authorize', () => {
  const request = (headers: Record<string, string>, remoteAddress: string | undefined = '127.0.0.1'): FastifyRequest =>
    ({ headers, socket: { remoteAddress } }) as unknown as FastifyRequest;

  it('is one trusted local person on a loopback Host', async () => {
    for (const host of ['localhost', 'localhost:5173', '127.0.0.1', '127.0.0.1:8484', '[::1]', '[::1]:80', 'LOCALHOST']) {
      await expect(localAuthorize(request({ host }), 'read')).resolves.toEqual({ kind: 'person', slug: 'local' });
    }
  });

  it('refuses a non-loopback Host, through the plugin too', async () => {
    for (const host of ['example.org', 'evil.localhost.example', '10.0.0.1:8484', '127.0.0.2', '']) {
      await expect(localAuthorize(request({ host }), 'read'), host).rejects.toThrow();
    }
    await expect(localAuthorize(request({}), 'read')).rejects.toThrow();
    const app = Fastify();
    await app.register(gitsheetsApi, { authorize: localAuthorize, backend: localBackend({ gitDir: a.gitDir }) });
    const res = await app.inject({ url: '/v0/health', headers: { host: 'rebound.example:8484' } });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('not_authorized');
    expect((await app.inject({ url: '/v0/health', headers: { host: 'localhost:8484' } })).statusCode).toBe(200);
    await app.close();
  });

  it('refuses a peer that is not on this machine, whatever Host it sends', async () => {
    for (const peer of ['192.168.1.20', '10.0.0.1', '::ffff:192.168.1.20', 'fe80::1', '128.0.0.1']) {
      await expect(localAuthorize(request({ host: 'localhost' }, peer), 'read'), peer).rejects.toThrow(/this machine/);
    }
    const noPeer = { headers: { host: 'localhost' }, socket: {} } as unknown as FastifyRequest;
    await expect(localAuthorize(noPeer, 'read')).rejects.toThrow(/this machine/);
    for (const peer of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) {
      await expect(localAuthorize(request({ host: 'localhost' }, peer), 'write'), peer).resolves.toMatchObject({ slug: 'local' });
    }
    // Through the plugin: inject() from another address with a loopback Host.
    const app = Fastify();
    await app.register(gitsheetsApi, { authorize: localAuthorize, backend: localBackend({ gitDir: a.gitDir }) });
    const res = await app.inject({ url: '/v0/health', headers: { host: 'localhost' }, remoteAddress: '192.168.1.20' });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'not_authorized' });
    expect((await app.inject({ url: '/v0/health', headers: { host: 'localhost' } })).statusCode).toBe(200);
    await app.close();
  });

  it('exports its checks over plain facts', () => {
    expect(parseHost('LocalHost:5173')).toEqual({ name: 'localhost', port: '5173' });
    expect(parseHost('[::1]')).toEqual({ name: '[::1]', port: '' });
    expect(parseHost('a:b:c')).toBeNull();
    expect(isLoopbackHost('127.0.0.1:8484')).toBe(true);
    expect(isLoopbackHost('example.org')).toBe(false);
    expect(isLoopbackHost(undefined)).toBe(false);
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('127.0.0.256')).toBe(false);
    expect(isLoopbackAddress('192.168.0.1')).toBe(false);
    expect(isSameOrigin('http://localhost:5173', 'localhost:5173')).toBe(true);
    expect(isSameOrigin('http://localhost', 'localhost')).toBe(true);
    expect(isSameOrigin('https://localhost', 'localhost')).toBe(false);
    expect(isSameOrigin('null', 'localhost')).toBe(false);
    const local = { remoteAddress: '127.0.0.1', host: 'localhost:5173' };
    expect(isLocalRequest(local, 'accept')).toBe(true);
    expect(isLocalRequest({ ...local, origin: 'https://evil.example' }, 'accept')).toBe(false);
    expect(isLocalRequest({ ...local, origin: 'https://evil.example' }, 'read')).toBe(true);
    expect(isLocalRequest({ ...local, remoteAddress: '192.168.1.20' }, 'read')).toBe(false);
  });

  it('refuses a cross-origin non-read, and allows a same-origin one and any read', async () => {
    const host = 'localhost:5173';
    await expect(localAuthorize(request({ host, origin: 'https://evil.example' }), 'write')).rejects.toThrow(/Cross-origin/);
    await expect(localAuthorize(request({ host, origin: 'http://localhost:3000' }), 'submit')).rejects.toThrow();
    await expect(localAuthorize(request({ host, origin: 'null' }), 'write')).rejects.toThrow();
    await expect(localAuthorize(request({ host, origin: 'http://localhost:5173' }), 'write')).resolves.toMatchObject({ slug: 'local' });
    await expect(localAuthorize(request({ host: 'localhost', origin: 'http://localhost' }), 'accept')).resolves.toMatchObject({ slug: 'local' });
    await expect(localAuthorize(request({ host }), 'write')).resolves.toMatchObject({ slug: 'local' });
    await expect(localAuthorize(request({ host, origin: 'https://evil.example' }), 'read')).resolves.toMatchObject({ slug: 'local' });
  });
});

describe('isolation in a host application', () => {
  let host: FastifyInstance;

  beforeAll(async () => {
    host = Fastify();
    host.setNotFoundHandler((_request, reply) => void reply.code(404).type('text/plain').send('host 404'));
    host.setErrorHandler((_err, _request, reply) => void reply.code(599).type('text/plain').send('host error'));
    host.get('/hello', async () => ({ host: true }));
    host.get('/boom', async () => {
      throw new Error('boom');
    });
    host.post('/echo', async (request) => ({ body: request.body }));
    await host.register(gitsheetsApi, { authorize: localAuthorize, prefix: '/a', backend: localBackend({ gitDir: a.gitDir }) });
    await host.register(gitsheetsApi, { authorize: localAuthorize, prefix: '/b', backend: localBackend({ gitDir: b.gitDir }) });
    await host.ready();
  });

  afterAll(async () => {
    await host?.close();
  });

  it("the plugin's hooks and handlers leave the host's routes alone", async () => {
    // The local authorize would refuse this Host; the host's own routes never see it.
    const res = await host.inject({ url: '/hello', headers: { host: 'example.org' } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ host: true });
    expect((await host.inject({ url: '/elsewhere' })).body).toBe('host 404');
    expect((await host.inject({ url: '/boom' })).statusCode).toBe(599);
    const echo = await host.inject({ method: 'POST', url: '/echo', payload: { x: 1 } });
    expect(JSON.parse(echo.body)).toEqual({ body: { x: 1 } });
    expect(host.hasDecorator('swagger')).toBe(false);
  });

  it('two registrations at two prefixes over two repositories answer side by side', async () => {
    const get = (url: string) => host.inject({ url, headers: { host: 'localhost' } });
    const ra = JSON.parse((await get('/a/v0/sheets/places/records/water/w1')).body);
    const rb = JSON.parse((await get('/b/v0/sheets/places/records/water/w1')).body);
    expect(ra.record.name).toBe('Fountain A (fixed)');
    expect(rb.record.name).toBe('Fountain B (fixed)');
    expect(ra.commit).toBe(a.second);
    expect(rb.commit).toBe(b.second);
    expect(JSON.parse((await get('/a/v0/openapi.json')).body).servers).toEqual([{ url: '/a' }]);
    expect(JSON.parse((await get('/b/v0/openapi.json')).body).servers).toEqual([{ url: '/b' }]);
    expect(Object.keys(JSON.parse((await get('/b/v0/openapi.json')).body).paths)).toHaveLength(12);
    // Each scope's not-found handler answers under its own prefix only.
    expect(JSON.parse((await get('/a/v0/nope')).body).code).toBe('route_not_found');
    expect((await get('/c/v0/health')).body).toBe('host 404');
  });
});

describe('the local backend over a bare clone', () => {
  it('reads as over the checked-out repository, at HEAD\'s branch or a named one, and never fetches or pushes', async () => {
    // A second branch with other content, then a bare clone of the whole repository.
    await a.git('branch', 'data', a.first);
    const bare = join(a.dir, 'clone.git');
    await exec('git', ['clone', '-q', '--bare', a.dir, bare]);
    await exec('git', ['--git-dir', bare, 'remote', 'set-url', 'origin', '/nonexistent/upstream.git']);
    const refsBefore = (await exec('git', ['--git-dir', bare, 'for-each-ref'])).stdout;

    const viaCheckout = Fastify();
    await viaCheckout.register(gitsheetsApi, { authorize: localAuthorize, backend: localBackend({ gitDir: a.gitDir }) });
    const viaBare = Fastify();
    await viaBare.register(gitsheetsApi, { authorize: localAuthorize, backend: localBackend({ gitDir: bare }) });
    const viaBareData = Fastify();
    await viaBareData.register(gitsheetsApi, { authorize: localAuthorize, backend: localBackend({ gitDir: bare, branch: 'data' }) });

    const get = (app: FastifyInstance, url: string) => app.inject({ url, headers: { host: 'localhost' } });
    for (const url of ['/v0/sheets', '/v0/sheets/places/records?format=csv', '/v0/sheets/places/records/water/w1', `/v0/sheets/places/records?ref=v1`]) {
      const x = await get(viaCheckout, url);
      const y = await get(viaBare, url);
      expect(y.statusCode, url).toBe(x.statusCode);
      expect(y.body, url).toBe(x.body);
      expect(y.headers['etag'], url).toBe(x.headers['etag']);
    }
    const health = JSON.parse((await get(viaBareData, '/v0/health')).body);
    expect(health).toMatchObject({ branch: 'data', commit: a.first });
    expect(JSON.parse((await get(viaBareData, '/v0/sheets/places/records')).body).total).toBe(3);

    expect((await exec('git', ['--git-dir', bare, 'for-each-ref'])).stdout).toBe(refsBefore);
    await expect(exec('git', ['--git-dir', bare, 'rev-parse', '--verify', '-q', 'FETCH_HEAD'])).rejects.toThrow();
    await Promise.all([viaCheckout.close(), viaBare.close(), viaBareData.close()]);
  });

  it('binds by GIT_DIR when given no gitDir', async () => {
    const previous = process.env['GIT_DIR'];
    process.env['GIT_DIR'] = b.gitDir;
    try {
      const binding = await localBackend().binding();
      expect(binding).toEqual({ kind: 'local', branch: 'main', submodule: null });
      const tip = await localBackend().resolve();
      expect(tip).toEqual({ ref: 'refs/heads/main', commit: b.second });
    } finally {
      if (previous === undefined) delete process.env['GIT_DIR'];
      else process.env['GIT_DIR'] = previous;
    }
  });
});

describe('an unborn target', () => {
  it('health reports commit null; a read is ref_not_found', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(join(tmpdir(), 'gitsheets-api-unborn-'));
    try {
      await exec('git', ['init', '-q', '-b', 'main', dir]);
      const app = Fastify();
      await app.register(gitsheetsApi, { authorize: localAuthorize, backend: localBackend({ gitDir: join(dir, '.git') }) });
      const health = await app.inject({ url: '/v0/health', headers: { host: 'localhost' } });
      expect(JSON.parse(health.body)).toMatchObject({ branch: 'main', commit: null });
      expect(health.headers['gitsheets-commit']).toBeUndefined();
      const sheets = await app.inject({ url: '/v0/sheets', headers: { host: 'localhost' } });
      expect(sheets.statusCode).toBe(404);
      expect(JSON.parse(sheets.body).code).toBe('ref_not_found');
      await app.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('options', () => {
  it('authorize is required: the plugin and createNodeHandler refuse to start without one, naming the two choices', async () => {
    for (const authorize of [undefined, null, 'local', {}]) {
      const app = Fastify();
      await expect(app.register(gitsheetsApi, { backend: localBackend({ gitDir: a.gitDir }), authorize } as never).ready(), String(authorize)).rejects.toThrow(
        /^gitsheetsApi: `authorize` is required: pass localAuthorize for local development .*, or your own function\.$/,
      );
      await app.close();
      await expect(createNodeHandler({ backend: localBackend({ gitDir: a.gitDir }), authorize } as never)).rejects.toThrow(/^createNodeHandler: `authorize` is required: pass localAuthorize/);
    }
    // Opting in is one option.
    const handler = await createNodeHandler({ backend: localBackend({ gitDir: a.gitDir }), authorize: localAuthorize });
    expect((await handler.fastify.inject({ url: '/v0/health', headers: { host: 'localhost' } })).statusCode).toBe(200);
    await handler.close();
  });

  it('refuses a missing backend and a bad maxBodyBytes at registration', async () => {
    await expect(Fastify().register(gitsheetsApi, {} as never).ready()).rejects.toThrow(/backend/);
    await expect(
      Fastify().register(gitsheetsApi, { authorize: localAuthorize, backend: localBackend({ gitDir: a.gitDir }), maxBodyBytes: -1 }).ready(),
    ).rejects.toThrow(/maxBodyBytes/);
    await expect(
      Fastify().register(gitsheetsApi, { authorize: localAuthorize, backend: localBackend({ gitDir: a.gitDir }), exposeErrors: 'yes' as never }).ready(),
    ).rejects.toThrow(/exposeErrors/);
  });
});

describe('what a 5xx detail carries', () => {
  // A repository that will not open: the library's message names the path on disk.
  async function answer(exposeErrors?: boolean): Promise<{ status: number; body: any; log: string }> {
    const gitDir = join(a.dir, 'no-such-repo.git');
    let log = '';
    const app = Fastify({ logger: { level: 'error', stream: { write: (line: string) => void (log += line) } } });
    await app.register(gitsheetsApi, {
      backend: localBackend({ gitDir }),
      authorize: localAuthorize,
      ...(exposeErrors !== undefined ? { exposeErrors } : {}),
    });
    const res = await app.inject({ url: '/v0/sheets', headers: { host: 'localhost' } });
    await app.close();
    return { status: res.statusCode, body: JSON.parse(res.body), log };
  }

  it('is generic by default, keeps the code, and the full error goes to the log', async () => {
    const { status, body, log } = await answer();
    expect(status).toBeGreaterThanOrEqual(500);
    expect(body.code).not.toBe('internal_error'); // the library's own code
    expect(body.detail).toBe('The server could not complete the request. Its log has the details.');
    expect(JSON.stringify(body)).not.toContain(a.dir);
    expect(log).toContain('no-such-repo.git');
  });

  it('carries the error\'s own message with exposeErrors', async () => {
    const { status, body } = await answer(true);
    expect(status).toBeGreaterThanOrEqual(500);
    expect(body.detail).toContain('no-such-repo.git');
  });

  it('a 4xx detail is unaffected', async () => {
    const app = Fastify();
    await app.register(gitsheetsApi, { authorize: localAuthorize, backend: localBackend({ gitDir: a.gitDir }) });
    const res = await app.inject({ url: '/v0/sheets/nope/records', headers: { host: 'localhost' } });
    expect(JSON.parse(res.body)).toMatchObject({ code: 'sheet_not_found', detail: expect.stringContaining('nope') });
    await app.close();
  });
});
