// The local backend's GitHub mirror: submission branches pushed with a pull
// request each, accepts and rejects carried over, and a sync that brings
// back what people did on GitHub. The local repository stays the source of
// truth. Every method runs inside a slot of the backend's write queue.
// See specs/api/http.md § Mirroring submissions to GitHub pull requests.

import { execFile } from 'node:child_process';

import { ConfigError, RefError, type Repository } from 'gitsheets';

import { ApiError } from '../errors.js';
import { git, SUBMISSION_ID, type SubmissionStore } from '../backend/submissions.js';
import type { CommitMeta, MirrorState, MirrorStatus, PullRequestLink, Submission } from '../types.js';
import { GithubApi, GithubError, type PullRequest } from './api.js';
import { parseRemote, remoteGit, RemoteGitError, type Remote } from './git-remote.js';
import { messageOf, Secrets } from './redact.js';
import { pullRequestBody, pullRequestTitle, rejectComment } from './text.js';

export interface GithubMirrorOptions {
  /** `owner/name`. */
  repo: string;
  /** A token, or a function called whenever one is needed (`githubAppToken`). */
  token: string | (() => string | Promise<string>);
  /** Default 'https://api.github.com'. */
  apiUrl?: string;
  /** The git URL to push to and fetch from; default `https://github.com/<repo>.git`. */
  remote?: string;
  /** The branch pull requests target; default the bound branch. */
  base?: string;
  /** How an accept reaches GitHub; default 'push'. */
  acceptVia?: 'push' | 'api';
  /** Delete a submission's branch on GitHub once its pull request is merged; default true. */
  deleteMergedBranches?: boolean;
  /** Open pull requests from submission branches above which new ones wait (`deferred`); default none. */
  maxOpenPullRequests?: number;
  /** Sync this often; default 60_000; 0 turns the timer off. */
  syncIntervalMs?: number;
  /** Each network operation's limit; default 20_000. */
  timeoutMs?: number;
}

export interface GithubSyncReport {
  /** Every step ran without an error. */
  ok: boolean;
  target: 'up-to-date' | 'fast-forwarded' | 'pushed' | 'diverged' | 'unknown';
  /** Submission ids, per what happened to them in this sync. */
  opened: string[];
  merged: string[];
  closed: string[];
  imported: string[];
  updated: string[];
  /** Submission ids with something still to mirror (pending or deferred). */
  pending: string[];
  /** The first error, redacted. */
  error: string | null;
  /** While rate limited: when GitHub may be called again (ISO 8601). */
  retryAt: string | null;
}

/** What the mirror keeps per submission, in `refs/gitsheets/github/<target>/<id>`. */
interface PrRecord {
  number: number | null;
  url: string | null;
  state: 'open' | 'closed' | 'merged';
  /** A reject still to be mirrored. */
  close?: { reason: string | null; commented: boolean };
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TOKEN = /^[\x21-\x7e]+$/;
const BACKOFF_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;

/** Validate and fill in the options; throws `ConfigError(config_invalid)`. */
export function normalizeMirrorOptions(opts: GithubMirrorOptions): Required<Omit<GithubMirrorOptions, 'base' | 'maxOpenPullRequests'>> & {
  base: string | undefined;
  maxOpenPullRequests: number | undefined;
  parsedRemote: Remote;
} {
  const bad = (m: string): never => {
    throw new ConfigError('config_invalid', `localBackend({ github }): ${m}`);
  };
  if (typeof opts !== 'object' || opts === null) bad('expected an object');
  if (typeof opts.repo !== 'string' || !REPO.test(opts.repo) || opts.repo.split('/').some((p) => p === '.' || p === '..')) bad('repo must be "owner/name"');
  if (typeof opts.token !== 'string' && typeof opts.token !== 'function') bad('token must be a string or a function');
  if (typeof opts.token === 'string' && !TOKEN.test(opts.token)) bad('token is empty or has characters a token cannot have');
  const apiUrl = opts.apiUrl ?? 'https://api.github.com';
  let api: URL;
  try {
    api = new URL(apiUrl);
  } catch {
    return bad('apiUrl is not a URL');
  }
  if (api.username !== '' || api.password !== '') bad('apiUrl must not carry credentials');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(api.hostname);
  if (api.protocol !== 'https:' && !(api.protocol === 'http:' && loopback)) bad('apiUrl must be https:// (http:// only to a loopback host)');
  let parsedRemote: Remote;
  try {
    parsedRemote = parseRemote(opts.remote ?? `https://github.com/${opts.repo}.git`);
  } catch (err) {
    return bad((err as Error).message);
  }
  if (opts.base !== undefined && (typeof opts.base !== 'string' || !/^[A-Za-z0-9._/-]+$/.test(opts.base) || opts.base.startsWith('-') || opts.base.includes('..'))) {
    bad('base must be a branch name');
  }
  if (opts.acceptVia !== undefined && opts.acceptVia !== 'push' && opts.acceptVia !== 'api') bad("acceptVia must be 'push' or 'api'");
  const int = (v: unknown, name: string, min: number): number | undefined => {
    if (v === undefined) return undefined;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min) return bad(`${name} must be an integer of at least ${min}`);
    return v;
  };
  return {
    repo: opts.repo,
    token: opts.token,
    apiUrl,
    remote: parsedRemote.url,
    base: opts.base,
    acceptVia: opts.acceptVia ?? 'push',
    deleteMergedBranches: opts.deleteMergedBranches ?? true,
    maxOpenPullRequests: int(opts.maxOpenPullRequests, 'maxOpenPullRequests', 0),
    syncIntervalMs: int(opts.syncIntervalMs, 'syncIntervalMs', 0) ?? 60_000,
    timeoutMs: int(opts.timeoutMs, 'timeoutMs', 1) ?? 20_000,
    parsedRemote,
  };
}

/** git with `input` on its stdin, against `gitDir`, with no inherited GIT_* variables. */
function gitInput(gitDir: string, args: readonly string[], input: string): Promise<string> {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['--git-dir', gitDir, ...args], { env, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
    child.stdin!.end(input);
  });
}

interface Ctx {
  r: Repository;
  gitDir: string;
  /** The bound target's short name. */
  short: string;
  /** The branch on GitHub the target mirrors. */
  base: string;
}

export class GithubMirror {
  readonly options: ReturnType<typeof normalizeMirrorOptions>;
  readonly #owner: string;
  readonly #secrets = new Secrets();
  readonly #api: GithubApi;
  readonly #repo: () => Promise<Repository>;
  readonly #store: SubmissionStore;

  /** The last error per submission id, redacted; memory only. */
  readonly #errors = new Map<string, string>();
  /** Submissions kept local by the cap. */
  readonly #deferred = new Set<string>();
  /** Submissions whose branch differs on both sides. */
  readonly #diverged = new Set<string>();
  #targetDiverged = false;
  #targetError: string | null = null;
  /** Open pull requests from submission branches, as last counted; `null` before the first count. */
  #openCount: number | null = null;
  #backoffUntil = 0;
  #backoffStep = 0;

  constructor(options: GithubMirrorOptions, deps: { repo: () => Promise<Repository>; store: SubmissionStore }) {
    this.options = normalizeMirrorOptions(options);
    this.#owner = this.options.repo.split('/')[0]!;
    this.#repo = deps.repo;
    this.#store = deps.store;
    this.#api = new GithubApi({ apiUrl: this.options.apiUrl, token: () => this.#token(), timeoutMs: this.options.timeoutMs, secrets: this.#secrets });
  }

  /** Redact any text with the secrets this mirror has used. */
  redact(text: string): string {
    return this.#secrets.redact(text);
  }

  async #token(): Promise<string> {
    const t = this.options.token;
    const value = typeof t === 'string' ? t : await t();
    if (typeof value !== 'string' || !TOKEN.test(value)) throw new GithubError('the token function returned no usable token');
    this.#secrets.add(value);
    return value;
  }

  async #ctx(): Promise<Ctx> {
    const r = await this.#repo();
    if (r.branch === null) throw new RefError('ref_not_found', 'The repository is bound to a detached HEAD: the GitHub mirror needs a branch.');
    if (r.submodule !== null) throw new ConfigError('config_invalid', 'localBackend({ github }) does not work in submodule mode.');
    return { r, gitDir: r.gitDir, short: r.branch, base: this.options.base ?? r.branch };
  }

  // --- refs -------------------------------------------------------------

  #id(id: string): string {
    if (!SUBMISSION_ID.test(id)) throw new ApiError('internal_error', `not a submission id: ${JSON.stringify(id)}`);
    return id;
  }
  #branchName(c: Ctx, id: string): string {
    return `gitsheets/submissions/${c.short}/${this.#id(id)}`;
  }
  #recordPrefix(c: Ctx): string {
    return `refs/gitsheets/github/${c.short}/`;
  }
  #trackPrefix(c: Ctx): string {
    return `refs/gitsheets/github-remote/${c.short}/submissions/`;
  }
  #trackBase(c: Ctx): string {
    return `refs/gitsheets/github-remote/${c.short}/base`;
  }

  async #refs(c: Ctx, prefix: string): Promise<Map<string, string>> {
    const out = await git(c.gitDir, ['for-each-ref', '--format=%(refname)%00%(objectname)', prefix]);
    const map = new Map<string, string>();
    for (const line of out.split('\n')) {
      if (line === '') continue;
      const [name, oid] = line.split('\u0000') as [string, string];
      const id = name.slice(prefix.length);
      if (name.startsWith(prefix) && SUBMISSION_ID.test(id) && OBJECT_ID.test(oid)) map.set(id, oid);
    }
    return map;
  }

  async #resolve(c: Ctx, ref: string): Promise<string | null> {
    try {
      const oid = (await git(c.gitDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim();
      return OBJECT_ID.test(oid) ? oid : null;
    } catch {
      return null;
    }
  }

  async #setRef(c: Ctx, ref: string, oid: string, old?: string | null): Promise<void> {
    if (!OBJECT_ID.test(oid)) throw new ApiError('internal_error', 'not an object id');
    const args = ['update-ref', ref, oid];
    if (old === null) args.push('0'.repeat(oid.length));
    else if (old !== undefined) args.push(old);
    await c.r.withLock(() => git(c.gitDir, args));
  }

  async #deleteRef(c: Ctx, ref: string, old?: string): Promise<void> {
    const args = ['update-ref', '-d', ref];
    if (old !== undefined) args.push(old);
    await c.r.withLock(() => git(c.gitDir, args));
  }

  /** Every submission's record, by id. */
  async #records(c: Ctx): Promise<Map<string, PrRecord>> {
    const refs = await this.#refs(c, this.#recordPrefix(c));
    const out = new Map<string, PrRecord>();
    if (refs.size === 0) return out;
    const ids = [...refs.keys()];
    const raw = await gitInput(c.gitDir, ['cat-file', '--batch'], ids.map((id) => refs.get(id)!).join('\n') + '\n');
    // `<oid> blob <size>\n<content>\n` per object.
    let at = 0;
    const buf = Buffer.from(raw, 'utf8');
    for (const id of ids) {
      const nl = buf.indexOf(0x0a, at);
      const header = buf.subarray(at, nl).toString('utf8').split(' ');
      const size = Number(header[2]);
      const content = buf.subarray(nl + 1, nl + 1 + size).toString('utf8');
      at = nl + 1 + size + 1;
      const rec = parseRecord(content);
      if (rec !== null) out.set(id, rec);
    }
    return out;
  }

  async #record(c: Ctx, id: string): Promise<PrRecord | null> {
    const oid = await this.#resolveBlob(c, `${this.#recordPrefix(c)}${this.#id(id)}`);
    if (oid === null) return null;
    return parseRecord(await git(c.gitDir, ['cat-file', 'blob', oid]));
  }

  async #resolveBlob(c: Ctx, ref: string): Promise<string | null> {
    try {
      const oid = (await git(c.gitDir, ['rev-parse', '--verify', '--quiet', ref])).trim();
      return OBJECT_ID.test(oid) ? oid : null;
    } catch {
      return null;
    }
  }

  async #writeRecord(c: Ctx, id: string, rec: PrRecord): Promise<void> {
    const body = JSON.stringify(rec);
    const oid = (await gitInput(c.gitDir, ['hash-object', '-w', '--stdin'], body)).trim();
    await this.#setRef(c, `${this.#recordPrefix(c)}${this.#id(id)}`, oid);
  }

  async #dropRecord(c: Ctx, id: string): Promise<void> {
    await this.#deleteRef(c, `${this.#recordPrefix(c)}${this.#id(id)}`);
  }

  // --- the remote -------------------------------------------------------

  /** Only `refs/heads/<base>` and submission branches of the target are ever written on the remote. */
  #assertRemoteRef(c: Ctx, ref: string): void {
    const sub = `refs/heads/gitsheets/submissions/${c.short}/`;
    const ok = ref === `refs/heads/${c.base}` || (ref.startsWith(sub) && SUBMISSION_ID.test(ref.slice(sub.length)));
    if (!ok) throw new ApiError('internal_error', `refusing to write ${JSON.stringify(ref)} on the remote`);
  }

  async #remoteGit(c: Ctx, args: string[]): Promise<{ stdout: string; stderr: string }> {
    const token = this.options.parsedRemote.origin === null ? null : await this.#token();
    return remoteGit(c.gitDir, args, { remote: this.options.parsedRemote, token, timeoutMs: this.options.timeoutMs, secrets: this.#secrets });
  }

  /** Push `oid` to `ref` on the remote, never forced: 'pushed', or 'rejected' when the remote has commits it lacks. */
  async #push(c: Ctx, oid: string, ref: string): Promise<'pushed' | 'rejected'> {
    this.#assertRemoteRef(c, ref);
    if (!OBJECT_ID.test(oid)) throw new ApiError('internal_error', 'not an object id');
    try {
      await this.#remoteGit(c, ['push', '--porcelain', '--', this.options.remote, `${oid}:${ref}`]);
      return 'pushed';
    } catch (err) {
      const out = err instanceof RemoteGitError ? err.output : '';
      if (/\[rejected\]|non-fast-forward|fetch first/.test(out)) return 'rejected';
      throw err;
    }
  }

  async #deleteRemoteBranch(c: Ctx, id: string): Promise<void> {
    const ref = `refs/heads/${this.#branchName(c, id)}`;
    this.#assertRemoteRef(c, ref);
    try {
      await this.#remoteGit(c, ['push', '--porcelain', '--', this.options.remote, `:${ref}`]);
    } catch (err) {
      const out = err instanceof RemoteGitError ? err.output : '';
      if (!/remote ref does not exist/.test(out)) throw err;
    }
    await this.#deleteRef(c, `${this.#trackPrefix(c)}${id}`).catch(() => undefined);
  }

  async #fetch(c: Ctx): Promise<void> {
    await this.#remoteGit(c, [
      'fetch',
      '--prune',
      '--no-tags',
      '--no-write-fetch-head',
      '--',
      this.options.remote,
      `+refs/heads/${c.base}:${this.#trackBase(c)}`,
      `+refs/heads/gitsheets/submissions/${c.short}/*:${this.#trackPrefix(c)}*`,
    ]);
  }

  // --- the API ----------------------------------------------------------

  #backingOff(): boolean {
    return Date.now() < this.#backoffUntil;
  }

  /** One API call, unless rate limited; a rate limit sets the backoff. */
  async #call<T>(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<{ status: number; data: T }> {
    if (this.#backingOff()) {
      throw new GithubError(`rate limited by GitHub until ${new Date(this.#backoffUntil).toISOString()}`, { rateLimited: true, retryAt: this.#backoffUntil });
    }
    try {
      const res = await this.#api.request<T>(method, path, body, okStatuses);
      this.#backoffStep = 0;
      return res;
    } catch (err) {
      if (err instanceof GithubError && err.rateLimited) {
        this.#backoffStep += 1;
        const fallback = Date.now() + Math.min(BACKOFF_MS * 2 ** (this.#backoffStep - 1), BACKOFF_MAX_MS);
        this.#backoffUntil = err.retryAt ?? fallback;
        throw new GithubError(`rate limited by GitHub until ${new Date(this.#backoffUntil).toISOString()}`, { status: err.status, rateLimited: true, retryAt: this.#backoffUntil });
      }
      throw err;
    }
  }

  #repoPath(): string {
    return `repos/${this.options.repo}`;
  }

  #ours(c: Ctx, pr: PullRequest): string | null {
    const prefix = `gitsheets/submissions/${c.short}/`;
    // Same-repository pull requests only: a fork's branch of the same name is not a submission.
    const full = pr.head.repo?.full_name;
    if (typeof full !== 'string' || full.toLowerCase() !== this.options.repo.toLowerCase()) return null;
    if (!pr.head.ref.startsWith(prefix)) return null;
    const id = pr.head.ref.slice(prefix.length);
    return SUBMISSION_ID.test(id) ? id : null;
  }

  async #findOpen(c: Ctx, id: string): Promise<PullRequest | null> {
    const branch = this.#branchName(c, id);
    const q = new URLSearchParams({ head: `${this.#owner}:${branch}`, state: 'open', per_page: '100' });
    const { data } = await this.#call<PullRequest[]>('GET', `${this.#repoPath()}/pulls?${q}`);
    return (data ?? []).find((p) => p.head.ref === branch && p.state === 'open' && this.#ours(c, p) === id) ?? null;
  }

  /** Every open pull request into the base from one of the target's submission branches, by id. */
  async #listOpen(c: Ctx): Promise<Map<string, PullRequest>> {
    const out = new Map<string, PullRequest>();
    for (let page = 1; page <= 100; page++) {
      const q = new URLSearchParams({ state: 'open', base: c.base, per_page: '100', page: String(page) });
      const { data } = await this.#call<PullRequest[]>('GET', `${this.#repoPath()}/pulls?${q}`);
      const list = data ?? [];
      for (const pr of list) {
        const id = this.#ours(c, pr);
        if (id !== null && pr.state === 'open') out.set(id, pr);
      }
      if (list.length < 100) break;
    }
    this.#openCount = out.size;
    return out;
  }

  async #getPr(n: number): Promise<PullRequest> {
    return (await this.#call<PullRequest>('GET', `${this.#repoPath()}/pulls/${n}`)).data;
  }

  // --- mirroring one submission -----------------------------------------

  /** Push an open submission's branch and find or open its pull request. */
  async #ensure(c: Ctx, id: string, head: string, report?: GithubSyncReport): Promise<void> {
    let rec = await this.#record(c, id);
    if (rec?.close !== undefined) {
      // The same id was rejected earlier and is back (its Idempotency-Key used again): finish that first.
      await this.#finishClose(c, id, rec);
      rec = null;
    }
    const linked = rec !== null && rec.state === 'open' && rec.number !== null;
    if (!linked && this.options.maxOpenPullRequests !== undefined) {
      if (this.#openCount === null) await this.#listOpen(c);
      if (this.#openCount! >= this.options.maxOpenPullRequests) {
        this.#deferred.add(id);
        this.#errors.delete(id);
        return;
      }
    }
    if ((await this.#push(c, head, `refs/heads/${this.#branchName(c, id)}`)) === 'rejected') {
      throw new Error('GitHub has commits on this submission branch that the local one lacks: the next sync brings them');
    }
    await this.#setRef(c, `${this.#trackPrefix(c)}${id}`, head);
    this.#diverged.delete(id);
    if (!linked) {
      let pr = await this.#findOpen(c, id);
      if (pr === null) {
        const detail = await this.#store.submission(id, { check: false });
        if (detail === null) throw new Error('the submission does not read back');
        const changes = detail.changes.map((ch) => ({ sheet: ch.sheet, path: ch.path, status: ch.status, attachments: ch.attachments.length }));
        try {
          pr = (
            await this.#call<PullRequest>('POST', `${this.#repoPath()}/pulls`, {
              title: pullRequestTitle(detail.subject, id),
              body: pullRequestBody(id, changes),
              head: this.#branchName(c, id),
              base: c.base,
              maintainer_can_modify: false,
            })
          ).data;
          if (this.#openCount !== null) this.#openCount += 1;
          report?.opened.push(id);
        } catch (err) {
          // 422: one already exists for this head (a create that landed but whose answer was lost).
          if (!(err instanceof GithubError) || err.status !== 422) throw err;
          pr = await this.#findOpen(c, id);
          if (pr === null) throw err;
        }
      }
      await this.#writeRecord(c, id, { number: pr.number, url: pr.html_url, state: 'open' });
    }
    this.#deferred.delete(id);
    this.#errors.delete(id);
  }

  /** Finish mirroring a reject: the comment (once), the close, the remote branch; then forget it. */
  async #finishClose(c: Ctx, id: string, rec: PrRecord): Promise<void> {
    const close = rec.close ?? { reason: null, commented: false };
    if (rec.number !== null) {
      if (close.reason !== null && close.reason.trim() !== '' && !close.commented) {
        await this.#call('POST', `${this.#repoPath()}/issues/${rec.number}/comments`, { body: rejectComment(close.reason) });
        close.commented = true;
        await this.#writeRecord(c, id, { ...rec, close });
      }
      // A pull request GitHub already closed or merged answers 422 to a close: nothing left to do.
      await this.#call('PATCH', `${this.#repoPath()}/pulls/${rec.number}`, { state: 'closed' }, [422]);
    }
    await this.#deleteRemoteBranch(c, id);
    await this.#dropRecord(c, id);
    this.#errors.delete(id);
  }

  // --- the target -------------------------------------------------------

  /** Bring the target and GitHub's base in step as far as that needs no guess. */
  async #syncTarget(c: Ctx): Promise<GithubSyncReport['target']> {
    const local = await this.#resolve(c, `refs/heads/${c.short}`);
    const remote = await this.#resolve(c, this.#trackBase(c));
    if (local === null) return 'unknown';
    if (remote === local) {
      this.#targetDiverged = false;
      this.#targetError = null;
      return 'up-to-date';
    }
    if (remote !== null && (await c.r.isAncestor(local, remote))) {
      await this.#setRef(c, `refs/heads/${c.short}`, remote, local);
      this.#targetDiverged = false;
      this.#targetError = null;
      return 'fast-forwarded';
    }
    if (remote === null || (await c.r.isAncestor(remote, local))) {
      if ((await this.#push(c, local, `refs/heads/${c.base}`)) === 'rejected') {
        this.#targetError = `GitHub's ${c.base} has commits the target lacks: the next sync fetches them`;
        return 'unknown';
      }
      await this.#setRef(c, this.#trackBase(c), local);
      this.#targetDiverged = false;
      this.#targetError = null;
      return 'pushed';
    }
    this.#targetDiverged = true;
    this.#targetError = `the target and GitHub's ${c.base} have diverged: merge one into the other with git; nothing is pushed or fast-forwarded until then`;
    return 'diverged';
  }

  // --- the operations ---------------------------------------------------

  /** After a submission commit: mirror it, then what else is pending. */
  async afterSubmit(id: string): Promise<void> {
    const c = await this.#ctx();
    const sub = await this.#store.lookup(id);
    if (sub !== null && sub.status === 'open') {
      try {
        await this.#ensure(c, id, sub.commit);
      } catch (err) {
        this.#errors.set(id, messageOf(err, this.#secrets));
      }
    }
    // The rest of what is pending; this one was just tried.
    await this.run(false, new Set([id]));
  }

  /** After a direct write: push the target, then what else is pending. */
  async afterWrite(): Promise<void> {
    await this.run(false);
  }

  /** After a local accept: push the target; the pull request follows on GitHub's side. */
  async afterAccept(id: string): Promise<void> {
    const c = await this.#ctx();
    try {
      await this.#syncTarget(c);
      const rec = await this.#record(c, id);
      if (rec !== null && rec.state === 'open' && rec.number !== null && !this.#targetDiverged && this.#targetError === null) {
        const pr = await this.#getPr(rec.number);
        if (pr.merged === true) {
          await this.#writeRecord(c, id, { ...rec, state: 'merged' });
          if (this.options.deleteMergedBranches) await this.#deleteRemoteBranch(c, id);
        }
      }
      this.#errors.delete(id);
    } catch (err) {
      this.#errors.set(id, messageOf(err, this.#secrets));
    }
    await this.run(false, new Set([id]));
  }

  /** The pull request record before a local reject deletes the branch. */
  async beforeReject(id: string): Promise<PrRecord | null> {
    return this.#record(await this.#ctx(), id);
  }

  /** After a local reject: comment, close, delete the remote branch; or keep it all to retry. */
  async afterReject(id: string, before: PrRecord | null, reason: string | undefined): Promise<void> {
    const c = await this.#ctx();
    const rec: PrRecord = { ...(before ?? { number: null, url: null, state: 'open' }), close: { reason: reason ?? null, commented: false } };
    await this.#writeRecord(c, id, rec);
    try {
      await this.#finishClose(c, id, rec);
    } catch (err) {
      this.#errors.set(id, messageOf(err, this.#secrets));
    }
    await this.run(false, new Set([id]));
  }

  /**
   * An accept through GitHub's merge API: the submission must be in step
   * on both sides; GitHub merges; the target fast-forwards to its merge.
   */
  async acceptViaApi(id: string, commit: CommitMeta): Promise<{ commit: string }> {
    const c = await this.#ctx();
    const found = await this.#store.prepareAccept(id);
    const rec = await this.#record(c, id);
    if (rec === null || rec.state !== 'open' || rec.number === null || rec.close !== undefined) {
      throw new ApiError('mirror_pending', `The submission ${id} has no open pull request on GitHub yet: sync, then accept.`);
    }
    if ((await this.#resolve(c, `${this.#trackPrefix(c)}${id}`)) !== found.commit) {
      throw new ApiError('mirror_pending', `GitHub's branch for the submission ${id} is not at its head: sync, then accept.`);
    }
    const local = await this.#resolve(c, `refs/heads/${c.short}`);
    if (local === null || local !== (await this.#resolve(c, this.#trackBase(c)))) {
      throw new ApiError('mirror_pending', `The target and GitHub's ${c.base} are not in step: sync, then accept.`);
    }
    const [title = '', ...rest] = commit.message.split('\n');
    const trailers = commit.trailers.map((t) => `${t.key}: ${t.value}`).join('\n');
    const body = [rest.join('\n').trim(), trailers].filter((x) => x !== '').join('\n\n');
    let sha: unknown;
    try {
      const res = await this.#call<{ sha?: unknown; merged?: unknown }>('PUT', `${this.#repoPath()}/pulls/${rec.number}/merge`, {
        merge_method: 'merge',
        sha: found.commit,
        commit_title: title,
        commit_message: body,
      });
      sha = res.data?.sha;
    } catch (err) {
      throw new ApiError('mirror_failed', `GitHub did not merge the pull request: ${messageOf(err, this.#secrets)}`);
    }
    try {
      await this.#fetch(c);
    } catch (err) {
      throw new ApiError('mirror_failed', `GitHub merged the pull request, but fetching it failed (the next sync brings it): ${messageOf(err, this.#secrets)}`);
    }
    const remote = await this.#resolve(c, this.#trackBase(c));
    if (remote === null || !(await c.r.isAncestor(local, remote)) || !(await c.r.isAncestor(found.commit, remote))) {
      throw new ApiError('mirror_failed', `GitHub merged the pull request, but its ${c.base} does not follow the target: the next sync reports why.`);
    }
    await this.#setRef(c, `refs/heads/${c.short}`, remote, local);
    await this.#writeRecord(c, id, { ...rec, state: 'merged' });
    if (this.options.deleteMergedBranches) await this.#deleteRemoteBranch(c, id).catch(() => undefined);
    this.#errors.delete(id);
    return { commit: typeof sha === 'string' && OBJECT_ID.test(sha) ? sha : remote };
  }

  /**
   * One pass of the mirror. With `fetch`, a sync (specs/api/http.md § Sync);
   * without, the retry every write runs: no fetch, no reading of GitHub's
   * pull requests, only the work still pending.
   */
  async run(fetch: boolean, skip: ReadonlySet<string> = new Set()): Promise<GithubSyncReport> {
    const report: GithubSyncReport = {
      ok: true,
      target: 'unknown',
      opened: [],
      merged: [],
      closed: [],
      imported: [],
      updated: [],
      pending: [],
      error: null,
      retryAt: null,
    };
    const fail = (err: unknown): void => {
      report.ok = false;
      report.error ??= messageOf(err, this.#secrets);
    };
    const c = await this.#ctx();

    // 1. Fetch.
    if (fetch) {
      try {
        await this.#fetch(c);
      } catch (err) {
        fail(err);
        return this.#finish(report);
      }
    }

    // 2. The target.
    try {
      report.target = await this.#syncTarget(c);
      if (this.#targetError !== null && report.target !== 'diverged') fail(new Error(this.#targetError));
    } catch (err) {
      this.#targetError = messageOf(err, this.#secrets);
      fail(err);
    }

    // 3. Pull requests, as GitHub has them.
    if (fetch) {
      try {
        await this.#reconcilePullRequests(c, report);
      } catch (err) {
        fail(err);
      }
    }

    // 4. Submission branches.
    const branches = new Map((await this.#store.branches()).map((b) => [b.id, b.head]));
    const tracked = await this.#refs(c, this.#trackPrefix(c));
    let records = await this.#records(c);
    for (const [id, remote] of fetch ? tracked : new Map<string, string>()) {
      const rec = records.get(id);
      if (rec?.close !== undefined || rec?.state === 'closed') continue;
      const local = branches.get(id);
      try {
        if (local === undefined) {
          await this.#setRef(c, `refs/heads/${this.#branchName(c, id)}`, remote, null);
          branches.set(id, remote);
          report.imported.push(id);
        } else if (local === remote) {
          this.#diverged.delete(id);
        } else if (await c.r.isAncestor(local, remote)) {
          await this.#setRef(c, `refs/heads/${this.#branchName(c, id)}`, remote, local);
          branches.set(id, remote);
          this.#diverged.delete(id);
          report.updated.push(id);
        } else if (!(await c.r.isAncestor(remote, local))) {
          this.#diverged.add(id);
          this.#errors.set(id, 'the branch has commits on GitHub and locally that the other lacks: merge one into the other with git');
        }
      } catch (err) {
        this.#errors.set(id, messageOf(err, this.#secrets));
        fail(err);
      }
    }

    // 5. What is still to do: rejects to finish, branches to push, pull requests to open.
    records = await this.#records(c);
    for (const [id, rec] of records) {
      if (rec.close === undefined || branches.has(id) || skip.has(id)) continue;
      try {
        await this.#finishClose(c, id, rec);
      } catch (err) {
        this.#errors.set(id, messageOf(err, this.#secrets));
        fail(err);
      }
    }
    for (const [id, head] of branches) {
      const rec = records.get(id);
      const linked = rec !== undefined && rec.state === 'open' && rec.number !== null && rec.close === undefined;
      if (this.#diverged.has(id) || skip.has(id)) continue;
      if (linked && tracked.get(id) === head) continue;
      if (rec?.state === 'merged') continue;
      try {
        // An accepted submission never needs a pull request of its own: its merge travels with the target.
        const tip = await this.#resolve(c, `refs/heads/${c.short}`);
        if (tip !== null && (tip === head || (await c.r.isAncestor(head, tip)))) continue;
        const sub = await this.#store.lookup(id);
        if (sub === null || sub.status !== 'open') continue;
        await this.#ensure(c, id, sub.commit, report);
      } catch (err) {
        this.#errors.set(id, messageOf(err, this.#secrets));
        fail(err);
      }
    }
    return this.#finish(report);
  }

  #finish(report: GithubSyncReport): GithubSyncReport {
    report.pending = [...new Set([...this.#errors.keys(), ...this.#deferred])].sort();
    if (this.#backingOff()) report.retryAt = new Date(this.#backoffUntil).toISOString();
    return report;
  }

  /** Step 3 of a sync: open pull requests listed, merged and closed ones found, records kept in step. */
  async #reconcilePullRequests(c: Ctx, report: GithubSyncReport): Promise<void> {
    const open = await this.#listOpen(c);
    const records = await this.#records(c);
    const tracked = await this.#refs(c, this.#trackPrefix(c));
    for (const [id, pr] of open) {
      const rec = records.get(id);
      if (rec?.close !== undefined) continue;
      if (rec === undefined || rec.state !== 'open' || rec.number !== pr.number) {
        await this.#writeRecord(c, id, { number: pr.number, url: pr.html_url, state: 'open' });
      }
    }
    for (const [id, rec] of records) {
      if (rec.close !== undefined) continue;
      if (rec.state === 'open' && rec.number !== null && !open.has(id)) {
        const pr = await this.#getPr(rec.number);
        if (pr.merged === true) {
          await this.#writeRecord(c, id, { ...rec, state: 'merged' });
          rec.state = 'merged';
          report.merged.push(id);
          // Squashed or rebased on GitHub: the head is not in the target, but the pull request is done.
          const ref = `refs/heads/${this.#branchName(c, id)}`;
          const local = await this.#resolve(c, ref);
          const tip = await this.#resolve(c, `refs/heads/${c.short}`);
          const inStep = tip !== null && tip === (await this.#resolve(c, this.#trackBase(c)));
          if (local !== null && tip !== null && inStep && !(await c.r.isAncestor(local, tip))) await this.#deleteRef(c, ref, local);
        } else if (pr.state === 'closed') {
          await this.#writeRecord(c, id, { ...rec, state: 'closed' });
          rec.state = 'closed';
          const ref = `refs/heads/${this.#branchName(c, id)}`;
          const local = await this.#resolve(c, ref);
          if (local !== null) await this.#deleteRef(c, ref, local);
          report.closed.push(id);
        }
      }
      if (rec.state === 'merged' && this.options.deleteMergedBranches && tracked.has(id)) {
        await this.#deleteRemoteBranch(c, id);
      } else if ((rec.state === 'closed' || rec.state === 'merged') && !tracked.has(id) && !open.has(id)) {
        // Nothing left on GitHub; a merged one is kept while its local branch is.
        if (rec.state === 'closed' || (await this.#resolve(c, `refs/heads/${this.#branchName(c, id)}`)) === null) await this.#dropRecord(c, id);
      }
    }
  }

  /** `pullRequest` and `mirror` for each submission (specs/api/http.md § The submission object, mirrored). */
  async decorate<T extends Submission>(subs: T[]): Promise<Array<T & { pullRequest: PullRequestLink | null; mirror: MirrorStatus }>> {
    if (subs.length === 0) return [];
    const c = await this.#ctx();
    const records = await this.#records(c);
    const tracked = await this.#refs(c, this.#trackPrefix(c));
    const base = await this.#resolve(c, this.#trackBase(c));
    const out: Array<T & { pullRequest: PullRequestLink | null; mirror: MirrorStatus }> = [];
    for (const sub of subs) {
      const rec = records.get(sub.id);
      const pullRequest =
        rec !== undefined && rec.number !== null && rec.url !== null && rec.close === undefined ? { number: rec.number, url: rec.url, state: rec.state } : null;
      let state: MirrorState;
      if (sub.status === 'open') {
        if (this.#diverged.has(sub.id)) state = 'diverged';
        else if (rec === undefined || rec.state !== 'open' || rec.number === null || rec.close !== undefined) {
          state = this.#deferred.has(sub.id) ? 'deferred' : rec?.state === 'merged' && this.#targetDiverged ? 'diverged' : 'pending';
        } else state = tracked.get(sub.id) === sub.commit ? 'ok' : 'pending';
      } else if (base !== null && (base === sub.commit || (await c.r.isAncestor(sub.commit, base)))) state = 'ok';
      else state = this.#targetDiverged ? 'diverged' : 'pending';
      const error = state === 'ok' ? null : (this.#errors.get(sub.id) ?? (sub.status === 'accepted' ? this.#targetError : null));
      out.push({ ...sub, pullRequest, mirror: { state, error } });
    }
    return out;
  }
}

function parseRecord(text: string): PrRecord | null {
  try {
    const v = JSON.parse(text) as Record<string, unknown>;
    const number = typeof v['number'] === 'number' && Number.isInteger(v['number']) ? v['number'] : null;
    const url = typeof v['url'] === 'string' ? v['url'] : null;
    const state = v['state'] === 'open' || v['state'] === 'closed' || v['state'] === 'merged' ? v['state'] : 'open';
    const rec: PrRecord = { number, url, state };
    const close = v['close'] as Record<string, unknown> | undefined;
    if (close !== undefined && close !== null && typeof close === 'object') {
      rec.close = { reason: typeof close['reason'] === 'string' ? close['reason'] : null, commented: close['commented'] === true };
    }
    return rec;
  } catch {
    return null;
  }
}
