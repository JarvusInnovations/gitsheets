// Transaction — scopes a set of sheet mutations to a single commit.
// See specs/api/transaction.md + specs/behaviors/transactions.md.
//
// The transaction state machine (parent/branch resolution, the private tree,
// commit-on-success with no-op detection + optimistic `parent_moved` re-check +
// CAS ref movement, and commit-message/trailer formatting) all live in the Rust
// core, driven through the `CoreTransaction` napi class. This JS wrapper keeps
// the host-runtime concerns the core deliberately leaves out: the in-process
// single-writer mutex/queue, the `AsyncLocalStorage` nested-transaction guard,
// git-config author resolution, and post-commit hooks.

import { AsyncLocalStorage } from 'node:async_hooks';

import { CoreTransaction, callCore } from './core.js';
import { coreIssueToIssue } from './validation.js';
import { gitExec } from './git-exec.js';
import { RefError, TransactionError, type ValidationIssue } from './errors.js';
import type { RecordLike } from './path-template/index.js';
import type { Sheet } from './sheet.js';
import type { StandardSchemaV1 } from './validation.js';
import { makeBlobHandle, type BlobHandle } from './working-tree.js';

export interface Author {
  readonly name: string;
  readonly email: string;
}

export interface TransactionOptions {
  /**
   * Ref name or commit hash to parent the commit on; defaults to the
   * repository's default branch (specs/behaviors/default-branch.md).
   * `null` opens an **orphan** root commit: the tree starts empty, the commit
   * has no parents and always lands, and `branch` (if set) is created — it
   * must not already exist. See specs/api/transaction.md "Parent ref handling".
   */
  readonly parent?: string | null;
  /**
   * Ref name to update on commit; default: parent if it's a branch (so the
   * default branch when `parent` is omitted), null if a
   * hash. A branch that does not exist yet is created.
   */
  readonly branch?: string;
  /** Commit author; defaults to git config user.name/email. */
  readonly author?: Author;
  /** Commit committer; defaults to author. */
  readonly committer?: Author;
  /** Commit subject + body. First line is the subject. */
  readonly message: string;
  /**
   * Git-style trailers appended per `git interpret-trailers`, in order: a
   * record (one value per key, in its key order) or an array of
   * `{ key, value }` pairs, which may repeat a key. See
   * specs/behaviors/transactions.md "Repeated keys and order".
   */
  readonly trailers?: Trailers;
  /**
   * Additional parents after the first: each must resolve to a commit.
   * gitsheets attaches no behaviour to them. In replace mode, replaces the
   * replaced tip's extra parents (`[]` drops them). See
   * specs/behaviors/transactions.md "Additional parents".
   */
  readonly alsoParents?: readonly string[];
  /**
   * Replace the branch tip, which must be this commit (`tip_mismatch`
   * otherwise; `tip_published` when a remote-tracking ref contains it). See
   * specs/behaviors/transactions.md "Replacing the tip".
   */
  readonly replace?: string;
  /** Commit even when nothing changed (specs/behaviors/transactions.md "Empty commits"). */
  readonly allowEmpty?: boolean;
  /**
   * Reconcile named sources, in order: a list of names, each moved to the
   * commit its declared ref names now, or a map of name → commit-ish (`null`:
   * the declared ref). An explicit commit must be reachable from the declared
   * ref; for an undeclared source it is the full ref to declare it with, and
   * the source file is written. Each source that moves gets its commit as an
   * additional parent and a `Reconciled: <source>=<id>` trailer, all in this
   * transaction's one commit; one already there is left out. See
   * specs/behaviors/sources.md "Reconciling".
   */
  readonly reconcile?: readonly string[] | Readonly<Record<string, string | null>>;
  /**
   * With `reconcile`: commit even when moving a source loses records that
   * records this transaction did not write still reference; those issues
   * come back in the result's `issues`. See specs/behaviors/sources.md.
   */
  readonly allowUnresolved?: boolean;
}

/** One commit trailer, `Key: value` — the shape `repo.readCommit` returns. */
export interface Trailer {
  readonly key: string;
  readonly value: string;
}

/**
 * Commit trailers: a record (one value per key) or an ordered array of
 * pairs (a key may repeat). Both are written in their own order.
 */
export type Trailers = Readonly<Record<string, string>> | ReadonlyArray<Trailer>;

export interface TransactionResult<T> {
  readonly value: T;
  readonly commitHash: string | null;
  readonly treeHash: string | null;
  readonly ref: string | null;
  readonly parentCommitHash: string | null;
  /** Replace mode: the tip that was replaced; otherwise `null`. */
  readonly replacedCommitHash: string | null;
  /**
   * A reconcile with `allowUnresolved`: the reference issues the commit
   * landed with. Empty otherwise.
   */
  readonly issues: readonly ValidationIssue[];
  /** The sources the commit moved, each with the commit it now stands at. */
  readonly reconciled: ReadonlyArray<{ readonly source: string; readonly commit: string }>;
}

export type TransactionHandler<T> = (tx: Transaction) => Promise<T>;

// Active transaction context — used to detect nested repo.transact attempts.
export const transactionContext = new AsyncLocalStorage<Transaction>();

const HTTP_HEADER_KEY_RE = /^[A-Z][a-z0-9]*(-[A-Z][a-z0-9]*)*$|^[A-Z][a-z]+$/;
const TRAILER_VALUE_RE = /[\r\n]/;

/**
 * Validate `trailers` (either shape) and return them as the ordered
 * `{ key, value }` array the core writes: a record in its key order, an array
 * as given, repeats kept. `trailer_invalid` for a malformed key, value, array
 * entry, or a value that is neither shape (specs/behaviors/transactions.md
 * "Repeated keys and order").
 */
export function normalizeTrailers(trailers: Trailers | undefined): Array<{ key: string; value: string }> {
  if (trailers === undefined || trailers === null) return [];
  let pairs: Array<{ key: unknown; value: unknown }>;
  if (Array.isArray(trailers)) {
    pairs = (trailers as ReadonlyArray<unknown>).map((entry, i) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new TransactionError(
          'trailer_invalid',
          `trailers[${i}] must be an object { key, value }, got ${JSON.stringify(entry)}`,
        );
      }
      const { key, value } = entry as { key?: unknown; value?: unknown };
      if (typeof key !== 'string') {
        throw new TransactionError('trailer_invalid', `trailers[${i}].key must be a string, got ${JSON.stringify(key)}`);
      }
      return { key, value };
    });
  } else if (typeof trailers === 'object') {
    pairs = Object.entries(trailers).map(([key, value]) => ({ key, value: value as unknown }));
  } else {
    throw new TransactionError(
      'trailer_invalid',
      `trailers must be a record of key → value or an array of { key, value }, got ${JSON.stringify(trailers)}`,
    );
  }
  return pairs.map(({ key, value }) => {
    const k = key as string;
    if (!HTTP_HEADER_KEY_RE.test(k)) {
      throw new TransactionError(
        'trailer_invalid',
        `trailer key ${JSON.stringify(k)} does not match HTTP-header style (e.g., "Subject-Id", "Action")`,
      );
    }
    if (typeof value !== 'string' || TRAILER_VALUE_RE.test(value)) {
      throw new TransactionError(
        'trailer_invalid',
        `trailer ${JSON.stringify(k)} has invalid value (must be string with no newlines): ${JSON.stringify(value)}`,
      );
    }
    return { key: k, value };
  });
}

/**
 * In-process mutex serializing transactions on a single Repository.
 * Concurrent callers from independent async contexts queue; nested
 * repo.transact attempts (same async context) throw before acquiring.
 *
 * The core exposes a *throwing* per-repo single-writer slot; this queue is the
 * host-runtime half that lets independent async callers wait rather than fail.
 */
export class Mutex {
  #locked = false;
  #queue: Array<() => void> = [];

  async acquire(): Promise<() => void> {
    if (!this.#locked) {
      this.#locked = true;
      return () => this.#release();
    }
    return new Promise<() => void>((resolve) => {
      this.#queue.push(() => resolve(() => this.#release()));
    });
  }

  #release(): void {
    const next = this.#queue.shift();
    if (next) {
      next();
    } else {
      this.#locked = false;
    }
  }
}

export class Transaction {
  readonly #coreTx: CoreTransaction;
  readonly #gitDir: string;
  readonly #parentCommitHash: string | null;
  /** Function the Repository injects so Transaction.sheet() can build Sheet instances. */
  readonly #sheetFactory: <T extends RecordLike = RecordLike>(
    name: string,
    tx: Transaction,
    validator?: StandardSchemaV1<unknown, T>,
    prefix?: string,
  ) => Sheet<T>;
  /** Sheet names already opened in the core transaction (open-once per name). */
  readonly #openedSheets = new Set<string>();
  /** Writes staged per sheet, and raw-file writes, which may land in any sheet. */
  readonly #sheetWrites = new Map<string, number>();
  #rawWrites = 0;
  #closed = false;

  /**
   * @internal — Transactions are created by Repository.transact (or
   * Store.transact). Consumers do not construct Transaction directly; the
   * constructor is exported only so the type is available for typing
   * handler parameters.
   */
  constructor(opts: {
    coreTx: CoreTransaction;
    gitDir: string;
    sheetFactory: <T extends RecordLike = RecordLike>(
      name: string,
      tx: Transaction,
      validator?: StandardSchemaV1<unknown, T>,
      prefix?: string,
    ) => Sheet<T>;
  }) {
    this.#coreTx = opts.coreTx;
    this.#gitDir = opts.gitDir;
    this.#sheetFactory = opts.sheetFactory;
    this.#parentCommitHash = callCore(() => this.#coreTx.parentCommitHash()) ?? null;
  }

  /** @internal — the underlying core transaction the tx-bound Sheet drives. */
  get coreTx(): CoreTransaction {
    return this.#coreTx;
  }

  get gitDir(): string {
    return this.#gitDir;
  }

  get parentCommitHash(): string | null {
    return this.#parentCommitHash;
  }

  /**
   * @internal — Ensure the named sheet is opened in the core transaction (config
   * read + template/schema/comparators compiled once). Opened once per name.
   */
  openCoreSheet(name: string, configPath: string, prefix: string): void {
    if (this.#openedSheets.has(name)) return;
    callCore(() => this.#coreTx.openSheet(name, configPath, '.', prefix));
    this.#openedSheets.add(name);
  }

  /** @internal — open the core sheet again from this transaction's tree (after a config write). */
  reopenCoreSheet(name: string, configPath: string, prefix: string): void {
    callCore(() => this.#coreTx.openSheet(name, configPath, '.', prefix));
    this.#openedSheets.add(name);
  }

  /** @internal — grows whenever the named sheet's records may have changed in this transaction. */
  sheetRevision(name: string): number {
    return (this.#sheetWrites.get(name) ?? 0) + this.#rawWrites;
  }

  /** @internal — a Sheet staged a change to the named sheet's records. */
  touchSheet(name: string): void {
    this.#sheetWrites.set(name, (this.#sheetWrites.get(name) ?? 0) + 1);
  }

  /**
   * Returns a Sheet whose writes route through this transaction's private tree.
   *
   * - `opts.validator` (optional) attaches a Standard Schema validator — used
   *   by Store.transact to thread per-sheet validators through to tx scope.
   * - `opts.prefix` (optional) scopes records to a sub-prefix under the
   *   sheet's `config.root`. Used by the CLI `--prefix` flag.
   */
  sheet<T extends RecordLike = RecordLike>(
    name: string,
    opts?: { validator?: StandardSchemaV1<unknown, T>; prefix?: string },
  ): Sheet<T> {
    if (this.#closed) {
      throw new TransactionError(
        'transaction_closed',
        'transaction is already closed — obtain a fresh Transaction via repo.transact',
      );
    }
    return this.#sheetFactory<T>(name, this, opts?.validator, opts?.prefix);
  }

  /**
   * Stage a raw file at `path` (repo-root-relative, no leading slash, no
   * `..`) in this transaction's tree, so a sheet config, a vendored contract,
   * a fixture, or any non-record file lands in the same commit as the record
   * changes it belongs with. `content` is a `string` (written as UTF-8) or raw
   * bytes (`Buffer` / `Uint8Array`). Nothing is validated, normalized, or
   * rendered — use `tx.sheet(name)` for records. Returns a `BlobHandle` for
   * the written blob and marks the transaction mutated.
   * See specs/api/transaction.md "Raw files".
   */
  writeFile(path: string, content: string | Uint8Array): BlobHandle {
    if (this.#closed) {
      throw new TransactionError(
        'transaction_closed',
        'transaction is already closed — obtain a fresh Transaction via repo.transact',
      );
    }
    const payload = typeof content === 'string' ? content : Buffer.from(content);
    const hash = callCore(() => this.#coreTx.writeFile(path, payload));
    this.#rawWrites++;
    return makeBlobHandle(this.#gitDir, hash, '100644');
  }

  /**
   * Delete a raw file at `path` (repo-root-relative) in this transaction's
   * tree — `writeFile`'s inverse. Returns whether a blob existed at `path`;
   * a miss is a no-op that does not mark the transaction mutated.
   * See specs/api/transaction.md "Raw files".
   */
  deleteFile(path: string): boolean {
    if (this.#closed) {
      throw new TransactionError(
        'transaction_closed',
        'transaction is already closed — obtain a fresh Transaction via repo.transact',
      );
    }
    const deleted = callCore(() => this.#coreTx.deleteFile(path));
    if (deleted) this.#rawWrites++;
    return deleted;
  }

  /**
   * Finalize the transaction. Returns the commit hash + tree hash, or nulls if
   * no mutations occurred. Throws TransactionError(parent_moved) on optimistic
   * concurrency conflict. After finalize the transaction is closed.
   */
  async finalize<T>(value: T): Promise<TransactionResult<T>> {
    this.#closed = true;
    const r = callCore(() => this.#coreTx.finalize());
    return {
      value,
      commitHash: r.commitHash ?? null,
      treeHash: r.treeHash ?? null,
      ref: r.refName ?? null,
      parentCommitHash: r.replacedCommitHash != null ? (r.parentCommitHash ?? null) : (r.parentCommitHash ?? this.#parentCommitHash),
      replacedCommitHash: r.replacedCommitHash ?? null,
      issues: (r.issues ?? []).map(coreIssueToIssue),
      reconciled: (r.reconciled ?? []).map((e) => ({ source: e.source, commit: e.commit })),
    };
  }

  /** Called by Repository on handler throw. Discards the core tree + frees the slot. */
  discard(): void {
    if (this.#closed) return;
    this.#closed = true;
    callCore(() => this.#coreTx.discard());
  }

  static normalizeOptions(opts: TransactionOptions): {
    parent: string | undefined;
    orphan: boolean;
    branch: string | undefined;
    author: Author | undefined;
    committer: Author | undefined;
    message: string;
    trailers: Array<{ key: string; value: string }>;
    alsoParents: string[] | undefined;
    replace: string | undefined;
    allowEmpty: boolean;
    reconcile: Array<{ source: string; commit?: string }> | undefined;
    allowUnresolved: boolean;
  } {
    const trailers = normalizeTrailers(opts.trailers);
    return {
      parent: opts.parent ?? undefined,
      orphan: opts.parent === null,
      branch: opts.branch,
      author: opts.author,
      committer: opts.committer ?? opts.author,
      message: opts.message,
      trailers,
      alsoParents: opts.alsoParents ? [...opts.alsoParents] : undefined,
      replace: opts.replace,
      allowEmpty: opts.allowEmpty === true,
      reconcile:
        opts.reconcile === undefined
          ? undefined
          : Array.isArray(opts.reconcile)
            ? (opts.reconcile as readonly string[]).map((source) => ({ source }))
            : Object.entries(opts.reconcile as Record<string, string | null>).map(([source, commit]) =>
                commit == null ? { source } : { source, commit },
              ),
      allowUnresolved: opts.allowUnresolved === true,
    };
  }
}


// --- Author resolution from git config ---

let anonymousWarned = false;

export async function resolveAuthor(
  gitDir: string,
  explicit: Author | undefined,
): Promise<Author> {
  if (explicit) return explicit;
  try {
    const [name, email] = await Promise.all([
      gitExec(gitDir, ['config', 'user.name']).then((r) => r.stdout.trim()),
      gitExec(gitDir, ['config', 'user.email']).then((r) => r.stdout.trim()),
    ]);
    if (name && email) {
      return { name, email };
    }
  } catch {
    // fall through to anonymous default
  }
  if (!anonymousWarned) {
    anonymousWarned = true;
    process.stderr.write(
      'gitsheets: no commit author configured (set git config user.name + user.email, or pass opts.author); falling back to Anonymous <anonymous@gitsheets.local>\n',
    );
  }
  return { name: 'Anonymous', email: 'anonymous@gitsheets.local' };
}

// --- RefError helpers ---

export function refNotFound(ref: string): RefError {
  return new RefError('ref_not_found', `ref not found: ${ref}`);
}
