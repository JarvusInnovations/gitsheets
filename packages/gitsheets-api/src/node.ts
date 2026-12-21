// gitsheets-api/node: mount the plugin in a Node HTTP server, Express or
// Connect through `fastify.routing(req, res)`.
// See specs/api/http.md § Exports and § Mounting outside Fastify.

import type { IncomingMessage, ServerResponse } from 'node:http';

import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

import { NO_STORE } from './caching.js';
import { problem, toJson } from './errors.js';
import { AUTHORIZE_REQUIRED, gitsheetsApi } from './plugin.js';
import type { GitsheetsApiOptions } from './types.js';

export interface NodeHandlerOptions extends GitsheetsApiOptions {
  /** Where the routes live, as a URL path (`/api/gitsheets`). Default: none (every request is the API's). */
  prefix?: string;
  /** Options for the Fastify instance the handler builds (logger, …). */
  fastify?: FastifyServerOptions;
}

export type Next = (err?: unknown) => void;

/** A Node request handler; `close()` closes the Fastify instance behind it. */
export interface NodeHandler {
  (req: IncomingMessage, res: ServerResponse, next?: Next): void;
  /** The Fastify instance the handler routes into. */
  readonly fastify: FastifyInstance;
  close(): Promise<void>;
}

function normalizePrefix(prefix: string | undefined): string {
  if (prefix === undefined || prefix === '' || prefix === '/') return '';
  if (!prefix.startsWith('/')) throw new TypeError(`createNodeHandler: prefix must start with "/" (got ${JSON.stringify(prefix)}).`);
  return prefix.replace(/\/+$/, '');
}

function declaresBody(req: IncomingMessage): boolean {
  const length = req.headers['content-length'];
  if (length !== undefined && length !== '0') return true;
  return req.headers['transfer-encoding'] !== undefined;
}

/**
 * True when something ahead of the adapter already read the request body:
 * Fastify would then wait for a stream that never ends.
 */
function bodyConsumed(req: IncomingMessage): boolean {
  const r = req as IncomingMessage & { readableDidRead?: boolean; _body?: unknown };
  return r.readableDidRead === true || r.readableEnded || r._body === true;
}

/**
 * Build a Fastify instance with `gitsheetsApi` registered at `opts.prefix`,
 * await `ready()`, and resolve to a handler that passes requests under the
 * prefix to `fastify.routing(req, res)` and any other request to `next()`
 * (or answers `404` when there is no `next`).
 *
 * Two things a host can do to a request before it gets here are handled:
 * a host that mounted the handler at a path (`app.use('/api', handler)`)
 * stripped that path from `req.url`, so `req.originalUrl` is restored; and a
 * host body parser that already read the body is answered with `400`
 * `request_invalid` instead of a request that never completes.
 */
export async function createNodeHandler(opts: NodeHandlerOptions): Promise<NodeHandler> {
  if (typeof opts?.authorize !== 'function') throw new TypeError(AUTHORIZE_REQUIRED('createNodeHandler'));
  const { prefix: rawPrefix, fastify: fastifyOptions, ...pluginOptions } = opts;
  const prefix = normalizePrefix(rawPrefix);
  const app = Fastify({ logger: false, ...fastifyOptions });
  await app.register(gitsheetsApi, { ...pluginOptions, prefix });
  await app.ready();

  const under = (url: string): boolean =>
    prefix === '' || url === prefix || url.startsWith(`${prefix}/`) || url.startsWith(`${prefix}?`);

  const handler = ((req: IncomingMessage, res: ServerResponse, next?: Next): void => {
    const original = (req as IncomingMessage & { originalUrl?: unknown }).originalUrl;
    if (typeof original === 'string' && original !== req.url) req.url = original;
    const url = req.url ?? '/';
    if (!under(url)) {
      if (next) {
        next();
        return;
      }
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Not Found\n');
      return;
    }
    if (declaresBody(req) && bodyConsumed(req)) {
      const body = problem(
        'request_invalid',
        400,
        'The request body was read before it reached gitsheets-api: mount the handler ahead of any body parser, or keep body parsers off its prefix.',
      );
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/problem+json');
      res.setHeader('Cache-Control', NO_STORE);
      res.end(toJson(body));
      return;
    }
    app.routing(req, res);
  }) as NodeHandler;

  Object.defineProperty(handler, 'fastify', { value: app, enumerable: true });
  Object.defineProperty(handler, 'close', { value: () => app.close(), enumerable: true });
  return handler;
}
