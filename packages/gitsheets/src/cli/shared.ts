// Shared CLI types + helpers used across command modules (`index.ts`,
// `contracts.ts`). Split out to avoid a circular import between them — both
// need `GlobalArgs`/`buildTxOpts`, and `index.ts` imports command-group
// registration functions (e.g. `registerContractsCommands`) from the modules
// that need these.

import { ConfigError, RefError, type ConfigErrorCode, type RefErrorCode } from '../errors.js';
import { openRepo, type OpenRepoOptions, type Repository } from '../repository.js';

export interface GlobalArgs {
  gitDir?: string;
  root?: string;
  prefix?: string;
  /** The repository's default branch (`--branch` / `GITSHEETS_BRANCH`); `false` for `--no-branch` (opt out). See specs/behaviors/default-branch.md. */
  branch?: string | false;
  /** Submodule mode: the data submodule's path (`--submodule` / `GITSHEETS_SUBMODULE`); `false` for `--no-submodule` (opt out). See specs/behaviors/default-branch.md. */
  submodule?: string | false;
  /** Submodule mode: stage the moved gitlink after each commit (`--stage-pointer`); only when given on the command line — the env / config tiers are `openRepo`'s. */
  stagePointer?: boolean;
  /** Submodule mode: read-only at the commit this superproject ref gitlinks (`--at` / `GITSHEETS_AT`). */
  at?: string;
  ref?: string;
  commitTo?: string;
  message?: string;
  authorName?: string;
  authorEmail?: string;
  /** `--trailer` flags, in command-line order; a key may repeat. */
  trailer?: Array<{ key: string; value: string }>;
  /** Additional parents (`--also-parent`, repeatable). Command line only — no env tier. */
  alsoParent?: string[];
  /** Replace the tip, which must be this commit (`--replace`). Command line only — no env tier. */
  replace?: string;
  /** Show record titles (`--title`). Command line only — no env tier. */
  title?: boolean;
}

/** The longest title a line of text shows, in characters. */
const TITLE_LIMIT = 120;

/**
 * How a line names a record: by its key, and under `--title` with its title
 * after it, `ihollow (Hollowbrook, Ines)`. See specs/behaviors/titles.md.
 */
export function recordLabel(key: string, title: string | undefined, show: boolean | undefined): string {
  if (show !== true || title === undefined || title === key) return key;
  const chars = [...title];
  return `${key} (${chars.length > TITLE_LIMIT ? `${chars.slice(0, TITLE_LIMIT - 1).join('')}…` : title})`;
}

export interface TxOpts {
  message: string;
  author?: { name: string; email: string };
  trailers?: Array<{ key: string; value: string }>;
  parent?: string;
  branch?: string;
  alsoParents?: string[];
  replace?: string;
  allowEmpty?: boolean;
}

/** A trailer flag value: `Key: value` or `Key=value`, split at the first `:` or `=`. */
export function parseTrailerFlag(item: string): [string, string] {
  const colon = item.indexOf(':');
  const eq = item.indexOf('=');
  const at = colon === -1 ? eq : eq === -1 ? colon : Math.min(colon, eq);
  if (at <= 0) throw new CliUsageError(`--trailer expects 'Key: value' or Key=Value, got ${item}`);
  const key = item.slice(0, at);
  let value = item.slice(at + 1);
  if (item[at] === ':') value = value.replace(/^\s+/, '');
  return [key, value];
}

/** Build `repo.transact` options from the global CLI flags shared by every mutating command. */
export function buildTxOpts(argv: GlobalArgs, defaultMessage: string): TxOpts {
  const opts: TxOpts = { message: argv.message ?? defaultMessage };
  if (argv.authorName && argv.authorEmail) {
    opts.author = { name: argv.authorName, email: argv.authorEmail };
  }
  if (argv.trailer && argv.trailer.length > 0) {
    opts.trailers = argv.trailer;
  }
  if (argv.ref) opts.parent = argv.ref;
  if (argv.commitTo) opts.branch = argv.commitTo;
  if (argv.alsoParent && argv.alsoParent.length > 0) opts.alsoParents = argv.alsoParent;
  if (argv.replace !== undefined) {
    // Replace mode moves the branch it reads from (specs/api/cli.md "Commit-shape flags").
    if (argv.ref && /^[0-9a-f]{4,64}$/i.test(argv.ref)) {
      throw new CliUsageError('--replace needs a branch to move: --ref names a commit');
    }
    if (argv.commitTo && argv.commitTo !== argv.ref) {
      throw new CliUsageError('--replace moves the branch it reads from: --commit-to must be omitted or equal --ref');
    }
    opts.replace = argv.replace;
  }
  return opts;
}

/**
 * An argument-parsing error — a malformed flag value or an invalid flag
 * combination. Exits 2 with a single `gitsheets: <message>` line, like the
 * errors yargs reports itself (specs/api/cli.md "Exit codes").
 */
export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

/**
 * Ends a command with `exitCode` once it has printed its own message; `main`
 * reports nothing more. Commands never call `process.exit`, which would drop
 * output still queued for a pipe (specs/api/cli.md "Output and exit").
 */
export class CliExit extends Error {
  constructor(readonly exitCode: number) {
    super(`exit ${exitCode}`);
    this.name = 'CliExit';
  }
}

/**
 * `openRepo` options from the global flags: `--git-dir`, `--branch`,
 * `--submodule`, `--at` (env already folded in by yargs), and
 * `--stage-pointer` when given on the command line. `--no-branch` /
 * `--no-submodule` (`false`) become the `null` opt-out; an empty value
 * (`GITSHEETS_SUBMODULE=`) is unset and left to `openRepo`'s config tier.
 */
export function repoOptions(argv: GlobalArgs): OpenRepoOptions {
  const opts: {
    gitDir?: string;
    branch?: string | null;
    submodule?: string | null;
    at?: string;
    stagePointer?: boolean;
  } = {};
  if (argv.gitDir) opts.gitDir = argv.gitDir;
  if (argv.branch === false) opts.branch = null;
  else if (argv.branch) opts.branch = argv.branch;
  if (argv.submodule === false) opts.submodule = null;
  else if (argv.submodule) opts.submodule = argv.submodule;
  if (argv.at) opts.at = argv.at;
  if (argv.stagePointer !== undefined) opts.stagePointer = argv.stagePointer;
  return opts;
}

/**
 * The ref a command reads committed state from: `--ref` when given, else the
 * resolved default branch (`HEAD` when bound to a detached HEAD). See
 * specs/api/cli.md "Global flags".
 */
export function readRef(argv: GlobalArgs, repo: Repository): string {
  if (argv.ref) return argv.ref;
  const pinned = repo.pinnedAtCommit();
  if (pinned !== null) return pinned;
  return repo.branch !== null ? `refs/heads/${repo.branch}` : 'HEAD';
}

/**
 * `openRepo(repoOptions(argv))`, with a bad `--branch` binding reported
 * against the CLI's own spelling of the knob rather than the library option.
 */
export async function openCliRepo(argv: GlobalArgs): Promise<Repository> {
  try {
    return await openRepo(repoOptions(argv));
  } catch (err) {
    if (err instanceof ConfigError && err.code === 'config_invalid' && err.message.startsWith('openRepo({ branch })')) {
      throw new ConfigError('config_invalid', `--branch / GITSHEETS_BRANCH${err.message.slice('openRepo({ branch })'.length)}`, { cause: err });
    }
    if (err instanceof ConfigError && err.message.startsWith('openRepo({ submodule })')) {
      throw new ConfigError(err.code as ConfigErrorCode, `--submodule / GITSHEETS_SUBMODULE${err.message.slice('openRepo({ submodule })'.length)}`, { cause: err });
    }
    if ((err instanceof ConfigError || err instanceof RefError) && err.message.startsWith('openRepo({ at })')) {
      const message = `--at / GITSHEETS_AT${err.message.slice('openRepo({ at })'.length)}`;
      throw err instanceof RefError
        ? new RefError(err.code as RefErrorCode, message, { cause: err })
        : new ConfigError(err.code as ConfigErrorCode, message, { cause: err });
    }
    throw err;
  }
}
