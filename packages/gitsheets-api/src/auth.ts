// The authorize gateway and the local authorize.
// See specs/api/http.md § Authorize and Actor.

import type { FastifyReply, FastifyRequest, onRequestHookHandler } from 'fastify';

import { ApiError } from './errors.js';
import type { Action, Actor, Authorize, AuthorizeTarget } from './types.js';

const ACTIONS: ReadonlySet<string> = new Set(['read', 'write', 'submit', 'accept', 'reject']);
const SLUG_RE = /^[A-Za-z0-9._-]+$/;

declare module 'fastify' {
  interface FastifyContextConfig {
    /** The action a gitsheets-api route performs; a route without one is refused. */
    gitsheetsAction?: Action;
    /**
     * What the route names, for `authorize`'s third argument, read by the
     * same code the handler uses. Required beside `gitsheetsAction`.
     */
    gitsheetsTarget?: (request: FastifyRequest) => AuthorizeTarget;
    /** How the OpenAPI document names a wildcard route: its path and parameters. */
    gitsheetsOpenapi?: { url: string; params: string[] };
    /** The body the OpenAPI document shows for a route whose body the plugin checks itself. */
    gitsheetsBody?: { schema: object; description: string };
  }
  interface FastifyRequest {
    /** The actor `authorize` resolved for this request (gitsheets-api routes only). */
    gitsheetsActor: Actor | null;
  }
}

/**
 * Throws `internal_error` when the hook returned something that is not a
 * well-formed actor: never read as anonymous, nor as allowed. The message
 * names the cause, never the value (specs/api/http.md § Authorize and Actor).
 */
export function checkActor(actor: unknown): Actor {
  const fail = (cause: string): never => {
    throw new ApiError('internal_error', `authorize returned an invalid actor: ${cause}.`);
  };
  if (actor === null || typeof actor !== 'object' || Array.isArray(actor)) {
    return fail(actor === null ? 'null' : Array.isArray(actor) ? 'an array' : typeof actor);
  }
  const { kind, slug, grantId } = actor as Record<string, unknown>;
  const okString = (v: unknown): boolean => typeof v === 'string' && SLUG_RE.test(v);
  if (kind === 'anonymous') {
    if (slug !== undefined || grantId !== undefined) return fail('an anonymous actor has no slug or grantId');
    return { kind };
  }
  if (kind === 'person') {
    if (!okString(slug)) return fail('a person needs a valid slug');
    if (grantId !== undefined) return fail('a person has no grantId');
    return { kind, slug: slug as string };
  }
  if (kind === 'agent') {
    if (!okString(slug)) return fail('an agent needs a valid slug');
    if (grantId !== undefined && !okString(grantId)) return fail('an invalid grantId');
    return grantId === undefined ? { kind, slug: slug as string } : { kind, slug: slug as string, grantId: grantId as string };
  }
  return fail(kind === undefined ? 'no kind' : 'an unknown kind');
}

/** The actions that change or destroy a submission: never by an anonymous actor. */
const MODERATION: ReadonlySet<string> = new Set(['accept', 'reject']);

/**
 * The `onRequest` gateway. Callback style: `done()` runs only on the allow
 * path, so a refusal can never be followed by the handler. A route with no
 * declared action is refused (deny by default). A request that matched no
 * route is authorized as a `read`, so the local authorize's Host check
 * answers before the not-found handler does. What `authorize` resolves to
 * must be a well-formed actor, and an anonymous one may not accept or reject.
 */
export function gateway(authorize: Authorize, onRefused: (request: FastifyRequest, reply: FastifyReply, err: unknown) => void): onRequestHookHandler {
  return function gitsheetsGateway(request, reply, done) {
    const declared = request.is404 ? 'read' : request.routeOptions.config.gitsheetsAction;
    if (declared === undefined || !ACTIONS.has(declared)) {
      onRefused(request, reply, new ApiError('not_authorized', 'This route declares no action.'));
      return;
    }
    let target: AuthorizeTarget;
    try {
      // An unmatched request names nothing; a URL whose target does not parse is refused here.
      const read = request.is404 ? undefined : request.routeOptions.config.gitsheetsTarget;
      target = Object.freeze({ ...(read === undefined ? {} : read(request)) });
    } catch (err) {
      onRefused(request, reply, err);
      return;
    }
    let pending: Promise<Actor>;
    try {
      pending = Promise.resolve(authorize(request, declared, target));
    } catch (err) {
      pending = Promise.reject(err);
    }
    pending.then(
      (actor) => {
        let checked: Actor;
        try {
          checked = checkActor(actor);
        } catch (err) {
          onRefused(request, reply, err);
          return;
        }
        if (checked.kind === 'anonymous' && MODERATION.has(declared)) {
          // An accept is recorded under the actor's name; a reject destroys a submission.
          onRefused(request, reply, new ApiError('not_authorized', `An anonymous actor cannot ${declared} a submission.`));
          return;
        }
        request.gitsheetsActor = checked;
        done();
      },
      (err: unknown) => {
        const status = (err as { status?: unknown } | null)?.status === 401 ? 401 : 403;
        const detail = err instanceof Error && err.message ? err.message : 'Refused by authorize.';
        onRefused(request, reply, new ApiError('not_authorized', detail, { status }));
      },
    );
  };
}

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/** What the local authorize reads from a request (specs/api/http.md § The local authorize). */
export interface RequestFacts {
  /** The connection's peer address (`request.socket.remoteAddress`). */
  remoteAddress?: string | undefined;
  /** The `Host` header. */
  host?: string | undefined;
  /** The `Origin` header. */
  origin?: string | undefined;
}

/**
 * Split a `Host` header value into its name (lowercased; an IPv6 literal
 * keeps its brackets) and port (`''` when absent). `null` when it does not
 * parse.
 */
export function parseHost(host: string): { name: string; port: string } | null {
  const m = /^(\[[0-9A-Fa-f:.]+\]|[^:[\]]+)(?::(\d+))?$/.exec(host.trim());
  if (!m) return null;
  return { name: m[1]!.toLowerCase(), port: m[2] ?? '' };
}

/** `127.0.0.0/8`, `::1`, or `127.0.0.0/8` mapped into IPv6 (`::ffff:127.0.0.1`). */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (typeof address !== 'string') return false;
  const a = address.toLowerCase();
  if (a === '::1' || a === '0:0:0:0:0:0:0:1') return true;
  const v4 = a.startsWith('::ffff:') ? a.slice('::ffff:'.length) : a;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  return m !== null && m[1] === '127' && m.slice(2).every((o) => Number(o) <= 255);
}

/** A `Host` header whose name is `localhost`, `127.0.0.1` or `[::1]`, with any port. */
export function isLoopbackHost(host: string | undefined): boolean {
  const h = typeof host === 'string' ? parseHost(host) : null;
  return h !== null && LOOPBACK_NAMES.has(h.name);
}

/**
 * An `Origin` that names the same host and port as `host` (a `Host` header
 * value). A missing port is the scheme's default; `Host`'s is `80`.
 */
export function isSameOrigin(origin: string, host: string): boolean {
  const h = parseHost(host);
  if (h === null) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const defaultPort = url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '';
  return url.hostname.toLowerCase() === h.name && (url.port || defaultPort) === (h.port || '80');
}

/**
 * The local authorize's three checks over plain facts: a loopback peer, a
 * loopback `Host`, and, for anything but a read, an `Origin` (when sent)
 * that is the `Host`.
 */
export function isLocalRequest(facts: RequestFacts, action: Action): boolean {
  if (!isLoopbackAddress(facts.remoteAddress)) return false;
  if (!isLoopbackHost(facts.host)) return false;
  if (action !== 'read' && typeof facts.origin === 'string' && facts.origin !== '') {
    return isSameOrigin(facts.origin, facts.host!);
  }
  return true;
}

function header(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** The line `serve` and the Vite plugin print when they use `localAuthorize` (specs/api/http.md § The local authorize). */
export const LOCAL_AUTHORIZE_NOTICE =
  'gitsheets-api: authorize: localAuthorize: every request from this machine acts as the person "local", for every action; requests from anywhere else are refused';

/**
 * The local authorize: one trusted local person, `{ kind: 'person', slug:
 * 'local' }`, for a request from this machine (a loopback peer address and
 * `Host`); a non-read that carries an `Origin` other than `Host` is refused,
 * closing DNS rebinding and cross-site posts against a developer's machine.
 * Refuses with `403` otherwise. Pass it as `authorize` to opt in; `serve`
 * and the Vite plugin use it when given none. Its target is optional, so an
 * `authorize` can call it with `(request, action)`.
 */
export const localAuthorize: (request: FastifyRequest, action: Action, target?: AuthorizeTarget) => Promise<Actor> = async (request, action) => {
  const facts: RequestFacts = {
    remoteAddress: request.socket?.remoteAddress,
    host: header(request.headers.host),
    origin: header(request.headers.origin),
  };
  if (!isLoopbackAddress(facts.remoteAddress)) {
    throw new Error('The local authorize serves requests from this machine only.');
  }
  if (!isLoopbackHost(facts.host)) {
    throw new Error('The local authorize serves loopback hosts only.');
  }
  if (!isLocalRequest(facts, action)) {
    throw new Error('Cross-origin writes are refused by the local authorize.');
  }
  return { kind: 'person', slug: 'local' };
};
