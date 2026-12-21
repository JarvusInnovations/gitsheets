// CLI upsert --attachment (#147): attach files alongside a record.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { main } from './index.js';
import { openRepo } from '../repository.js';
import { testRepo, type TestRepoHandle } from '../test-helpers/test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.cleanup();
  }
});

async function makeRepoWithUsers(): Promise<TestRepoHandle> {
  const h = await testRepo({ withInitialCommit: true });
  handles.push(h);
  await mkdir(join(h.path, '.gitsheets'), { recursive: true });
  await writeFile(
    join(h.path, '.gitsheets', 'users.toml'),
    `[gitsheet]\nroot = 'users'\npath = '\${{ slug }}'\n`,
  );
  await h.git('add', '.gitsheets/');
  await h.git('commit', '-m', 'add users sheet');
  return h;
}

function captureStdout(): { restore: () => string } {
  const original = process.stdout.write.bind(process.stdout);
  const chunks: string[] = [];
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  return {
    restore: () => {
      process.stdout.write = original;
      return chunks.join('');
    },
  };
}

describe('CLI upsert --attachment', () => {
  it('attaches a file alongside the upserted record in the same transaction', async () => {
    const fixture = await makeRepoWithUsers();
    const avatarPath = join(fixture.path, 'avatar.bin');
    const avatarBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0xff]);
    await writeFile(avatarPath, avatarBytes);

    captureStdout().restore();
    await main([
      '--git-dir',
      fixture.gitDir,
      '--message',
      'add jane with avatar',
      'upsert',
      'users',
      '{"slug":"jane"}',
      '--attachment',
      `avatar.bin=${avatarPath}`,
    ]);

    const repo = await openRepo({ gitDir: fixture.gitDir });
    const sheet = await repo.openSheet('users');
    const attachments = await sheet.getAttachments({ slug: 'jane' });
    expect(attachments).not.toBeNull();
    expect(Object.keys(attachments!).sort()).toEqual(['avatar.bin']);

    // Verify the bytes round-trip by comparing git's content-addressable hash.
    // `git hash-object <file>` is deterministic on the bytes, so a matching
    // hash proves the attachment blob equals the source file byte-for-byte.
    const { stdout: expectedHash } = await fixture.git('hash-object', avatarPath);
    expect(attachments!['avatar.bin']!.hash).toBe(expectedHash.trim());
  });

  it('supports multiple --attachment flags', async () => {
    const fixture = await makeRepoWithUsers();
    const a = join(fixture.path, 'a.txt');
    const b = join(fixture.path, 'b.txt');
    await writeFile(a, 'aaa');
    await writeFile(b, 'bbb');

    captureStdout().restore();
    await main([
      '--git-dir',
      fixture.gitDir,
      '--message',
      'add jane with two files',
      'upsert',
      'users',
      '{"slug":"jane"}',
      '--attachment',
      `a.txt=${a}`,
      '--attachment',
      `b.txt=${b}`,
    ]);

    const repo = await openRepo({ gitDir: fixture.gitDir });
    const sheet = await repo.openSheet('users');
    const attachments = await sheet.getAttachments({ slug: 'jane' });
    expect(Object.keys(attachments!).sort()).toEqual(['a.txt', 'b.txt']);
  });

  it('rejects --attachment with a multi-record input', async () => {
    const fixture = await makeRepoWithUsers();
    const a = join(fixture.path, 'a.txt');
    await writeFile(a, 'aaa');

    const cap = captureStdout();
    let code: number;
    try {
      code = await main([
        '--git-dir',
        fixture.gitDir,
        '--message',
        'too many',
        'upsert',
        'users',
        '[{"slug":"x"},{"slug":"y"}]',
        '--attachment',
        `a.txt=${a}`,
      ]);
    } finally {
      cap.restore();
    }
    expect(code).not.toBe(0);
  });

  it('resolves attachment paths relative to the input file directory', async () => {
    const fixture = await makeRepoWithUsers();
    const subDir = join(fixture.path, 'inputs');
    await mkdir(subDir, { recursive: true });
    const inputPath = join(subDir, 'jane.json');
    await writeFile(inputPath, '{"slug":"jane"}');
    await writeFile(join(subDir, 'avatar.png'), 'PNG-BYTES');

    captureStdout().restore();
    await main([
      '--git-dir',
      fixture.gitDir,
      '--message',
      'relative paths',
      'upsert',
      'users',
      inputPath,
      '--attachment',
      'avatar.png=avatar.png',
    ]);

    const repo = await openRepo({ gitDir: fixture.gitDir });
    const sheet = await repo.openSheet('users');
    const attachments = await sheet.getAttachments({ slug: 'jane' });
    expect(Object.keys(attachments!)).toContain('avatar.png');
  });
});

describe('CLI upsert --attachment under an attachment policy', () => {
  it('a refused attachment exits 22 and commits nothing, the record included', async () => {
    const h = await testRepo({ withInitialCommit: true });
    handles.push(h);
    await mkdir(join(h.path, '.gitsheets'), { recursive: true });
    await writeFile(
      join(h.path, '.gitsheets', 'users.toml'),
      `[gitsheet]\nroot = 'users'\npath = '\${{ slug }}'\n\n[gitsheet.attachments]\nmaxSize = 64\ntypes = ['image/png']\nmaxCount = 1\nmetadata = 'keep'\n`,
    );
    await h.git('add', '.gitsheets/');
    await h.git('commit', '-m', 'add users sheet');
    const before = (await h.git('rev-parse', 'HEAD')).stdout.trim();
    const gif = join(h.path, 'a.gif');
    await writeFile(gif, 'GIF89a');
    const png = join(h.path, 'a.png');
    await writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const errs: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((c: string | Uint8Array): boolean => { errs.push(String(c)); return true; }) as typeof process.stderr.write;
    const out = captureStdout();
    let code: number;
    try {
      code = await main(['--git-dir', h.gitDir, 'upsert', 'users', '{"slug":"jane"}', '--attachment', `a.gif=${gif}`]);
    } finally {
      out.restore();
      process.stderr.write = origErr;
    }
    expect(code).toBe(22);
    expect(errs.join('')).toContain('attachment_type_refused');
    expect((await h.git('rev-parse', 'HEAD')).stdout.trim()).toBe(before);

    const ok = captureStdout();
    code = await main(['--git-dir', h.gitDir, 'upsert', 'users', '{"slug":"jane"}', '--attachment', `a.png=${png}`]);
    ok.restore();
    expect(code).toBe(0);
  });
});

describe('CLI upsert --attachment under a policy that strips metadata', () => {
  // Shared with sheet-attachment-metadata.test.ts.
  const JPEG_WITH_METADATA = Buffer.from(
    'ffd8fffe000e73656372657420706c616365ffe1003b45786966000049492a000800000002000e0102000d000000260000001201030001000000060000000000000073656372657420706c61636500ffd973656372657420706c616365',
    'hex',
  );
  const JPEG_STRIPPED = Buffer.from(
    'ffd8ffe100224578696600004d4d002a00000008000101120003000000010006000000000000ffd9',
    'hex',
  );

  it('stores the stripped bytes and says so once on stderr', async () => {
    const h = await testRepo({ withInitialCommit: true });
    handles.push(h);
    await mkdir(join(h.path, '.gitsheets'), { recursive: true });
    await writeFile(
      join(h.path, '.gitsheets', 'users.toml'),
      `[gitsheet]\nroot = 'users'\npath = '\${{ slug }}'\n\n[gitsheet.attachments]\nmaxSize = 4096\ntypes = ['image/jpeg']\nmaxCount = 2\n`,
    );
    await h.git('add', '.gitsheets/');
    await h.git('commit', '-m', 'add users sheet');
    const photo = join(h.path, 'photo.jpg');
    await writeFile(photo, JPEG_WITH_METADATA);
    const clean = join(h.path, 'clean.jpg');
    await writeFile(clean, JPEG_STRIPPED);

    const errs: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((c: string | Uint8Array): boolean => { errs.push(String(c)); return true; }) as typeof process.stderr.write;
    const out = captureStdout();
    let code: number;
    try {
      code = await main(['--git-dir', h.gitDir, 'upsert', 'users', '{"slug":"jane"}', '--attachment', `a.jpg=${photo}`, '--attachment', `b.jpg=${clean}`]);
    } finally {
      process.stderr.write = origErr;
    }
    const stdout = out.restore();
    expect(code).toBe(0);
    expect(stdout).toContain('+ jane/a.jpg\n');
    expect(stdout).toContain('+ jane/b.jpg\n');
    const stored = (await h.git('rev-parse', 'HEAD:users/jane/a.jpg')).stdout.trim();
    expect(errs).toEqual([
      `gitsheets: jane/a.jpg: metadata stripped, stored ${JPEG_STRIPPED.length} bytes as ${stored} (given ${JPEG_WITH_METADATA.length} bytes)\n`,
    ]);
    expect((await h.git('rev-parse', 'HEAD:users/jane/b.jpg')).stdout.trim()).toBe(stored);
  });
});
