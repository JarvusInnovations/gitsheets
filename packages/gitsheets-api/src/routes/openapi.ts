// GET /v0/openapi.json: the OpenAPI 3 document for the routes under this
// prefix, generated from the route schemas by @fastify/swagger in the
// plugin's scope. See specs/api/http.md § GET /v0/openapi.json.

import { createHash } from 'node:crypto';

import type { FastifyInstance } from 'fastify';

import { NO_CACHE, ifNoneMatch } from '../caching.js';
import { readResponses, problemSchema } from '../schemas/index.js';
import { NO_TARGET } from './read.js';

type Doc = { paths?: Record<string, Record<string, Record<string, unknown>>> } & Record<string, unknown>;

/**
 * Fastify's router has no wildcard in mid-path, so one route serves both
 * `…/records/{path}` and `…/records/{path}/attachments/{name}`. The second is
 * added to the document here, beside the generated first.
 */
function withAttachmentPath(doc: Doc): Doc {
  const paths = { ...(doc.paths ?? {}) };
  const record = paths['/v0/sheets/{sheet}/records/{path}']?.['get'];
  if (record !== undefined) {
    const params = Array.isArray(record['parameters']) ? (record['parameters'] as Array<Record<string, unknown>>) : [];
    paths['/v0/sheets/{sheet}/records/{path}/attachments/{name}'] = {
      get: {
        summary: 'Read one attachment of a record',
        parameters: [...params, { name: 'name', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: {
            description: 'The attachment bytes; ETag is the blob hash.',
            content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
          },
          304: { description: readResponses[304].description },
          '4XX': { description: 'A problem document.', content: { 'application/problem+json': { schema: problemSchema } } },
        },
      },
    };
  }
  return { ...doc, paths };
}

export async function openapiRoute(app: FastifyInstance): Promise<void> {
  let cached: { body: string; etag: string } | undefined;
  app.get(
    '/v0/openapi.json',
    {
      config: { gitsheetsAction: 'read', gitsheetsTarget: NO_TARGET },
      schema: { summary: 'This OpenAPI document', response: { 200: { type: 'object', additionalProperties: true }, ...readResponses } },
    },
    async (request, reply) => {
      if (cached === undefined) {
        const body = JSON.stringify(withAttachmentPath(app.swagger() as unknown as Doc));
        cached = { body, etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 40)}"` };
      }
      void reply.header('Cache-Control', NO_CACHE).header('ETag', cached.etag);
      if (ifNoneMatch(request, cached.etag)) return reply.code(304).send();
      return reply.type('application/json; charset=utf-8').send(cached.body);
    },
  );
}
