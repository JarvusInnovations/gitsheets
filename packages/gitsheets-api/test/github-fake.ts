// Fakes for the GitHub mirror's tests: GitHub's REST API (the endpoints the
// mirror uses, with the documented shapes) backed by a bare repository, and
// the smart HTTP git transport over `git http-backend`, each checking the
// credentials it is sent. Nothing here reaches the network beyond loopback.

import { execFile, spawn } from 'node:child_process';
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** An environment for test git commands: none of the caller's GIT_* variables. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  return env;
}

export async function gitIn(gitDir: string, ...args: string[]): Promise<string> {
  return (await exec('git', ['--git-dir', gitDir, ...args], { env: cleanEnv(), maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function close(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

export interface SeenRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
}

export interface FakePr {
  number: number;
  title: string;
  body: string;
  head: string;
  base: string;
  headSha: string;
  state: 'open' | 'closed';
  merged: boolean;
  mergedAt: string | null;
  comments: string[];
  /** The head's repository when it is a fork; default this repository. */
  fork?: string;
}

export interface Failure {
  /** `METHOD /path` (the path after the API prefix) the failure applies to. */
  match: RegExp;
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** How many requests fail; default 1. */
  times?: number;
}

/** A repository on the fake GitHub: a bare repository under a project root, served by both fakes. */
export class FakeRemote {
  readonly root: string;
  readonly owner = 'o';
  readonly name = 'n';
  get bare(): string {
    return join(this.root, this.owner, `${this.name}.git`);
  }
  private constructor(root: string) {
    this.root = root;
  }
  static async cloneOf(sourceGitDir: string, branch = 'main'): Promise<FakeRemote> {
    const root = await mkdtemp(join(tmpdir(), 'gitsheets-fake-gh-'));
    const r = new FakeRemote(root);
    await exec('git', ['clone', '-q', '--bare', '--single-branch', '--branch', branch, sourceGitDir, r.bare], { env: cleanEnv() });
    await gitIn(r.bare, 'config', 'http.receivepack', 'true');
    return r;
  }
  git(...args: string[]): Promise<string> {
    return gitIn(this.bare, ...args);
  }
  async tip(branch: string): Promise<string | null> {
    try {
      return await this.git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`);
    } catch {
      return null;
    }
  }
  async isAncestor(a: string, b: string): Promise<boolean> {
    try {
      await this.git('merge-base', '--is-ancestor', a, b);
      return true;
    } catch {
      return false;
    }
  }
  async branches(): Promise<string[]> {
    const out = await this.git('for-each-ref', '--format=%(refname:short)', 'refs/heads/');
    return out.split('\n').filter(Boolean).sort();
  }
  /** A merge commit of `head` into `base` on the remote, as GitHub's merge button makes; its sha. */
  async merge(base: string, head: string, title: string, message = ''): Promise<string> {
    const baseTip = (await this.tip(base))!;
    const headTip = (await this.tip(head)) ?? head;
    const tree = (await this.git('merge-tree', '--write-tree', baseTip, headTip)).split('\n')[0]!;
    const env = { ...cleanEnv(), GIT_AUTHOR_NAME: 'GitHub', GIT_AUTHOR_EMAIL: 'noreply@github.example', GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: 'noreply@github.example' };
    const sha = (await exec('git', ['--git-dir', this.bare, 'commit-tree', '-p', baseTip, '-p', headTip, '-m', message ? `${title}\n\n${message}` : title, tree], { env })).stdout.trim();
    await this.git('update-ref', `refs/heads/${base}`, sha, baseTip);
    return sha;
  }
  cleanup(): Promise<void> {
    return rm(this.root, { recursive: true, force: true });
  }
}

/** GitHub's REST API, the parts the mirror calls. */
export class FakeGithub {
  readonly remote: FakeRemote;
  readonly prs: FakePr[] = [];
  readonly requests: SeenRequest[] = [];
  readonly failures: Failure[] = [];
  /** Bearer tokens accepted for repository calls. */
  readonly tokens = new Set<string>();
  /** For `POST /app/installations/{id}/access_tokens`: the app's public key, id, installation, and token lifetime. */
  app: { id: string; installationId: string; publicKey: KeyObject; lifetimeMs: number } | null = null;
  readonly issued: Array<{ token: string; expiresAt: number; jwt: { iat: number; exp: number; iss: string } }> = [];
  /** Answer every request with a redirect to this URL instead. */
  redirectTo: string | null = null;
  readonly prefix = '/api/v3';
  #server!: Server;
  origin = '';

  private constructor(remote: FakeRemote) {
    this.remote = remote;
  }

  static async start(remote: FakeRemote): Promise<FakeGithub> {
    const f = new FakeGithub(remote);
    const { server, origin } = await listen((req, res) => {
      f.#handle(req, res).catch((err: unknown) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: String(err) }));
      });
    });
    f.#server = server;
    f.origin = origin;
    return f;
  }

  get apiUrl(): string {
    return `${this.origin}${this.prefix}`;
  }

  stop(): Promise<void> {
    return close(this.#server);
  }

  fail(f: Failure): void {
    this.failures.push({ times: 1, ...f });
  }

  /** The pull request's state as GitHub would show it now: merged once its head is in its base, closed once its branch is gone. */
  async refresh(pr: FakePr): Promise<FakePr> {
    if (pr.state !== 'open') return pr;
    const head = await this.remote.tip(pr.head);
    if (head !== null) pr.headSha = head;
    const base = await this.remote.tip(pr.base);
    if (base !== null && (await this.remote.isAncestor(pr.headSha, base))) {
      pr.state = 'closed';
      pr.merged = true;
      pr.mergedAt = new Date().toISOString();
    } else if (head === null) {
      pr.state = 'closed';
    }
    return pr;
  }

  json(pr: FakePr): Record<string, unknown> {
    const full = `${this.remote.owner}/${this.remote.name}`;
    return {
      number: pr.number,
      html_url: `https://github.example/${full}/pull/${pr.number}`,
      state: pr.state,
      merged: pr.merged,
      merged_at: pr.mergedAt,
      title: pr.title,
      body: pr.body,
      head: { ref: pr.head, sha: pr.headSha, repo: { full_name: pr.fork ?? full } },
      base: { ref: pr.base },
    };
  }

  /** Merge on the remote as a maintainer would in GitHub's UI. */
  async mergeInUi(n: number): Promise<string> {
    const pr = this.prs.find((p) => p.number === n)!;
    const sha = await this.remote.merge(pr.base, pr.head, `Merge pull request #${n}`);
    await this.refresh(pr);
    return sha;
  }

  closeInUi(n: number): void {
    const pr = this.prs.find((p) => p.number === n)!;
    pr.state = 'closed';
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url!, this.origin);
    const raw = await readBody(req);
    let body: unknown = undefined;
    if (raw.length > 0) body = JSON.parse(raw.toString('utf8'));
    this.requests.push({ method: req.method!, path: url.pathname + url.search, authorization: req.headers.authorization, body });
    const send = (status: number, data?: unknown, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(data === undefined ? '' : JSON.stringify(data));
    };
    if (this.redirectTo !== null) {
      res.writeHead(307, { location: `${this.redirectTo}${url.pathname}${url.search}` });
      res.end();
      return;
    }
    if (!url.pathname.startsWith(`${this.prefix}/`)) return send(404, { message: 'Not Found' });
    const path = url.pathname.slice(this.prefix.length);
    const key = `${req.method} ${path}`;
    const failure = this.failures.find((f) => f.match.test(key) && (f.times ?? 1) > 0);
    if (failure !== undefined) {
      failure.times = (failure.times ?? 1) - 1;
      return send(failure.status, failure.body ?? { message: 'failure injected' }, failure.headers);
    }

    let m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (m !== null && req.method === 'POST') return this.#installationToken(req, m[1]!, send);

    const auth = req.headers.authorization ?? '';
    const bearer = /^Bearer (.+)$/.exec(auth)?.[1];
    if (bearer === undefined || !this.tokens.has(bearer)) return send(401, { message: 'Bad credentials' });
    const repo = `/repos/${this.remote.owner}/${this.remote.name}`;
    if (!path.startsWith(`${repo}/`)) return send(404, { message: 'Not Found' });
    const rest = path.slice(repo.length);

    if (rest === '/pulls' && req.method === 'GET') {
      const state = url.searchParams.get('state') ?? 'open';
      const head = url.searchParams.get('head');
      const base = url.searchParams.get('base');
      const perPage = Number(url.searchParams.get('per_page') ?? 30);
      const page = Number(url.searchParams.get('page') ?? 1);
      const list: Record<string, unknown>[] = [];
      for (const pr of this.prs) {
        await this.refresh(pr);
        if (state !== 'all' && pr.state !== state) continue;
        if (head !== null && `${pr.fork?.split('/')[0] ?? this.remote.owner}:${pr.head}` !== head) continue;
        if (base !== null && pr.base !== base) continue;
        list.push(this.json(pr));
      }
      return send(200, list.slice((page - 1) * perPage, page * perPage));
    }
    if (rest === '/pulls' && req.method === 'POST') {
      const b = body as { title?: string; body?: string; head?: string; base?: string };
      if (!b.title || !b.head || !b.base) return send(422, { message: 'Validation Failed' });
      const headSha = await this.remote.tip(b.head);
      if (headSha === null) return send(422, { message: 'Validation Failed', errors: [{ message: 'head invalid' }] });
      for (const pr of this.prs) await this.refresh(pr);
      if (this.prs.some((p) => p.state === 'open' && p.fork === undefined && p.head === b.head && p.base === b.base)) {
        return send(422, { message: 'Validation Failed', errors: [{ message: `A pull request already exists for ${this.remote.owner}:${b.head}.` }] });
      }
      const pr: FakePr = { number: this.prs.length + 1, title: b.title, body: b.body ?? '', head: b.head, base: b.base, headSha, state: 'open', merged: false, mergedAt: null, comments: [] };
      this.prs.push(pr);
      return send(201, this.json(pr));
    }
    m = /^\/pulls\/(\d+)$/.exec(rest);
    if (m !== null) {
      const pr = this.prs.find((p) => p.number === Number(m![1]));
      if (pr === undefined) return send(404, { message: 'Not Found' });
      await this.refresh(pr);
      if (req.method === 'GET') return send(200, this.json(pr));
      if (req.method === 'PATCH') {
        const b = body as { state?: string };
        if (b.state === 'closed') {
          if (pr.merged) return send(422, { message: 'Validation Failed' });
          pr.state = 'closed';
        }
        return send(200, this.json(pr));
      }
    }
    m = /^\/pulls\/(\d+)\/merge$/.exec(rest);
    if (m !== null && req.method === 'PUT') {
      const pr = this.prs.find((p) => p.number === Number(m![1]));
      if (pr === undefined) return send(404, { message: 'Not Found' });
      await this.refresh(pr);
      const b = body as { sha?: string; merge_method?: string; commit_title?: string; commit_message?: string };
      if (pr.state !== 'open') return send(405, { message: 'Pull Request is not mergeable' });
      if (b.sha !== undefined && b.sha !== pr.headSha) return send(409, { message: 'Head branch was modified. Review and try the merge again.' });
      if (b.merge_method !== 'merge') return send(405, { message: 'Only merge commits in this fake' });
      const sha = await this.remote.merge(pr.base, pr.head, b.commit_title ?? `Merge pull request #${pr.number}`, b.commit_message ?? '');
      await this.refresh(pr);
      return send(200, { sha, merged: true, message: 'Pull Request successfully merged' });
    }
    m = /^\/issues\/(\d+)\/comments$/.exec(rest);
    if (m !== null && req.method === 'POST') {
      const pr = this.prs.find((p) => p.number === Number(m![1]));
      if (pr === undefined) return send(404, { message: 'Not Found' });
      pr.comments.push(String((body as { body?: unknown }).body));
      return send(201, { id: pr.comments.length, body: (body as { body?: unknown }).body });
    }
    return send(404, { message: 'Not Found' });
  }

  async #installationToken(req: IncomingMessage, id: string, send: (status: number, data?: unknown) => void): Promise<void> {
    const app = this.app;
    if (app === null || id !== app.installationId) return send(404, { message: 'Not Found' });
    const jwt = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const [h, p, sig] = jwt.split('.');
    if (h === undefined || p === undefined || sig === undefined) return send(401, { message: 'A JSON web token could not be decoded' });
    const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) as { alg?: string };
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as { iat: number; exp: number; iss: string };
    const ok = header.alg === 'RS256' && verify('sha256', Buffer.from(`${h}.${p}`), app.publicKey, Buffer.from(sig, 'base64url'));
    const now = Math.floor(Date.now() / 1000);
    if (!ok || payload.iss !== app.id || payload.exp - payload.iat > 600 || payload.exp <= now || payload.iat > now + 60) {
      return send(401, { message: "'Issued at' claim ('iat') must be an Integer representing the time that the assertion was issued" });
    }
    const token = `ghs_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}xxxxxxxxxx`;
    const expiresAt = Date.now() + app.lifetimeMs;
    this.tokens.add(token);
    this.issued.push({ token, expiresAt, jwt: payload });
    return send(201, { token, expires_at: new Date(expiresAt).toISOString().replace(/\.\d{3}Z$/, 'Z') });
  }
}

/** The smart HTTP git transport over `git http-backend`, accepting only `Basic x-access-token:<token>`. */
export class FakeGitHttp {
  readonly remote: FakeRemote;
  readonly tokens = new Set<string>();
  readonly seen: Array<{ method: string; path: string; authorization: string | undefined }> = [];
  redirectTo: string | null = null;
  #server!: Server;
  origin = '';

  private constructor(remote: FakeRemote) {
    this.remote = remote;
  }

  static async start(remote: FakeRemote): Promise<FakeGitHttp> {
    const f = new FakeGitHttp(remote);
    const { server, origin } = await listen((req, res) => {
      f.#handle(req, res).catch(() => {
        res.writeHead(500);
        res.end();
      });
    });
    f.#server = server;
    f.origin = origin;
    return f;
  }

  get url(): string {
    return `${this.origin}/${this.remote.owner}/${this.remote.name}.git`;
  }

  stop(): Promise<void> {
    return close(this.#server);
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url!, this.origin);
    this.seen.push({ method: req.method!, path: url.pathname, authorization: req.headers.authorization });
    if (this.redirectTo !== null) {
      res.writeHead(302, { location: `${this.redirectTo}${url.pathname}${url.search}` });
      res.end();
      return;
    }
    const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const decoded = basic === undefined ? '' : Buffer.from(basic, 'base64').toString('utf8');
    const [user, pass] = [decoded.slice(0, decoded.indexOf(':')), decoded.slice(decoded.indexOf(':') + 1)];
    if (user !== 'x-access-token' || !this.tokens.has(pass)) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="fake"' });
      res.end();
      return;
    }
    const env: NodeJS.ProcessEnv = {
      ...cleanEnv(),
      GIT_PROJECT_ROOT: this.remote.root,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: url.pathname,
      REQUEST_METHOD: req.method!,
      QUERY_STRING: url.search.replace(/^\?/, ''),
      CONTENT_TYPE: req.headers['content-type'] ?? '',
      REMOTE_USER: 'x-access-token',
      REMOTE_ADDR: '127.0.0.1',
    };
    if (req.headers['content-encoding']) env['HTTP_CONTENT_ENCODING'] = String(req.headers['content-encoding']);
    if (req.headers['git-protocol']) env['GIT_PROTOCOL'] = String(req.headers['git-protocol']);
    const child = spawn('git', ['http-backend'], { env });
    req.pipe(child.stdin);
    const chunks: Buffer[] = [];
    for await (const c of child.stdout) chunks.push(c as Buffer);
    const out = Buffer.concat(chunks);
    const split = out.indexOf('\r\n\r\n');
    const head = out.subarray(0, split).toString('utf8');
    const headers: Record<string, string> = {};
    let status = 200;
    for (const line of head.split('\r\n')) {
      const i = line.indexOf(':');
      const k = line.slice(0, i).trim();
      const v = line.slice(i + 1).trim();
      if (k.toLowerCase() === 'status') status = Number(v.split(' ')[0]);
      else headers[k] = v;
    }
    res.writeHead(status, headers);
    res.end(out.subarray(split + 4));
  }
}

/** A server that records every request it gets, and answers 200: where a redirect would lead. */
export class Recorder {
  readonly seen: Array<{ method: string; path: string; authorization: string | undefined }> = [];
  #server!: Server;
  origin = '';
  static async start(): Promise<Recorder> {
    const r = new Recorder();
    const { server, origin } = await listen((req, res) => {
      r.seen.push({ method: req.method!, path: req.url!, authorization: req.headers.authorization });
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[]');
    });
    r.#server = server;
    r.origin = origin;
    return r;
  }
  stop(): Promise<void> {
    return close(this.#server);
  }
}

export { createPublicKey };
