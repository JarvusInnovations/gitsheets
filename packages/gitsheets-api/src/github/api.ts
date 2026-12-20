// GitHub's REST API, as the mirror uses it: `fetch` with the token sent to
// the configured origin only, never through a redirect, each request
// bounded, rate limits recognized. See specs/api/http.md § Mirroring
// submissions to GitHub pull requests.

import { messageOf, type Secrets } from './redact.js';

/** A failure talking to GitHub; its message is already redacted. */
export class GithubError extends Error {
  /** The HTTP status, or `null` when no response came. */
  readonly status: number | null;
  /**
   * A rate limit: `true`, with `retryAt` the epoch milliseconds GitHub asked
   * to wait until, or `null` when it gave no time.
   */
  readonly rateLimited: boolean;
  readonly retryAt: number | null;

  constructor(message: string, opts: { status?: number | null; rateLimited?: boolean; retryAt?: number | null } = {}) {
    super(message);
    this.name = 'GithubError';
    this.status = opts.status ?? null;
    this.rateLimited = opts.rateLimited ?? false;
    this.retryAt = opts.retryAt ?? null;
  }
}

export interface PullRequest {
  number: number;
  html_url: string;
  state: 'open' | 'closed';
  merged?: boolean;
  merged_at?: string | null;
  head: { ref: string; sha: string; repo?: { full_name?: string } | null };
  base: { ref: string };
}

/** Read the rate-limit verdict of a 403 or 429 response. */
function rateLimit(res: Response, body: string, now: number): { limited: boolean; retryAt: number | null } {
  if (res.status !== 403 && res.status !== 429) return { limited: false, retryAt: null };
  const retryAfter = res.headers.get('retry-after');
  const remaining = res.headers.get('x-ratelimit-remaining');
  const reset = res.headers.get('x-ratelimit-reset');
  if (retryAfter !== null && /^\d+$/.test(retryAfter.trim())) return { limited: true, retryAt: now + Number(retryAfter) * 1000 };
  if (remaining === '0') {
    const at = reset !== null && /^\d+$/.test(reset.trim()) ? Number(reset) * 1000 : null;
    return { limited: true, retryAt: at };
  }
  if (res.status === 429 || /rate limit/i.test(body)) return { limited: true, retryAt: null };
  return { limited: false, retryAt: null };
}

export interface GithubApiOptions {
  apiUrl: string;
  token: () => Promise<string>;
  timeoutMs: number;
  secrets: Secrets;
}

export class GithubApi {
  readonly #base: URL;
  readonly #origin: string;
  readonly #opts: GithubApiOptions;

  constructor(opts: GithubApiOptions) {
    this.#base = new URL(opts.apiUrl.endsWith('/') ? opts.apiUrl : `${opts.apiUrl}/`);
    this.#origin = this.#base.origin;
    this.#opts = opts;
  }

  /**
   * One request to `path` (relative to `apiUrl`, built by the caller from
   * validated parts). Resolves to the parsed body for a 2xx, `null` for a
   * 204; throws `GithubError` otherwise.
   */
  async request<T>(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<{ status: number; data: T }> {
    const url = new URL(path.replace(/^\/+/, ''), this.#base);
    if (url.origin !== this.#origin) throw new GithubError(`refusing a request outside ${this.#origin}`);
    const token = await this.#opts.token();
    this.#opts.secrets.add(token);
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'user-agent': 'gitsheets-api',
      'x-github-api-version': '2022-11-28',
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.#opts.timeoutMs),
      });
    } catch (err) {
      throw new GithubError(`${method} ${url.pathname}: ${messageOf(err, this.#opts.secrets)}`);
    }
    const text = await res.text().catch(() => '');
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new GithubError(`${method} ${url.pathname}: GitHub answered with a redirect (${res.status}), which is not followed with credentials`, {
        status: res.status,
      });
    }
    if (res.status >= 200 && res.status < 300) {
      if (res.status === 204 || text === '') return { status: res.status, data: null as T };
      try {
        return { status: res.status, data: JSON.parse(text) as T };
      } catch {
        throw new GithubError(`${method} ${url.pathname}: the response is not JSON`, { status: res.status });
      }
    }
    if (okStatuses.includes(res.status)) return { status: res.status, data: null as T };
    const limit = rateLimit(res, text, Date.now());
    let reason = '';
    try {
      const parsed = JSON.parse(text) as { message?: unknown; errors?: Array<{ message?: unknown }> };
      reason = typeof parsed.message === 'string' ? parsed.message : '';
      const more = (parsed.errors ?? []).map((e) => (typeof e?.message === 'string' ? e.message : '')).filter(Boolean);
      if (more.length > 0) reason = `${reason} (${more.join('; ')})`;
    } catch {
      reason = text;
    }
    const message = `${method} ${url.pathname}: ${res.status}${reason ? ` ${messageOf(reason, this.#opts.secrets, 300)}` : ''}`;
    throw new GithubError(message, { status: res.status, rateLimited: limit.limited, retryAt: limit.retryAt });
  }
}
