// `gitsheets-api serve`. See specs/api/http.md § gitsheets-api serve.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LOCAL_AUTHORIZE_NOTICE } from '../src/auth.js';
import { isLoopbackHost, main, parseServeArgs, UsageError } from '../src/cli.js';
import { makeFixture, type Fixture } from './fixture.js';

let fx: Fixture;

beforeAll(async () => {
  fx = await makeFixture();
});

afterAll(async () => {
  await fx?.cleanup();
});

describe('parseServeArgs', () => {
  it('defaults: 127.0.0.1:8484, no prefix, the binding left to the environment', () => {
    expect(parseServeArgs([])).toEqual({ port: 8484, host: '127.0.0.1', prefix: '', allowRemote: false, binding: {} });
  });

  it('takes the binding flags as the CLI does', () => {
    expect(
      parseServeArgs(['--port', '0', '--host=::1', '--prefix', '/api/', '--git-dir', 'x.git', '--branch', 'data', '--no-submodule', '--stage-pointer']),
    ).toEqual({
      port: 0,
      host: '::1',
      prefix: '/api',
      allowRemote: false,
      binding: { gitDir: 'x.git', branch: 'data', submodule: null, stagePointer: true },
    });
    expect(parseServeArgs(['--no-branch', '--submodule', 'data', '--no-stage-pointer']).binding).toEqual({
      branch: null,
      submodule: 'data',
      stagePointer: false,
    });
  });

  it('refuses --at, --ref, unknown flags, bad values and contradictions', () => {
    for (const argv of [
      ['--at', 'v1'],
      ['--ref', 'main'],
      ['--frobnicate'],
      ['--port', 'http'],
      ['--port', '70000'],
      ['--port'],
      ['--prefix', 'api'],
      ['--branch', 'a', '--no-branch'],
      ['--allow-remote=yes'],
    ]) {
      expect(() => parseServeArgs(argv), argv.join(' ')).toThrow(UsageError);
    }
  });

  it('knows loopback addresses', () => {
    for (const h of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]']) expect(isLoopbackHost(h), h).toBe(true);
    for (const h of ['0.0.0.0', '::', '10.0.0.1', 'example.org', '192.168.1.1']) expect(isLoopbackHost(h), h).toBe(false);
  });
});

function capture(): { io: { stdout: (t: string) => void; stderr: (t: string) => void }; out: () => string; err: () => string } {
  let out = '';
  let err = '';
  return { io: { stdout: (t) => (out += t), stderr: (t) => (err += t) }, out: () => out, err: () => err };
}

async function waitFor(fn: () => boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('main', () => {
  it('starts on loopback, answers, prints its URL and target, and exits 0 on SIGTERM', async () => {
    const c = capture();
    const done = main(['serve', '--port', '0', '--git-dir', fx.gitDir, '--prefix', '/data'], c.io);
    await waitFor(() => c.out().includes('listening'));
    await waitFor(() => c.out().includes('localAuthorize'));
    const m = /^gitsheets-api listening on (http:\/\/127\.0\.0\.1:\d+\/data) \(target: main\)\n(.*)\n$/.exec(c.out());
    expect(m, c.out()).not.toBeNull();
    // Who is trusted, and from where.
    expect(m![2]).toBe(LOCAL_AUTHORIZE_NOTICE);
    const res = await fetch(`${m![1]}/v0/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ branch: 'main', commit: fx.second });
    process.emit('SIGTERM');
    await expect(done).resolves.toBe(0);
    await expect(fetch(`${m![1]}/v0/health`)).rejects.toThrow();
  });

  it('refuses a non-loopback host without --allow-remote (exit 2)', async () => {
    const c = capture();
    await expect(main(['serve', '--host', '0.0.0.0', '--port', '0', '--git-dir', fx.gitDir], c.io)).resolves.toBe(2);
    expect(c.err()).toMatch(/--allow-remote/);
  });

  it('exits 2 on a usage error and 1 when the repository cannot be opened', async () => {
    const c = capture();
    await expect(main(['serve', '--at', 'v1'], c.io)).resolves.toBe(2);
    await expect(main(['bogus'], c.io)).resolves.toBe(2);
    await expect(main(['serve', '--port', '0', '--git-dir', '/nonexistent/repo.git'], c.io)).resolves.toBe(1);
    await expect(main(['serve', '--port', '0', '--git-dir', fx.gitDir, '--branch', 'v1'], c.io)).resolves.toBe(1);
  });

  it('exits 1 when the port cannot be bound', async () => {
    const c1 = capture();
    const first = main(['serve', '--port', '0', '--git-dir', fx.gitDir], c1.io);
    await waitFor(() => c1.out().includes('listening'));
    const port = /:(\d+) /.exec(c1.out())![1]!;
    const c2 = capture();
    await expect(main(['serve', '--port', port, '--git-dir', fx.gitDir], c2.io)).resolves.toBe(1);
    process.emit('SIGINT');
    await expect(first).resolves.toBe(0);
  });
});

const BIN = fileURLToPath(new URL('../dist/bin/gitsheets-api.js', import.meta.url));

describe.skipIf(!existsSync(BIN))('the built bin', () => {
  it('serves over a socket and shuts down cleanly on SIGINT', async () => {
    const child = spawn(process.execPath, [BIN, 'serve', '--port', '0', '--git-dir', fx.gitDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    try {
      await waitFor(() => out.includes('listening'));
      const url = /listening on (\S+)/.exec(out)![1]!;
      expect((await fetch(`${url}/v0/health`)).status).toBe(200);
      const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
      child.kill('SIGINT');
      await expect(exited).resolves.toBe(0);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  });
});
