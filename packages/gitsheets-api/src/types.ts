// Server-side types of gitsheets-api. See specs/api/http.md § Signature.

import type { FastifyRequest } from 'fastify';
import type { QueryFilter } from 'gitsheets';

import type { GithubMirrorOptions, GithubSyncReport } from './github/mirror.js';

import type {
  Action,
  Actor,
  AttachmentInfo,
  Change,
  ChangeSummary,
  RecordEntry,
  SheetListing,
  Submission,
  SubmissionDetail,
  WriteBody,
} from './wire.js';

export type * from './wire.js';

/**
 * What the matched route names, parsed by the plugin from the route's own
 * parameters (specs/api/http.md § Authorize and Actor). A member the route
 * does not name is absent.
 */
export interface AuthorizeTarget {
  /** The records routes: the sheet. */
  sheet?: string;
  /** One record, or the record an attachment belongs to: its path. */
  path?: string;
  /** One attachment: its name. */
  attachment?: string;
  /** A submission's detail, accept and reject: its id. */
  submission?: string;
  /** A read's `?ref=`, or the ref `GET /v0/refs/{ref}` resolves. */
  ref?: string;
}

/**
 * Resolve a request to an actor, or throw to refuse it (`status: 401` for no
 * credentials). Anything but a well-formed actor is refused.
 */
export type Authorize = (request: FastifyRequest, action: Action, target: AuthorizeTarget) => Promise<Actor>;

/** One record a write, submission, accept or reject would change, resolved. */
export interface ChangeTarget {
  op: 'upsert' | 'patch' | 'delete';
  sheet: string;
  /** The record's path: as given (patch, delete) or rendered from the record (upsert). */
  path: string;
  /** A record is at that path: at the target's tip (write, submit), at the submission's base (accept, reject). */
  exists: boolean;
}

/**
 * What `beforeWrite` sees (specs/api/http.md § beforeWrite). Copies: a change
 * to them changes nothing that is written.
 */
export interface WriteDraft {
  action: 'write' | 'submit' | 'accept' | 'reject';
  /** What `authorize` returned. */
  actor: Actor;
  /** Every record the request would change, resolved. */
  changes: ChangeTarget[];
  /** Write, submit: the checked envelope, records included. */
  body?: WriteBody;
  /** Write, submit: each file part as sent, its name, `Content-Type` and size; never the bytes. */
  files?: Array<{ part: string; contentType: string; size: number }>;
  /** Submit: the `Idempotency-Key` header, or `null`. */
  idempotencyKey?: string | null;
  /** Accept, reject: the submission. */
  submission?: Submission;
}

/**
 * The host's checks on what a write, submission, accept or reject touches,
 * in the request's write-queue slot, before anything is written. Throw to
 * refuse: `403` `not_authorized`, or the thrown value's `status` when it is
 * an integer from 400 to 499.
 */
export type BeforeWrite = (request: FastifyRequest, draft: WriteDraft) => void | Promise<void>;

export interface GitsheetsApiOptions {
  /** The backend that reaches git. Required. */
  backend: Backend;
  /**
   * Required: who the caller is, per request. `localAuthorize` for local
   * development (one trusted person, from this machine only), or your own.
   */
  authorize: Authorize;
  /** The host's checks on what a write, submit, accept or reject touches; default none. */
  beforeWrite?: BeforeWrite;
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

/** One change's record facts at the commit inspected (specs/api/http.md § The backend). */
export interface ChangeFacts {
  sheet: string;
  /** The record path: as given (patch, delete) or rendered (upsert). */
  path: string;
  /** A record is at that path. */
  exists: boolean;
  /** The sheet is a rollup sheet. */
  rollup: boolean;
  /**
   * Upsert: the generated ids this change was given, by field, when any. The
   * plugin puts them in the record it hands to `write` or `submit`.
   */
  generated?: Record<string, string>;
}

export interface WriteInput {
  /** The bound branch, qualified (refs/heads/<name>). */
  target: string;
  /** The target's tip the plugin's checks ran against. */
  parent: string;
  changes: Change[];
  /** Multipart part name → bytes as sent, after the API's attachment checks; the library strips them as it stores them. */
  files: Map<string, Uint8Array>;
  /** Composed by the plugin; every backend writes exactly this. */
  commit: CommitMeta;
}

/**
 * The seam between HTTP and git (specs/api/http.md § The backend). Every read
 * takes a resolved commit, so reads are pinned by construction. The plugin
 * owns authorization, policy, the attachment checks and the commit metadata;
 * the backend owns git and never chooses an author, a trailer or a message.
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

  /**
   * The record facts the plugin's policy needs, read at `commit`, writing
   * nothing: a patch or delete of a path with no record is
   * `record_not_found`, a patch that would rename is `request_invalid`, a
   * record that renders to an unsafe path is `path_invalid_chars`.
   */
  inspect(commit: string, changes: Change[]): Promise<ChangeFacts[]>;
  /** One commit on `input.target` from `input.parent`; `parent_moved` when the target is elsewhere. */
  write(input: WriteInput, actor: Actor): Promise<{ commit: string | null }>;
  /** One commit on submission `id`'s new branch from `input.parent`; an existing branch is returned, `created: false`. */
  submit(input: WriteInput, actor: Actor, id: string): Promise<{ submission: Submission | null; created: boolean }>;
  /**
   * Open submissions, newest first. With `changes: true`, each submission of
   * the page carries the records it changes; the accept check never runs.
   * One whose changes cannot be read carries `changes: null` and, as
   * `changesError`, what `submission(id)` would throw for it.
   */
  submissions(opts?: {
    page?: number;
    perPage?: number;
    changes?: boolean;
  }): Promise<{ total: number; submissions: Array<Submission & { changes?: ChangeSummary[] | null; changesError?: unknown }> }>;
  /** A submission, open or accepted, without its review detail. */
  lookup(id: string): Promise<Submission | null>;
  /** A submission with what review needs. */
  submission(id: string): Promise<SubmissionDetail | null>;
  /** Check and merge an open submission into the target, as one merge commit. */
  accept(id: string, actor: Actor, commit: CommitMeta): Promise<{ commit: string }>;
  /**
   * Delete an open submission's branch. `reason` is the reviewer's; a backend
   * may keep it where it has a place for it. The local backend does not.
   */
  reject(id: string, actor: Actor, reason?: string): Promise<void>;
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
  /**
   * Mirror submissions to pull requests on GitHub, keeping this repository
   * the source of truth (specs/api/http.md § Mirroring submissions to GitHub
   * pull requests). Default: none, and the backend never touches the network.
   */
  github?: GithubMirrorOptions;
}

/** `localBackend()`: a `Backend`, plus the GitHub mirror's sync and its timer's stop. */
export interface LocalBackend extends Backend {
  /** One sync with GitHub, in its own write-queue slot; `null` without the `github` option. */
  sync(): Promise<GithubSyncReport | null>;
  /** Stop the sync timer. */
  close(): void;
}

export type { GithubMirrorOptions, GithubSyncReport };
