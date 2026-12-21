// git against the mirror's remote, with the token in the child's
// environment only: never on its command line, in a URL, or in the
// repository's config. See specs/api/http.md § Credentials never leave the
// process.

import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';

import { basicCredential, messageOf, type Secrets } from './redact.js';

/** A remote the mirror may talk to: its URL as given and how git reaches it. */
export interface Remote {
  url: string;
  /** `https:` / `http:` (a loopback host only) / `file:` for a local path. */
  scheme: 'https' | 'http' | 'file';
  /** For http(s): the origin the credential header is scoped to, with a trailing slash. */
  origin: string | null;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Check `remote` as host configuration: no credentials in it, a scheme the mirror allows. */
export function parseRemote(remote: string): Remote {
  if (remote.startsWith('-')) throw new TypeError('github.remote must not start with "-"');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) {
    let u: URL;
    try {
      u = new URL(remote);
    } catch {
      throw new TypeError('github.remote is not a valid URL');
    }
    if (u.username !== '' || u.password !== '') {
      throw new TypeError('github.remote must not carry a user name or password: give the token as github.token');
    }
    if (u.protocol === 'https:') return { url: u.href, scheme: 'https', origin: `${u.origin}/` };
    if (u.protocol === 'http:') {
      if (!LOOPBACK.has(u.hostname)) throw new TypeError('github.remote over http:// is allowed only to a loopback host; use https://');
      return { url: u.href, scheme: 'http', origin: `${u.origin}/` };
    }
    if (u.protocol === 'file:') return { url: u.href, scheme: 'file', origin: null };
    throw new TypeError(`github.remote: the ${u.protocol} scheme is not supported (https:// or a local path)`);
  }
  if (isAbsolute(remote)) return { url: remote, scheme: 'file', origin: null };
  throw new TypeError('github.remote must be an https:// URL or an absolute local path');
}

/** The environment for a git child that talks to `remote`, with `token` for it alone. */
export function remoteEnv(remote: Remote, token: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  const config: Array<[string, string]> = [
    // Neither the host's credentials nor its config: only what is set here.
    ['credential.helper', ''],
    ['http.followRedirects', 'false'],
    ['protocol.allow', 'never'],
    [`protocol.${remote.scheme}.allow`, 'always'],
  ];
  if (token !== null && remote.origin !== null) {
    config.push([`http.${remote.origin}.extraHeader`, `Authorization: Basic ${basicCredential(token)}`]);
  }
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['GIT_CONFIG_NOSYSTEM'] = '1';
  env['GIT_CONFIG_GLOBAL'] = '/dev/null';
  env['GIT_CONFIG_COUNT'] = String(config.length);
  config.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

export class RemoteGitError extends Error {
  /** git's own output, redacted. */
  readonly output: string;
  constructor(message: string, output: string) {
    super(message);
    this.name = 'RemoteGitError';
    this.output = output;
  }
}

/**
 * Run `git --git-dir <gitDir> <args>` against `remote`. Arguments are built
 * by the mirror from validated refs and object ids; the remote's URL is the
 * host's configuration. Failures are `RemoteGitError` with redacted text.
 */
export function remoteGit(
  gitDir: string,
  args: readonly string[],
  opts: { remote: Remote; token: string | null; timeoutMs: number; secrets: Secrets },
): Promise<{ stdout: string; stderr: string }> {
  if (opts.token !== null) opts.secrets.add(opts.token);
  const env = remoteEnv(opts.remote, opts.token);
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['--git-dir', gitDir, ...args],
      { env, timeout: opts.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const output = opts.secrets.redact(`${stderr}\n${stdout}`.trim());
          const what = (err as { killed?: boolean }).killed ? `timed out after ${opts.timeoutMs} ms` : output.split('\n').filter(Boolean).slice(-3).join(' ') || messageOf(err, opts.secrets);
          reject(new RemoteGitError(`git ${args[0]}: ${opts.secrets.redact(what)}`, output));
        } else {
          resolve({ stdout, stderr });
        }
      },
    );
  });
}
