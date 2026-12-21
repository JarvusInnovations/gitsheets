// A synthetic repository for the write tests, with one sheet per policy the
// write routes distinguish, and small synthetic images: plain ones made once
// with an image tool and kept here as hex, and a JPEG with fake EXIF built
// from one of them byte by byte.

import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';

import { openRepo, type Repository } from 'gitsheets';

const exec = promisify(execFile);

/** Submissions: create and update, images up to 200 kB, two per record; `area` references `areas`. */
export const PLACES = `[gitsheet]
root = 'places'
path = '\${{ kind }}/\${{ slug }}'

[gitsheet.fields.area]
reference = { sheet = 'areas' }

[gitsheet.schema]
type = 'object'
required = ['slug', 'kind', 'name']
maxProperties = 6

[gitsheet.schema.properties.slug]
type = 'string'

[gitsheet.schema.properties.kind]
type = 'string'

[gitsheet.schema.properties.name]
type = 'string'

[gitsheet.schema.properties.hours]
type = 'string'

[gitsheet.schema.properties.phone]
type = 'string'

[gitsheet.schema.properties.area]
type = 'string'

[gitsheet.submissions]
mode = 'submission'
allow = ['create', 'update']

[gitsheet.attachments]
maxSize = 200_000
types = ['image/jpeg', 'image/png', 'image/webp']
maxCount = 2
`;

/** Direct writes of every action. */
export const AREAS = `[gitsheet]
root = 'areas'
path = '\${{ id }}'

[gitsheet.schema]
type = 'object'
required = ['id']

[gitsheet.schema.properties.id]
type = 'string'

[gitsheet.schema.properties.label]
type = 'string'

[gitsheet.submissions]
mode = 'direct'
allow = ['create', 'update', 'delete']
`;

/** Direct writes, create and update only, with a small image policy. */
export const NOTES = `[gitsheet]
root = 'notes'
path = '\${{ id }}'

[gitsheet.submissions]
mode = 'direct'

[gitsheet.attachments]
maxSize = 2_000
types = ['image/png']
maxCount = 1
`;

/** Submissions, but no attachment policy: the API takes no files here. */
export const TIPS = `[gitsheet]
root = 'tips'
path = '\${{ id }}'

[gitsheet.submissions]
mode = 'submission'
allow = ['create']
`;

/** No [gitsheet.submissions]: the API cannot write it. */
export const LOCKED = `[gitsheet]
root = 'locked'
path = '\${{ id }}'
`;

/** A rollup over areas, with a policy table it must not be able to use. */
export const AREA_COUNT = `[gitsheet]
root = 'area-count'
path = 'all'

[gitsheet.rollup]
from = 'areas'

[gitsheet.rollup.aggregates]
count = { count = true }

[gitsheet.submissions]
mode = 'direct'
allow = ['create', 'update', 'delete']
`;

export interface WriteFixture {
  dir: string;
  gitDir: string;
  repo: Repository;
  /** The tip after the seed commit. */
  seed: string;
  git(...args: string[]): Promise<string>;
  /** The target's tip now. */
  tip(): Promise<string>;
  /** Every ref name, sorted. */
  refs(): Promise<string[]>;
  cleanup(): Promise<void>;
}

export async function makeWriteFixture(): Promise<WriteFixture> {
  const dir = await mkdtemp(join(tmpdir(), 'gitsheets-api-write-'));
  const git = async (...args: string[]): Promise<string> => (await exec('git', args, { cwd: dir })).stdout.trim();
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.email', 'test@gitsheets.local');
  await git('config', 'user.name', 'gitsheets test');
  await git('config', 'commit.gpgsign', 'false');
  await git('config', 'core.hooksPath', '/dev/null');
  const repo = await openRepo({ gitDir: join(dir, '.git') });
  const seeded = await repo.transact({ message: 'fixture: seed' }, async (tx) => {
    tx.writeFile('.gitsheets/places.toml', PLACES);
    tx.writeFile('.gitsheets/areas.toml', AREAS);
    tx.writeFile('.gitsheets/notes.toml', NOTES);
    tx.writeFile('.gitsheets/tips.toml', TIPS);
    tx.writeFile('.gitsheets/locked.toml', LOCKED);
    tx.writeFile('.gitsheets/area-count.toml', AREA_COUNT);
    const areas = await tx.sheet('areas');
    await areas.upsert({ id: 'center', label: 'Center City' });
    await areas.upsert({ id: 'north', label: 'North' });
    const places = await tx.sheet('places');
    await places.upsert({ slug: 'w1', kind: 'water', name: 'Fountain', area: 'center' });
    await places.upsert({ slug: 'f1', kind: 'food', name: 'Pantry' });
    const notes = await tx.sheet('notes');
    await notes.upsert({ id: 'n1', text: 'hello' });
    const locked = await tx.sheet('locked');
    await locked.upsert({ id: 'l1' });
  });
  return {
    dir,
    gitDir: join(dir, '.git'),
    repo,
    seed: seeded.commitHash!,
    git,
    tip: () => git('rev-parse', 'refs/heads/main'),
    refs: async () => (await git('for-each-ref', '--format=%(refname)')).split('\n').filter(Boolean).sort(),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

/** A plain baseline JPEG, 8 wide and 4 high, with a JFIF APP0 and no metadata. */
const PLAIN_JPEG = Buffer.from(
  'ffd8ffe000104a46494600010100000100010000ffdb004300100b0c0e0c0a100e0d0e1211101318281a181616183123251d283a333d3c3933383740485c4e404457453738506d51575f626768673e4d71797064785c656763ffdb0043011112121815182f1a1a2f634238426363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363ffc00011080004000803012200021101031101ffc4001f0000010501010101010100000000000000000102030405060708090a0bffc400b5100002010303020403050504040000017d01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9faffc4001f0100030101010101010101010000000000000102030405060708090a0bffc400b51100020102040403040705040400010277000102031104052131061241510761711322328108144291a1b1c109233352f0156272d10a162434e125f11718191a262728292a35363738393a434445464748494a535455565758595a636465666768696a737475767778797a82838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8f9faffda000c03010002110311003f00c7a28a2b84fa83ffd9',
  'hex',
);
/** Where the plain JPEG's SOI and JFIF APP0 end. */
const AFTER_APP0 = 20;

/** The fake location the EXIF JPEG carries, in its GPS IFD and after its EOI. */
export const FAKE_GPS = 'FAKE-GPS 39.9526N 75.1652W';
/** Its Exif ImageDescription and its COM segment. */
export const SECRET = 'secret place';

/** A little-endian TIFF entry: tag, type, count, and a value or an offset. */
function entry(tag: number, type: number, count: number, value: number, short = false): Buffer {
  const b = Buffer.alloc(12);
  b.writeUInt16LE(tag, 0);
  b.writeUInt16LE(type, 2);
  b.writeUInt32LE(count, 4);
  if (short) b.writeUInt16LE(value, 8);
  else b.writeUInt32LE(value, 8);
  return b;
}

function ifd(entries: Buffer[], next = 0): Buffer {
  const count = Buffer.alloc(2);
  count.writeUInt16LE(entries.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32LE(next);
  return Buffer.concat([count, ...entries, tail]);
}

/** A JPEG segment: marker, then a big-endian length that counts itself. */
function segment(marker: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head[0] = 0xff;
  head[1] = marker;
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

/**
 * The plain JPEG with an Exif APP1 (little-endian: ImageDescription, orientation 6,
 * a GPS IFD holding {@link FAKE_GPS}), a COM segment and the fake location again
 * after its EOI. Nothing in it is a real photo's.
 */
export async function exifJpeg(): Promise<Uint8Array> {
  const description = Buffer.from(`${SECRET}\0`, 'latin1');
  const gps = Buffer.from(`${FAKE_GPS}\0`, 'latin1');
  // TIFF header (8), IFD0 (2 + 3 × 12 + 4 = 42), the description, the GPS IFD (2 + 2 × 12 + 4 = 30), the GPS string.
  const descAt = 8 + 42;
  const gpsIfdAt = descAt + description.length;
  const gpsAt = gpsIfdAt + 30;
  const tiff = Buffer.concat([
    Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]),
    ifd([entry(0x010e, 2, description.length, descAt), entry(0x0112, 3, 1, 6, true), entry(0x8825, 4, 1, gpsIfdAt)]),
    description,
    ifd([entry(0x0001, 2, 2, 0x4e, true), entry(0x0012, 2, gps.length, gpsAt)]),
    gps,
  ]);
  const app1 = segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]));
  const com = segment(0xfe, Buffer.from(SECRET, 'latin1'));
  return new Uint8Array(
    Buffer.concat([PLAIN_JPEG.subarray(0, AFTER_APP0), app1, com, PLAIN_JPEG.subarray(AFTER_APP0), Buffer.from(FAKE_GPS, 'latin1')]),
  );
}

/**
 * What {@link exifJpeg} strips to (specs/behaviors/attachments.md § JPEG): the plain
 * JPEG with the minimal big-endian Exif APP1 holding orientation 6 where the
 * Exif segment was.
 */
export function exifJpegStripped(): Uint8Array {
  const minimal = Buffer.from('ffe100224578696600004d4d002a00000008000101120003000000010006000000000000', 'hex');
  return new Uint8Array(Buffer.concat([PLAIN_JPEG.subarray(0, AFTER_APP0), minimal, PLAIN_JPEG.subarray(AFTER_APP0)]));
}

/** A plain 4 × 4 PNG: IHDR, IDAT, IEND, nothing to strip. */
export async function png(): Promise<Uint8Array> {
  return new Uint8Array(
    Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000004000000040802000000269309290000001449444154789c6364883ac100034c0c480037070038e0012ab43fca070000000049454e44ae426082',
      'hex',
    ),
  );
}

/** A plain lossless 4 × 4 WebP (a simple VP8L file), nothing to strip. */
export async function webp(): Promise<Uint8Array> {
  return new Uint8Array(Buffer.from('524946461c000000574542505650384c100000002f03c000000750e4a856ff0311d1ff00', 'hex'));
}

/** {@link png} with a `tEXt` chunk of `textBytes` bytes before its IEND: metadata the library strips. */
export async function pngWithText(textBytes: number): Promise<Uint8Array> {
  const plain = Buffer.from(await png());
  const iend = plain.length - 12;
  const text = Buffer.concat([Buffer.from('Comment\0', 'latin1'), Buffer.alloc(Math.max(0, textBytes - 8), 0x61)]);
  return new Uint8Array(Buffer.concat([plain.subarray(0, iend), chunk('tEXt', text), plain.subarray(iend)]));
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([len, typed, crc]);
}

/**
 * A PNG whose header declares `width` × `height` pixels but whose data is a
 * few bytes: a decompression bomb by its header. Nothing in gitsheets decodes
 * it, so it is only bytes.
 */
export function hugePngHeader(width: number, height: number): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const idat = deflateSync(Buffer.alloc(1024));
  return new Uint8Array(
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array())]),
  );
}

/** A multipart body: `changes` first (as JSON), then each file. */
export function multipart(
  changes: unknown,
  files: Array<{ part: string; bytes: Uint8Array | string; type?: string; filename?: string }>,
  opts: { changesFirst?: boolean; extraField?: boolean } = {},
): { body: Buffer; contentType: string } {
  const boundary = `----gitsheets${Math.random().toString(16).slice(2)}`;
  const pieces: Buffer[] = [];
  const field = (): void => {
    pieces.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="changes"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(changes)}\r\n`),
    );
  };
  if (opts.changesFirst !== false) field();
  if (opts.extraField === true) pieces.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n`));
  for (const f of files) {
    pieces.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${f.part}"; filename="${f.filename ?? f.part}"\r\nContent-Type: ${f.type ?? 'application/octet-stream'}\r\n\r\n`,
      ),
      Buffer.from(f.bytes),
      Buffer.from('\r\n'),
    );
  }
  if (opts.changesFirst === false) field();
  pieces.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(pieces), contentType: `multipart/form-data; boundary=${boundary}` };
}
