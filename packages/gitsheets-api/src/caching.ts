// Refs and caching. See specs/api/http.md § Refs and caching.

import { createHash } from 'node:crypto';

import type { FastifyReply, FastifyRequest } from 'fastify';

export const IMMUTABLE = 'public, max-age=31536000, immutable';
export const NO_CACHE = 'no-cache';
export const NO_STORE = 'no-store';

const FULL_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A full commit id that names the commit it resolved to: the content cannot change. */
export function isImmutableRef(ref: string | undefined, commit: string): boolean {
  return ref !== undefined && FULL_ID.test(ref) && ref === commit;
}

/**
 * A strong validator from the resolved commit and the request's normalized
 * inputs (the route, its parameters, and its query, with filters sorted):
 * equal for equal inputs.
 */
export function readEtag(commit: string, parts: Record<string, unknown>): string {
  const normalized = Object.keys(parts)
    .sort()
    .filter((k) => parts[k] !== undefined)
    .map((k) => [k, parts[k]]);
  const digest = createHash('sha256').update(`v0\0${commit}\0${JSON.stringify(normalized)}`).digest('hex');
  return `"${digest.slice(0, 40)}"`;
}

/** `If-None-Match` matches `etag` (weak comparison, as GET revalidation uses). */
export function ifNoneMatch(request: FastifyRequest, etag: string): boolean {
  const header = request.headers['if-none-match'];
  if (typeof header !== 'string' || header === '') return false;
  if (header.trim() === '*') return true;
  const bare = (t: string): string => t.trim().replace(/^W\//, '');
  const want = bare(etag);
  return header.split(',').some((t) => bare(t) === want);
}

/**
 * Set the read headers and answer `304` when the client already has it.
 * Returns true when the reply was sent.
 */
export function readHeaders(
  request: FastifyRequest,
  reply: FastifyReply,
  opts: { commit: string; immutable: boolean; etag: string },
): boolean {
  void reply.header('Gitsheets-Commit', opts.commit);
  void reply.header('Cache-Control', opts.immutable ? IMMUTABLE : NO_CACHE);
  void reply.header('ETag', opts.etag);
  if (ifNoneMatch(request, opts.etag)) {
    void reply.code(304).send();
    return true;
  }
  return false;
}
