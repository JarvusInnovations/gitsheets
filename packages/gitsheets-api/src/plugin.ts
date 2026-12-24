// The gitsheetsApi Fastify plugin. Encapsulated (not wrapped with
// fastify-plugin): its hooks, error and not-found handlers and OpenAPI
// generator stay in its own scope, and the prefix it is registered at is the
// mount. See specs/api/http.md § The plugin: gitsheetsApi.

import { readFileSync } from 'node:fs';

import multipart from '@fastify/multipart';
import swagger from '@fastify/swagger';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest, RouteOptions } from 'fastify';

import { gateway } from './auth.js';
import { NO_STORE } from './caching.js';
import { ApiError, GENERIC_DETAIL, problem, toProblem, toJson } from './errors.js';
import { openapiRoute } from './routes/openapi.js';
import { readRoutes } from './routes/read.js';
import { writeRoutes } from './routes/write.js';
import type { GitsheetsApiOptions } from './types.js';
import { multipartLimits } from './write/body.js';
import { identityOf } from './write/commit.js';

export const DEFAULT_MAX_BODY_BYTES = 33_554_432;

/** The package version, from its own package.json (source and built layouts differ in depth). */
export const VERSION: string = (() => {
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as { name?: string; version?: string };
      if (pkg.name === 'gitsheets-api' && typeof pkg.version === 'string') return pkg.version;
    } catch {
      // try the next layout
    }
  }
  return '0.0.0-dev';
})();

/**
 * Send a problem document. Errors are never cached and never carry a read's
 * validator. A 5xx is logged with the full error, and its `detail` is
 * generic unless `expose` is set (specs/api/http.md § Errors, "What detail
 * carries").
 */
export function sendProblem(reply: FastifyReply, err: unknown, request?: FastifyRequest, expose = false): FastifyReply {
  const { status, body, headers, unexpected } = toProblem(err);
  if (status >= 500) {
    request?.log.error({ err }, unexpected ? 'gitsheets-api: unexpected error' : `gitsheets-api: ${body.code}`);
    if (!expose) body.detail = GENERIC_DETAIL;
  }
  reply.removeHeader('etag');
  reply.removeHeader('gitsheets-total-count');
  for (const [k, v] of Object.entries(headers)) void reply.header(k, v);
  return reply
    .code(status)
    .header('Cache-Control', NO_STORE)
    .type('application/problem+json')
    .send(toJson(body));
}

/** A route pattern of this scope, to answer 405 for a known path under another method. */
interface KnownRoute {
  methods: string[];
  pattern: RegExp;
}

function routePattern(url: string): RegExp {
  const source = url
    .split('/')
    .map((part) => {
      if (part === '*') return '.*';
      if (part.startsWith(':')) return '[^/]+';
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return new RegExp(`^${source}$`);
}

/** The message for a missing `authorize`, naming the two usual choices. */
export const AUTHORIZE_REQUIRED = (who: string): string =>
  `${who}: \`authorize\` is required: pass localAuthorize for local development (one trusted person, from this machine only), or your own function.`;

function checkOptions(opts: GitsheetsApiOptions): void {
  if (opts === null || typeof opts !== 'object' || opts.backend === undefined || opts.backend === null) {
    throw new TypeError('gitsheetsApi: `backend` is required (for example localBackend()).');
  }
  if (typeof opts.authorize !== 'function') {
    throw new TypeError(AUTHORIZE_REQUIRED('gitsheetsApi'));
  }
  if ((opts as { beforeSubmit?: unknown }).beforeSubmit !== undefined) {
    throw new TypeError('gitsheetsApi: `beforeSubmit` is now `beforeWrite`, which also runs on writes, accepts and rejects.');
  }
  if (opts.beforeWrite !== undefined && typeof opts.beforeWrite !== 'function') {
    throw new TypeError('gitsheetsApi: `beforeWrite` must be a function.');
  }
  if (opts.maxBodyBytes !== undefined && !(Number.isSafeInteger(opts.maxBodyBytes) && opts.maxBodyBytes > 0)) {
    throw new TypeError('gitsheetsApi: `maxBodyBytes` must be a positive integer.');
  }
  if (opts.exposeErrors !== undefined && typeof opts.exposeErrors !== 'boolean') {
    throw new TypeError('gitsheetsApi: `exposeErrors` must be a boolean.');
  }
  const identity = opts.identity;
  if (identity !== undefined) {
    if (identity === null || typeof identity !== 'object') throw new TypeError('gitsheetsApi: `identity` must be an object.');
    const host = identity.noreplyHost;
    if (host !== undefined && (typeof host !== 'string' || !/^[A-Za-z0-9.-]+$/.test(host) || host.startsWith('.') || host.endsWith('.'))) {
      throw new TypeError('gitsheetsApi: `identity.noreplyHost` must be a host name.');
    }
    const c = identity.committer;
    const line = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '' && !/[\r\n<>]/.test(v);
    if (c !== undefined && (c === null || typeof c !== 'object' || !line(c.name) || !line(c.email))) {
      throw new TypeError('gitsheetsApi: `identity.committer` must be { name, email }, single-line strings without < or >.');
    }
  }
  const required = ['inspect', 'write', 'submit', 'submissions', 'lookup', 'submission', 'accept', 'reject'] as const;
  for (const m of required) {
    if (typeof (opts.backend as unknown as Record<string, unknown>)[m] !== 'function') {
      throw new TypeError(`gitsheetsApi: the backend has no ${m}() method.`);
    }
  }
}

/**
 * The plugin. Register it with Fastify's own `prefix` option:
 * `app.register(gitsheetsApi, { prefix: '/api/gitsheets', backend: localBackend() })`.
 */
export const gitsheetsApi: FastifyPluginAsync<GitsheetsApiOptions> = async (app: FastifyInstance, opts) => {
  checkOptions(opts);
  const authorize = opts.authorize;
  const prefix = app.prefix;
  const expose = opts.exposeErrors === true;
  const send = (reply: FastifyReply, err: unknown, request: FastifyRequest): FastifyReply =>
    sendProblem(reply, err, request, expose);

  // The OpenAPI generator first, so it sees every route registered after it.
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'gitsheets-api',
        version: VERSION,
        description: 'A gitsheets repository over HTTP. Experimental: /v0.',
      },
      servers: [{ url: prefix === '' ? '/' : prefix }],
    },
    transform: ({ schema, url, route }) => {
      // Paths are relative to the prefix (the server entry names it), and the
      // wildcard routes are documented by the parameters they stand for.
      const config = route.config as
        | { gitsheetsOpenapi?: { url: string; params: string[] }; gitsheetsBody?: { schema: object; description: string } }
        | undefined;
      const doc = config?.gitsheetsOpenapi;
      let docUrl = url.startsWith(prefix) ? url.slice(prefix.length) || '/' : url;
      let docSchema = schema as Record<string, unknown> | undefined;
      if (config?.gitsheetsBody !== undefined) {
        // The write envelope: documented as the body, checked by the plugin itself.
        docSchema = { ...docSchema, body: { ...config.gitsheetsBody.schema, description: config.gitsheetsBody.description } };
      }
      if (doc !== undefined) {
        docUrl = doc.url;
        docSchema = {
          ...docSchema,
          params: {
            type: 'object',
            required: doc.params,
            properties: Object.fromEntries(doc.params.map((p) => [p, { type: 'string' }])),
          },
        };
      }
      return { schema: docSchema as typeof schema, url: docUrl };
    },
  });

  // Every route of this scope, for the 405 check.
  const known: KnownRoute[] = [];
  app.addHook('onRoute', (route: RouteOptions) => {
    // Every route that declares an action says what it names, for authorize.
    const config = route.config as { gitsheetsAction?: unknown; gitsheetsTarget?: unknown } | undefined;
    if (config?.gitsheetsAction !== undefined && typeof config.gitsheetsTarget !== 'function') {
      throw new Error(`gitsheetsApi: the route ${String(route.method)} ${route.url} declares an action but no target.`);
    }
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    const existing = known.find((k) => k.pattern.source === routePattern(route.url ?? '').source);
    if (existing) existing.methods.push(...methods);
    else known.push({ methods: [...methods], pattern: routePattern(route.url ?? '') });
  });

  app.decorateRequest('gitsheetsActor', null);
  app.addHook('onRequest', gateway(authorize, (request, reply, err) => void send(reply, err, request)));

  app.setErrorHandler((err, request, reply) => send(reply, err, request));

  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split('?')[0] ?? '';
    const allowed = new Set<string>();
    for (const k of known) if (k.pattern.test(path)) for (const m of k.methods) allowed.add(m);
    if (allowed.size > 0 && !allowed.has(request.method)) {
      const allow = [...allowed].sort().join(', ');
      return send(
        reply,
        new ApiError('method_not_allowed', `${request.method} is not allowed here; use ${allow}.`, { headers: { Allow: allow } }),
        request,
      );
    }
    return send(reply, new ApiError('route_not_found', `No route at ${request.method} ${path}.`), request);
  });

  // Multipart writes, parsed in this scope only and streamed by the write
  // routes within their limits (src/write/body.ts).
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  await app.register(multipart, { limits: multipartLimits(maxBodyBytes), throwFileSizeLimit: false });

  await readRoutes(app, { backend: opts.backend, version: VERSION });
  await writeRoutes(app, {
    backend: opts.backend,
    identity: identityOf(opts.identity),
    maxBodyBytes,
    beforeWrite: opts.beforeWrite,
    exposeErrors: expose,
  });
  await openapiRoute(app);
};

export { problem };
