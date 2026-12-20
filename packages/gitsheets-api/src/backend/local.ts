// The local backend: the library against a repository on disk.
// See specs/api/http.md § The backend, § Where the repository comes from.

import { posix } from 'node:path';
import { Readable } from 'node:stream';

import {
  openRepo,
  parseConfigToml,
  parseToml,
  RECORD_PATH_KEY,
  type AttachmentPolicy,
  type OpenRepoOptions,
  type QueryFilter,
  type Repository,
  type Sheet,
} from 'gitsheets';

import { ApiError } from '../errors.js';
import { GithubMirror, type GithubSyncReport } from '../github/mirror.js';
import { readPolicy } from '../policy.js';
import { compareCodePoints } from '../query.js';
import { bundleSchema, composeSchema } from '../schema.js';
import { queueOf } from '../write/commit.js';
import { submissionStore } from './submissions.js';
import type {
  Attachment,
  AttachmentInfo,
  Backend,
  LocalBackend,
  LocalBackendOptions,
  RecordEntry,
  SheetInfo,
  SheetListing,
  Submission,
} from '../types.js';

/**
 * A branch, tag or commit id as `git check-ref-format` would accept a name
 * (plus `HEAD` and hex ids), and nothing that `git rev-parse` would read as a
 * revision expression (`main~1`, `HEAD^`, `:/text`, `main@{1}`) or an option.
 */
export function isRefName(ref: string): boolean {
  if (ref === '' || ref.length > 1024) return false;
  if (ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.')) return false;
  // Controls, space, and the characters git forbids in ref names.
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(ref)) return false;
  if (ref.includes('..') || ref.includes('//') || ref.includes('@{') || ref === '@') return false;
  return ref.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));
}

/** How many commits' sheet handles and listings to keep warm. */
const COMMIT_CACHE_SIZE = 16;

/** A tiny LRU over a Map's insertion order. */
class Lru<V> {
  readonly #max: number;
  readonly #map = new Map<string, V>();
  constructor(max: number) {
    this.#max = max;
  }
  get(key: string): V | undefined {
    const v = this.#map.get(key);
    if (v !== undefined) {
      this.#map.delete(key);
      this.#map.set(key, v);
    }
    return v;
  }
  delete(key: string): void {
    this.#map.delete(key);
  }
  set(key: string, v: V): void {
    this.#map.delete(key);
    this.#map.set(key, v);
    while (this.#map.size > this.#max) this.#map.delete(this.#map.keys().next().value as string);
  }
}

function isTable(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
}

function errorOf(err: unknown): { code: string; message: string } {
  const code = (err as { code?: unknown } | null)?.code;
  return {
    code: typeof code === 'string' ? code : 'config_invalid',
    message: err instanceof Error ? err.message : String(err),
  };
}

function stripAnnotations(record: Record<string, unknown>): Record<string, unknown> {
  // Records from a sheet carry symbol-keyed annotations (the record path, the
  // sheet). JSON drops them; a plain copy of the string keys keeps consumers
  // of the backend from depending on them.
  return Object.fromEntries(Object.entries(record));
}

/**
 * The local backend. Its options are `openRepo`'s binding options with the
 * same resolution (option, then environment, then `gitsheets.*` git config,
 * then discovery), and `github` to mirror submissions to pull requests. The
 * repository is opened on first use.
 */
export function localBackend(opts: LocalBackendOptions = {}): LocalBackend {
  let repoPromise: Promise<Repository> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const repo = (): Promise<Repository> => {
    startTimer();
    if (repoPromise === undefined) {
      const o: OpenRepoOptions = {};
      if (opts.gitDir !== undefined) Object.assign(o, { gitDir: opts.gitDir });
      if (opts.branch !== undefined) Object.assign(o, { branch: opts.branch });
      if (opts.submodule !== undefined) Object.assign(o, { submodule: opts.submodule });
      if (opts.stagePointer !== undefined) Object.assign(o, { stagePointer: opts.stagePointer });
      repoPromise = openRepo(o);
      repoPromise.catch(() => {
        repoPromise = undefined;
      });
    }
    return repoPromise;
  };

  const sheetCache = new Lru<Promise<Record<string, Sheet>>>(COMMIT_CACHE_SIZE);
  const listingCache = new Lru<Promise<SheetListing[]>>(COMMIT_CACHE_SIZE);

  /** Every sheet at `commit`, pinned (read-only), cached per commit. */
  const sheetsAt = (commit: string): Promise<Record<string, Sheet>> => {
    let p = sheetCache.get(commit);
    if (p === undefined) {
      p = repo().then((r) => r.openSheets({ ref: commit }));
      sheetCache.set(commit, p);
      p.catch(() => sheetCache.delete(commit));
    }
    return p;
  };

  const sheetAt = async (commit: string, name: string): Promise<Sheet> => {
    const sheets = await sheetsAt(commit);
    const sheet = Object.prototype.hasOwnProperty.call(sheets, name) ? sheets[name] : undefined;
    if (sheet === undefined) {
      throw new ApiError('sheet_not_found', `No sheet named ${JSON.stringify(name)} at ${commit}.`);
    }
    return sheet;
  };

  const readText = async (commit: string, treePath: string): Promise<string | null> => {
    const r = await repo();
    try {
      const blob = await r.readBlob(commit, treePath);
      return (await blob.read()).toString('utf8');
    } catch {
      return null;
    }
  };

  const describe = async (commit: string, name: string, sheet: Sheet): Promise<SheetListing> => {
    const configPath = sheet.configPath;
    const partial: { name: string; root?: string; path?: string; format?: string; implements?: string[] } = { name };
    let gitsheet: Record<string, unknown>;
    let info: SheetInfo;
    let attachmentPolicy: AttachmentPolicy | undefined;
    try {
      // The raw config first: what it says even when the library refuses it,
      // and the [gitsheet.submissions] table the library does not read.
      const text = await readText(commit, configPath);
      if (text === null) throw new ApiError('internal_error', `${configPath} is missing at ${commit}`);
      const raw = parseConfigToml(text, configPath);
      gitsheet = isTable(raw['gitsheet']) ? raw['gitsheet'] : {};
      if (typeof gitsheet['root'] === 'string') partial.root = gitsheet['root'];
      if (typeof gitsheet['path'] === 'string') partial.path = gitsheet['path'];
      const fmt = isTable(gitsheet['format']) ? gitsheet['format']['type'] : undefined;
      partial.format = typeof fmt === 'string' ? fmt : 'toml';
      const impl = gitsheet['implements'];
      partial.implements = Array.isArray(impl) ? impl.filter((x): x is string => typeof x === 'string') : [];

      // Then the library's own open, which runs the core's checks (schema
      // files, strict keywords, contracts present, template coherence).
      const config = await sheet.readConfig();
      attachmentPolicy = config.attachments;
      const ownSchema =
        config.schema === null ? null : await bundleSchema(config.schema, configPath, (p) => readText(commit, p));
      const contracts: Array<{ name: string; doc: unknown }> = [];
      for (const contract of partial.implements) {
        const contractPath = posix.join(posix.dirname(configPath), 'contracts', `${contract}.toml`);
        const contractText = await readText(commit, contractPath);
        if (contractText === null) throw new ApiError('internal_error', `${contractPath} is missing at ${commit}`);
        contracts.push({ name: contract, doc: parseToml(contractText) });
      }
      info = {
        name,
        root: config.root,
        path: config.path,
        format: config.format.type as SheetInfo['format'],
        schema: composeSchema(ownSchema, contracts) as object | null,
        implements: partial.implements,
        geometry: await sheet.geometry(),
        policy: { submissions: null, attachments: null },
      };
    } catch (err) {
      return { ...partial, error: errorOf(err) };
    }
    try {
      info.policy = readPolicy(configPath, gitsheet, attachmentPolicy);
      return info;
    } catch (err) {
      // The sheet reads; only its [gitsheet.submissions] is unusable (writes refuse it).
      const { policy: _policy, ...rest } = info;
      return { ...rest, error: errorOf(err) };
    }
  };

  const store = submissionStore(repo, sheetsAt);
  // Built now, so a bad `github` option fails here rather than at the first write.
  const mirror = opts.github === undefined ? null : new GithubMirror(opts.github, { repo, store });

  /** The mirror's part of a write: its failures are the mirror's state, never the write's. */
  const quietly = async (step: () => Promise<unknown>): Promise<void> => {
    try {
      await step();
    } catch {
      // Recorded by the mirror where it can be; a write that landed stands.
    }
  };
  /** `pullRequest` and `mirror` on submissions, when mirroring. */
  const decorate = async <T extends Submission>(subs: T[]): Promise<T[]> => {
    if (mirror === null) return subs;
    try {
      return await mirror.decorate(subs);
    } catch {
      return subs;
    }
  };

  const startTimer = (): void => {
    if (mirror === null || closed || timer !== undefined || mirror.options.syncIntervalMs === 0) return;
    timer = setInterval(() => {
      void backend.sync().catch(() => undefined);
    }, mirror.options.syncIntervalMs);
    timer.unref();
  };

  const backend: LocalBackend = {
    inspect: (commit, changes) => store.inspect(commit, changes),
    async write(input) {
      const res = await store.write(input);
      if (mirror !== null && res.commit !== null) await quietly(() => mirror.afterWrite());
      return res;
    },
    async submit(input, _actor, id) {
      const res = await store.submit(input, id);
      if (mirror === null || res.submission === null) return res;
      await quietly(() => mirror.afterSubmit(id));
      const [submission] = await decorate([(await store.lookup(id)) ?? res.submission]);
      return { submission: submission!, created: res.created };
    },
    async submissions(o) {
      const res = await store.submissions(o);
      return { total: res.total, submissions: await decorate(res.submissions) };
    },
    async lookup(id) {
      const sub = await store.lookup(id);
      return sub === null ? null : (await decorate([sub]))[0]!;
    },
    async submission(id) {
      const detail = await store.submission(id);
      return detail === null ? null : (await decorate([detail]))[0]!;
    },
    async accept(id, _actor, commit) {
      if (mirror !== null && mirror.options.acceptVia === 'api') return mirror.acceptViaApi(id, commit);
      const res = await store.accept(id, commit);
      if (mirror !== null) await quietly(() => mirror.afterAccept(id));
      return res;
    },
    async reject(id, _actor, reason) {
      let before = null;
      if (mirror !== null) {
        try {
          before = await mirror.beforeReject(id);
        } catch {
          before = null;
        }
      }
      await store.reject(id);
      if (mirror !== null) await quietly(() => mirror.afterReject(id, before, reason));
    },

    async sync(): Promise<GithubSyncReport | null> {
      if (mirror === null) return null;
      return queueOf(backend).run(() => mirror.run(true));
    },

    close() {
      closed = true;
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },

    async binding() {
      const r = await repo();
      return { kind: 'local', branch: r.branch, submodule: r.submodule };
    },

    async resolve(ref?: string) {
      const r = await repo();
      if (ref === undefined) {
        const tip = await r.readCommit();
        const target = r.branch === null ? 'HEAD' : `refs/heads/${r.branch}`;
        return { ref: target, commit: tip?.hash ?? null };
      }
      if (!isRefName(ref)) return { ref, commit: null };
      return { ref, commit: await r.resolveRef(ref) };
    },

    async sheets(commit: string) {
      let p = listingCache.get(commit);
      if (p === undefined) {
        p = (async () => {
          const sheets = await sheetsAt(commit);
          const names = Object.keys(sheets).sort();
          return Promise.all(names.map((n) => describe(commit, n, sheets[n]!)));
        })();
        listingCache.set(commit, p);
        p.catch(() => listingCache.delete(commit));
      }
      return p;
    },

    async *records(commit: string, name: string, filter?: QueryFilter): AsyncIterable<RecordEntry> {
      const sheet = await sheetAt(commit, name);
      for await (const record of sheet.query(filter ?? {})) {
        const r = record as Record<string | symbol, unknown>;
        yield { sheet: name, path: String(r[RECORD_PATH_KEY]), record: stripAnnotations(record) };
      }
    },

    async record(commit: string, name: string, path: string) {
      const sheet = await sheetAt(commit, name);
      const record = await sheet.get(path);
      if (record === undefined) return null;
      const attachments: AttachmentInfo[] = [];
      for await (const a of sheet.attachments(path)) {
        attachments.push({ name: a.name, mimeType: a.mimeType, hash: a.blob.hash, size: a.blob.size });
      }
      attachments.sort((a, b) => compareCodePoints(a.name, b.name));
      return { sheet: name, path, record: stripAnnotations(record), attachments };
    },

    async attachment(commit: string, name: string, path: string, attachmentName: string): Promise<Attachment | null> {
      const sheet = await sheetAt(commit, name);
      // Only a record's own directory holds its attachments: without the
      // record, the directory may be another level of the path template.
      if ((await sheet.get(path)) === undefined) return null;
      for await (const a of sheet.attachments(path)) {
        if (a.name !== attachmentName) continue;
        const blob = a.blob;
        return {
          name: a.name,
          mimeType: a.mimeType,
          hash: blob.hash,
          size: blob.size,
          stream: () => Readable.toWeb(blob.stream()) as ReadableStream<Uint8Array>,
        };
      }
      return null;
    },
  };
  return backend;
}
