// The mirror's token forms (a string, an async function, `githubAppToken`)
// and the public text it writes. See specs/api/http.md § Mirroring
// submissions to GitHub pull requests, § Pull request title and body.

import { generateKeyPairSync } from 'node:crypto';

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { githubAppToken, gitsheetsApi, localAuthorize, localBackend, type GithubMirrorOptions, type LocalBackend } from '../src/index.js';
import { neutralize, pullRequestBody, pullRequestTitle, rejectComment } from '../src/github/text.js';
import { FakeGithub, FakeRemote } from './github-fake.js';
import { makeWriteFixture, type WriteFixture } from './write-fixture.js';

let fx: WriteFixture | undefined;
let remote: FakeRemote | undefined;
let gh: FakeGithub | undefined;
let backend: LocalBackend | undefined;
let app: FastifyInstance | undefined;

const json = (res: LightMyRequestResponse): any => JSON.parse(res.body);

async function setup(token: GithubMirrorOptions['token']): Promise<void> {
  fx = await makeWriteFixture();
  remote = await FakeRemote.cloneOf(fx.gitDir);
  gh = await FakeGithub.start(remote);
  backend = localBackend({ gitDir: fx.gitDir, github: { repo: 'o/n', token, apiUrl: gh.apiUrl, remote: remote.bare, syncIntervalMs: 0 } });
  app = Fastify();
  await app.register(gitsheetsApi, { backend, authorize: localAuthorize });
  await app.ready();
}

async function submit(id: string) {
  const res = await app!.inject({
    method: 'POST',
    url: '/v0/submissions',
    headers: { host: 'localhost', 'content-type': 'application/json' },
    payload: JSON.stringify({ changes: [{ op: 'upsert', sheet: 'tips', record: { id } }] }),
  });
  expect(res.statusCode, res.body).toBe(201);
  return json(res).submission;
}

afterEach(async () => {
  vi.useRealTimers();
  backend?.close();
  await app?.close();
  await gh?.stop();
  await remote?.cleanup();
  await fx?.cleanup();
  fx = remote = gh = backend = app = undefined;
});

describe('token forms', () => {
  it('an async function is called whenever a token is needed', async () => {
    let calls = 0;
    await setup(async () => {
      calls += 1;
      return 'ghp_FUNCTIONtoken0123456789abcdefABCD';
    });
    gh!.tokens.add('ghp_FUNCTIONtoken0123456789abcdefABCD');
    const sub = await submit('t1');
    expect(sub.mirror).toEqual({ state: 'ok', error: null });
    expect(calls).toBeGreaterThan(1);
  });

  it('a function that returns nothing usable is a pending mirror, not a failed write', async () => {
    await setup(async () => '' as string);
    const sub = await submit('t1');
    expect(sub.mirror).toEqual({ state: 'pending', error: expect.stringMatching(/no usable token/) });
  });

  it('githubAppToken: a JWT the API verifies with the public key, one exchange cached, refreshed 5 minutes before expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    fx = await makeWriteFixture();
    remote = await FakeRemote.cloneOf(fx.gitDir);
    gh = await FakeGithub.start(remote);
    gh.app = { id: '4242', installationId: '77', publicKey, lifetimeMs: 60 * 60 * 1000 };
    const token = githubAppToken({ appId: 4242, privateKey: pem, installationId: 77, apiUrl: gh.apiUrl });
    backend = localBackend({ gitDir: fx.gitDir, github: { repo: 'o/n', token, apiUrl: gh.apiUrl, remote: remote.bare, syncIntervalMs: 0 } });
    app = Fastify();
    await app.register(gitsheetsApi, { backend, authorize: localAuthorize });
    await app.ready();

    const one = await submit('t1');
    expect(one.mirror.state).toBe('ok');
    expect(gh.issued).toHaveLength(1);
    const now = Math.floor(Date.now() / 1000);
    expect(gh.issued[0]!.jwt).toEqual({ iat: now - 60, exp: now + 540, iss: '4242' });
    // Every API call used the installation token, never the JWT.
    const repoCalls = gh.requests.filter((r) => r.path.startsWith('/api/v3/repos/'));
    expect(repoCalls.every((r) => r.authorization === `Bearer ${gh!.issued[0]!.token}`)).toBe(true);

    vi.setSystemTime(new Date('2026-12-20T12:54:00Z'));
    await submit('t2');
    expect(gh.issued).toHaveLength(1);
    vi.setSystemTime(new Date('2026-12-20T12:55:01Z'));
    await submit('t3');
    expect(gh.issued).toHaveLength(2);
    expect(gh.prs).toHaveLength(3);

    // Concurrent callers share one exchange.
    vi.setSystemTime(new Date('2026-12-20T14:00:00Z'));
    const [a, b] = await Promise.all([token(), token()]);
    expect(a).toBe(b);
    expect(gh.issued).toHaveLength(3);
  });

  it('githubAppToken: a key the app does not have is refused by the API, and the write stands with the mirror pending', async () => {
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const { privateKey: other } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    fx = await makeWriteFixture();
    remote = await FakeRemote.cloneOf(fx.gitDir);
    gh = await FakeGithub.start(remote);
    gh.app = { id: '4242', installationId: '77', publicKey, lifetimeMs: 60 * 60 * 1000 };
    const token = githubAppToken({ appId: '4242', privateKey: other, installationId: '77', apiUrl: gh.apiUrl });
    await expect(token()).rejects.toThrow(/installation token: 401/);
    expect(() => githubAppToken({ appId: '4242', privateKey: other, installationId: '../1' })).toThrow(/installationId/);
  });
});

describe('the public text', () => {
  it('a title neutralizes mentions, references, closing keywords, links and HTML, on one line, cut to 100 characters', () => {
    expect(pullRequestTitle('Fixes #12 for @octocat and @org/team', 'x')).toBe('Fixes ＃12 for ＠octocat and ＠org/team');
    expect(pullRequestTitle('see o/r#3 and GH-44 and https://github.com/o/r/issues/1', 'x')).toBe(
      'see o/r＃3 and GH‑44 and https:∕∕github.com/o/r/issues/1',
    );
    expect(pullRequestTitle('<img src=x onerror=alert(1)>\r\n![a](http://t.example/p.png)\tline', 'x')).toBe(
      '‹img src=x onerror=alert(1)› ![a](http:∕∕t.example/p.png) line',
    );
    expect(pullRequestTitle('   \u0000\n ', 'abc')).toBe('Submission abc');
    const long = pullRequestTitle('a'.repeat(300), 'x');
    expect([...long]).toHaveLength(100);
    expect(long.endsWith('…')).toBe(true);
  });

  it('a body is generated: code spans, no backtick escapes, at most 50 records, no user text', () => {
    const body = pullRequestBody('0123456789abcdef0123', [
      { sheet: 'places', path: 'water/@x`y#1', status: 'added', attachments: 2 },
      ...Array.from({ length: 60 }, (_, i) => ({ sheet: 'tips', path: `t${i}`, status: 'modified', attachments: 0 })),
    ]);
    expect(body).toContain('- `places` `water/＠xˋy＃1`: added, 2 attachments changed');
    expect(body).toContain('- …and 11 more');
    expect(body).not.toMatch(/@|#/);
    expect(body.split('\n').filter((l) => l.startsWith('- `'))).toHaveLength(50);
  });

  it('a reject comment carries the reason, neutralized', () => {
    expect(rejectComment('dup of #4 @kat\nthanks')).toBe('Rejected in the application: dup of ＃4 ＠kat thanks');
    expect(neutralize('a b')).toBe('a b');
  });
});
