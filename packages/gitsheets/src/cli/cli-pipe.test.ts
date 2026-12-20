// Output through a pipe (specs/api/cli.md "Output and exit", #403): the built
// `gitsheets` binary, run as a child process with stdout as a pipe, writes the
// same bytes it writes to a file, for every query format; a reader that closes
// early ends the command quietly with its own exit code.
//
// These tests spawn `bin/gitsheets`, which loads `dist/`: run `npm run build`
// first (CI builds before it tests).

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { testRepo, type TestRepoHandle } from '../test-helpers/test-repo.js';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'gitsheets');
const DIST = join(dirname(BIN), '..', 'dist', 'cli', 'index.js');

const RECORDS = 4000;
// The last few records have a latitude out of range and a name that is not a
// string: null geometry in GeoJSON (counted on stderr), and `check` issues.
const INVALID = 3;
const TIMEOUT = 60_000;
const STALL_MS = 1000;

const CONFIG = `[gitsheet]
root = 'places'
path = '\${{ slug }}'

[gitsheet.schema]
type = 'object'
required = ['slug']

[gitsheet.schema.properties.lat]
type = 'number'
x-gitsheets-role = 'latitude'

[gitsheet.schema.properties.lng]
type = 'number'
x-gitsheets-role = 'longitude'

[gitsheet.schema.properties.name]
type = 'string'
`;

function recordToml(i: number): string {
  const slug = `place-${String(i).padStart(5, '0')}`;
  const invalid = i >= RECORDS - INVALID;
  const lat = invalid ? 120 : 39.9 + (i % 100) / 1000;
  const lng = -75.1 - (i % 77) / 1000;
  const description = `Invented place ${i}, written only to make the output larger than a pipe buffer. `.repeat(3);
  return `description = ${JSON.stringify(description)}\nlat = ${lat}\nlng = ${lng}\nname = ${invalid ? i : `"Place ${i}"`}\nslug = "${slug}"\n`;
}

interface Run {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: string;
}

type Reader = 'fast' | 'slow';

/**
 * Run the binary with stdout and stderr as pipes. A `slow` reader takes the
 * first chunk, then stops reading for a second, long enough for the child to
 * finish its work while its writes queue behind the full pipe: the case
 * where an exit that does not wait for stdout loses data. Then it reads the
 * rest as fast as it comes.
 */
function runPiped(cwd: string, args: string[], reader: Reader): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out.push(chunk);
      if (reader === 'slow' && out.length === 1) {
        child.stdout.pause();
        setTimeout(() => child.stdout.resume(), STALL_MS);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      err += chunk;
    });
    child.on('error', reject);
    // 'close' waits for both pipes to end as well as the process to exit.
    child.on('close', (code, signal) => resolve({ code, signal, stdout: Buffer.concat(out), stderr: err }));
  });
}

/** Run the binary with stdout redirected to a file: the reference output. */
async function runToFile(cwd: string, args: string[], path: string): Promise<{ code: number | null; bytes: Buffer }> {
  const file = await open(path, 'w');
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [BIN, ...args], { cwd, stdio: ['ignore', file.fd, 'ignore'] });
      child.on('error', reject);
      child.on('close', (c) => resolve(c));
    });
    return { code, bytes: await readFile(path) };
  } finally {
    await file.close();
  }
}

/**
 * Read the first `limit` bytes, then close the read end of the pipe, as
 * `| head -c <limit>` does. Resolves when the child has exited.
 */
function runClosingEarly(cwd: string, args: string[], limit: number): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let taken = 0;
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (taken >= limit) return;
      out.push(chunk);
      taken += chunk.length;
      if (taken >= limit) child.stdout.destroy();
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      err += chunk;
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal, stdout: Buffer.concat(out), stderr: err }));
  });
}

const GEOMETRY_NOTE = `gitsheets: ${INVALID} record(s) with invalid geometry written with null geometry; run \`git sheet check places\`\n`;

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

let fixture: TestRepoHandle;

beforeAll(async () => {
  if (!existsSync(DIST)) {
    throw new Error(`${DIST} is missing: run \`npm run build\` before these tests`);
  }
  fixture = await testRepo({ withInitialCommit: true });
  await mkdir(join(fixture.path, '.gitsheets'), { recursive: true });
  await writeFile(join(fixture.path, '.gitsheets', 'places.toml'), CONFIG);
  await mkdir(join(fixture.path, 'places'), { recursive: true });
  for (let i = 0; i < RECORDS; i++) {
    await writeFile(join(fixture.path, 'places', `place-${String(i).padStart(5, '0')}.toml`), recordToml(i));
  }
  await fixture.git('add', '.');
  await fixture.git('commit', '-m', 'seed places');
}, TIMEOUT);

afterAll(async () => {
  await fixture?.cleanup();
});

describe('query output through a pipe is whole (#403)', () => {
  for (const format of ['json', 'geojson', 'csv', 'tsv', 'toml'] as const) {
    // Concurrent: each run spends most of its time starting node or stalled.
    it.concurrent(
      `--format=${format}: a slow and a fast reader get the bytes a file gets`,
      async ({ expect }) => {
        const args = ['query', 'places', `--format=${format}`];
        const reference = await runToFile(fixture.path, args, join(fixture.path, `.git/reference.${format}`));
        expect(reference.code).toBe(0);
        // Well over a pipe buffer (64 KiB on Linux), or the test proves nothing.
        expect(reference.bytes.length).toBeGreaterThan(1_000_000);

        for (const reader of ['slow', 'fast'] as const) {
          const run = await runPiped(fixture.path, args, reader);
          expect({ reader, code: run.code, bytes: run.stdout.length, sha256: sha256(run.stdout) }).toEqual({
            reader,
            code: 0,
            bytes: reference.bytes.length,
            sha256: sha256(reference.bytes),
          });
          expect(run.stderr).toBe(format === 'geojson' ? GEOMETRY_NOTE : '');
        }
      },
      TIMEOUT,
    );
  }

  it(
    'an error after streamed output: stdout whole, the error on stderr, its exit code',
    async () => {
      // `check` with no file prints one line per issue on stdout, then fails
      // with a ValidationError (exit 22) on stderr.
      const args = ['check', 'places'];
      const reference = await runToFile(fixture.path, args, join(fixture.path, '.git/reference.check'));
      expect(reference.code).toBe(22);
      const run = await runPiped(fixture.path, args, 'slow');
      expect(run.code).toBe(22);
      expect(run.stdout.equals(reference.bytes)).toBe(true);
      expect(run.stderr).toMatch(/^gitsheets: ValidationError: check: \d+ issue\(s\) in 3 record\(s\) of places\n {2}code: {3}validation_failed\n$/);
    },
    TIMEOUT,
  );
});

describe('a reader that closes early (#403)', () => {
  it(
    'query ends quietly with exit 0',
    async () => {
      for (const format of ['json', 'geojson', 'toml'] as const) {
        const run = await runClosingEarly(fixture.path, ['query', 'places', `--format=${format}`], 1000);
        expect({ format, code: run.code, signal: run.signal, stderr: run.stderr }).toEqual({
          format,
          code: 0,
          signal: null,
          stderr: format === 'geojson' ? GEOMETRY_NOTE : '',
        });
      }
    },
    TIMEOUT,
  );

  it(
    'a write command still commits, and exits 0',
    async () => {
      const work = await testRepo({ withInitialCommit: true });
      try {
        await mkdir(join(work.path, '.gitsheets'), { recursive: true });
        await writeFile(join(work.path, '.gitsheets', 'items.toml'), "[gitsheet]\nroot = 'items'\npath = '${{ slug }}'\n");
        await work.git('add', '.');
        await work.git('commit', '-m', 'items sheet');
        const input = join(work.path, '.git', 'items.jsonl');
        const lines: string[] = [];
        for (let i = 0; i < RECORDS; i++) lines.push(JSON.stringify({ slug: `item-${i}`, n: i }));
        await writeFile(input, `${lines.join('\n')}\n`);

        // One `<hash> <path>` line per record: far more than the reader takes.
        const run = await runClosingEarly(work.path, ['upsert', 'items', input], 100);
        expect({ code: run.code, signal: run.signal, stderr: run.stderr }).toEqual({ code: 0, signal: null, stderr: '' });
        const { stdout: count } = await work.git('ls-tree', '-r', '--name-only', 'HEAD', 'items/');
        expect(count.trim().split('\n')).toHaveLength(RECORDS);
      } finally {
        await work.cleanup();
      }
    },
    TIMEOUT,
  );
});
