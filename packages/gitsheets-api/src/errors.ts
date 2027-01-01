// Problem documents (RFC 9457). See specs/api/http.md § Errors.

import { GitsheetsError } from 'gitsheets';

import type { Problem, ValidationIssue } from './wire.js';
import { wireIssue } from './write/issues.js';

export type { Problem };

/**
 * The API's own codes (specs/api/http.md § Errors, "The API's own codes").
 * The attachment codes are the library's (`ValidationError`), raised as such.
 */
export type ApiErrorCode =
  | 'request_invalid'
  | 'filter_unknown'
  | 'not_authorized'
  | 'sheet_not_writable'
  | 'sheet_not_found'
  | 'submission_not_found'
  | 'route_not_found'
  | 'method_not_allowed'
  | 'merge_conflict'
  | 'submission_not_open'
  | 'submission_outside_sheets'
  | 'mirror_pending'
  | 'mirror_failed'
  | 'request_too_large'
  | 'media_type_unsupported'
  | 'internal_error';

const API_STATUS: Record<ApiErrorCode, number> = {
  request_invalid: 400,
  filter_unknown: 400,
  not_authorized: 403,
  sheet_not_writable: 403,
  sheet_not_found: 404,
  submission_not_found: 404,
  route_not_found: 404,
  method_not_allowed: 405,
  merge_conflict: 409,
  submission_not_open: 409,
  submission_outside_sheets: 409,
  mirror_pending: 409,
  mirror_failed: 502,
  request_too_large: 413,
  media_type_unsupported: 415,
  internal_error: 500,
};

const TITLES: Record<string, string> = {
  request_invalid: 'Request invalid',
  filter_unknown: 'Unknown filter or sort field',
  not_authorized: 'Not authorized',
  sheet_not_writable: 'Sheet not writable',
  sheet_not_found: 'Sheet not found',
  submission_not_found: 'Submission not found',
  route_not_found: 'Route not found',
  method_not_allowed: 'Method not allowed',
  merge_conflict: 'Merge conflict',
  submission_not_open: 'Submission not open',
  submission_outside_sheets: 'Submission changes more than records',
  mirror_pending: 'Not in step with GitHub',
  mirror_failed: 'GitHub did not complete it',
  attachment_too_large: 'Attachment too large',
  request_too_large: 'Request too large',
  attachment_type_refused: 'Attachment type refused',
  media_type_unsupported: 'Media type unsupported',
  attachment_count_exceeded: 'Too many attachments',
  attachment_malformed: 'Attachment malformed',
  internal_error: 'Internal error',
  validation_failed: 'Record failed validation',
  reference_unresolved: 'Reference unresolved',
  record_not_found: 'Record not found',
  ref_not_found: 'Ref not found',
  parent_moved: 'Target moved',
  index_unique_conflict: 'Unique index conflict',
  id_generation_failed: 'No free generated id',
  path_render_failed: 'Path render failed',
  path_invalid_chars: 'Path has invalid characters',
  config_invalid: 'Sheet config invalid',
};

/** A refusal the plugin raises itself, with one of the API's own codes. */
export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly extra: Record<string, unknown>;
  readonly headers: Record<string, string>;

  constructor(
    code: ApiErrorCode,
    detail: string,
    opts: { status?: number; extra?: Record<string, unknown>; headers?: Record<string, string> } = {},
  ) {
    super(detail);
    this.name = 'ApiError';
    this.code = code;
    this.status = opts.status ?? API_STATUS[code];
    this.extra = opts.extra ?? {};
    this.headers = opts.headers ?? {};
  }
}

export function problem(code: string, status: number, detail: string, extra: Record<string, unknown> = {}): Problem {
  return {
    type: `urn:gitsheets:problem:${code}`,
    title: TITLES[code] ?? code.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()),
    status,
    code,
    detail,
    ...extra,
  };
}

interface FastifyLikeError {
  code?: unknown;
  statusCode?: unknown;
  validation?: unknown;
  validationContext?: unknown;
  message?: unknown;
}

/** Fastify's own error codes the plugin maps (specs/api/http.md § Errors). */
const FASTIFY_CODES: Record<string, ApiErrorCode> = {
  FST_ERR_CTP_BODY_TOO_LARGE: 'request_too_large',
  FST_ERR_CTP_INVALID_MEDIA_TYPE: 'media_type_unsupported',
  FST_ERR_CTP_INVALID_CONTENT_LENGTH: 'request_invalid',
  FST_ERR_CTP_EMPTY_JSON_BODY: 'request_invalid',
  FST_ERR_CTP_INVALID_JSON_BODY: 'request_invalid',
  FST_ERR_BAD_URL: 'request_invalid',
  FST_ERR_ASYNC_CONSTRAINT: 'request_invalid',
  // @fastify/multipart's limits: a second non-file part, too many files or
  // parts, a part named like an Object.prototype member, a malformed body.
  FST_FIELDS_LIMIT: 'request_invalid',
  FST_FILES_LIMIT: 'request_invalid',
  FST_PARTS_LIMIT: 'request_invalid',
  FST_PROTO_VIOLATION: 'request_invalid',
  FST_INVALID_JSON_FIELD_ERROR: 'request_invalid',
  FST_MP_PREMATURE_CLOSE: 'request_invalid',
  FST_INVALID_MULTIPART_CONTENT_TYPE: 'media_type_unsupported',
};

/**
 * Map any thrown value to `{ status, problem, headers }`. Library errors keep
 * their code and status; Fastify's schema and body errors become the API's
 * codes; anything else is a generic `internal_error`.
 */
export function toProblem(err: unknown): { status: number; body: Problem; headers: Record<string, string>; unexpected: boolean } {
  if (err instanceof ApiError) {
    return { status: err.status, body: problem(err.code, err.status, err.message, err.extra), headers: err.headers, unexpected: false };
  }
  if (err instanceof GitsheetsError) {
    const extra: Record<string, unknown> = {};
    const { issues, conflicts } = err as { issues?: unknown; conflicts?: unknown };
    if (Array.isArray(issues)) extra['issues'] = (issues as ValidationIssue[]).map(wireIssue);
    if (Array.isArray(conflicts)) extra['conflicts'] = conflicts;
    return { status: err.status, body: problem(err.code, err.status, err.message, extra), headers: {}, unexpected: false };
  }
  const e = (err ?? {}) as FastifyLikeError;
  if (e.validation !== undefined) {
    const where = typeof e.validationContext === 'string' ? e.validationContext : 'request';
    return {
      status: 400,
      body: problem('request_invalid', 400, `${where}: ${String(e.message ?? 'invalid')}`),
      headers: {},
      unexpected: false,
    };
  }
  if (typeof e.code === 'string' && e.code in FASTIFY_CODES) {
    const code = FASTIFY_CODES[e.code]!;
    const status = API_STATUS[code];
    return { status, body: problem(code, status, String(e.message ?? code)), headers: {}, unexpected: false };
  }
  if (typeof e.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 500) {
    // Any other client error Fastify raises (a malformed body, a bad header).
    return {
      status: 400,
      body: problem('request_invalid', 400, String(e.message ?? 'malformed request')),
      headers: {},
      unexpected: false,
    };
  }
  return {
    status: 500,
    body: problem('internal_error', 500, 'An unexpected error occurred.'),
    headers: {},
    unexpected: true,
  };
}

/** The `detail` of a 5xx problem when the plugin's `exposeErrors` is off. */
export const GENERIC_DETAIL = 'The server could not complete the request. Its log has the details.';

/**
 * The problem document a route would answer `err` with, for a body member
 * (`changesError`): a 5xx is logged with the full error, and its `detail` is
 * generic unless `expose`, as sendProblem does for a response.
 */
export function problemFor(err: unknown, expose: boolean, log?: (err: unknown, message: string) => void): Problem {
  const { status, body, unexpected } = toProblem(err);
  if (status >= 500) {
    log?.(err, unexpected ? 'gitsheets-api: unexpected error' : `gitsheets-api: ${body.code}`);
    if (!expose) body.detail = GENERIC_DETAIL;
  }
  return body;
}

/**
 * JSON with BigInt integers written as JSON numbers, exactly, on every
 * supported runtime. `JSON.rawJSON` would do it where the runtime has it;
 * one path that needs no newer built-in serves everywhere: each BigInt becomes a placeholder string
 * holding a random marker and its digits, and each quoted placeholder in the
 * output is swapped for the bare digits. A placeholder is replaced only when
 * the output holds exactly as many markers as BigInts were written; a
 * record string or key that happens to contain the marker makes the counts
 * differ, and the call retries with a fresh marker.
 */
export function toJson(value: unknown): string {
  for (;;) {
    const marker = `\u0000gitsheets-bigint-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}:`;
    let written = 0;
    const text = JSON.stringify(value, (_key, v: unknown) => {
      if (typeof v !== 'bigint') return v;
      written++;
      return `${marker}${v.toString()}`;
    });
    if (written === 0) return text;
    // The marker as JSON writes it inside a string ("\u0000…").
    const quoted = JSON.stringify(marker).slice(1, -1);
    if (text.split(quoted).length - 1 !== written) continue;
    const pattern = new RegExp(`"${quoted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(-?\\d+)"`, 'g');
    let replaced = 0;
    const out = text.replace(pattern, (_m, digits: string) => {
      replaced++;
      return digits;
    });
    if (replaced === written) return out;
  }
}
