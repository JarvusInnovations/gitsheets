// The read routes. See specs/api/http.md § Routes.

import { Readable } from 'node:stream';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ConfigError, noGeometryMessage, NotFoundError, RefError, Template, type GeometryDeclaration } from 'gitsheets';

import { NO_STORE, isImmutableRef, readEtag, readHeaders } from '../caching.js';
import { ApiError, toJson } from '../errors.js';
import { CONTENT_TYPES, csv, geojson, ndjson } from '../formats/index.js';
import { parseFilters, parseSort, sortEntries, type KnownFields } from '../query.js';
import { schemaFields } from '../schema.js';
import {
  DEFAULT_PER_PAGE,
  healthBody,
  readHeaders as readHeadersSchema,
  readResponses,
  recordBody,
  recordsBody,
  recordsQuery,
  refBody,
  refQuery,
  sheetParams,
  sheetsBody,
  sheetWildcardParams,
  wildcardParams,
} from '../schemas/index.js';
import type { AuthorizeTarget, Backend } from '../types.js';
import type { HealthBody, RecordsFormat, SheetListing } from '../wire.js';

export interface ReadDeps {
  backend: Backend;
  version: string;
}

/** The image types of the attachment type table: served `inline`, anything else as `attachment`. */
const INLINE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const IMAGE_CSP = "default-src 'none'; sandbox";

function sendJson(reply: FastifyReply, body: unknown): FastifyReply {
  return reply.type('application/json; charset=utf-8').send(toJson(body));
}

/** Resolve `ref` (absent: the target's tip) once for the request, and name the commit on the response. */
async function resolveRead(backend: Backend, reply: FastifyReply, ref: string | undefined): Promise<string> {
  const resolved = await backend.resolve(ref);
  if (resolved.commit === null) {
    throw refNotFound(
      ref === undefined
        ? `The target ${resolved.ref} has no commits yet.`
        : `The ref ${JSON.stringify(ref)} does not resolve to a commit.`,
    );
  }
  void reply.header('Gitsheets-Commit', resolved.commit);
  return resolved.commit;
}

/** The library's error, so the code and status are its own (specs/api/errors.md). */
function refNotFound(detail: string): Error {
  return new RefError('ref_not_found', detail);
}

async function findSheet(backend: Backend, commit: string, name: string): Promise<SheetListing> {
  const listing = (await backend.sheets(commit)).find((s) => s.name === name);
  if (listing === undefined) throw new ApiError('sheet_not_found', `No sheet named ${JSON.stringify(name)} at ${commit}.`);
  return listing;
}

/** The fields filters and sorts may name: the effective schema's top-level properties plus the path template's. */
function knownFields(listing: SheetListing): KnownFields {
  const schema = 'schema' in listing ? listing.schema : undefined;
  if (schema === undefined || schema === null) return { declared: null, template: [] };
  let template: readonly string[] = [];
  if (typeof listing.path === 'string') {
    try {
      template = Template.fromString(listing.path).getStaticFieldNames();
    } catch {
      template = [];
    }
  }
  return { declared: schemaFields(schema), template };
}

/**
 * Split the raw (still percent-encoded) tail of a wildcard route into
 * decoded segments. `/` separators are literal; a segment that decodes to
 * something holding `/`, or that is empty, `.` or `..`, names nothing.
 */
function segmentsOf(rawTail: string): string[] | null {
  if (rawTail === '') return null;
  const out: string[] = [];
  for (const raw of rawTail.split('/')) {
    let seg: string;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      throw new ApiError('request_invalid', 'The URL holds a malformed percent-encoding.');
    }
    if (seg === '' || seg === '.' || seg === '..' || seg.includes('/')) return null;
    out.push(seg);
  }
  return out;
}

/** The raw URL path after `marker` (which follows the route prefix), or `''`. */
function rawTail(request: FastifyRequest, prefix: string, marker: RegExp): string {
  const path = (request.url.split('?')[0] ?? '').slice(prefix.length);
  const m = marker.exec(path);
  return m === null ? '' : path.slice(m[0].length);
}

/** A read's `?ref=`, for `authorize`'s target: only when it is one string. */
export function refTarget(request: FastifyRequest): AuthorizeTarget {
  const ref = (request.query as { ref?: unknown } | undefined)?.ref;
  return typeof ref === 'string' ? { ref } : {};
}

/** Routes that name nothing. */
export const NO_TARGET = (): AuthorizeTarget => ({});

/**
 * What `/v0/sheets/:sheet/records/*` names: the sheet, then the record's
 * path, or the record's path and an attachment when the last two segments
 * are `attachments/<name>` after at least one record segment. The handler
 * and `authorize`'s target both read it here.
 */
function recordAddress(request: FastifyRequest, prefix: string): { sheet: string; path?: string; attachment?: string } {
  const { sheet } = request.params as { sheet: string };
  const segments = segmentsOf(rawTail(request, prefix, /^\/v0\/sheets\/[^/]+\/records\//));
  if (segments === null) return { sheet };
  if (segments.length >= 3 && segments[segments.length - 2] === 'attachments') {
    return { sheet, path: segments.slice(0, -2).join('/'), attachment: segments[segments.length - 1]! };
  }
  return { sheet, path: segments.join('/') };
}

function attachmentHeaders(reply: FastifyReply, mimeType: string): void {
  void reply.header('X-Content-Type-Options', 'nosniff');
  void reply.header('Content-Security-Policy', IMAGE_CSP);
  void reply.header('Content-Disposition', INLINE_TYPES.has(mimeType) ? 'inline' : 'attachment');
}

export async function readRoutes(app: FastifyInstance, deps: ReadDeps): Promise<void> {
  const { backend } = deps;
  const prefix = app.prefix;
  const config = { gitsheetsAction: 'read' as const, gitsheetsTarget: NO_TARGET };
  const withRef = { gitsheetsAction: 'read' as const, gitsheetsTarget: refTarget };

  app.get(
    '/v0/health',
    {
      config,
      schema: { summary: 'Health and binding', response: { 200: healthBody, ...readResponses } },
    },
    async (_request, reply) => {
      const binding = await backend.binding();
      const tip = await backend.resolve();
      const body: HealthBody = {
        status: 'ok',
        api: 'v0',
        version: deps.version,
        backend: binding.kind,
        branch: binding.branch,
        submodule: binding.submodule,
        commit: tip.commit,
      };
      if (tip.commit !== null) void reply.header('Gitsheets-Commit', tip.commit);
      void reply.header('Cache-Control', NO_STORE);
      return sendJson(reply, body);
    },
  );

  app.get<{ Params: { '*': string }; Headers: { 'if-none-match'?: string } }>(
    '/v0/refs/*',
    {
      config: {
        ...config,
        gitsheetsTarget: (request: FastifyRequest): AuthorizeTarget => {
          const segments = segmentsOf(rawTail(request, prefix, /^\/v0\/refs\//));
          return segments === null ? {} : { ref: segments.join('/') };
        },
        gitsheetsOpenapi: { url: '/v0/refs/{ref}', params: ['ref'] },
      },
      schema: {
        summary: 'Resolve a ref to a commit',
        params: wildcardParams,
        headers: readHeadersSchema,
        response: { 200: refBody, ...readResponses },
      },
    },
    async (request, reply) => {
      const segments = segmentsOf(rawTail(request, prefix, /^\/v0\/refs\//));
      if (segments === null) throw refNotFound('No ref given.');
      const ref = segments.join('/');
      const commit = await resolveRead(backend, reply, ref);
      const etag = readEtag(commit, { route: 'refs', ref });
      if (readHeaders(request, reply, { commit, immutable: isImmutableRef(ref, commit), etag })) return reply;
      return sendJson(reply, { ref, commit });
    },
  );

  app.get<{ Querystring: { ref?: string }; Headers: { 'if-none-match'?: string } }>(
    '/v0/sheets',
    {
      config: withRef,
      schema: {
        summary: 'List the sheets at a commit',
        querystring: refQuery,
        headers: readHeadersSchema,
        response: { 200: sheetsBody, ...readResponses },
      },
    },
    async (request, reply) => {
      const { ref } = request.query;
      const commit = await resolveRead(backend, reply, ref);
      const etag = readEtag(commit, { route: 'sheets' });
      if (readHeaders(request, reply, { commit, immutable: isImmutableRef(ref, commit), etag })) return reply;
      const sheets = await backend.sheets(commit);
      return sendJson(reply, { commit, sheets });
    },
  );

  app.get<{
    Params: { sheet: string };
    Querystring: { ref?: string; format?: RecordsFormat; filter?: string[]; sort?: string; page?: number; perPage?: number };
    Headers: { 'if-none-match'?: string };
  }>(
    '/v0/sheets/:sheet/records',
    {
      config: {
        ...withRef,
        gitsheetsTarget: (request: FastifyRequest): AuthorizeTarget => ({ sheet: (request.params as { sheet: string }).sheet, ...refTarget(request) }),
      },
      schema: {
        summary: 'Read the records of a sheet',
        params: sheetParams,
        querystring: recordsQuery,
        headers: readHeadersSchema,
        response: { 200: recordsBody, ...readResponses },
      },
    },
    async (request, reply) => {
      const { sheet } = request.params;
      const q = request.query;
      const format: RecordsFormat = q.format ?? 'json';
      const commit = await resolveRead(backend, reply, q.ref);
      const listing = await findSheet(backend, commit, sheet);

      // GeoJSON needs the sheet's effective geometry, known before any record
      // is read (specs/behaviors/geometry.md § GeoJSON). A malformed policy
      // table does not hide it; a config that did not open does.
      let geometry: GeometryDeclaration | null = null;
      if (format === 'geojson') {
        if (listing.geometry === undefined) {
          throw new ConfigError('config_invalid', listing.error?.message ?? `${sheet}: config is invalid`);
        }
        geometry = listing.geometry;
        if (geometry === null) throw new ConfigError('geometry_undeclared', noGeometryMessage(sheet));
      }

      const known = knownFields(listing);
      const clauses = q.filter ?? [];
      const filter = parseFilters(clauses, known);
      const sort = parseSort(q.sort, known);
      const paged = format === 'json' || q.page !== undefined || q.perPage !== undefined;
      const page = q.page ?? 1;
      const perPage = q.perPage ?? DEFAULT_PER_PAGE;

      const etag = readEtag(commit, {
        route: 'records',
        sheet,
        format,
        filter: [...clauses].sort(),
        sort: q.sort,
        page: paged ? page : undefined,
        perPage: paged ? perPage : undefined,
      });
      if (readHeaders(request, reply, { commit, immutable: isImmutableRef(q.ref, commit), etag })) return reply;

      const entries: Array<{ path: string; record: Record<string, unknown> }> = [];
      for await (const e of backend.records(commit, sheet, filter)) entries.push({ path: e.path, record: e.record });
      sortEntries(entries, sort);
      const total = entries.length;
      const slice = paged ? entries.slice((page - 1) * perPage, page * perPage) : entries;
      void reply.header('Gitsheets-Total-Count', String(total));
      void reply.type(CONTENT_TYPES[format]);

      switch (format) {
        case 'json':
          return reply.send(toJson({ commit, sheet, page, perPage, total, records: slice }));
        case 'ndjson':
          return reply.send(ndjson(slice));
        case 'csv':
          return reply.send(csv(slice));
        case 'geojson':
          return reply.send(geojson(slice, geometry!));
      }
    },
  );

  app.get<{ Params: { sheet: string; '*': string }; Querystring: { ref?: string }; Headers: { 'if-none-match'?: string } }>(
    '/v0/sheets/:sheet/records/*',
    {
      config: {
        ...config,
        gitsheetsTarget: (request: FastifyRequest): AuthorizeTarget => ({ ...recordAddress(request, prefix), ...refTarget(request) }),
        gitsheetsOpenapi: { url: '/v0/sheets/{sheet}/records/{path}', params: ['sheet', 'path'] },
      },
      schema: {
        summary: 'Read one record, or (…/{path}/attachments/{name}) one attachment',
        params: sheetWildcardParams,
        querystring: refQuery,
        headers: readHeadersSchema,
        response: { 200: recordBody, ...readResponses },
      },
    },
    async (request, reply) => {
      const { sheet, path, attachment: name } = recordAddress(request, prefix);
      const { ref } = request.query;
      const commit = await resolveRead(backend, reply, ref);
      await findSheet(backend, commit, sheet);
      const immutable = isImmutableRef(ref, commit);

      // `{path}/attachments/{name}`: the last two segments are always read as
      // the attachment form when a record path precedes them.
      if (path !== undefined && name !== undefined) {
        const attachment = await backend.attachment(commit, sheet, path, name);
        if (attachment === null) {
          throw notFound(`No attachment ${JSON.stringify(name)} on ${sheet}/${path} at ${commit}.`);
        }
        // Each file is cacheable by its content: its ETag is its blob hash, whatever the ref.
        if (readHeaders(request, reply, { commit, immutable, etag: `"${attachment.hash}"` })) return reply;
        attachmentHeaders(reply, attachment.mimeType);
        void reply.type(attachment.mimeType);
        void reply.header('Content-Length', String(attachment.size));
        return reply.send(Readable.fromWeb(attachment.stream() as import('node:stream/web').ReadableStream<Uint8Array>));
      }

      if (path === undefined) throw notFound(`No record at that path in ${sheet}.`);
      const etag = readEtag(commit, { route: 'record', sheet, path });
      // A record read costs as much as its revalidation would; check it exists first,
      // so a 304 is never given for a path with no record.
      const entry = await backend.record(commit, sheet, path);
      if (entry === null) throw notFound(`No record at ${sheet}/${path} at ${commit}.`);
      if (readHeaders(request, reply, { commit, immutable, etag })) return reply;
      return sendJson(reply, { commit, sheet, path, record: entry.record, attachments: entry.attachments ?? [] });
    },
  );
}

/** The library's code for a missing record or attachment (specs/api/errors.md: NotFoundError, 404). */
function notFound(detail: string): Error {
  return new NotFoundError('record_not_found', detail);
}
