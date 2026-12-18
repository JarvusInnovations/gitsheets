// `upsert` input forms (specs/api/cli.md "upsert"): `-` reads stdin in every
// flag combination (#392), and JSON input may be JSON Lines.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import { main } from './index.js';
import { parseRecords } from './formats.js';
import { testRepo, type TestRepoHandle } from '../test-helpers/test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.cleanup();
});

async function makeRepo(): Promise<TestRepoHandle> {
  const h = await testRepo({ withInitialCommit: true });
  handles.push(h);
  await mkdir(join(h.path, '.gitsheets'), { recursive: true });
  await writeFile(
    join(h.path, '.gitsheets', 'items.toml'),
    "[gitsheet]\nroot = 'items'\npath = '${{ slug }}'\n",
  );
  await h.git('add', '.gitsheets/');
  await h.git('commit', '-m', 'add items sheet');
  return h;
}

/** Run `main(args)` with `text` on stdin, capturing stdout and stderr. */
async function run(
  args: string[],
  stdin?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const origStdin = process.stdin;
  process.stdout.write = ((c: string | Uint8Array) => {
    out.push(typeof c === 'string' ? c : Buffer.from(c).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => {
    err.push(typeof c === 'string' ? c : Buffer.from(c).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;
  if (stdin !== undefined) {
    Object.defineProperty(process, 'stdin', {
      value: Readable.from([Buffer.from(stdin, 'utf8')]),
      configurable: true,
    });
  }
  try {
    const code = await main(args);
    return { code, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    Object.defineProperty(process, 'stdin', { value: origStdin, configurable: true });
  }
}

async function slugs(h: TestRepoHandle): Promise<string[]> {
  const { stdout } = await run(['--git-dir', h.gitDir, 'query', 'items']);
  return stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => (JSON.parse(l) as { slug: string }).slug)
    .sort();
}

describe('CLI upsert: `-` reads stdin (#392)', () => {
  it('upsert <sheet> - reads the record from stdin', async () => {
    const h = await makeRepo();
    const r = await run(
      ['--git-dir', h.gitDir, 'upsert', 'items', '-'],
      '{"slug":"a","title":"A"}\n',
    );
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(await slugs(h)).toEqual(['a']);
  });

  it('upsert --patch - reads the patch from stdin', async () => {
    const h = await makeRepo();
    await run(['--git-dir', h.gitDir, 'upsert', 'items', '{"slug":"a","title":"A"}']);
    const r = await run(
      ['--git-dir', h.gitDir, 'upsert', 'items', '--patch', '-'],
      '{"slug":"a","title":"B"}',
    );
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    const { stdout } = await run(['--git-dir', h.gitDir, 'read', 'items', 'a']);
    expect(stdout).toContain('B');
  });

  it('upsert with no input argument reads stdin', async () => {
    const h = await makeRepo();
    const r = await run(['--git-dir', h.gitDir, 'upsert', 'items'], '[{"slug":"a"},{"slug":"b"}]');
    expect(r.code).toBe(0);
    expect(await slugs(h)).toEqual(['a', 'b']);
  });
});

describe('CLI upsert: JSON Lines input', () => {
  it('reads JSON Lines from stdin, one record per line', async () => {
    const h = await makeRepo();
    const r = await run(
      ['--git-dir', h.gitDir, 'upsert', 'items', '-'],
      '{"slug":"a","title":"A"}\n{"slug":"b","title":"B"}\n',
    );
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(await slugs(h)).toEqual(['a', 'b']);
  });

  it('reads a .jsonl file, one record per line', async () => {
    const h = await makeRepo();
    const file = join(h.path, 'records.jsonl');
    await writeFile(file, '{"slug":"a","title":"A"}\n{"slug":"b","title":"B"}\n');
    const r = await run(['--git-dir', h.gitDir, 'upsert', 'items', file]);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(await slugs(h)).toEqual(['a', 'b']);
  });
});

describe('parseRecords (json)', () => {
  it('keeps a pretty-printed object as one record', () => {
    expect(parseRecords('{\n  "slug": "a",\n  "n": 1\n}\n', 'json')).toEqual([{ slug: 'a', n: 1 }]);
  });

  it('parses an array and JSON Lines with CRLF and blank lines', () => {
    expect(parseRecords('[{"slug":"a"}]', 'json')).toEqual([{ slug: 'a' }]);
    expect(parseRecords('{"slug":"a"}\r\n\r\n{"slug":"b"}\r\n', 'json')).toEqual([
      { slug: 'a' },
      { slug: 'b' },
    ]);
  });

  it('names the failing JSON Lines line', () => {
    expect(() => parseRecords('{"slug":"a"}\n{"slug":"b"}\n{"slug":', 'json')).toThrow(/line 3/);
  });

  it('reports the whole-document error for a malformed single object', () => {
    expect(() => parseRecords('{\n  "slug": "a",\n}', 'json')).toThrow(SyntaxError);
    expect(() => parseRecords('{\n  "slug": "a",\n}', 'json')).not.toThrow(/JSON Lines/);
  });
});
