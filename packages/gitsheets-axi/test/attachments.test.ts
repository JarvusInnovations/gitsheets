// AXI attachment command (list / get / set / delete).

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { openRepo } from 'gitsheets';

import { testRepo, type TestRepoHandle } from './test-repo.js';
import { runCli } from './run-cli.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.cleanup();
  }
});

const USERS_TOML = `[gitsheet]
root = 'users'
path = '\${{ slug }}'
`;

async function seedRepo({ withAttachments = false }: { withAttachments?: boolean } = {}): Promise<TestRepoHandle> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  await mkdir(join(fixture.path, '.gitsheets'), { recursive: true });
  await writeFile(join(fixture.path, '.gitsheets', 'users.toml'), USERS_TOML);
  await fixture.git('add', '.gitsheets/');
  await fixture.git('commit', '-m', 'add users');

  const repo = await openRepo({ gitDir: fixture.gitDir });
  await repo.transact({ message: 'seed jane' }, async (tx) => {
    await tx.sheet('users').upsert({ slug: 'jane' });
    if (withAttachments) {
      await tx.sheet('users').setAttachment({ slug: 'jane' }, 'avatar.png', 'PNGBYTES');
      await tx.sheet('users').setAttachment({ slug: 'jane' }, 'cover.jpg', 'JPGBYTES');
    }
  });
  return fixture;
}

async function commitCount(fixture: TestRepoHandle): Promise<number> {
  const { stdout } = await fixture.git('rev-list', '--count', 'HEAD');
  return parseInt(stdout.trim(), 10);
}

describe('attachment list', () => {
  it('shows attachments on a record', async () => {
    const fixture = await seedRepo({ withAttachments: true });
    const { stdout, exitCode } = await runCli(
      ['attachment', 'list', 'users', 'jane'],
      fixture.path,
    );
    expect(exitCode).toBe(0);
    expect(stdout).toContain('attachments[2]');
    expect(stdout).toContain('avatar.png');
    expect(stdout).toContain('cover.jpg');
  });

  it('emits empty state when no attachments exist', async () => {
    const fixture = await seedRepo();
    const { stdout, exitCode } = await runCli(
      ['attachment', 'list', 'users', 'jane'],
      fixture.path,
    );
    expect(exitCode).toBe(0);
    expect(stdout).toContain('no attachments');
  });
});

describe('attachment get', () => {
  it('returns base64-encoded content + metadata', async () => {
    const fixture = await seedRepo({ withAttachments: true });
    const { stdout, exitCode } = await runCli(
      ['attachment', 'get', 'users', 'jane', 'avatar.png'],
      fixture.path,
    );
    expect(exitCode).toBe(0);
    expect(stdout).toContain('attachment:');
    expect(stdout).toContain('name: avatar.png');
    expect(stdout).toContain('size: 8');
    expect(stdout).toContain('base64:');
    // base64 of "PNGBYTES"
    expect(stdout).toContain('UE5HQllURVM=');
  });

  it('errors when attachment is missing', async () => {
    const fixture = await seedRepo({ withAttachments: true });
    const { stdout, exitCode } = await runCli(
      ['attachment', 'get', 'users', 'jane', 'nope.png'],
      fixture.path,
    );
    expect(exitCode).not.toBe(0);
    expect(stdout).toContain('NOT_FOUND');
  });
});

describe('attachment set', () => {
  it('creates a new attachment via --data', async () => {
    const fixture = await seedRepo();
    const before = await commitCount(fixture);

    const { stdout, exitCode } = await runCli(
      [
        'attachment',
        'set',
        'users',
        'jane',
        'note.txt',
        '--data',
        'hello',
      ],
      fixture.path,
    );

    expect(exitCode).toBe(0);
    expect(stdout).toContain('result: created');
    expect(stdout).toContain('name: note.txt');
    expect(await commitCount(fixture)).toBe(before + 1);
  });

  it('idempotent — no-op when bytes match', async () => {
    const fixture = await seedRepo({ withAttachments: true });
    const before = await commitCount(fixture);

    const { stdout, exitCode } = await runCli(
      ['attachment', 'set', 'users', 'jane', 'avatar.png', '--data', 'PNGBYTES'],
      fixture.path,
    );

    expect(exitCode).toBe(0);
    expect(stdout).toContain('result: no-op');
    expect(await commitCount(fixture)).toBe(before);
  });

  it('overwrites existing attachment when bytes differ', async () => {
    const fixture = await seedRepo({ withAttachments: true });
    const before = await commitCount(fixture);

    const { stdout, exitCode } = await runCli(
      ['attachment', 'set', 'users', 'jane', 'avatar.png', '--data', 'NEW-BYTES'],
      fixture.path,
    );

    expect(exitCode).toBe(0);
    expect(stdout).toContain('result: overwritten');
    expect(await commitCount(fixture)).toBe(before + 1);
  });
});

describe('attachment delete', () => {
  it('deletes a single named attachment', async () => {
    const fixture = await seedRepo({ withAttachments: true });
    const before = await commitCount(fixture);

    const { stdout, exitCode } = await runCli(
      ['attachment', 'delete', 'users', 'jane', 'avatar.png'],
      fixture.path,
    );

    expect(exitCode).toBe(0);
    expect(stdout).toContain('result: committed');
    expect(await commitCount(fixture)).toBe(before + 1);
  });

  it('idempotent — no-op when attachment already absent', async () => {
    const fixture = await seedRepo();
    const before = await commitCount(fixture);

    const { stdout, exitCode } = await runCli(
      ['attachment', 'delete', 'users', 'jane', 'nope.png'],
      fixture.path,
    );

    expect(exitCode).toBe(0);
    expect(stdout).toContain('result: no-op');
    expect(await commitCount(fixture)).toBe(before);
  });

  it('deletes all attachments when no name is given', async () => {
    const fixture = await seedRepo({ withAttachments: true });
    const before = await commitCount(fixture);

    const { stdout, exitCode } = await runCli(
      ['attachment', 'delete', 'users', 'jane'],
      fixture.path,
    );

    expect(exitCode).toBe(0);
    expect(stdout).toContain('result: committed');
    expect(stdout).toContain('deleted: 2');
    expect(await commitCount(fixture)).toBe(before + 1);
  });
});

describe('attachment set: bytes and the attachment policy', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x80, 0xff, 0x00]);

  it('--file writes the file\'s bytes verbatim, high bytes included', async () => {
    const fixture = await seedRepo();
    const file = join(fixture.path, 'pic.png');
    await writeFile(file, PNG);
    const { exitCode, stdout } = await runCli(['attachment', 'set', 'users', 'jane', 'pic.png', '--file', file], fixture.path);
    expect(exitCode, stdout).toBe(0);
    expect(stdout).toContain('bytes: 11');
    const { stdout: hash } = await fixture.git('hash-object', file);
    const blob = await (await (await openRepo({ gitDir: fixture.gitDir })).openSheet('users')).getAttachment('jane', 'pic.png');
    expect(blob!.hash).toBe(hash.trim());
    // Setting the same file again is a no-op.
    const again = await runCli(['attachment', 'set', 'users', 'jane', 'pic.png', '--file', file], fixture.path);
    expect(again.stdout).toContain('result: no-op');
  });

  it('a policy refusal is its own code and commits nothing', async () => {
    const fixture = await seedRepo();
    await (await openRepo({ gitDir: fixture.gitDir })).transact({ message: 'adopt a policy' }, async (tx) => {
      tx.writeFile('.gitsheets/users.toml', `${USERS_TOML}\n[gitsheet.attachments]\nmaxSize = 16\ntypes = ['image/png']\nmaxCount = 1\nmetadata = 'keep'\n`);
    });
    const png = join(fixture.path, 'a.png');
    await writeFile(png, PNG);
    const big = join(fixture.path, 'big.png');
    await writeFile(big, Buffer.concat([PNG, Buffer.alloc(6)]));
    const before = await commitCount(fixture);

    const cases: Array<[string[], string]> = [
      [['a.gif', '--data', 'GIF89a'], 'ATTACHMENT_TYPE_REFUSED'],
      [['b.png', '--file', big], 'ATTACHMENT_TOO_LARGE'],
    ];
    for (const [args, code] of cases) {
      const r = await runCli(['attachment', 'set', 'users', 'jane', ...args], fixture.path);
      expect(r.stdout, args.join(' ')).toContain(`code: ${code}`);
      expect(r.exitCode).not.toBe(0);
    }
    expect((await runCli(['attachment', 'set', 'users', 'jane', 'a.png', '--file', png], fixture.path)).exitCode).toBe(0);
    const count = await runCli(['attachment', 'set', 'users', 'jane', 'c.png', '--file', png], fixture.path);
    expect(count.stdout).toContain('code: ATTACHMENT_COUNT_EXCEEDED');
    expect(await commitCount(fixture)).toBe(before + 1);
  });
});

describe('attachment set under a policy that strips metadata', () => {
  // Shared with the gitsheets package's sheet-attachment-metadata.test.ts.
  const JPEG_WITH_METADATA = Buffer.from(
    'ffd8fffe000e73656372657420706c616365ffe1003b45786966000049492a000800000002000e0102000d000000260000001201030001000000060000000000000073656372657420706c61636500ffd973656372657420706c616365',
    'hex',
  );
  const JPEG_STRIPPED = Buffer.from(
    'ffd8ffe100224578696600004d4d002a00000008000101120003000000010006000000000000ffd9',
    'hex',
  );

  it('reports the stored hash and bytes, says it stripped, and a repeat is a no-op', async () => {
    const fixture = await seedRepo();
    await (await openRepo({ gitDir: fixture.gitDir })).transact({ message: 'adopt a policy' }, async (tx) => {
      tx.writeFile('.gitsheets/users.toml', `${USERS_TOML}\n[gitsheet.attachments]\nmaxSize = 4096\ntypes = ['image/jpeg']\nmaxCount = 2\n`);
    });
    const photo = join(fixture.path, 'photo.jpg');
    await writeFile(photo, JPEG_WITH_METADATA);
    const before = await commitCount(fixture);

    const first = await runCli(['attachment', 'set', 'users', 'jane', 'a.jpg', '--file', photo], fixture.path);
    expect(first.exitCode, first.stdout).toBe(0);
    const stored = (await fixture.git('rev-parse', 'HEAD:users/jane/a.jpg')).stdout.trim();
    expect(first.stdout).toContain(`hash: ${stored}`);
    expect(first.stdout).toContain(`bytes: ${JPEG_STRIPPED.length}`);
    expect(first.stdout).toContain('metadata: stripped');
    expect(first.stdout).toContain(`given_bytes: ${JPEG_WITH_METADATA.length}`);

    const again = await runCli(['attachment', 'set', 'users', 'jane', 'a.jpg', '--file', photo], fixture.path);
    expect(again.stdout).toContain('result: no-op');
    expect(await commitCount(fixture)).toBe(before + 1);

    const truncated = join(fixture.path, 'bad.jpg');
    await writeFile(truncated, JPEG_WITH_METADATA.subarray(0, 10));
    const bad = await runCli(['attachment', 'set', 'users', 'jane', 'b.jpg', '--file', truncated], fixture.path);
    expect(bad.stdout).toContain('code: ATTACHMENT_MALFORMED');
    expect(bad.exitCode).not.toBe(0);
    expect(await commitCount(fixture)).toBe(before + 1);
  });

  it('bytes stored as given carry no metadata field', async () => {
    const fixture = await seedRepo();
    const { stdout } = await runCli(['attachment', 'set', 'users', 'jane', 'a.jpg', '--data', 'plain'], fixture.path);
    expect(stdout).toContain('bytes: 5');
    expect(stdout).not.toContain('metadata:');
    expect(stdout).not.toContain('given_bytes');
  });
});
