// Reading a write's body within its limits. JSON goes through Fastify's
// parser (the route's bodyLimit); multipart is streamed here with `changes`
// first, every byte counted toward maxBodyBytes, and each file kept only up
// to its cap. See specs/api/http.md § The request, "Reading a multipart body".

import type { Readable } from 'node:stream';

import type { FastifyReply, FastifyRequest } from 'fastify';

import { ApiError } from '../errors.js';
import type { WriteBody } from '../wire.js';
import { assertNoPoison, checkWriteBody } from './envelope.js';

/** At most this many file parts in one write. */
export const MAX_FILE_PARTS = 100;

/** One file part as read. */
export interface FilePart {
  /** The part's media type, lowercased, without parameters. */
  contentType: string;
  /** The bytes kept: the whole file, or `null` when the file was over its cap (or had none) and was discarded. */
  bytes: Uint8Array | null;
  /** How many bytes the part held. */
  size: number;
}

export interface ReadWrite {
  body: WriteBody;
  files: Map<string, FilePart>;
}

/** Per file part, how many bytes to keep (0 keeps none). Decided once `changes` is read. */
export type Caps = (body: WriteBody) => Promise<(part: string) => number>;

/** The busboy limits for a write, enforced by @fastify/multipart. */
export function multipartLimits(maxBodyBytes: number): Record<string, number> {
  return {
    fields: 1,
    files: MAX_FILE_PARTS,
    parts: MAX_FILE_PARTS + 1,
    fieldSize: maxBodyBytes,
    fileSize: maxBodyBytes,
    headerPairs: 200,
  };
}

function mediaType(header: string | undefined): string {
  return (header ?? '').split(';')[0]!.trim().toLowerCase();
}

function tooLarge(max: number): ApiError {
  return new ApiError('request_too_large', `The request body is over ${max} bytes.`, { headers: { Connection: 'close' } });
}

function invalid(detail: string): ApiError {
  return new ApiError('request_invalid', detail);
}

/** What a write request's content type is: JSON, multipart, or neither (`media_type_unsupported`). */
export function writeKind(request: FastifyRequest): 'json' | 'multipart' {
  if (request.isMultipart()) return 'multipart';
  if (mediaType(request.headers['content-type']) === 'application/json') return 'json';
  throw new ApiError(
    'media_type_unsupported',
    'A write is multipart/form-data (a "changes" part, then the files) or application/json.',
  );
}

/**
 * Read a write's body. For JSON, the parsed body is checked. For multipart,
 * the parts are streamed: `changes` must come first; every byte counts
 * toward `maxBodyBytes` (past it, `413 request_too_large` at once, and the
 * connection is closed); each file is kept up to `caps(body)(part)` bytes and
 * the rest read and discarded.
 */
export async function readWriteBody(
  request: FastifyRequest,
  reply: FastifyReply,
  opts: { maxBodyBytes: number; caps: Caps },
): Promise<ReadWrite> {
  const kind = writeKind(request);
  if (kind === 'json') {
    return { body: checkWriteBody(request.body), files: new Map() };
  }

  const max = opts.maxBodyBytes;
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) {
    void reply.header('Connection', 'close');
    throw tooLarge(max);
  }

  const raw = request.raw;
  const iterator = request.parts({ limits: multipartLimits(max) })[Symbol.asyncIterator]();
  // The iterator's first step pipes the request into the parser synchronously,
  // so a byte counter attached right after it sees every chunk.
  const firstStep = iterator.next();
  let total = 0;
  let overflowed = false;
  let rejectOverflow: (err: Error) => void = () => {};
  const overflow = new Promise<never>((_resolve, reject) => {
    rejectOverflow = reject;
  });
  overflow.catch(() => {});
  const onData = (chunk: Buffer): void => {
    total += chunk.length;
    if (total > max && !overflowed) {
      overflowed = true;
      raw.off('data', onData);
      raw.unpipe();
      raw.pause();
      void reply.header('Connection', 'close');
      rejectOverflow(tooLarge(max));
    }
  };
  raw.on('data', onData);

  const next = (step: Promise<IteratorResult<unknown>>): Promise<IteratorResult<unknown>> => Promise.race([step, overflow]);

  let body: WriteBody | undefined;
  let capOf: ((part: string) => number) | undefined;
  const files = new Map<string, FilePart>();
  try {
    let step = await next(firstStep);
    while (step.done !== true) {
      const part = step.value as {
        type: 'field' | 'file';
        fieldname: string;
        mimetype: string;
        value?: unknown;
        valueTruncated?: boolean;
        file?: Readable;
      };
      if (part.type === 'field') {
        if (body !== undefined || part.fieldname !== 'changes') {
          throw invalid('A multipart write has one non-file part, named "changes", and it comes first.');
        }
        if (part.valueTruncated === true) throw tooLarge(max);
        let parsed: unknown = part.value;
        if (typeof parsed === 'string') {
          try {
            parsed = JSON.parse(parsed);
          } catch {
            throw invalid('The "changes" part is not JSON.');
          }
        }
        assertNoPoison(parsed, 'changes');
        body = checkWriteBody(parsed);
        capOf = await opts.caps(body);
      } else {
        if (body === undefined || capOf === undefined) {
          part.file?.resume();
          throw invalid('The "changes" part must come before every file part.');
        }
        if (files.has(part.fieldname)) {
          part.file?.resume();
          throw invalid(`The file part ${JSON.stringify(part.fieldname)} is sent twice.`);
        }
        const cap = capOf(part.fieldname);
        files.set(part.fieldname, await readPart(part.file!, mediaType(part.mimetype), cap, overflow));
      }
      step = await next(iterator.next());
    }
  } finally {
    raw.off('data', onData);
  }
  if (body === undefined) throw invalid('The multipart write has no "changes" part.');
  return { body, files };
}

/** Read one file part, keeping at most `cap` bytes; the rest is read and discarded. */
function readPart(stream: Readable, contentType: string, cap: number, overflow: Promise<never>): Promise<FilePart> {
  const reading = new Promise<FilePart>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let kept = true;
    stream.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (!kept) return;
      if (size > cap) {
        kept = false;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    stream.once('end', () => resolve({ contentType, bytes: kept ? new Uint8Array(Buffer.concat(chunks)) : null, size }));
    stream.once('error', reject);
  });
  return Promise.race([reading, overflow]);
}
