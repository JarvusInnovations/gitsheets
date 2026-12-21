// The write envelope, checked by the plugin itself for a JSON body and a
// multipart `changes` part alike. Fastify's default validator would coerce
// types and drop unknown properties, accepting, changed, a body the spec
// refuses. See specs/api/http.md § The request.

import { ApiError } from '../errors.js';
import type { Change, WriteBody } from '../wire.js';

export const MAX_CHANGES = 100;
export const MAX_MESSAGE_BYTES = 4096;
export const MAX_ATTACHMENT_NAME_BYTES = 255;

/** The envelope as JSON Schema, for the OpenAPI document only (the checker below is the gate). */
export const writeBodySchema = {
  type: 'object',
  required: ['changes'],
  additionalProperties: false,
  properties: {
    message: { type: 'string', description: 'At most 4096 bytes; the first line is the commit subject.' },
    changes: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_CHANGES,
      items: {
        oneOf: [
          {
            type: 'object',
            required: ['op', 'sheet', 'record'],
            additionalProperties: false,
            properties: {
              op: { type: 'string', enum: ['upsert'] },
              sheet: { type: 'string', minLength: 1 },
              record: { type: 'object', additionalProperties: true },
              attachments: { type: 'object', additionalProperties: { type: 'string' } },
            },
          },
          {
            type: 'object',
            required: ['op', 'sheet', 'path', 'patch'],
            additionalProperties: false,
            properties: {
              op: { type: 'string', enum: ['patch'] },
              sheet: { type: 'string', minLength: 1 },
              path: { type: 'string', minLength: 1 },
              patch: { type: 'object', additionalProperties: true },
              attachments: { type: 'object', additionalProperties: { type: 'string' } },
            },
          },
          {
            type: 'object',
            required: ['op', 'sheet', 'path'],
            additionalProperties: false,
            properties: {
              op: { type: 'string', enum: ['delete'] },
              sheet: { type: 'string', minLength: 1 },
              path: { type: 'string', minLength: 1 },
            },
          },
        ],
      },
    },
  },
} as const;

const FIELDS: Record<Change['op'], { required: readonly string[]; optional: readonly string[] }> = {
  upsert: { required: ['op', 'sheet', 'record'], optional: ['attachments'] },
  patch: { required: ['op', 'sheet', 'path', 'patch'], optional: ['attachments'] },
  delete: { required: ['op', 'sheet', 'path'], optional: [] },
};

function invalid(detail: string): ApiError {
  return new ApiError('request_invalid', detail);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Refuse prototype-poisoning keys anywhere in a parsed body, as Fastify's
 * JSON parser does by default (`onProtoPoisoning` and
 * `onConstructorPoisoning` set to `error`): `__proto__`, and `constructor`
 * holding `prototype`. A multipart `changes` part does not go through that
 * parser, so the same rule is applied here to both.
 */
export function assertNoPoison(value: unknown, where = 'body'): void {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    if (v === null || typeof v !== 'object') continue;
    if (Array.isArray(v)) {
      for (const item of v) stack.push(item);
      continue;
    }
    for (const key of Object.keys(v)) {
      const child = (v as Record<string, unknown>)[key];
      if (key === '__proto__') throw invalid(`${where}: the key "__proto__" is not allowed.`);
      if (key === 'constructor' && child !== null && typeof child === 'object' && Object.prototype.hasOwnProperty.call(child, 'prototype')) {
        throw invalid(`${where}: a "constructor" key holding "prototype" is not allowed.`);
      }
      stack.push(child);
    }
  }
}

function utf8Length(s: string): number {
  return new TextEncoder().encode(s).length;
}

/**
 * A simple filename: at most 255 bytes, no `/` or `\`, no control
 * character, no leading `.` (specs/api/http.md § Attachments through the API).
 */
export function isAttachmentName(name: string): boolean {
  if (name === '' || utf8Length(name) > MAX_ATTACHMENT_NAME_BYTES) return false;
  if (name.startsWith('.')) return false;
  // eslint-disable-next-line no-control-regex
  return !/[/\\\x00-\x1f\x7f]/.test(name);
}

/**
 * A record path as a change gives it: `/`-separated segments, none empty,
 * `.` or `..`, and no control character. Anything else names no record.
 */
export function isRecordPath(path: string): boolean {
  if (path === '' || path.length > 4096) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\\\x00-\x1f\x7f]/.test(path)) return false;
  return path.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/** Check a write body (already parsed JSON) and return it typed, or throw `request_invalid`. */
export function checkWriteBody(raw: unknown): WriteBody {
  if (!isPlainObject(raw)) throw invalid('The body must be a JSON object with "changes".');
  assertNoPoison(raw);
  for (const key of Object.keys(raw)) {
    if (key !== 'message' && key !== 'changes') throw invalid(`body: unknown property ${JSON.stringify(key)}.`);
  }
  let message: string | undefined;
  if (raw['message'] !== undefined) {
    if (typeof raw['message'] !== 'string') throw invalid('body.message must be a string.');
    if (utf8Length(raw['message']) > MAX_MESSAGE_BYTES) throw invalid(`body.message is over ${MAX_MESSAGE_BYTES} bytes.`);
    if (raw['message'].trim() !== '') message = raw['message'];
  }
  const changes = raw['changes'];
  if (changes === undefined) throw invalid('body.changes is missing.');
  if (!Array.isArray(changes)) throw invalid('body.changes must be an array.');
  if (changes.length === 0) throw invalid('body.changes is empty.');
  if (changes.length > MAX_CHANGES) throw invalid(`body.changes holds more than ${MAX_CHANGES} changes.`);

  const out: Change[] = changes.map((c: unknown, i) => {
    const where = `changes[${i}]`;
    if (!isPlainObject(c)) throw invalid(`${where} must be an object.`);
    const op = c['op'];
    if (op !== 'upsert' && op !== 'patch' && op !== 'delete') {
      throw invalid(`${where}.op must be "upsert", "patch" or "delete".`);
    }
    const spec = FIELDS[op];
    for (const key of Object.keys(c)) {
      if (!spec.required.includes(key) && !spec.optional.includes(key)) {
        throw invalid(`${where}: unknown property ${JSON.stringify(key)} for op "${op}".`);
      }
    }
    for (const key of spec.required) {
      if (c[key] === undefined) throw invalid(`${where}.${key} is missing.`);
    }
    if (typeof c['sheet'] !== 'string' || c['sheet'] === '') throw invalid(`${where}.sheet must be a non-empty string.`);
    if (op !== 'upsert' && (typeof c['path'] !== 'string' || c['path'] === '')) {
      throw invalid(`${where}.path must be a non-empty string.`);
    }
    if (op === 'upsert' && !isPlainObject(c['record'])) throw invalid(`${where}.record must be an object.`);
    if (op === 'patch' && !isPlainObject(c['patch'])) throw invalid(`${where}.patch must be an object.`);
    let attachments: Record<string, string> | undefined;
    if (c['attachments'] !== undefined) {
      const a = c['attachments'];
      if (!isPlainObject(a)) throw invalid(`${where}.attachments must be an object of attachment name to part name.`);
      attachments = {};
      for (const [name, part] of Object.entries(a)) {
        if (typeof part !== 'string' || part === '') throw invalid(`${where}.attachments[${JSON.stringify(name)}] must name a file part.`);
        if (!isAttachmentName(name)) {
          throw invalid(
            `${where}.attachments: ${JSON.stringify(name)} is not a simple filename (at most 255 bytes, no "/" or "\\", no control character, no leading ".").`,
          );
        }
        attachments[name] = part;
      }
    }
    switch (op) {
      case 'upsert':
        return attachments === undefined
          ? { op, sheet: c['sheet'], record: c['record'] as Record<string, unknown> }
          : { op, sheet: c['sheet'], record: c['record'] as Record<string, unknown>, attachments };
      case 'patch':
        return attachments === undefined
          ? { op, sheet: c['sheet'], path: c['path'] as string, patch: c['patch'] as Record<string, unknown> }
          : { op, sheet: c['sheet'], path: c['path'] as string, patch: c['patch'] as Record<string, unknown>, attachments };
      case 'delete':
        return { op, sheet: c['sheet'], path: c['path'] as string };
    }
  });
  return message === undefined ? { changes: out } : { message, changes: out };
}

/**
 * The file parts a write references, part name → where. A part referenced
 * twice is `request_invalid`.
 */
export function referencedParts(body: WriteBody): Map<string, { change: number; sheet: string; name: string }> {
  const refs = new Map<string, { change: number; sheet: string; name: string }>();
  body.changes.forEach((c, i) => {
    if (c.op === 'delete' || c.attachments === undefined) return;
    for (const [name, part] of Object.entries(c.attachments)) {
      if (refs.has(part)) throw invalid(`The file part ${JSON.stringify(part)} is referenced twice.`);
      refs.set(part, { change: i, sheet: c.sheet, name });
    }
  });
  return refs;
}

/** The optional body of accept (`message`) or reject (`reason`): `{}` when absent. */
export function checkReviewBody(raw: unknown, key: 'message' | 'reason'): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) throw invalid(`The body must be a JSON object with an optional "${key}".`);
  for (const k of Object.keys(raw)) {
    if (k !== key) throw invalid(`body: unknown property ${JSON.stringify(k)}.`);
  }
  const v = raw[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw invalid(`body.${key} must be a string.`);
  if (utf8Length(v) > MAX_MESSAGE_BYTES) throw invalid(`body.${key} is over ${MAX_MESSAGE_BYTES} bytes.`);
  return v.trim() === '' ? undefined : v;
}
