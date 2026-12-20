// Server-side types of gitsheets-api. See specs/api/http.md § Signature.

import type { FastifyRequest } from 'fastify';
import type { QueryFilter } from 'gitsheets';

import type {
  Action,
  Actor,
  AttachmentInfo,
  Change,
  RecordEntry,
  SheetListing,
  Submission,
  SubmissionDetail,
} from './wire.js';

export type * from './wire.js';

/** Resolve a request to an actor, or throw to refuse it (`status: 401` for no credentials). */
export type Authorize = (request: FastifyRequest, action: Action) => Promise<Actor>;

export interface GitsheetsApiOptions {
  /** The backend that reaches git. Required. */
  backend: Backend;
  /** Default: the local authorize (loopback only, one trusted person). */
  authorize?: Authorize;
  identity?: {
    /** Host of pseudonymous author addresses; default 'noreply.invalid'. */
    noreplyHost?: string;
    /** Default: gitsheets-api <gitsheets-api@<noreplyHost>>. */
    committer?: { name: string; email: string };
  };
  /** Largest write body accepted; default 33_554_432 (32 MiB). */
  maxBodyBytes?: number;
  /**
   * Put the error's own message in a 5xx problem's `detail`. Default false:
   * a 5xx carries a generic `detail` (a library message can name a path on
   * disk), and the full error goes to the request's log either way. For
   * development only.
   */
  exposeErrors?: boolean;
}

export interface Attachment extends AttachmentInfo {
  stream(): ReadableStream<Uint8Array>;
}

export interface CommitMeta {
  message: string;
  author: { name: string; email: string };
  committer: { name: string; email: string };
  /** In order; a key may repeat. */
  trailers: Array<{ key: string; value: string }>;
}

export interface WriteInput {
  /** The bound branch, qualified (refs/heads/<name>). */
  target: string;
  changes: Change[];
  /** Multipart part name → bytes, after the attachment policy and re-encoding. */
  files: Map<string, Uint8Array>;
  /** Composed by the plugin; every backend writes exactly this. */
  commit: CommitMeta;
}

/**
 * The seam between HTTP and git (specs/api/http.md § The backend). Every read
 * takes a resolved commit, so reads are pinned by construction.
 *
 * The write methods belong to the write half (plans/gitsheets-api-write.md).
 * Until it lands they are optional, and the plugin registers no route that
 * calls them.
 */
export interface Backend {
  binding(): Promise<{ kind: string; branch: string | null; submodule: string | null }>;
  /**
   * Without `ref`: the target's tip (`commit: null` while unborn), with `ref`
   * the target's qualified name. With one: `commit: null` when it does not
   * resolve to a commit.
   */
  resolve(ref?: string): Promise<{ ref: string; commit: string | null }>;
  /** Every sheet at `commit`, sorted by name. */
  sheets(commit: string): Promise<SheetListing[]>;
  /** The records of `sheet` matching `filter`, in any order. Unknown sheet: `sheet_not_found`. */
  records(commit: string, sheet: string, filter?: QueryFilter): AsyncIterable<RecordEntry>;
  /** One record with its attachments sorted by name, or `null`. Unknown sheet: `sheet_not_found`. */
  record(commit: string, sheet: string, path: string): Promise<RecordEntry | null>;
  /** One attachment, or `null` when the record or the attachment is absent. */
  attachment(commit: string, sheet: string, path: string, name: string): Promise<Attachment | null>;

  write?(input: WriteInput, actor: Actor): Promise<{ commit: string | null }>;
  submit?(
    input: WriteInput,
    actor: Actor,
    idempotencyKey?: string,
  ): Promise<{ submission: Submission | null; created: boolean }>;
  submissions?(opts?: { page?: number; perPage?: number }): Promise<{ total: number; submissions: Submission[] }>;
  submission?(id: string): Promise<SubmissionDetail | null>;
  accept?(id: string, actor: Actor, commit: CommitMeta): Promise<{ commit: string }>;
  reject?(id: string, actor: Actor): Promise<void>;
}

/** `openRepo`'s binding options (specs/api/repository.md § Construction). */
export interface LocalBackendOptions {
  /** Path to the git directory (a bare clone works); default: `GIT_DIR`, then discovery from the cwd. */
  gitDir?: string;
  /** The target branch; `null` opts out of `GITSHEETS_BRANCH` and git config. */
  branch?: string | null;
  /** Submodule mode; `null` opts out of `GITSHEETS_SUBMODULE` and git config. */
  submodule?: string | null;
  stagePointer?: boolean;
}
