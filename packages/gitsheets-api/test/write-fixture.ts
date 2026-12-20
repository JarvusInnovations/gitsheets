// A synthetic repository for the write tests, with one sheet per policy the
// write routes distinguish, and real images made with sharp.

import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';

import sharp from 'sharp';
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

/** A small JPEG carrying EXIF (orientation 6, a GPS position, a comment), 8 wide and 4 high as stored. */
export async function exifJpeg(): Promise<Uint8Array> {
  const buf = await sharp({ create: { width: 8, height: 4, channels: 3, background: { r: 200, g: 30, b: 30 } } })
    .jpeg()
    .withExif({
      IFD0: { ImageDescription: 'secret place', Artist: 'someone' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '39/1 57/1 0/1', GPSLongitudeRef: 'W', GPSLongitude: '75/1 9/1 0/1' },
    })
    .withMetadata({ orientation: 6 })
    .toBuffer();
  return new Uint8Array(buf);
}

export async function png(width = 4, height = 4): Promise<Uint8Array> {
  return new Uint8Array(await sharp({ create: { width, height, channels: 3, background: { r: 0, g: 90, b: 200 } } }).png().toBuffer());
}

export async function webp(): Promise<Uint8Array> {
  return new Uint8Array(await sharp({ create: { width: 4, height: 4, channels: 3, background: { r: 0, g: 200, b: 90 } } }).webp().toBuffer());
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
 * few bytes: a decompression bomb by its header, refused before decoding.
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
