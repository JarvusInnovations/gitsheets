// Re-encoding an accepted image: decoded and encoded again in its own type,
// orientation applied, every metadata block dropped. See specs/api/http.md
// § Attachments through the API, "Re-encoding".
//
// sharp (libvips) is loaded on first use, so the package's reads work where
// its prebuilt binary is missing; an attachment write there is a 500.

import { ValidationError } from 'gitsheets';

/** The largest image decoded, in pixels: 50 megapixels. */
export const MAX_PIXELS = 50_000_000;

/** The first bytes of each type (the library's type table). */
const SIGNATURES: Record<string, (b: Uint8Array) => boolean> = {
  'image/jpeg': (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) =>
    b.length >= 8 &&
    b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
    b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a,
  'image/webp': (b) =>
    b.length >= 12 &&
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
};

/** sharp's name for each type's format. */
const SHARP_FORMAT: Record<string, 'jpeg' | 'png' | 'webp'> = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
};

type Sharp = (typeof import('sharp'))['default'];
let sharpModule: Promise<Sharp> | undefined;

function loadSharp(): Promise<Sharp> {
  sharpModule ??= import('sharp').then((m) => m.default);
  sharpModule.catch(() => {
    sharpModule = undefined;
  });
  return sharpModule;
}

/** The library's refusal, so the code, status and issue shape are its own. */
export function typeRefused(record: string, name: string, message: string): ValidationError {
  return new ValidationError('attachment_type_refused', `${record}: ${message}`, {
    issues: [{ path: [name], message, source: 'attachment', code: 'types', record }],
  });
}

export function signatureMatches(type: string, bytes: Uint8Array): boolean {
  return SIGNATURES[type]?.(bytes) ?? false;
}

/**
 * Decode `bytes` as `type` and encode them again in the same type, with the
 * orientation applied and no metadata. The bytes must begin with the type's
 * signature first, so the decoder only ever sees the three types of the
 * table; an image over {@link MAX_PIXELS} is refused from its header, before
 * its pixels are decoded. Anything that does not decode is
 * `attachment_type_refused` (`record` and `name` name it in the issue).
 */
export async function reencode(bytes: Uint8Array, type: string, record: string, name: string): Promise<Uint8Array> {
  const format = SHARP_FORMAT[type];
  if (format === undefined) throw typeRefused(record, name, `${name}: type ${type} is not one the API accepts`);
  if (!signatureMatches(type, bytes)) throw typeRefused(record, name, `${name}: does not begin with the ${type} signature`);
  const sharp = await loadSharp();
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const options = { limitInputPixels: MAX_PIXELS, failOn: 'error' as const, animated: false };
  let meta: { format?: string; width?: number; height?: number };
  try {
    // The header alone, with no pixel limit, so an image over the bound is
    // named as such; nothing is decoded here.
    meta = await sharp(input, { ...options, limitInputPixels: false }).metadata();
  } catch {
    throw typeRefused(record, name, `${name}: does not decode as ${type}`);
  }
  if (meta.format !== format) throw typeRefused(record, name, `${name}: does not decode as ${type}`);
  if ((meta.width ?? 0) * (meta.height ?? 0) > MAX_PIXELS) {
    throw typeRefused(record, name, `${name}: the image is over ${MAX_PIXELS / 1_000_000} megapixels`);
  }
  try {
    // rotate() with no angle applies the EXIF orientation; sharp writes no
    // metadata (EXIF, XMP, IPTC, ICC, comments) unless asked to keep it.
    const pipeline = sharp(input, options).rotate();
    const out =
      format === 'jpeg'
        ? await pipeline.jpeg({ quality: 90, mozjpeg: false }).toBuffer()
        : format === 'png'
          ? await pipeline.png().toBuffer()
          : await pipeline.webp({ quality: 90 }).toBuffer();
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } catch {
    throw typeRefused(record, name, `${name}: does not decode as ${type}`);
  }
}
