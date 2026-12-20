// Attachment metadata stripping under a sheet's policy
// (specs/behaviors/attachments.md "Metadata stripping"). The core does the
// stripping; these tests pin what the Node surface stores and reports.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ConfigError, ValidationError } from './errors.js';
import { openRepo, type Repository } from './repository.js';
import { testRepo, type TestRepoHandle } from './test-helpers/test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.cleanup();
});

const policy = (extra = ''): string => `[gitsheet]
root = 'users'
path = '\${{ slug }}'

[gitsheet.attachments]
maxSize = 4096
types = ['image/jpeg']
maxCount = 3
${extra}`;

// A JPEG whose comment, Exif ImageDescription and trailing bytes say "secret
// place", with Exif orientation 6; and what it strips to (SOI, the minimal
// big-endian Exif with orientation 6, EOI). Shared with the napi and Python
// suites.
const JPEG_WITH_METADATA = Buffer.from(
  'ffd8fffe000e73656372657420706c616365ffe1003b45786966000049492a000800000002000e0102000d000000260000001201030001000000060000000000000073656372657420706c61636500ffd973656372657420706c616365',
  'hex',
);
const JPEG_STRIPPED = Buffer.from(
  'ffd8ffe100224578696600004d4d002a00000008000101120003000000010006000000000000ffd9',
  'hex',
);

async function seed(config: string): Promise<{ fixture: TestRepoHandle; repo: Repository }> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  await mkdir(join(fixture.path, '.gitsheets'), { recursive: true });
  await writeFile(join(fixture.path, '.gitsheets', 'users.toml'), config);
  await fixture.git('add', '.gitsheets/');
  await fixture.git('commit', '-m', 'add users sheet');
  const repo = await openRepo({ gitDir: fixture.gitDir });
  await repo.transact({ message: 'jane' }, async (tx) => {
    await tx.sheet('users').upsert({ slug: 'jane' });
  });
  return { fixture, repo };
}

async function storedBytes(fixture: TestRepoHandle, name: string): Promise<Buffer> {
  const { stdout } = await fixture.git('rev-parse', `main:users/jane/${name}`);
  const blob = await (await (await openRepo({ gitDir: fixture.gitDir })).openSheet('users')).getAttachment('jane', name);
  expect(blob!.hash).toBe(stdout.trim());
  return blob!.read();
}

describe('attachment metadata', () => {
  it('a policy without the key strips, and readConfig says so', async () => {
    const { fixture, repo } = await seed(policy());
    const users = await repo.openSheet('users');
    expect((await users.readConfig()).attachments?.metadata).toBe('strip');
    const handle = await users.setAttachment('jane', 'a.jpg', JPEG_WITH_METADATA);
    expect(handle.size).toBe(JPEG_STRIPPED.length);
    expect(await handle.read()).toEqual(JPEG_STRIPPED);
    expect(await storedBytes(fixture, 'a.jpg')).toEqual(JPEG_STRIPPED);
    expect((await storedBytes(fixture, 'a.jpg')).includes('secret place')).toBe(false);
  });

  it('strips inside a transaction, reports the stored blobs, and a repeat commits nothing', async () => {
    const { fixture, repo } = await seed(policy());
    const given = await repo.writeBlob(JPEG_WITH_METADATA);
    let stored: Record<string, { hash: string; size: number }> = {};
    await repo.transact({ message: 'photos' }, async (tx) => {
      stored = await tx.sheet('users').setAttachments('jane', { 'a.jpg': given, 'b.jpg': JPEG_STRIPPED });
    });
    expect(stored['a.jpg']!.hash).not.toBe(given.hash);
    expect(stored['a.jpg']!.hash).toBe(stored['b.jpg']!.hash);
    expect(stored['a.jpg']!.size).toBe(JPEG_STRIPPED.length);
    const tip = (await fixture.git('rev-parse', 'main')).stdout.trim();
    const again = await repo.transact({ message: 'same photo' }, async (tx) => {
      await tx.sheet('users').setAttachment('jane', 'a.jpg', JPEG_WITH_METADATA);
    });
    expect(again.commitHash ?? null).toBeNull();
    expect((await fixture.git('rev-parse', 'main')).stdout.trim()).toBe(tip);
  });

  it("metadata = 'keep' stores the bytes as given, and no table does too", async () => {
    for (const config of [policy("metadata = 'keep'\n"), "[gitsheet]\nroot = 'users'\npath = '${{ slug }}'\n"]) {
      const { fixture, repo } = await seed(config);
      const handle = await (await repo.openSheet('users')).setAttachment('jane', 'a.jpg', JPEG_WITH_METADATA);
      expect(handle.size).toBe(JPEG_WITH_METADATA.length);
      expect(await storedBytes(fixture, 'a.jpg')).toEqual(JPEG_WITH_METADATA);
    }
  });

  it('a file that cannot be stripped is attachment_malformed (422) and nothing is committed', async () => {
    const { fixture, repo } = await seed(policy());
    const tip = (await fixture.git('rev-parse', 'main')).stdout.trim();
    const err = await (await repo.openSheet('users'))
      .setAttachment('jane', 'a.jpg', JPEG_WITH_METADATA.subarray(0, 10))
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).code).toBe('attachment_malformed');
    expect((err as ValidationError).status).toBe(422);
    expect((err as ValidationError).issues).toEqual([
      {
        path: ['a.jpg'],
        message: 'a.jpg: cannot strip metadata: segment at byte 2 runs past the end of the file',
        source: 'attachment',
        code: 'metadata',
        record: 'jane',
      },
    ]);
    expect((await fixture.git('rev-parse', 'main')).stdout.trim()).toBe(tip);
  });

  it('a metadata value other than strip or keep is config_invalid', async () => {
    const { repo } = await seed("[gitsheet]\nroot = 'users'\npath = '${{ slug }}'\n");
    await repo.transact({ message: 'bad policy' }, async (tx) => {
      tx.writeFile('.gitsheets/users.toml', policy("metadata = 'remove'\n"));
    });
    const err = await repo
      .openSheet('users')
      .then((sheet) => sheet.readConfig())
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).message).toContain('gitsheet.attachments.metadata must be "strip" or "keep"');
  });
});
