// A sheet's attachment policy, enforced by the core on every attachment
// write (specs/behaviors/attachments.md "Attachment policy").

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

const PLAIN = `[gitsheet]
root = 'users'
path = '\${{ slug }}'
`;
// metadata kept: these fixtures are signatures, not whole files (stripping
// has its own suite, sheet-attachment-metadata.test.ts).
const POLICY = `${PLAIN}
[gitsheet.attachments]
maxSize = 32
types = ['image/png', 'image/jpeg']
maxCount = 2
metadata = 'keep'
`;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);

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

async function refusal(p: Promise<unknown>): Promise<ValidationError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ValidationError);
  return err as ValidationError;
}

describe('attachment policy', () => {
  it('readConfig carries the parsed policy; a sheet without one has none', async () => {
    const { repo } = await seed(POLICY);
    expect((await (await repo.openSheet('users')).readConfig()).attachments).toEqual({
      maxSize: 32,
      types: ['image/png', 'image/jpeg'],
      maxCount: 2,
      metadata: 'keep',
    });
    const plain = await seed(PLAIN);
    expect((await (await plain.repo.openSheet('users')).readConfig()).attachments).toBeUndefined();
  });

  it('allows conforming attachments, in a transaction and in permissive mode', async () => {
    const { repo } = await seed(POLICY);
    await repo.transact({ message: 'a' }, async (tx) => {
      await tx.sheet('users').setAttachment('jane', 'a.png', PNG);
    });
    const users = await repo.openSheet('users');
    await users.setAttachment('jane', 'b.JPEG', JPEG);
    expect(Object.keys((await users.getAttachments('jane'))!)).toEqual(['a.png', 'b.JPEG']);
  });

  it('refuses a type by extension or by signature (415), nothing committed', async () => {
    const { fixture, repo } = await seed(POLICY);
    const tip = (await fixture.git('rev-parse', 'main')).stdout.trim();
    const users = await repo.openSheet('users');
    for (const [name, bytes, message] of [
      ['a.gif', PNG, 'a.gif: its extension gives no allowed type (allowed: image/png, image/jpeg)'],
      ['a.webp', PNG, 'a.webp: type image/webp is not allowed (allowed: image/png, image/jpeg)'],
      ['a.jpg', PNG, 'a.jpg: does not begin with the image/jpeg signature'],
    ] as const) {
      const err = await refusal(users.setAttachment('jane', name, bytes));
      expect(err.code).toBe('attachment_type_refused');
      expect(err.status).toBe(415);
      expect(err.message).toBe(`users/jane: ${message}`);
      expect(err.issues).toEqual([{ path: [name], message, source: 'attachment', code: 'types', record: 'jane' }]);
    }
    expect((await fixture.git('rev-parse', 'main')).stdout.trim()).toBe(tip);
  });

  it('refuses an oversized attachment (413)', async () => {
    const { repo } = await seed(POLICY);
    const big = Buffer.concat([PNG, Buffer.alloc(21)]);
    const err = await refusal(
      repo.transact({ message: 'big' }, async (tx) => {
        await tx.sheet('users').setAttachment('jane', 'big.png', big);
      }),
    );
    expect(err.code).toBe('attachment_too_large');
    expect(err.status).toBe(413);
    expect(err.issues[0]).toMatchObject({ code: 'maxSize', message: 'big.png: 33 bytes is over maxSize 32' });
  });

  it('refuses adding past maxCount (422) but lets existing names be replaced; the whole call or nothing', async () => {
    const { repo } = await seed(POLICY);
    const users = await repo.openSheet('users');
    await users.setAttachments('jane', { 'a.png': PNG, 'b.png': PNG });
    const err = await refusal(users.setAttachments('jane', { 'a.png': JPEG, 'c.png': PNG }));
    expect(err.code).toBe('attachment_type_refused'); // a.png's bytes are a JPEG's
    const count = await refusal(users.setAttachments('jane', { 'a.png': PNG, 'c.png': PNG }));
    expect(count.code).toBe('attachment_count_exceeded');
    expect(count.status).toBe(422);
    expect(count.issues[0]).toMatchObject({ path: ['c.png'], code: 'maxCount', message: 'record would hold 3 attachments, over maxCount 2' });
    const other = Buffer.from(PNG);
    other[11] = 14;
    await users.setAttachments('jane', { 'a.png': other, 'b.png': other });
    const got = await users.getAttachments('jane');
    expect(Object.keys(got!)).toEqual(['a.png', 'b.png']);
    expect(Buffer.compare(await got!['a.png']!.read(), other)).toBe(0);
  });

  it('a malformed policy is config_invalid at sheet open, naming the key', async () => {
    const { repo } = await seed(PLAIN);
    await repo.transact({ message: 'a malformed policy' }, async (tx) => {
      tx.writeFile('.gitsheets/users.toml', `${PLAIN}\n[gitsheet.attachments]\nmaxSize = 1\ntypes = ['image/gif']\nmaxCount = 1\n`);
    });
    const err = await repo
      .openSheet('users')
      .then((s) => s.readConfig())
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).code).toBe('config_invalid');
    expect((err as ConfigError).message).toContain('gitsheet.attachments.types has "image/gif"');
  });

  it('a policy staged in the transaction binds that transaction', async () => {
    const { repo } = await seed(PLAIN);
    const err = await refusal(
      repo.transact({ message: 'adopt a policy and attach' }, async (tx) => {
        tx.writeFile('.gitsheets/users.toml', POLICY);
        await tx.sheet('users').setAttachment('jane', 'a.gif', 'GIF89a');
      }),
    );
    expect(err.code).toBe('attachment_type_refused');
  });

  it('attachments that predate a policy stay readable; the sheet still takes record writes', async () => {
    const { repo } = await seed(PLAIN);
    await (await repo.openSheet('users')).setAttachments('jane', { 'a.gif': 'x', 'b.png': 'y', 'c.png': 'z' });
    await repo.transact({ message: 'adopt a policy' }, async (tx) => {
      tx.writeFile('.gitsheets/users.toml', POLICY);
    });
    const users = await repo.openSheet('users');
    expect(Object.keys((await users.getAttachments('jane'))!)).toEqual(['a.gif', 'b.png', 'c.png']);
    await users.upsert({ slug: 'jane', note: 'still writable' });
    await users.setAttachment('jane', 'b.png', PNG); // replacing keeps the count
    await expect(users.setAttachment('jane', 'd.png', PNG)).rejects.toMatchObject({ code: 'attachment_count_exceeded' });
    await users.deleteAttachment('jane', 'a.gif');
  });

  it('without a policy any attachment is written, as before', async () => {
    const { repo } = await seed(PLAIN);
    const users = await repo.openSheet('users');
    await users.setAttachments('jane', { 'a.gif': 'x', 'b.bin': Buffer.alloc(1024), 'c': 'z' });
    expect(Object.keys((await users.getAttachments('jane'))!)).toEqual(['a.gif', 'b.bin', 'c']);
  });
});
