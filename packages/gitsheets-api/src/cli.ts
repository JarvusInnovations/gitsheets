// `gitsheets-api serve`: a standalone Fastify server with the plugin and the
// local authorize. See specs/api/http.md § gitsheets-api serve.

import { isIP } from 'node:net';

import Fastify, { type FastifyInstance } from 'fastify';

import { LOCAL_AUTHORIZE_NOTICE, localAuthorize } from './auth.js';
import { localBackend } from './backend/local.js';
import { gitsheetsApi } from './plugin.js';
import type { LocalBackendOptions } from './types.js';

export const USAGE = `Usage: gitsheets-api serve [--port <n>] [--host <addr>] [--prefix <path>] [--allow-remote]
                          [--git-dir <path>] [--branch <name> | --no-branch]
                          [--submodule <path> | --no-submodule] [--stage-pointer | --no-stage-pointer]

Serve a gitsheets repository over HTTP (experimental: /v0).

  --port <n>          TCP port; 0 picks a free one (default 8484)
  --host <addr>       listen address (default 127.0.0.1)
  --prefix <path>     mount the routes under this path (default: none)
  --allow-remote      required to listen on a non-loopback address
  --git-dir <path>    the repository's git dir; a bare clone works (default: GIT_DIR, then discovery)
  --branch <name>     the target branch (default: GITSHEETS_BRANCH, gitsheets.branch, HEAD's branch)
  --no-branch         HEAD's branch, ignoring GITSHEETS_BRANCH and gitsheets.branch
  --submodule <path>  submodule mode: serve the data submodule at <path>
  --no-submodule      ignore GITSHEETS_SUBMODULE and gitsheets.submodule
  --stage-pointer / --no-stage-pointer   submodule mode: stage the moved gitlink after a commit
`;

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export interface ServeOptions {
  port: number;
  host: string;
  prefix: string;
  allowRemote: boolean;
  binding: LocalBackendOptions;
}

const VALUE_FLAGS = new Set(['--port', '--host', '--prefix', '--git-dir', '--branch', '--submodule']);

/** Parse `serve`'s arguments (after the `serve` command word). Throws `UsageError`. */
export function parseServeArgs(argv: readonly string[]): ServeOptions {
  const out: ServeOptions = { port: 8484, host: '127.0.0.1', prefix: '', allowRemote: false, binding: {} };
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i]!;
    let value: string | undefined;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq !== -1) {
      value = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    if (VALUE_FLAGS.has(arg)) {
      if (value === undefined) {
        value = argv[++i];
        if (value === undefined) throw new UsageError(`${arg} needs a value`);
      }
    } else if (value !== undefined) {
      throw new UsageError(`${arg} takes no value`);
    }
    const group = arg.replace(/^--no-/, '--');
    if (seen.has(group)) throw new UsageError(`${arg} given twice (or with its --no- form)`);
    seen.add(group);
    switch (arg) {
      case '--port': {
        if (!/^\d+$/.test(value!) || Number(value) > 65535) throw new UsageError(`--port must be 0-65535 (got ${value})`);
        out.port = Number(value);
        break;
      }
      case '--host':
        if (value === '') throw new UsageError('--host must not be empty');
        out.host = value!;
        break;
      case '--prefix':
        if (value !== '' && value !== '/' && !value!.startsWith('/')) throw new UsageError('--prefix must start with "/"');
        out.prefix = value === '/' ? '' : value!.replace(/\/+$/, '');
        break;
      case '--allow-remote':
        out.allowRemote = true;
        break;
      case '--git-dir':
        out.binding.gitDir = value!;
        break;
      case '--branch':
        out.binding.branch = value!;
        break;
      case '--no-branch':
        out.binding.branch = null;
        break;
      case '--submodule':
        out.binding.submodule = value!;
        break;
      case '--no-submodule':
        out.binding.submodule = null;
        break;
      case '--stage-pointer':
        out.binding.stagePointer = true;
        break;
      case '--no-stage-pointer':
        out.binding.stagePointer = false;
        break;
      case '--at':
      case '--ref':
        throw new UsageError(`${arg} is not accepted: the API serves live refs and takes the ref per request (?ref=)`);
      default:
        throw new UsageError(`unknown argument ${JSON.stringify(arg)}`);
    }
  }
  return out;
}

/** A loopback listen address: `localhost`, `127.0.0.0/8`, `::1`. */
export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost') return true;
  if (isIP(h) === 4) return h.startsWith('127.');
  if (isIP(h) === 6) return h === '::1' || h === '0:0:0:0:0:0:0:1';
  return false;
}

export interface Served {
  app: FastifyInstance;
  url: string;
  target: string;
  close(): Promise<void>;
}

/**
 * Open the repository, register the plugin with the local authorize, and
 * listen. Rejects with a `UsageError` for a non-loopback host without
 * `allowRemote`, and with the library's error when the repository cannot be
 * opened.
 */
export async function serve(opts: ServeOptions): Promise<Served> {
  if (!opts.allowRemote && !isLoopbackHost(opts.host)) {
    throw new UsageError(
      `refusing to listen on ${opts.host}: the local authorize trusts every caller. Pass --allow-remote to listen there anyway (it still answers only loopback Host headers).`,
    );
  }
  const backend = localBackend(opts.binding);
  const binding = await backend.binding(); // opens the repository now, so a bad binding fails the start
  // The server log: a 5xx's full error (its problem's detail is generic), on stderr.
  const app = Fastify({ logger: { level: 'error', stream: process.stderr } });
  await app.register(gitsheetsApi, { prefix: opts.prefix, backend, authorize: localAuthorize });
  await app.listen({ port: opts.port, host: opts.host });
  const address = app.server.address();
  const port = typeof address === 'object' && address !== null ? address.port : opts.port;
  const host = isIP(opts.host) === 6 ? `[${opts.host}]` : opts.host;
  return {
    app,
    url: `http://${host}:${port}${opts.prefix}`,
    target: binding.branch ?? 'HEAD',
    close: () => app.close(),
  };
}

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const defaultIo: CliIo = {
  stdout: (t) => void process.stdout.write(t),
  stderr: (t) => void process.stderr.write(t),
};

/**
 * Run the CLI. Resolves to the exit code once the server has stopped (on
 * SIGINT / SIGTERM), or at once for a usage error (2) or a failed start (1).
 */
export async function main(argv: readonly string[] = process.argv.slice(2), io: CliIo = defaultIo): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    (command === undefined ? io.stderr : io.stdout)(USAGE);
    return command === undefined ? 2 : 0;
  }
  if (command !== 'serve') {
    io.stderr(`gitsheets-api: unknown command ${JSON.stringify(command)}\n\n${USAGE}`);
    return 2;
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    io.stdout(USAGE);
    return 0;
  }
  let options: ServeOptions;
  try {
    options = parseServeArgs(rest);
  } catch (err) {
    io.stderr(`gitsheets-api: ${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }
  let served: Served;
  try {
    served = await serve(options);
  } catch (err) {
    io.stderr(`gitsheets-api: ${(err as Error).message}\n`);
    return err instanceof UsageError ? 2 : 1;
  }
  io.stdout(`gitsheets-api listening on ${served.url} (target: ${served.target})\n${LOCAL_AUTHORIZE_NOTICE}\n`);
  return new Promise<number>((resolve) => {
    let stopping = false;
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      // app.close() stops accepting connections and waits for in-flight requests.
      served.close().then(
        () => resolve(0),
        (err: unknown) => {
          io.stderr(`gitsheets-api: ${(err as Error).message}\n`);
          resolve(1);
        },
      );
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}
