// Repository — entry point. A thin orchestration shell over the Rust core
// (`gitsheets-core`, via the `@gitsheets/core-napi` addon): transactions run on
// `CoreTransaction`, reads resolve against a captured tree ref, and the only
// remaining git shell-outs are genuine porcelain (ref resolution, sheet
// discovery, author config). See specs/api/repository.md.

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';

import { addon, callCore, CoreTransaction } from './core.js';
import { cleanGitEnv, gitExec } from './git-exec.js';
import type { OpenSheetContractOptions } from './contracts.js';
import { ConfigError, NotFoundError, RefError, TransactionError, type ValidationIssue } from './errors.js';
import type { RecordLike } from './path-template/index.js';
import {
  PushDaemon,
  resolveBackoff,
  type PushDaemonOptions,
} from './push-daemon.js';
import { Sheet } from './sheet.js';
import {
  advanceDetachedHead,
  gitlinkCommit,
  locateSubmoduleGitDir,
  resolveStagePointer,
  resolveSubmodulePath,
  stageGitlink,
  submoduleNameForPath,
  superprojectWorkTree,
  type SubmoduleSource,
  type SuperprojectBinding,
} from './submodule.js';
import {
  Mutex,
  Transaction,
  normalizeTrailers,
  resolveAuthor,
  transactionContext,
  type Author,
  type Trailers,
  type TransactionHandler,
  type TransactionOptions,
  type TransactionResult,
} from './transaction.js';
import { coreIssueToIssue, type StandardSchemaV1 } from './validation.js';
import { EMPTY_TREE_HASH, makeBlobHandle, type BlobHandle } from './working-tree.js';

const exec = promisify(execFile);

/**
 * Marks async contexts that hold the repository write lock via
 * `repo.withLock`. Used to detect self-deadlock shapes (withLock-in-withLock,
 * transact-in-withLock) and throw TransactionError('lock_held') instead of
 * queueing forever. Module-level like `transactionContext` — the stored value
 * is the Repository whose lock is held.
 */
const lockContext = new AsyncLocalStorage<Repository>();

export interface OpenRepoOptions {
  /** Path to a `.git` directory. If omitted, discovered from the cwd upward. */
  readonly gitDir?: string;
  /** Working tree path; default `null` (bare-style operation). */
  readonly workTree?: string | null;
  /**
   * The repository's **default branch** (`'data'` or `'refs/heads/data'`):
   * the branch live sheets read, transactions commit to by default, and
   * `refresh` / `sync` / `fetch` / the push daemon / `merge` target when
   * given no ref. Default: `GITSHEETS_BRANCH`, else the `gitsheets.branch`
   * git config of the opened repository, else the branch `HEAD` points at.
   * `null` opts out: bind to the branch `HEAD` points at without reading
   * `GITSHEETS_BRANCH` or `gitsheets.branch`.
   * A tag, commit, or malformed name is `ConfigError(config_invalid)`; an
   * unborn branch is a fresh-repo start. See specs/behaviors/default-branch.md.
   */
  readonly branch?: string | null;
  /**
   * **Submodule mode**: open the submodule at this path (relative to the
   * superproject root, as in `.gitmodules`) instead of the superproject.
   * Its `HEAD` is the superproject's managed pointer: the default branch is
   * `HEAD`'s branch, or `HEAD` itself when detached (a commit then advances
   * `HEAD` directly). `branch` then names a branch *of the submodule*.
   * Default: `GITSHEETS_SUBMODULE`, else the superproject's
   * `gitsheets.submodule` git config, else none. `null` opts out: open the
   * repository `gitDir` / discovery names, without reading
   * `GITSHEETS_SUBMODULE` or `gitsheets.submodule`. A submodule with no git
   * dir is `ConfigError(config_missing)` naming `git sheet submodule init <path>`.
   * See specs/behaviors/default-branch.md "Submodule mode".
   */
  readonly submodule?: string | null;
  /**
   * Submodule mode: bind read-only to the commit the superproject's
   * commit-ish `at` gitlinks for the submodule — every sheet ref-pinned
   * there, every ref-moving operation `TransactionError(transaction_required)`.
   * `RefError(ref_not_found)` when `at` has no gitlink at the path.
   */
  readonly at?: string;
  /**
   * Submodule mode: after each commit that moves the pointer, also update
   * the superproject's index entry for the gitlink (`160000 <commit>`).
   * Never commits in the superproject. Default: `GITSHEETS_STAGE_POINTER`,
   * else the superproject's `gitsheets.stagePointer` git config, else false.
   */
  readonly stagePointer?: boolean;
}

export interface OpenSheetOptions<T extends RecordLike = RecordLike> {
  /** Sub-directory under the data tree to scope this sheet to; default '.'. */
  readonly root?: string;
  /**
   * Optional sub-prefix under the resolved sheet root (and under `root` if
   * set). Records read/written by this Sheet live at
   * `<configRoot>/<prefix>/<rendered-path>.toml`. Use for multi-tenant
   * sub-tree partitioning of a sheet's records. See specs/api/cli.md and #148.
   */
  readonly prefix?: string;
  /**
   * Pin reads to the tree `ref` resolves to now (a branch, tag, commit, or
   * tree hash): a read-only sheet excluded from auto-refresh and
   * `repo.refresh()`; only `sheet.refresh()` re-resolves the ref. Writes throw
   * `TransactionError(transaction_required)`. See specs/api/repository.md
   * `opts.ref` and specs/behaviors/freshness.md "Ref-pinned sheets".
   */
  readonly ref?: string;
  /** Standard Schema validator; runs after the persisted JSON Schema. */
  readonly validator?: StandardSchemaV1<unknown, T>;
  /**
   * Consumer-side contract verification (the two-rung ladder) — verifies this
   * sheet against a contract document the consumer holds before the handle is
   * returned. See specs/behaviors/contracts.md "Consumer verification" and
   * specs/api/repository.md. Throws `ContractError('contract_unsatisfied')`
   * on failure.
   */
  readonly contract?: OpenSheetContractOptions;
}

/** Options for {@link Repository.openSheets}. No `validator` — use {@link openStore} for that. */
export interface OpenSheetsOptions {
  /** Sub-directory under the data tree to scope every sheet to; default '.'. */
  readonly root?: string;
  /** Optional sub-prefix applied to every sheet opened. See {@link OpenSheetOptions}. */
  readonly prefix?: string;
  /** Discover and pin every sheet at this ref (read-only). See {@link OpenSheetOptions.ref}. */
  readonly ref?: string;
}

/** One direct entry of a tree, from {@link Repository.listTree}. */
export interface TreeEntry {
  readonly name: string;
  readonly type: 'blob' | 'tree' | 'commit';
  /** Git's octal mode string (`100644`, `100755`, `120000`, `040000`, `160000`). */
  readonly mode: string;
  readonly hash: string;
}

/** Options for {@link Repository.sync}. See specs/behaviors/push-sync.md "Sync". */
export interface SyncOptions {
  /** Remote name; default `origin`. */
  readonly remote?: string;
  /** Branch to sync; default: the repository's default branch (RefError when bound to a detached HEAD). */
  readonly branch?: string;
  /** Run `git fetch` first; default true. `false` when the caller already fetched. */
  readonly fetch?: boolean;
  /** On a replay conflict: leave everything (`fail`, default) or preserve the local tip on a side branch and adopt the remote. */
  readonly onConflict?: 'fail' | 'preserve-branch';
  /** Prefix for the preserved branch; default `conflicts/`. */
  readonly conflictBranchPrefix?: string;
  /** Push the preserved branch to the remote (best-effort); default true. */
  readonly pushConflictBranch?: boolean;
  /** Committer for replayed commits; default: the repository's identity. */
  readonly committer?: Author;
  /**
   * Awaited under the write lock after the branch moved and live sheets were
   * rebound — the caller's critical section (e.g. a hot reload's rebuild):
   * no transaction can commit between the move and its return. `transact` /
   * `withLock` inside it are `lock_held`. Not called when nothing moved.
   */
  readonly afterMove?: (result: SyncResult) => void | Promise<void>;
}

/** Options for {@link Repository.fetch}. */
export interface FetchOptions {
  /** Remote name; default `origin`. */
  readonly remote?: string;
  /** Branch to fetch; default: the repository's default branch (RefError when bound to a detached HEAD). */
  readonly branch?: string;
}

/** Options for {@link Repository.push}. See specs/api/repository.md#repopushopts. */
export interface PushOptions {
  /** Remote name; default `origin`. */
  readonly remote?: string;
  /** Branch to push; default: the repository's default branch (RefError when bound to a detached HEAD). */
  readonly branch?: string;
  /** Push the branch up to this commit: the tip or a first-parent ancestor of it. Default: the tip. */
  readonly to?: string;
}

/** The outcome of {@link Repository.push}: a rejection or failure is a value, not a throw. */
export interface PushResult {
  readonly outcome: 'pushed' | 'up-to-date' | 'non-fast-forward' | 'failed';
  readonly remote: string;
  /** The short branch name. */
  readonly branch: string;
  /** The commit pushed (`to`, resolved). */
  readonly commit: string;
  /** `non-fast-forward` / `failed`: git's message. */
  readonly error?: string;
}

/** One commit as data. See specs/api/repository.md#reporeadcommitrev. */
export interface CommitInfo {
  readonly hash: string;
  readonly tree: string;
  /** The qualified ref read when `rev` was omitted; `null` when `rev` was given or HEAD is detached. */
  readonly branch: string | null;
  /** Full hashes, first parent first. */
  readonly parents: readonly string[];
  readonly author: { readonly name: string; readonly email: string; readonly date: string };
  readonly committer: { readonly name: string; readonly email: string; readonly date: string };
  readonly subject: string;
  readonly body: string;
  readonly trailers: ReadonlyArray<{ readonly key: string; readonly value: string }>;
}

/** The outcome of {@link Repository.fetch}: a failure is a value, not a throw. */
export type FetchResult =
  | { readonly ok: true; readonly remoteRef: string; readonly remoteCommit: string }
  | { readonly ok: false; readonly remoteRef: string; readonly error: string };

/** The outcome of {@link Repository.sync}. */
export interface SyncResult {
  readonly outcome: 'in-sync' | 'fast-forwarded' | 'ahead' | 'rebased' | 'conflict' | 'conflict-escaped' | 'fetch-failed';
  readonly oldCommit: string;
  readonly newCommit: string;
  readonly ahead: number;
  readonly behind: number;
  readonly conflictCommit?: string;
  readonly conflictBranch?: string;
  readonly conflictBranchPushed?: boolean;
  readonly fetchError?: string;
}

/** Options for {@link Repository.merge}. See specs/behaviors/merge.md. */
export interface MergeOptions {
  /** Branch, tag, or commit to merge in. */
  readonly theirs: string;
  /** Branch (or commit) to merge into; default: the repository's default branch. */
  readonly ours?: string;
  /** How to resolve conflicts the field merge cannot decide; default `fail` (report, write nothing). */
  readonly prefer?: 'fail' | 'ours' | 'theirs';
  /** Default true; false writes the merged tree and moves nothing (`dry-run`). */
  readonly commit?: boolean;
  /**
   * Default true. `false` writes a merge commit `[ours, theirs]` even when
   * `ours` is reachable from `theirs` (`git merge --no-ff`).
   */
  readonly fastForward?: boolean;
  /** Default `Merge <theirs> into <ours>`. */
  readonly message?: string;
  /**
   * Trailers for the merge commit, as `repo.transact` takes them (a record,
   * or an ordered array that may repeat a key). Unused when no merge commit
   * is written. See specs/behaviors/merge.md "Merge commits".
   */
  readonly trailers?: Trailers;
  /** Default: git config `user.name` / `user.email`, as `repo.transact`. */
  readonly author?: Author;
  /** Default: `author`. */
  readonly committer?: Author;
  /** `openSheet({ root })` scoping for sheet discovery; default `.`. */
  readonly root?: string;
}

/** One unresolved conflict from {@link Repository.merge}. */
/** One declared source (specs/behaviors/sources.md). */
export interface SourceInfo {
  readonly name: string;
  readonly description: string | null;
  /** The declared channel: a full ref name or a full commit id. */
  readonly ref: string;
  /**
   * The commit the source stands at: the nearest reconcile's, read from the
   * history (`null` when never reconciled, or with `resolve: false`).
   */
  readonly commit: string | null;
}

/** One problem `repo.checkSources` found. */
export interface SourceProblem {
  readonly source: string;
  readonly code: 'invalid' | 'undeclared' | 'not-a-parent' | 'unreachable' | 'unrecorded';
  readonly message: string;
}

/** What `repo.checkSources` reports for one commit. */
export interface SourceReport {
  readonly commit: string;
  readonly sources: SourceInfo[];
  readonly problems: SourceProblem[];
}

/** A reference spelled out: a record of `sheet` (of `source`, when given). */
export interface ReferenceTarget {
  readonly source?: string | null;
  readonly sheet: string;
  readonly key: string | number;
}

/** What `repo.readReference` returns. */
export interface ReadReferenceResult {
  readonly source: string | null;
  readonly sheet: string;
  readonly key: string;
  readonly record: Record<string, unknown>;
}

/** One reference that names a target key. */
export interface ReferenceHolder {
  readonly sheet: string;
  readonly record: string;
  readonly path: string[];
}

/** What `repo.referenceUsage` returns. */
export interface ReferenceUsage {
  readonly target: { readonly source: string | null; readonly sheet: string };
  readonly total: number;
  readonly unreferenced: string[];
  readonly once: Array<{ key: string; by: ReferenceHolder }>;
  readonly multiple: Array<{ key: string; by: ReferenceHolder[] }>;
}

export interface MergeConflict {
  readonly path: string;
  /** The record's title, when it has one besides its key (specs/behaviors/titles.md). */
  readonly title?: string;
  readonly kind: 'field' | 'delete-modify' | 'blob' | 'tree';
  readonly field?: string;
  readonly ours?: string;
  readonly theirs?: string;
}

/** The outcome of {@link Repository.merge}. */
export interface MergeResult {
  readonly outcome: 'up-to-date' | 'fast-forward' | 'merged' | 'conflict' | 'dry-run';
  readonly oursCommit: string;
  readonly theirsCommit: string;
  readonly base: string | null;
  readonly tree: string | null;
  readonly commit: string | null;
  readonly mergedRecords: readonly string[];
  readonly conflicts: readonly MergeConflict[];
  /**
   * `dry-run`: what the reference pass found on the tree that would land
   * (a committing merge throws `reference_unresolved` instead); `[]`
   * otherwise. See specs/behaviors/references.md "On merge".
   */
  readonly issues: readonly ValidationIssue[];
}

/** Resolve the absolute `.git` directory for `gitDir` (or discovered from `cwd`). */
async function resolveGitDir(gitDir: string | undefined): Promise<string> {
  const cwd = gitDir ?? process.cwd();
  try {
    // An explicit gitDir is discovered from that path alone; with none, an
    // inherited GIT_DIR names the repository, as it does for git itself.
    const env = gitDir !== undefined ? cleanGitEnv() : process.env;
    const { stdout } = await exec('git', ['rev-parse', '--absolute-git-dir'], { cwd, env });
    return stdout.trim();
  } catch (err) {
    throw new ConfigError(
      'config_missing',
      `could not find a git repository at ${cwd}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

export class Repository {
  readonly #gitDir: string;
  readonly #mutex = new Mutex();
  readonly #postCommitHooks: Array<(commitHash: string) => void> = [];
  /**
   * Every live non-transaction Sheet this Repository has issued, held weakly
   * so registration imposes no lifecycle obligation on consumers. Rebound to
   * the default branch's current tree by {@link refresh} (and the transact
   * auto-refresh).
   * See specs/behaviors/freshness.md.
   */
  readonly #sheetRegistry = new Set<WeakRef<Sheet>>();
  #strictMode = false;
  #pushDaemon: PushDaemon | null = null;
  /**
   * The default branch's short name (`'main'`, `'data'`), resolved once at
   * open — or `null` when the repository is bound to a detached `HEAD`, in
   * which case every default follows `HEAD` live, exactly as before branch
   * binding existed. See specs/behaviors/default-branch.md "Resolution".
   */
  readonly #branch: string | null;
  /** Submodule mode: the superproject this repository was opened through; `null` otherwise. */
  readonly #superproject: SuperprojectBinding | null;
  /** Submodule mode: stage the moved gitlink in the superproject's index after each commit. */
  readonly #stagePointer: boolean;
  /** `openRepo({ submodule, at })`: the gitlinked commit every sheet is pinned at (read-only). */
  readonly #pinnedAt: string | null;

  constructor(opts: {
    gitDir: string;
    branch?: string | null;
    superproject?: SuperprojectBinding | null;
    stagePointer?: boolean;
    pinnedAt?: string | null;
  }) {
    this.#gitDir = opts.gitDir;
    this.#branch = opts.branch ?? null;
    this.#superproject = opts.superproject ?? null;
    this.#stagePointer = opts.stagePointer ?? false;
    this.#pinnedAt = opts.pinnedAt ?? null;
  }

  /** Discover a `.git` upward from `cwd` and open it. */
  static async fromCwd(): Promise<Repository> {
    return Repository.open({});
  }

  /** Open a specific git directory (or discover one from the cwd). */
  static async open(opts: OpenRepoOptions): Promise<Repository> {
    const gitDir = await resolveGitDir(opts.gitDir);
    const submodule = await resolveSubmodulePath(gitDir, opts.submodule);
    if (submodule === null) {
      if (opts.at !== undefined) {
        throw new ConfigError('config_invalid', 'openRepo({ at }) pins a data submodule — pass submodule (or set GITSHEETS_SUBMODULE / gitsheets.submodule)');
      }
      const branch = await resolveDefaultBranch(gitDir, opts.branch);
      return new Repository({ gitDir, branch });
    }
    return Repository.#openSubmodule(gitDir, submodule.path, submodule.source, opts);
  }

  /**
   * Submodule mode: open the submodule at `path` of the superproject at
   * `superGitDir`, with the branch tiers resolved inside the submodule.
   * See specs/behaviors/default-branch.md "Submodule mode".
   */
  static async #openSubmodule(
    superGitDir: string,
    path: string,
    source: SubmoduleSource,
    opts: OpenRepoOptions,
  ): Promise<Repository> {
    const workTree = await superprojectWorkTree(superGitDir, opts.workTree);
    const name = await submoduleNameForPath(superGitDir, workTree, path, source);
    const superproject: SuperprojectBinding = { path, name, gitDir: superGitDir, workTree };
    const gitDir = await locateSubmoduleGitDir(superproject, source);
    const branch = await resolveDefaultBranch(gitDir, opts.branch);
    const pinnedAt = opts.at !== undefined ? await gitlinkCommit(superGitDir, opts.at, path, gitDir) : null;
    const stagePointer = await resolveStagePointer(superGitDir, opts.stagePointer);
    return new Repository({ gitDir, branch, superproject, stagePointer, pinnedAt });
  }

  get gitDir(): string {
    return this.#gitDir;
  }

  /**
   * The repository's default branch as a short name (`'data'`), or `null`
   * when it is bound to a detached `HEAD`. Resolved once at open from
   * `openRepo({ branch })` → `GITSHEETS_BRANCH` → `gitsheets.branch` git
   * config → `HEAD`'s branch. See specs/behaviors/default-branch.md.
   */
  get branch(): string | null {
    return this.#branch;
  }

  /**
   * Submodule mode: the submodule's path in the superproject (`'data'`), or
   * `null` in branch mode. See specs/behaviors/default-branch.md.
   */
  get submodule(): string | null {
    return this.#superproject?.path ?? null;
  }

  /** @internal — used by Sheet to enforce strict mode. Library cross-class signal, not a consumer API. */
  isStrictMode(): boolean {
    return this.#strictMode;
  }

  /** Switch to strict mode — mutations outside repo.transact throw. One-way. */
  requireExplicitTransactions(): void {
    this.#strictMode = true;
  }

  /**
   * @internal — called from the Sheet constructor so every non-transaction
   * Sheet this Repository issues (openSheet / openSheets / openStore /
   * Sheet.clone) participates in the freshness model. Weakly held.
   */
  registerSheet(sheet: Sheet): void {
    this.#sheetRegistry.add(new WeakRef(sheet));
  }

  /**
   * @internal — the tree hash non-transaction reads currently resolve
   * against: the default branch's tree, or the empty tree when that branch
   * is unborn. Used by Sheet.refresh to rebind a single sheet.
   */
  async currentReadTree(): Promise<string> {
    return this.#resolveReadTree();
  }

  /**
   * @internal — the tree hash `ref` (a branch, tag, commit, or tree hash)
   * resolves to right now; `RefError(ref_not_found)` when it doesn't. The
   * snapshot a ref-pinned Sheet reads through, and what `Sheet.refresh`
   * re-resolves for one.
   */
  async resolveTreeForRef(ref: string): Promise<string> {
    try {
      const { stdout } = await gitExec(this.#gitDir, ['rev-parse', '--verify', '--quiet', `${ref}^{tree}`]);
      const hash = stdout.trim();
      if (hash) return hash;
    } catch {
      // fall through
    }
    throw new RefError('ref_not_found', `ref does not resolve to a tree: ${ref}`);
  }

  /**
   * Rebind every live Sheet this Repository has issued to the default
   * branch's current tree. The consumer's tool after out-of-band ref movement; not needed
   * after this repository's own transact (a successful commit auto-refreshes).
   * See specs/behaviors/freshness.md.
   */
  async refresh(): Promise<void> {
    const tree = await this.#resolveReadTree();
    this.#rebindLiveSheets(tree);
  }

  #rebindLiveSheets(tree: string): void {
    for (const ref of this.#sheetRegistry) {
      const sheet = ref.deref();
      if (sheet === undefined) {
        this.#sheetRegistry.delete(ref);
        continue;
      }
      sheet.rebindReadTree(tree);
    }
  }

  /**
   * The blob at `<ref>:<path>`, resolved at call time — independent of any
   * Sheet's read snapshot — as a BlobHandle: `hash`, `size` (from the object
   * header, no inflate), `read()`, `stream()`. One native call for the
   * metadata, no subprocess. Throws RefError (`ref_not_found`) when `ref`
   * doesn't resolve and NotFoundError (`record_not_found`) when nothing — or
   * a subtree — lives at `path`. See specs/api/repository.md#reporeadblobref-path.
   */
  async readBlob(ref: string, path: string): Promise<BlobHandle> {
    const hash = callCore(() => addon.treeEntryHash(this.#gitDir, ref, path));
    if (hash === null || hash === undefined) {
      throw new NotFoundError('record_not_found', `readBlob: no blob at ${ref}:${path}`);
    }
    return makeBlobHandle(this.#gitDir, hash, '100644');
  }

  /**
   * `(await repo.readBlob(ref, path)).stream()` — a Readable over the blob's
   * bytes with bounded buffering (in-core up to STREAM_INLINE_LIMIT, piped
   * from `git cat-file blob` above that). Same errors as readBlob.
   * See specs/behaviors/attachments.md#streaming-reads-by-keypath.
   */
  async readBlobStream(ref: string, path: string): Promise<Readable> {
    return (await this.readBlob(ref, path)).stream();
  }

  /**
   * Run `fn` while holding the repository's write lock — the same in-process
   * mutex that serializes repo.transact. For coordinating non-transact git
   * operations (external fetch + ref reset, hot reloads, raw plumbing) so
   * consumers don't need a parallel lock shadowing gitsheets' own.
   *
   * Contends FIFO with transactions from other async contexts; released when
   * `fn` settles (a throw propagates after release). NOT reentrant: calling
   * withLock inside withLock, withLock inside a transact handler, or transact
   * (incl. permissive-mode mutations) inside withLock throws
   * TransactionError('lock_held') instead of deadlocking.
   * See specs/api/repository.md#repowithlockfn.
   */
  async withLock<T>(fn: () => T | Promise<T>): Promise<T> {
    if (lockContext.getStore() === this) {
      throw new TransactionError(
        'lock_held',
        'repo.withLock inside repo.withLock would deadlock — the write lock is not reentrant',
      );
    }
    if (transactionContext.getStore() !== undefined) {
      throw new TransactionError(
        'lock_held',
        'repo.withLock inside a transaction handler would deadlock — the transaction already holds the write lock',
      );
    }
    const release = await this.#mutex.acquire();
    try {
      return await lockContext.run(this, () => fn());
    } finally {
      release();
    }
  }

  /** Resolve a ref or commit hash. Returns the full commit hash or null. */
  async resolveRef(ref: string): Promise<string | null> {
    return resolveCommit(this.#gitDir, ref);
  }

  /**
   * Write raw bytes as a loose blob in the ODB and return a gitsheets blob
   * handle — e.g. to hash binary attachment content before placing it in a
   * record's attachment tree. See specs/api/repository.md.
   */
  async writeBlob(content: Buffer): Promise<BlobHandle> {
    const hash = callCore(() => addon.writeBlob(this.#gitDir, content));
    return makeBlobHandle(this.#gitDir, hash, '100644', content);
  }

  /**
   * Open a Sheet handle bound to the workspace at the resolved ref (default:
   * the default branch). Throws ConfigError(config_missing) when `.gitsheets/<name>.toml`
   * is absent.
   */
  async openSheet<T extends RecordLike = RecordLike>(
    name: string,
    opts: OpenSheetOptions<T> = {},
  ): Promise<Sheet<T>> {
    const root = opts.root ?? '.';
    const pin = opts.ref ?? this.#pinnedAt ?? undefined;
    const readRef = pin !== undefined ? await this.resolveTreeForRef(pin) : await this.#resolveReadTree();
    const configPath = joinTreePath(root, '.gitsheets', `${name}.toml`);
    const sheetOpts: import('./sheet.js').SheetConstructorOptions<T> = {
      repo: this,
      name,
      configPath,
      readRef,
      dataBase: dataRootBase(root),
    };
    if (opts.validator !== undefined) {
      Object.assign(sheetOpts, { validator: opts.validator });
    }
    if (opts.prefix !== undefined) {
      Object.assign(sheetOpts, { prefix: opts.prefix });
    }
    if (pin !== undefined) {
      Object.assign(sheetOpts, { pinnedRef: pin });
    }
    const sheet = new Sheet<T>(sheetOpts);
    // Eagerly validate config exists by reading once.
    await sheet.readConfig();
    if (opts.contract !== undefined) {
      // Runs before the handle is returned — see specs/api/repository.md
      // `opts.contract` and specs/behaviors/contracts.md "Consumer
      // verification". Throws ContractError(contract_unsatisfied) on failure.
      await sheet.verifyContract(opts.contract);
    }
    return sheet;
  }

  /** Discover every sheet declared in `<root>/.gitsheets/*.toml`. */
  async openSheets(opts: OpenSheetsOptions = {}): Promise<Record<string, Sheet>> {
    const root = opts.root ?? '.';
    const pin = opts.ref ?? this.#pinnedAt ?? undefined;
    const readRef = pin !== undefined ? await this.resolveTreeForRef(pin) : await this.#resolveReadTree();
    let names: string[];
    try {
      names = callCore(() => addon.coreDiscoverSheets(this.#gitDir, readRef, root));
    } catch {
      return {};
    }

    const out: Record<string, Sheet> = {};
    for (const sheetName of names) {
      const sheetOpts: import('./sheet.js').SheetConstructorOptions = {
        repo: this,
        name: sheetName,
        configPath: joinTreePath(root, '.gitsheets', `${sheetName}.toml`),
        readRef,
        dataBase: dataRootBase(root),
      };
      if (opts.prefix !== undefined) {
        Object.assign(sheetOpts, { prefix: opts.prefix });
      }
      if (pin !== undefined) {
        Object.assign(sheetOpts, { pinnedRef: pin });
      }
      out[sheetName] = new Sheet(sheetOpts);
    }
    return out;
  }

  /**
   * Run a handler inside a transaction. On handler success, commit; on throw,
   * discard the tree. See specs/api/transaction.md.
   */
  async transact<T>(
    opts: TransactionOptions,
    handler: TransactionHandler<T>,
  ): Promise<TransactionResult<T>> {
    if (transactionContext.getStore() !== undefined) {
      throw new TransactionError(
        'transaction_in_progress',
        'nested repo.transact is not allowed — use tx.sheet(name) inside the handler',
      );
    }
    if (lockContext.getStore() === this) {
      // Queueing would self-deadlock: the caller's own async context already
      // holds the write lock via repo.withLock. (Permissive-mode Sheet
      // mutations auto-open transactions, so they hit this guard too.)
      throw new TransactionError(
        'lock_held',
        'repo.transact inside repo.withLock would deadlock — the write lock is already held by this context and is not reentrant',
      );
    }

    this.#assertWritable('repo.transact');
    const normalized = Transaction.normalizeOptions(opts);
    if (normalized.replace !== undefined && this.#pushDaemon !== null) {
      // The daemon would publish the open tip after every replacement
      // (specs/behaviors/push-sync.md "The push daemon and an open tip").
      throw new TransactionError(
        'replace_daemon_running',
        'replace is refused while this repository runs a push daemon: the daemon would publish the tip being replaced — stop the daemon and publish with repo.push({ to })',
      );
    }
    const author = await resolveAuthor(this.#gitDir, normalized.author);
    const committer = normalized.committer ?? author;

    const release = await this.#mutex.acquire();
    try {
      const coreOpts: import('@gitsheets/core-napi').JsTransactionOptions = {
        message: normalized.message,
        trailers: normalized.trailers,
        author,
        committer,
        timeSeconds: Math.floor(Date.now() / 1000),
        // getTimezoneOffset returns minutes local is *behind* UTC; negate for
        // git's "+HHMM"-style offset (minutes ahead of UTC).
        offsetMinutes: -new Date().getTimezoneOffset(),
      };
      if (normalized.parent !== undefined) coreOpts.parent = normalized.parent;
      if (normalized.orphan) coreOpts.orphan = true;
      if (normalized.branch !== undefined) coreOpts.branch = normalized.branch;
      if (normalized.alsoParents !== undefined) coreOpts.alsoParents = normalized.alsoParents;
      if (normalized.replace !== undefined) coreOpts.replace = normalized.replace;
      if (normalized.allowEmpty) coreOpts.allowEmpty = true;
      if (normalized.reconcile !== undefined) coreOpts.reconcile = normalized.reconcile;
      if (normalized.allowUnresolved) coreOpts.allowUnresolved = true;
      // No parent named: start from the default branch (specs/behaviors/default-branch.md).
      const start =
        normalized.parent === undefined && !normalized.orphan
          ? await this.#defaultStart()
          : { kind: 'as-given' as const };
      if (start.kind === 'tip') {
        coreOpts.parent = start.ref;
        coreOpts.branch ??= start.ref;
      } else if (start.kind === 'unborn' && normalized.replace !== undefined) {
        throw new TransactionError(
          'tip_mismatch',
          `the default branch ${start.ref} is unborn, so its tip is not ${normalized.replace}: nothing to replace`,
          { expected: normalized.replace, actual: null },
        );
      } else if (start.kind === 'unborn') {
        // Bootstrap an unborn default branch with a root commit. The core
        // resolves only HEAD's own unborn branch implicitly, so this rides
        // its orphan path; a handler that writes nothing is discarded below
        // so it still commits nothing, as on a fresh HEAD.
        if (coreOpts.branch !== undefined && (await resolveCommit(this.#gitDir, qualifyBranch(coreOpts.branch))) !== null) {
          throw new TransactionError(
            'commit_failed',
            `the default branch ${start.ref} is unborn, so there is no tip to parent a commit onto ${coreOpts.branch} — pass opts.parent explicitly`,
          );
        }
        coreOpts.orphan = true;
        coreOpts.branch ??= start.ref;
      }

      const coreTx = callCore(() => CoreTransaction.begin(this.#gitDir, coreOpts));
      const tx: Transaction = new Transaction({
        coreTx,
        gitDir: this.#gitDir,
        sheetFactory: <R extends RecordLike = RecordLike>(
          name: string,
          txn: Transaction,
          validator?: StandardSchemaV1<unknown, R>,
          prefix?: string,
        ): Sheet<R> => this.#makeTxSheet<R>(txn, name, validator, prefix),
      });

      let value: T;
      try {
        value = await transactionContext.run(tx, () => handler(tx));
      } catch (err) {
        tx.discard();
        throw err;
      }
      if (start.kind === 'unborn' && !coreTx.isMutated() && !normalized.allowEmpty) {
        tx.discard();
        return { value, commitHash: null, treeHash: null, ref: null, parentCommitHash: null, replacedCommitHash: null, issues: [], reconciled: [] };
      }
      let result = await tx.finalize(value);
      let pointerMoved = false;
      if (result.commitHash !== null && this.#superproject !== null) {
        const defaultStarted = normalized.parent === undefined && !normalized.orphan && normalized.branch === undefined;
        ({ result, pointerMoved } = await this.#advancePointer(result, defaultStarted, normalized.message));
      }
      if (result.commitHash !== null) {
        // Auto-refresh: rebind every live sheet to the default branch's
        // post-commit tree (read-your-writes — specs/behaviors/freshness.md),
        // only when this commit advanced that branch: a commit onto another
        // branch doesn't shift default-branch sheets. Bound to a detached
        // HEAD, re-resolve HEAD (a no-op unless it moved).
        if (this.#branch === null || result.ref === `refs/heads/${this.#branch}`) {
          this.#rebindLiveSheets(await this.#resolveReadTree());
        }
        for (const hook of this.#postCommitHooks) {
          try {
            hook(result.commitHash);
          } catch {
            // Hooks must not break transactions.
          }
        }
        // Stage last: a failed index update (pointer_stage_failed) must not
        // skip read-your-writes or the push daemon for a commit that landed.
        if (pointerMoved) await this.#stagePointerAt(result.commitHash);
      }
      return result;
    } finally {
      release();
    }
  }

  /**
   * Bring `opts.branch` (default: HEAD's branch) up to date with `opts.remote`
   * (default `origin`): fetch outside the write lock, then fast-forward /
   * replay / preserve-on-conflict under it (in the core), then refresh live
   * sheets if HEAD's branch moved and hand an ahead/replayed tip to a running
   * push daemon. The single-writer model's one sanctioned reverse path.
   * See specs/behaviors/push-sync.md "Sync (opt-in, explicit)".
   */
  /**
   * `git fetch --prune <remote> +refs/heads/<branch>:refs/remotes/<remote>/<branch>`
   * on its own — sync's first step, run without the lock. A network or auth
   * failure is returned as `{ ok: false, error }`, never thrown.
   * See specs/api/repository.md#repofetchopts.
   */
  async fetch(opts: FetchOptions = {}): Promise<FetchResult> {
    this.#assertWritable('repo.fetch');
    const remote = opts.remote ?? 'origin';
    const bare = (await this.#syncBranch(opts.branch, 'repo.fetch')).replace(/^refs\/heads\//, '');
    const remoteRef = `refs/remotes/${remote}/${bare}`;
    try {
      await gitExec(this.#gitDir, ['fetch', '--prune', remote, `+refs/heads/${bare}:${remoteRef}`]);
    } catch (err) {
      return { ok: false, remoteRef, error: err instanceof Error ? err.message : String(err) };
    }
    const remoteCommit = await resolveCommit(this.#gitDir, remoteRef);
    if (remoteCommit === null) {
      return { ok: false, remoteRef, error: `fetch succeeded but ${remoteRef} does not resolve` };
    }
    return { ok: true, remoteRef, remoteCommit };
  }

  /**
   * Push the branch, or the part of it up to `opts.to` (the tip or a
   * first-parent ancestor of it), to a remote — never forced — and set the
   * remote-tracking ref on success. Runs under the write lock. A rejection or
   * a network failure is a value. See specs/api/repository.md#repopushopts.
   */
  async push(opts: PushOptions = {}): Promise<PushResult> {
    this.#assertWritable('repo.push');
    const remote = opts.remote ?? 'origin';
    const bare = (await this.#syncBranch(opts.branch, 'repo.push')).replace(/^refs\/heads\//, '');
    const branchRef = `refs/heads/${bare}`;
    return this.withLock(async () => {
      const tip = await resolveCommit(this.#gitDir, branchRef);
      if (tip === null) throw new RefError('ref_not_found', `repo.push: branch ${bare} has no commits`);
      let commit = tip;
      if (opts.to !== undefined) {
        const ok = callCore(() => addon.isFirstParentAncestor(this.#gitDir, opts.to!, tip));
        if (!ok) {
          throw new RefError(
            'not_an_ancestor',
            `repo.push: ${opts.to} is not ${bare}'s tip or a first-parent ancestor of it`,
          );
        }
        commit = (await resolveCommit(this.#gitDir, opts.to))!;
      }
      const base = { remote, branch: bare, commit };
      let output = '';
      try {
        const r = await gitExec(this.#gitDir, ['push', remote, `${commit}:${branchRef}`]);
        output = `${r.stdout}\n${r.stderr}`;
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        const text = `${e.stderr ?? ''}\n${e.stdout ?? ''}\n${e.message ?? String(err)}`;
        const nonFf = /!\s*\[rejected\]/.test(text) && /(non-fast-forward|fetch first)/i.test(text);
        return { ...base, outcome: nonFf ? 'non-fast-forward' : 'failed', error: (e.stderr ?? e.message ?? String(err)).trim() };
      }
      // Set the tracking ref ourselves: git does only when a fetch refspec maps the branch.
      await gitExec(this.#gitDir, ['update-ref', '-m', 'gitsheets: push', `refs/remotes/${remote}/${bare}`, commit]);
      return { ...base, outcome: /everything up.to.date/i.test(output) ? 'up-to-date' : 'pushed' };
    });
  }

  /**
   * One commit as data (subject, body, trailers, parents with roles). With no
   * `rev`, the default branch's tip — `null` when it is unborn.
   * See specs/api/repository.md#reporeadcommitrev.
   */
  async readCommit(rev?: string): Promise<CommitInfo | null> {
    let ref = rev;
    let branch: string | null = null;
    if (ref === undefined) {
      ref = this.#pinnedAt ?? (await this.#defaultBranchRef()) ?? 'HEAD';
      if (this.#pinnedAt === null && ref !== 'HEAD') branch = ref;
      if ((await resolveCommit(this.#gitDir, ref)) === null) return null;
    }
    const raw = callCore(() => addon.readCommit(this.#gitDir, ref!));
    return {
      hash: raw.hash,
      tree: raw.tree,
      branch,
      parents: [...raw.parents],
      author: raw.author,
      committer: raw.committer,
      subject: raw.subject,
      body: raw.body,
      trailers: raw.trailers.map((t) => ({ key: t.key, value: t.value })),
    };
  }

  /** The branch a sync/fetch acts on: `explicit`, else the default branch. */
  async #syncBranch(explicit: string | undefined, caller: string): Promise<string> {
    if (explicit !== undefined) return explicit;
    const ref = await this.#defaultBranchRef();
    if (!ref) {
      throw new RefError('ref_not_found', `${caller}: HEAD is detached — pass opts.branch`);
    }
    return ref;
  }

  /**
   * Bring `opts.branch` (default: HEAD's branch) up to date with `opts.remote`
   * (default `origin`): fetch outside the write lock, then — under it —
   * fast-forward / replay / preserve-on-conflict (in the core), rebind live
   * sheets if HEAD's branch moved, and await `opts.afterMove`; then hand an
   * ahead/replayed tip to a running push daemon. The single-writer model's
   * one sanctioned reverse path.
   * See specs/behaviors/push-sync.md "Sync (opt-in, explicit)".
   */
  async sync(opts: SyncOptions = {}): Promise<SyncResult> {
    this.#assertWritable('repo.sync');
    const remote = opts.remote ?? 'origin';
    const bare = (await this.#syncBranch(opts.branch, 'repo.sync')).replace(/^refs\/heads\//, '');
    const remoteRef = `refs/remotes/${remote}/${bare}`;

    if (opts.fetch !== false) {
      const fetched = await this.fetch({ remote, branch: bare });
      if (!fetched.ok) {
        const current = (await resolveCommit(this.#gitDir, `refs/heads/${bare}`)) ?? '';
        return { outcome: 'fetch-failed', oldCommit: current, newCommit: current, ahead: 0, behind: 0, fetchError: fetched.error };
      }
    }

    const coreOpts: import('@gitsheets/core-napi').JsSyncOptions = {
      branch: `refs/heads/${bare}`,
      remoteRef,
      onConflict: opts.onConflict ?? 'fail',
      conflictBranchPrefix: opts.conflictBranchPrefix ?? 'conflicts/',
      timeSeconds: Math.floor(Date.now() / 1000),
      offsetMinutes: -new Date().getTimezoneOffset(),
    };
    if (opts.committer !== undefined) coreOpts.committer = opts.committer;

    const result = await this.withLock(async () => {
      const raw = callCore(() => addon.syncBranch(this.#gitDir, coreOpts));
      const r: SyncResult = {
        outcome: raw.outcome as SyncResult['outcome'],
        oldCommit: raw.oldCommit,
        newCommit: raw.newCommit,
        ahead: raw.ahead,
        behind: raw.behind,
      };
      if (raw.conflictCommit != null) Object.assign(r, { conflictCommit: raw.conflictCommit });
      if (raw.conflictBranch != null) Object.assign(r, { conflictBranch: raw.conflictBranch });
      if (r.newCommit !== r.oldCommit) {
        // The library moved the ref itself: rebind live sheets like a commit
        // would (specs/behaviors/freshness.md), when it was the default
        // branch — then give the caller its critical section, still under the lock.
        const defaultRef = await this.#defaultBranchRef();
        if (defaultRef === `refs/heads/${bare}`) this.#rebindLiveSheets(await this.#resolveReadTree());
        if (opts.afterMove !== undefined) await opts.afterMove(r);
      }
      return r;
    });

    if ((result.outcome === 'ahead' || result.outcome === 'rebased') && this.#pushDaemon) {
      this.#pushDaemon.notifyCommit(result.newCommit);
    }
    if (result.newCommit !== result.oldCommit && (await this.#movesPointer(`refs/heads/${bare}`))) {
      await this.#stagePointerAt(result.newCommit);
    }
    if (result.outcome === 'conflict-escaped' && result.conflictBranch !== undefined && opts.pushConflictBranch !== false) {
      try {
        await gitExec(this.#gitDir, ['push', remote, `${result.conflictBranch}:${result.conflictBranch}`]);
        Object.assign(result, { conflictBranchPushed: true });
      } catch {
        Object.assign(result, { conflictBranchPushed: false });
      }
    }
    return result;
  }

  /**
   * Sheet-aware merge of `opts.theirs` into `opts.ours` (default: HEAD's
   * branch): record files changed on both sides are field-merged and written
   * canonically; conflicts follow `opts.prefer` or are reported (never
   * thrown). Runs under the write lock; rebinds live sheets when HEAD's
   * branch moved. See specs/behaviors/merge.md.
   */
  async merge(opts: MergeOptions): Promise<MergeResult> {
    this.#assertWritable('repo.merge');
    // Trailers are checked before the lock and before any merge work, as a
    // transaction's are (specs/behaviors/merge.md "Merge commits").
    const trailers = normalizeTrailers(opts.trailers);
    let ours = opts.ours;
    if (ours === undefined) {
      const defaultRef = await this.#defaultBranchRef();
      if (!defaultRef) {
        throw new RefError('ref_not_found', 'repo.merge: HEAD is detached — pass opts.ours');
      }
      ours = defaultRef;
    }
    const coreOpts: import('@gitsheets/core-napi').JsMergeOptions = {
      ours,
      theirs: opts.theirs,
      openRoot: opts.root ?? '.',
      prefer: opts.prefer ?? 'fail',
      commit: opts.commit ?? true,
      fastForward: opts.fastForward ?? true,
      trailers,
      timeSeconds: Math.floor(Date.now() / 1000),
      offsetMinutes: -new Date().getTimezoneOffset(),
    };
    if (opts.message !== undefined) coreOpts.message = opts.message;
    else if (opts.ours === undefined) {
      // The default `ours` is passed fully qualified (a branch named like a
      // hash, e.g. `2026`, would otherwise be misread as a commit); keep the
      // core's default message naming the short branch.
      coreOpts.message = `Merge ${opts.theirs} into ${ours.replace(/^refs\/heads\//, '')}\n`;
    }
    // The transaction's author rule: opts.author, else git config, else
    // Anonymous; the committer defaults to the author.
    const author = await resolveAuthor(this.#gitDir, opts.author);
    coreOpts.author = author;
    coreOpts.committer = opts.committer ?? author;
    const oursArg = ours;
    const raw = await this.withLock(() => callCore(() => addon.mergeSheets(this.#gitDir, coreOpts)));
    const result: MergeResult = {
      outcome: raw.outcome as MergeResult['outcome'],
      oursCommit: raw.oursCommit,
      theirsCommit: raw.theirsCommit,
      base: raw.base ?? null,
      tree: raw.tree ?? null,
      commit: raw.commit ?? null,
      mergedRecords: raw.mergedRecords,
      conflicts: raw.conflicts.map((c) => {
        const out: MergeConflict = { path: c.path, kind: c.kind as MergeConflict['kind'] };
        if (c.title != null) Object.assign(out, { title: c.title });
        if (c.field != null) Object.assign(out, { field: c.field });
        if (c.ours != null) Object.assign(out, { ours: c.ours });
        if (c.theirs != null) Object.assign(out, { theirs: c.theirs });
        return out;
      }),
      issues: raw.issues.map(coreIssueToIssue),
    };
    if ((result.outcome === 'merged' || result.outcome === 'fast-forward') && result.commit !== result.oursCommit) {
      const defaultRef = await this.#defaultBranchRef();
      if (defaultRef === `refs/heads/${oursArg.replace(/^refs\/heads\//, '')}`) {
        this.#rebindLiveSheets(await this.#resolveReadTree());
      }
      if (result.commit !== null && (await this.#movesPointer(qualifyBranch(oursArg)))) {
        await this.#stagePointerAt(result.commit);
      }
    }
    return result;
  }

  /**
   * Point the lightweight tag `refs/tags/<name>` at `target` (default: the
   * default branch's tip; HEAD when bound to a detached HEAD),
   * in the core. Refuses an existing tag with TransactionError(commit_failed)
   * unless `opts.force` (then moves it — `git tag -f`). Returns the tagged
   * object id. See specs/api/repository.md#repotagname-target-opts.
   */
  async tag(name: string, target?: string, opts: { readonly force?: boolean } = {}): Promise<string> {
    this.#assertWritable('repo.tag');
    const resolved = target ?? (this.#branch !== null ? `refs/heads/${this.#branch}` : 'HEAD');
    return callCore(() => addon.tagSet(this.#gitDir, name, resolved, opts.force ?? false));
  }

  /**
   * The direct entries of the tree at `<ref>:<path>` (default the root),
   * sorted by name, or `null` when nothing (or a blob) is at `path`.
   * See specs/api/repository.md#repolisttreeref-path.
   */
  async listTree(ref: string, path = '.'): Promise<TreeEntry[] | null> {
    const entries = callCore(() => addon.treeList(this.#gitDir, ref, path));
    return entries == null ? null : entries.map((e) => ({ name: e.name, type: e.type as TreeEntry['type'], mode: e.mode, hash: e.hash }));
  }

  /**
   * Whether commit `a` is reachable from commit `b` (or equal). RefError
   * (`ref_not_found`) when either does not resolve to a commit.
   */
  async isAncestor(a: string, b: string): Promise<boolean> {
    return callCore(() => addon.isAncestor(this.#gitDir, a, b));
  }

  /**
   * Make a reconcile commit that moves one or more sources and changes
   * nothing else: `transact({ message, reconcile: sources, … }, async () =>
   * {})`. `sources` is a list of names (each moves to its declared ref's
   * commit) or a map of name → commit-ish (`null`: the declared ref). A
   * reconcile that moves no source commits nothing. See
   * specs/api/repository.md#reporeconcilesources-opts and
   * specs/behaviors/sources.md.
   */
  async reconcile(
    sources: readonly string[] | Readonly<Record<string, string | null>>,
    opts: Omit<TransactionOptions, 'message' | 'reconcile'> & { readonly message?: string } = {},
  ): Promise<TransactionResult<void>> {
    const names = Array.isArray(sources) ? [...sources] : Object.keys(sources);
    const message = opts.message ?? `Reconcile ${names.join(', ')}`;
    return this.transact({ ...opts, message, reconcile: sources }, async () => {});
  }

  /** The tree a repo-level reference read sees: `ref`, or the default read tree. */
  async #referenceTree(ref: string | undefined): Promise<string> {
    const pin = ref ?? this.#pinnedAt ?? undefined;
    return pin !== undefined ? this.resolveTreeForRef(pin) : this.#resolveReadTree();
  }

  /**
   * The commit whose history resolves sources for a read at `ref` (default:
   * the default branch's tip): a source is resolved from the nearest
   * reconcile in a commit's history, so a read names its commit, not only
   * its tree (specs/behaviors/sources.md "The reconciled commit").
   */
  async historyRef(ref?: string): Promise<string | undefined> {
    const r = ref ?? this.#pinnedAt ?? (await this.#defaultBranchRef()) ?? 'HEAD';
    return (await this.resolveTreeForRef(r).catch(() => EMPTY_TREE_HASH)) === EMPTY_TREE_HASH ? undefined : r;
  }

  /**
   * The sources declared at a tree (default: the default branch's tip), each
   * with the commit it stands at. `resolve: false` leaves `commit` null and
   * reads no history (works in any shallow clone).
   * See specs/api/repository.md#reposourcesopts.
   */
  async sources(opts: { readonly ref?: string; readonly resolve?: boolean } = {}): Promise<SourceInfo[]> {
    const tree = await this.#referenceTree(opts.ref);
    const history = await this.historyRef(opts.ref);
    return callCore(() => addon.listSources(this.#gitDir, tree, '.', history, opts.resolve ?? true)).map((s) => ({
      name: s.name,
      description: s.description ?? null,
      ref: s.ref,
      commit: s.commit ?? null,
    }));
  }

  /**
   * Check one commit's reconcile records: trailers, parents and pins agree,
   * and every pin is an ancestor. Never throws for a problem it finds.
   * See specs/api/repository.md#repochecksourcesopts.
   */
  async checkSources(opts: { readonly ref?: string } = {}): Promise<SourceReport> {
    const rev = opts.ref ?? this.#pinnedAt ?? (await this.#defaultBranchRef()) ?? 'HEAD';
    const r = callCore(() => addon.checkSources(this.#gitDir, rev, '.'));
    return {
      commit: r.commit,
      sources: r.sources.map((s) => ({ name: s.name, description: s.description ?? null, ref: s.ref, commit: s.commit ?? null })),
      problems: r.problems.map((p) => ({ source: p.source, code: p.code as SourceProblem['code'], message: p.message })),
    };
  }

  /**
   * Resolve one reference `{ source?, sheet, key }` and read the record it
   * names, or `null`. See specs/api/repository.md#reporeadreferencetarget-opts.
   */
  async readReference(
    target: ReferenceTarget,
    opts: { readonly ref?: string } = {},
  ): Promise<ReadReferenceResult | null> {
    const tree = await this.#referenceTree(opts.ref);
    const history = await this.historyRef(opts.ref);
    const source = target.source ?? null;
    const record = callCore(() =>
      addon.readReference(this.#gitDir, tree, '.', source ?? undefined, target.sheet, String(target.key), history),
    );
    if (record == null) return null;
    return { source, sheet: target.sheet, key: String(target.key), record: record as Record<string, unknown> };
  }

  /**
   * For one target sheet, which of its records the working records
   * reference: unreferenced, once, or more than once.
   * See specs/api/repository.md#reporeferenceusagetarget-opts.
   */
  async referenceUsage(
    target: { readonly source?: string | null; readonly sheet: string },
    opts: { readonly ref?: string } = {},
  ): Promise<ReferenceUsage> {
    const tree = await this.#referenceTree(opts.ref);
    const history = await this.historyRef(opts.ref);
    const source = target.source ?? null;
    const entries = callCore(() =>
      addon.referenceUsage(this.#gitDir, tree, '.', source ?? undefined, target.sheet, history),
    );
    const unreferenced: string[] = [];
    const once: Array<{ key: string; by: ReferenceHolder }> = [];
    const multiple: Array<{ key: string; by: ReferenceHolder[] }> = [];
    for (const e of entries) {
      const by = e.by.map((h) => ({ sheet: h.sheet, record: h.record, path: [...h.path] }));
      if (by.length === 0) unreferenced.push(e.key);
      else if (by.length === 1) once.push({ key: e.key, by: by[0]! });
      else multiple.push({ key: e.key, by });
    }
    return { target: { source, sheet: target.sheet }, total: entries.length, unreferenced, once, multiple };
  }

  /**
   * Start an async push daemon for this repo. Only one daemon may be active
   * at a time; throws TransactionError(push_daemon_running) on contention.
   * See specs/behaviors/push-sync.md.
   */
  async startPushDaemon(opts: PushDaemonOptions): Promise<PushDaemon> {
    this.#assertWritable('repo.startPushDaemon');
    if (this.#pushDaemon) {
      throw new TransactionError(
        'push_daemon_running',
        'a push daemon is already running for this Repository — stop it first',
      );
    }
    let branch = opts.branch;
    if (!branch) {
      const defaultRef = await this.#defaultBranchRef();
      if (!defaultRef) {
        throw new RefError(
          'ref_not_found',
          'cannot start push daemon — HEAD is detached; pass opts.branch',
        );
      }
      branch = defaultRef.replace(/^refs\/heads\//, '');
    }
    const daemon = new PushDaemon({
      gitDir: this.gitDir,
      remote: opts.remote,
      branch,
      backoff: resolveBackoff(opts.backoff),
      maxRetries: opts.maxRetries ?? Number.POSITIVE_INFINITY,
    });
    this.#pushDaemon = daemon;
    const hook = (commitHash: string): void => daemon.notifyCommit(commitHash);
    this.#postCommitHooks.push(hook);
    daemon.once('stopped', () => {
      const idx = this.#postCommitHooks.indexOf(hook);
      if (idx >= 0) this.#postCommitHooks.splice(idx, 1);
      this.#pushDaemon = null;
    });
    // Defer the startup-backlog check so the consumer has a tick to attach
    // `error` / `push` listeners on the returned handle. See #157 + the
    // "Startup backlog" section of specs/behaviors/push-sync.md.
    setImmediate(() => {
      void daemon.checkStartupBacklog();
    });
    return daemon;
  }

  // --- Private helpers ---

  /**
   * `openRepo({ submodule, at })` binds read-only: every ref-moving
   * operation is `TransactionError(transaction_required)`, as a write on a
   * ref-pinned sheet is. See specs/behaviors/default-branch.md
   * "Reading a pinned snapshot".
   */
  #assertWritable(op: string): void {
    if (this.#pinnedAt === null) return;
    throw new TransactionError(
      'transaction_required',
      `${op}: this repository is pinned read-only to ${this.#pinnedAt} (openRepo({ at })) — open it without at to write`,
    );
  }

  /**
   * @internal — the commit an `openRepo({ submodule, at })` repository pins
   * every sheet at, or `null`. Lets a pinned Sheet word its write refusal.
   */
  pinnedAtCommit(): string | null {
    return this.#pinnedAt;
  }

  /**
   * Submodule mode, after a commit: a default-started commit on a detached
   * `HEAD` advances `HEAD` itself (strict CAS — see advanceDetachedHead).
   * Reports whether the pointer moved (that, or the commit advanced `HEAD`'s
   * branch), for {@link #stagePointerAt}, which runs after rebind and hooks.
   * See specs/behaviors/default-branch.md "The pointer" / "After a commit".
   */
  async #advancePointer<T>(
    result: TransactionResult<T>,
    defaultStarted: boolean,
    message: string,
  ): Promise<{ result: TransactionResult<T>; pointerMoved: boolean }> {
    const commit = result.commitHash!;
    // Replace mode moves HEAD from the replaced tip, not from the new parent.
    const old = result.replacedCommitHash ?? result.parentCommitHash;
    if (this.#branch === null && defaultStarted && result.ref === null && old !== null) {
      const subject = message.split('\n', 1)[0] ?? '';
      await advanceDetachedHead(this.#gitDir, commit, old, `gitsheets: ${subject}`);
      return { result: { ...result, ref: 'HEAD' }, pointerMoved: true };
    }
    return { result, pointerMoved: result.ref !== null && (await this.#movesPointer(result.ref)) };
  }

  /** Submodule mode: whether advancing `ref` moves the pointer — `HEAD` is a symref to it. */
  async #movesPointer(ref: string): Promise<boolean> {
    if (this.#superproject === null) return false;
    return ref === (await this.#headBranchRef());
  }

  /** `stagePointer`: stage `commit` as the superproject's gitlink (throws pointer_stage_failed). */
  async #stagePointerAt(commit: string): Promise<void> {
    if (this.#superproject === null || !this.#stagePointer) return;
    await stageGitlink(this.#superproject, commit);
  }

  #makeTxSheet<T extends RecordLike = RecordLike>(
    tx: Transaction,
    name: string,
    validator?: StandardSchemaV1<unknown, T>,
    prefix?: string,
  ): Sheet<T> {
    const configPath = `.gitsheets/${name}.toml`;
    const opts: import('./sheet.js').SheetConstructorOptions<T> = {
      repo: this,
      name,
      configPath,
      transaction: tx,
    };
    if (validator !== undefined) Object.assign(opts, { validator });
    if (prefix !== undefined) Object.assign(opts, { prefix });
    return new Sheet<T>(opts);
  }

  /**
   * @internal — where a short-lived read-only core transaction should start
   * so it sees what live sheets see (Sheet.willChange's prepare pipeline):
   * `{ parent }` at the default branch's tip, `{ orphan: true }` from an
   * unborn default branch, `{}` for HEAD's own (fresh or detached) state.
   */
  async readTxStart(): Promise<{ parent?: string; orphan?: true }> {
    const start = await this.#defaultStart();
    if (start.kind === 'tip') return { parent: start.ref };
    if (start.kind === 'unborn') return { orphan: true };
    return {};
  }

  /**
   * The fully-qualified default branch (`refs/heads/<name>`), or — bound to
   * a detached HEAD — `null`. With no binding recorded (a directly
   * constructed Repository), HEAD's branch, read live.
   */
  async #defaultBranchRef(): Promise<string | null> {
    if (this.#branch !== null) return `refs/heads/${this.#branch}`;
    return this.#headBranchRef();
  }

  /**
   * Where a transaction with no `parent` starts: the default branch's tip,
   * an unborn default branch other than HEAD's (`unborn` — bootstrapped by
   * an orphan commit), or `as-given` — let the core resolve HEAD (detached,
   * or HEAD's own unborn branch, which the core already handles).
   */
  async #defaultStart(): Promise<
    { kind: 'tip'; ref: string } | { kind: 'unborn'; ref: string } | { kind: 'as-given' }
  > {
    if (this.#branch === null) return { kind: 'as-given' };
    const ref = `refs/heads/${this.#branch}`;
    if ((await resolveCommit(this.#gitDir, ref)) !== null) return { kind: 'tip', ref };
    if ((await this.#headBranchRef()) === ref) return { kind: 'as-given' };
    // A remote-tracking copy may have been fetched since open.
    await assertNotRemoteOnly(this.#gitDir, this.#branch, 'the default branch');
    return { kind: 'unborn', ref };
  }

  /**
   * The tree hash reads resolve against — the default branch's tree, or the
   * empty tree when it is unborn. Bound to a detached HEAD: HEAD's tree.
   */
  async #resolveReadTree(): Promise<string> {
    const target = this.#branch !== null ? `refs/heads/${this.#branch}^{tree}` : 'HEAD^{tree}';
    try {
      const { stdout } = await gitExec(this.#gitDir, ['rev-parse', '--verify', '--quiet', target]);
      const hash = stdout.trim();
      if (hash) return hash;
    } catch {
      // unborn default branch (or a fresh repo's HEAD)
    }
    return EMPTY_TREE_HASH;
  }

  async #headBranchRef(): Promise<string | null> {
    try {
      const { stdout } = await gitExec(this.gitDir, ['symbolic-ref', '--quiet', 'HEAD']);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }
}

/**
 * Resolve the default branch for a repository at `gitDir`, once, at open:
 * `explicit` (the `openRepo` option) → `GITSHEETS_BRANCH` → `gitsheets.branch`
 * git config → the branch `HEAD` points at (`null` when HEAD is detached).
 * An explicit `null` opts out: straight to `HEAD`'s branch, without reading
 * env or config. Explicit sources must name a branch —
 * `ConfigError(config_invalid)` for a tag, commit, or malformed name. See
 * specs/behaviors/default-branch.md.
 */
async function resolveDefaultBranch(gitDir: string, explicit: string | null | undefined): Promise<string | null> {
  if (explicit === null) return headBranch(gitDir);
  if (explicit !== undefined) return validateBranchName(gitDir, explicit, 'openRepo({ branch })');
  const env = process.env['GITSHEETS_BRANCH'];
  if (env !== undefined && env !== '') return validateBranchName(gitDir, env, 'GITSHEETS_BRANCH');
  const configured = await gitConfigValue(gitDir, 'gitsheets.branch');
  if (configured !== null && configured !== '') {
    return validateBranchName(gitDir, configured, 'git config gitsheets.branch');
  }
  return headBranch(gitDir);
}

/** The branch `HEAD` points at, as a short name; `null` when `HEAD` is detached. */
async function headBranch(gitDir: string): Promise<string | null> {
  try {
    const { stdout } = await gitExec(gitDir, ['symbolic-ref', '--quiet', 'HEAD']);
    const ref = stdout.trim();
    return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
  } catch {
    return null; // detached
  }
}

/** One git-config value for the repository at `gitDir`, or null when unset. */
async function gitConfigValue(gitDir: string, key: string): Promise<string | null> {
  try {
    const { stdout } = await gitExec(gitDir, ['config', '--get', key]);
    return stdout.trim();
  } catch {
    return null; // exit 1: unset
  }
}

/**
 * `raw` as a branch short name, or `ConfigError(config_invalid)`: accepts
 * `name` or `refs/heads/name`; rejects other `refs/*` namespaces, malformed
 * names, and — when no such branch exists yet — a name that resolves to
 * something else (a tag, a commit hash, a remote-tracking ref).
 */
async function validateBranchName(gitDir: string, raw: string, source: string): Promise<string> {
  const invalid = (why: string): ConfigError =>
    new ConfigError('config_invalid', `${source}: ${JSON.stringify(raw)} ${why} — the default branch must be a branch name (e.g. 'data')`);
  let name = raw;
  if (name.startsWith('refs/')) {
    if (!name.startsWith('refs/heads/')) throw invalid('is not a branch ref');
    name = name.slice('refs/heads/'.length);
  }
  if (name === '' || name === 'HEAD' || name.startsWith('-')) throw invalid('is not a valid branch name');
  try {
    await gitExec(gitDir, ['check-ref-format', `refs/heads/${name}`]);
  } catch {
    throw invalid('is not a valid branch name');
  }
  if ((await resolveCommit(gitDir, `refs/heads/${name}`)) !== null) return name;
  await assertNotRemoteOnly(gitDir, name, source);
  try {
    const { stdout } = await gitExec(gitDir, ['rev-parse', '--verify', '--quiet', name]);
    if (stdout.trim() !== '') throw invalid('names a tag, commit, or other ref, not a branch');
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    // doesn't resolve: an unborn branch — the bootstrap path
  }
  return name;
}

/**
 * Refuse a branch that exists only as a remote-tracking ref
 * (`refs/remotes/<remote>/<name>`, e.g. on a fresh clone): it is not unborn,
 * and treating it so would let the first write start an unrelated root.
 * gitsheets never creates a local branch from a remote one implicitly.
 * See specs/behaviors/default-branch.md "Resolution".
 */
export async function assertNotRemoteOnly(gitDir: string, name: string, source: string): Promise<void> {
  let remotes: string[];
  try {
    const { stdout } = await gitExec(gitDir, ['remote']);
    remotes = stdout.split('\n').map((r) => r.trim()).filter((r) => r.length > 0);
  } catch {
    return;
  }
  for (const remote of remotes) {
    if ((await resolveCommit(gitDir, `refs/remotes/${remote}/${name}`)) !== null) {
      throw new ConfigError(
        'config_invalid',
        `${source}: branch ${JSON.stringify(name)} exists only as ${remote}/${name} — create the local branch first: git branch ${name} ${remote}/${name}`,
      );
    }
  }
}

/** `name` as a fully-qualified ref (`refs/heads/<name>` unless already under `refs/`). */
function qualifyBranch(name: string): string {
  return name.startsWith('refs/') ? name : `refs/heads/${name}`;
}

/** Convenience factory: `openRepo({ gitDir?, branch? })`. */
export async function openRepo(opts: OpenRepoOptions = {}): Promise<Repository> {
  return Repository.open(opts);
}

/** Resolve a ref/commit-ish to its full commit hash via git rev-parse; null on failure. */
async function resolveCommit(gitDir: string, ref: string): Promise<string | null> {
  try {
    const { stdout } = await gitExec(gitDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    const hash = stdout.trim();
    return hash || null;
  } catch {
    return null;
  }
}

/** Join tree-path segments, dropping empties / `.` and stray slashes. */
function joinTreePath(...parts: string[]): string {
  return parts
    .map((p) => p.replace(/^\/+/, '').replace(/\/+$/, ''))
    .filter((p) => p.length > 0 && p !== '.')
    .join('/');
}

/** Normalize the `root` open-option to a tree base path (`''` for the repo root). */
function dataRootBase(root: string): string {
  if (root === '.' || root === '') return '';
  return root.replace(/^\/+|\/+$/g, '');
}
