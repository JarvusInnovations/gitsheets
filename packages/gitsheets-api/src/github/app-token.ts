// A GitHub App installation token as the mirror's `token`: a JWT signed with
// node:crypto, exchanged for an installation token, cached until shortly
// before it expires. See specs/api/http.md § Mirroring submissions to GitHub
// pull requests (`githubAppToken`).

import { createPrivateKey, sign, type KeyObject } from 'node:crypto';

import { GithubError } from './api.js';
import { messageOf, Secrets } from './redact.js';

export interface GithubAppTokenOptions {
  /** The app's id, or its client id (GitHub recommends the client id). */
  appId: string | number;
  /** The app's private key, PEM, or a KeyObject. */
  privateKey: string | KeyObject;
  installationId: string | number;
  /** Default 'https://api.github.com'. */
  apiUrl?: string;
}

/** Refresh this long before `expires_at`. */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;

const b64url = (data: Buffer | string): string => Buffer.from(data).toString('base64url');

/** The app's JWT: RS256, issued 60 s in the past, expiring 9 minutes ahead. */
export function appJwt(appId: string, key: KeyObject, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: appId }));
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), key);
  return `${header}.${payload}.${b64url(signature)}`;
}

/**
 * A `token` function for `localBackend({ github: { token } })` that mints
 * installation tokens for a GitHub App and caches each until 5 minutes
 * before it expires. Concurrent calls share one exchange.
 */
export function githubAppToken(opts: GithubAppTokenOptions): () => Promise<string> {
  const appId = String(opts.appId);
  const installationId = String(opts.installationId);
  if (!/^[A-Za-z0-9._-]+$/.test(appId)) throw new TypeError('githubAppToken: appId is not an app id or client id');
  if (!/^\d+$/.test(installationId)) throw new TypeError('githubAppToken: installationId must be a number');
  const key = typeof opts.privateKey === 'string' ? createPrivateKey(opts.privateKey) : opts.privateKey;
  const base = new URL((opts.apiUrl ?? 'https://api.github.com').replace(/\/*$/, '/'));
  const secrets = new Secrets();
  let cached: { token: string; refreshAt: number } | null = null;
  let inflight: Promise<string> | null = null;

  const exchange = async (): Promise<string> => {
    const jwt = appJwt(appId, key, Date.now());
    secrets.add(jwt);
    const url = new URL(`app/installations/${installationId}/access_tokens`, base);
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${jwt}`, 'user-agent': 'gitsheets-api', 'x-github-api-version': '2022-11-28' },
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new GithubError(`installation token: ${messageOf(err, secrets)}`);
    }
    const text = await res.text().catch(() => '');
    if (res.status !== 201 && res.status !== 200) {
      throw new GithubError(`installation token: ${res.status} ${messageOf(text, secrets, 200)}`, { status: res.status });
    }
    let parsed: { token?: unknown; expires_at?: unknown };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      throw new GithubError('installation token: the response is not JSON', { status: res.status });
    }
    if (typeof parsed.token !== 'string' || parsed.token === '') throw new GithubError('installation token: no token in the response');
    const expires = typeof parsed.expires_at === 'string' ? Date.parse(parsed.expires_at) : Number.NaN;
    // Without a readable expiry, assume GitHub's documented hour.
    const expiresAt = Number.isNaN(expires) ? Date.now() + 60 * 60 * 1000 : expires;
    cached = { token: parsed.token, refreshAt: expiresAt - REFRESH_MARGIN_MS };
    return parsed.token;
  };

  return async () => {
    if (cached !== null && Date.now() < cached.refreshAt) return cached.token;
    if (inflight === null) {
      inflight = exchange().finally(() => {
        inflight = null;
      });
    }
    return inflight;
  };
}
