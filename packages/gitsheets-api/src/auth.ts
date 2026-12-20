// The authorize gateway and the local authorize.
// See specs/api/http.md § Authorize and Actor.

import type { FastifyReply, FastifyRequest, onRequestHookHandler } from 'fastify';

import { ApiError } from './errors.js';
import type { Action, Actor, Authorize } from './types.js';

const ACTIONS: ReadonlySet<string> = new Set(['read', 'write', 'submit', 'accept', 'reject']);
const SLUG_RE = /^[A-Za-z0-9._-]+$/;

declare module 'fastify' {
  interface FastifyContextConfig {
    /** The action a gitsheets-api route performs; a route without one is refused. */
    gitsheetsAction?: Action;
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

/** Throws `internal_error` when the hook returned something that is not an actor. */
export function checkActor(actor: unknown): Actor {
  const fail = (): never => {
    throw new ApiError('internal_error', 'authorize returned an invalid actor.');
  };
  if (actor === null || typeof actor !== 'object') return fail();
  const { kind, slug, grantId } = actor as Record<string, unknown>;
  const okString = (v: unknown): boolean => typeof v === 'string' && SLUG_RE.test(v);
  if (kind === 'anonymous') {
    if (slug !== undefined || grantId !== undefined) return fail();
    return { kind };
  }
  if (kind === 'person') {
    if (!okString(slug) || grantId !== undefined) return fail();
    return { kind, slug: slug as string };
  }
  if (kind === 'agent') {
    if (!okString(slug) || (grantId !== undefined && !okString(grantId))) return fail();
    return grantId === undefined ? { kind, slug: slug as string } : { kind, slug: slug as string, grantId: grantId as string };
  }
  return fail();
}

/**
 * The `onRequest` gateway. Callback style: `done()` runs only on the allow
 * path, so a refusal can never be followed by the handler. A route with no
 * declared action is refused (deny by default). A request that matched no
 * route is authorized as a `read`, so the local authorize's Host check
 * answers before the not-found handler does.
 */
export function gateway(authorize: Authorize, onRefused: (request: FastifyRequest, reply: FastifyReply, err: unknown) => void): onRequestHookHandler {
  return function gitsheetsGateway(request, reply, done) {
    const declared = request.is404 ? 'read' : request.routeOptions.config.gitsheetsAction;
    if (declared === undefined || !ACTIONS.has(declared)) {
      onRefused(request, reply, new ApiError('not_authorized', 'This route declares no action.'));
      return;
    }
    let pending: Promise<Actor>;
    try {
      pending = Promise.resolve(authorize(request, declared));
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

/** Split a Host header (or an Origin's host) into name and port. */
function splitHost(host: string): { name: string; port: string } | null {
  const m = /^(\[[0-9A-Fa-f:.]+\]|[^:[\]]+)(?::(\d+))?$/.exec(host.trim());
  if (!m) return null;
  return { name: m[1]!.toLowerCase(), port: m[2] ?? '' };
}

/**
 * The default authorize: one trusted local person, `{ kind: 'person', slug:
 * 'local' }`, for requests whose `Host` is a loopback name; a non-read that
 * carries an `Origin` other than `Host` is refused, closing DNS rebinding and
 * cross-site posts against a developer's machine.
 */
export const localAuthorize: Authorize = async (request, action) => {
  const hostHeader = request.headers.host;
  const host = typeof hostHeader === 'string' ? splitHost(hostHeader) : null;
  if (!host || !LOOPBACK_NAMES.has(host.name)) {
    throw new Error('The local authorize serves loopback hosts only.');
  }
  if (action !== 'read') {
    const origin = request.headers.origin;
    if (typeof origin === 'string' && origin !== '') {
      let originHost: { name: string; port: string } | null = null;
      try {
        const url = new URL(origin);
        const defaultPort = url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '';
        originHost = { name: url.hostname.toLowerCase(), port: url.port || defaultPort };
      } catch {
        originHost = null;
      }
      const hostPort = host.port || '80';
      if (!originHost || originHost.name !== host.name || originHost.port !== hostPort) {
        throw new Error('Cross-origin writes are refused by the local authorize.');
      }
    }
  }
  return { kind: 'person', slug: 'local' };
};
