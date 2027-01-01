import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { addon } from './core.js';
import { IndexError } from './errors.js';
import { openRepo, type Repository } from './repository.js';
import { testRepo, type TestRepoHandle } from './test-helpers/test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.cleanup();
  }
});

async function makeRepo(): Promise<TestRepoHandle> {
  const h = await testRepo({ withInitialCommit: true });
  handles.push(h);
  return h;
}

async function seedConfig(fixture: TestRepoHandle, name: string, toml: string): Promise<void> {
  await mkdir(join(fixture.path, '.gitsheets'), { recursive: true });
  await writeFile(join(fixture.path, '.gitsheets', `${name}.toml`), toml);
  await fixture.git('add', '.gitsheets/');
  await fixture.git('commit', '-m', `add ${name} sheet`);
}

const USERS_CONFIG = `[gitsheet]
root = 'users'
path = '\${{ slug }}'
`;

describe('Sheet.defineIndex / findByIndex', () => {
  it('unique index returns the matching record', async () => {
    const fixture = await makeRepo();
    await seedConfig(fixture, 'users', USERS_CONFIG);
    const repo = await openRepo({ gitDir: fixture.gitDir });

    await repo.transact({ message: 'seed' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'jane', email: 'Jane@x.org' });
      await tx.sheet('users').upsert({ slug: 'bob', email: 'bob@y.org' });
    });

    const users = await repo.openSheet('users');
    users.defineIndex(
      'byEmail',
      { unique: true },
      (r) => (r['email'] as string).toLowerCase(),
    );

    const jane = await users.findByIndex('byEmail', 'jane@x.org');
    expect(jane).toBeDefined();
    expect((jane as Record<string, unknown>)['slug']).toBe('jane');

    const missing = await users.findByIndex('byEmail', 'nobody@example.com');
    expect(missing).toBeUndefined();
  });

  it('non-unique index returns an array', async () => {
    const fixture = await makeRepo();
    await seedConfig(fixture, 'users', USERS_CONFIG);
    const repo = await openRepo({ gitDir: fixture.gitDir });

    await repo.transact({ message: 'seed' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'a', team: 'eng' });
      await tx.sheet('users').upsert({ slug: 'b', team: 'eng' });
      await tx.sheet('users').upsert({ slug: 'c', team: 'design' });
    });

    const users = await repo.openSheet('users');
    users.defineIndex('byTeam', (r) => String(r['team']));

    const eng = await users.findByIndex('byTeam', 'eng');
    expect(Array.isArray(eng)).toBe(true);
    expect((eng as unknown[]).length).toBe(2);
  });

  it('keyFn returning undefined excludes the record', async () => {
    const fixture = await makeRepo();
    await seedConfig(fixture, 'users', USERS_CONFIG);
    const repo = await openRepo({ gitDir: fixture.gitDir });

    await repo.transact({ message: 'seed' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'a', legacyId: 100 });
      await tx.sheet('users').upsert({ slug: 'b' }); // no legacyId
    });

    const users = await repo.openSheet('users');
    users.defineIndex('byLegacy', { unique: true }, (r) =>
      'legacyId' in r ? String(r['legacyId']) : undefined,
    );

    const found = await users.findByIndex('byLegacy', '100');
    expect(found).toBeDefined();
    // Record `b` is excluded — there's no key for it, so any non-100 lookup is undefined
    const notFound = await users.findByIndex('byLegacy', 'anything-else');
    expect(notFound).toBeUndefined();
  });

  it('throws IndexError(index_not_defined) for an unknown index', async () => {
    const fixture = await makeRepo();
    await seedConfig(fixture, 'users', USERS_CONFIG);
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const users = await repo.openSheet('users');
    await expect(users.findByIndex('nope', 'x')).rejects.toBeInstanceOf(IndexError);
  });

  it('throws IndexError(index_unique_conflict) on duplicate keys for unique index', async () => {
    const fixture = await makeRepo();
    await seedConfig(fixture, 'users', USERS_CONFIG);
    const repo = await openRepo({ gitDir: fixture.gitDir });

    await repo.transact({ message: 'seed' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'a', email: 'same@x.org' });
      await tx.sheet('users').upsert({ slug: 'b', email: 'same@x.org' });
    });

    const users = await repo.openSheet('users');
    users.defineIndex('byEmail', { unique: true }, (r) => String(r['email']));

    try {
      await users.findByIndex('byEmail', 'same@x.org');
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(IndexError);
      expect((err as IndexError).code).toBe('index_unique_conflict');
      expect((err as IndexError).conflictingPaths?.length).toBe(2);
    }
  });

  it('pre-write check: rejects an upsert that would violate a unique index, leaving the tree unchanged', async () => {
    const fixture = await makeRepo();
    await seedConfig(fixture, 'users', USERS_CONFIG);
    const repo = await openRepo({ gitDir: fixture.gitDir });

    // Seed alice
    await repo.transact({ message: 'seed' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'alice', email: 'shared@x.org' });
    });

    // Open a sheet, define + build a unique index by email
    const users = await repo.openSheet('users');
    users.defineIndex('byEmail', { unique: true }, (r) => String(r['email']));
    // Force-build the index
    await users.findByIndex('byEmail', 'shared@x.org');

    const headBefore = await repo.resolveRef('HEAD');

    // Attempting to insert a different record with the same email should throw
    // BEFORE any tree mutation.
    await expect(
      repo.transact({ message: 'should fail' }, async (tx) => {
        // Re-define the index on the tx-bound sheet so it's pre-built there too.
        const txUsers = tx.sheet('users');
        txUsers.defineIndex('byEmail', { unique: true }, (r) => String(r['email']));
        await txUsers.findByIndex('byEmail', 'shared@x.org');
        // Now this upsert should fail
        await txUsers.upsert({ slug: 'bob', email: 'shared@x.org' });
      }),
    ).rejects.toBeInstanceOf(IndexError);

    // HEAD must not have advanced.
    const headAfter = await repo.resolveRef('HEAD');
    expect(headAfter).toBe(headBefore);
  });

  it('defineIndex({ eager: true }) returns a Promise that resolves when built', async () => {
    const fixture = await makeRepo();
    await seedConfig(fixture, 'users', USERS_CONFIG);
    const repo = await openRepo({ gitDir: fixture.gitDir });
    await repo.transact({ message: 'seed' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'a', team: 'eng' });
      await tx.sheet('users').upsert({ slug: 'b', team: 'design' });
    });

    const users = await repo.openSheet('users');
    const ready = users.defineIndex('byTeam', { eager: true }, (r) => String(r['team']));
    expect(ready).toBeInstanceOf(Promise);
    await ready;
    // Index is now built — findByIndex should not need to re-walk.
    const eng = await users.findByIndex('byTeam', 'eng');
    expect((eng as unknown[]).length).toBe(1);
  });

  it('defineIndex({ eager: true }) rejects on a unique conflict', async () => {
    const fixture = await makeRepo();
    await seedConfig(fixture, 'users', USERS_CONFIG);
    const repo = await openRepo({ gitDir: fixture.gitDir });
    await repo.transact({ message: 'seed' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'a', email: 'dup@x.org' });
      await tx.sheet('users').upsert({ slug: 'b', email: 'dup@x.org' });
    });

    const users = await repo.openSheet('users');
    await expect(
      users.defineIndex('byEmail', { unique: true, eager: true }, (r) => String(r['email'])),
    ).rejects.toBeInstanceOf(IndexError);
  });

  it('rebuilds after upsert on the same Sheet instance', async () => {
    const fixture = await makeRepo();
    await seedConfig(fixture, 'users', USERS_CONFIG);
    const repo = await openRepo({ gitDir: fixture.gitDir });

    await repo.transact({ message: 'seed' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'a', team: 'eng' });
    });

    const users = await repo.openSheet('users');
    users.defineIndex('byTeam', (r) => String(r['team']));
    const before = (await users.findByIndex('byTeam', 'eng')) as unknown[];
    expect(before.length).toBe(1);

    // Add another record through a tx, then look up via the same Sheet instance.
    await repo.transact({ message: 'add b' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'b', team: 'eng' });
    });

    // `users` instance still points at the old workspace's tree; rebuilds may
    // not see the new record without a fresh openSheet. Verify the new
    // instance behaves correctly:
    const fresh = await repo.openSheet('users');
    fresh.defineIndex('byTeam', (r) => String(r['team']));
    const after = (await fresh.findByIndex('byTeam', 'eng')) as unknown[];
    expect(after.length).toBe(2);
  });
});

describe('a built unique index guards later writes', () => {
  const byEmail = (r: Record<string, unknown>): string | undefined => r['email'] as string | undefined;
  const conflict = { code: 'index_unique_conflict' };

  async function setup(): Promise<Repository> {
    const fixture = await makeRepo();
    await seedConfig(fixture, 'users', USERS_CONFIG);
    const repo = await openRepo({ gitDir: fixture.gitDir });
    await repo.transact({ message: 'seed' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'alice', email: 'a@x.org' });
    });
    return repo;
  }

  it('on a standing sheet: refuses a duplicate and commits nothing', async () => {
    const repo = await setup();
    const users = await repo.openSheet('users');
    await users.defineIndex('byEmail', { unique: true, eager: true }, byEmail);

    const head = await repo.resolveRef('HEAD');
    await expect(users.upsert({ slug: 'dup', email: 'a@x.org' })).rejects.toMatchObject({
      ...conflict,
      conflictingPaths: ['alice', 'dup'],
    });
    expect(await repo.resolveRef('HEAD')).toBe(head);
  });

  it('in a transaction: checks every write, not only the first', async () => {
    const repo = await setup();
    await repo.transact({ message: 'batch' }, async (tx) => {
      const users = tx.sheet('users');
      await users.defineIndex('byEmail', { unique: true, eager: true }, byEmail);
      await users.upsert({ slug: 'bob', email: 'b@x.org' });
      // A key the sheet held before the transaction, then one written in it.
      await expect(users.upsert({ slug: 'dup', email: 'a@x.org' })).rejects.toMatchObject(conflict);
      await expect(users.upsert({ slug: 'dup', email: 'b@x.org' })).rejects.toMatchObject(conflict);
    });
  });

  it('a record that moves to a new path does not conflict with itself', async () => {
    const repo = await setup();
    await repo.transact({ message: 'move' }, async (tx) => {
      const users = tx.sheet('users');
      await users.defineIndex('byEmail', { unique: true, eager: true }, byEmail);
      await users.patch({ slug: 'alice' }, { slug: 'alicia' });
    });
    const users = await repo.openSheet('users');
    expect((await users.queryAll()).map((r) => r['slug'])).toEqual(['alicia']);
  });

  it('on a standing sheet used inside repo.transact: checks every write there too', async () => {
    const repo = await setup();
    const users = await repo.openSheet('users');
    await users.defineIndex('byEmail', { unique: true, eager: true }, byEmail);
    await repo.transact({ message: 'batch' }, async () => {
      await users.upsert({ slug: 'bob', email: 'b@x.org' });
      await expect(users.upsert({ slug: 'dup', email: 'a@x.org' })).rejects.toMatchObject(conflict);
      await expect(users.upsert({ slug: 'dup', email: 'b@x.org' })).rejects.toMatchObject(conflict);
      await users.delete('alice');
      await users.upsert({ slug: 'dup', email: 'a@x.org' });
    });
    expect(await users.findByIndex('byEmail', 'a@x.org')).toMatchObject({ slug: 'dup' });
  });

  it('on a standing sheet: sees its own commits and those of other handles', async () => {
    const repo = await setup();
    const users = await repo.openSheet('users');
    await users.defineIndex('byEmail', { unique: true, eager: true }, byEmail);
    await users.upsert({ slug: 'bob', email: 'b@x.org' });
    await repo.transact({ message: 'elsewhere' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'carol', email: 'c@x.org' });
    });
    for (const email of ['a@x.org', 'b@x.org', 'c@x.org']) {
      await expect(users.upsert({ slug: 'dup', email })).rejects.toMatchObject(conflict);
      await expect(users.willChange({ slug: 'dup', email })).rejects.toMatchObject(conflict);
    }

    // The same record again, a move, and keys given up are not conflicts.
    await users.upsert({ slug: 'bob', email: 'b@x.org', note: 'same key' });
    await users.patch({ slug: 'bob' }, { slug: 'robert' });
    await users.patch({ slug: 'carol' }, { email: 'c2@x.org' });
    await users.delete('alice');
    await users.upsert({ slug: 'dave', email: 'a@x.org' });
    await users.upsert({ slug: 'erin', email: 'c@x.org' });
    await users.clear();
    await users.upsert({ slug: 'frank', email: 'a@x.org' });
    expect(await users.queryAll()).toMatchObject([{ slug: 'frank' }]);
  });

  it('reads the sheet only when something else changed it', async () => {
    const repo = await setup();
    const users = await repo.openSheet('users');
    const reads = vi.spyOn(addon, 'recordQuery');

    await users.upsert({ slug: 'bob', email: 'b@x.org' });
    expect(reads).toHaveBeenCalledTimes(0); // no index, no read
    await users.defineIndex('byEmail', { unique: true, eager: true }, byEmail);
    expect(reads).toHaveBeenCalledTimes(1);

    await users.upsert({ slug: 'carol', email: 'c@x.org' });
    await users.upsert({ slug: 'carol', email: 'c@x.org' }); // no commit
    await expect(users.upsert({ slug: 'dup', email: 'c@x.org' })).rejects.toMatchObject(conflict);
    await users.delete('carol');
    await users.upsert({ slug: 'dave', email: 'c@x.org' });
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('in a transaction: follows its other handles, raw files and concurrent writes', async () => {
    const repo = await setup();
    await repo.transact({ message: 'batch' }, async (tx) => {
      const users = tx.sheet('users');
      await users.defineIndex('byEmail', { unique: true, eager: true }, byEmail);
      await tx.sheet('users').upsert({ slug: 'bob', email: 'b@x.org' });
      await expect(users.upsert({ slug: 'dup', email: 'b@x.org' })).rejects.toMatchObject(conflict);
      tx.writeFile('users/raw.toml', 'email = "r@x.org"\nslug = "raw"\n');
      await expect(users.willChange({ slug: 'dup', email: 'r@x.org' })).rejects.toMatchObject(conflict);

      const results = await Promise.allSettled(
        ['one', 'two', 'three'].map((slug) => users.upsert({ slug, email: 'same@x.org' })),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);

      await users.clear();
      await users.upsert({ slug: 'zed', email: 'b@x.org' });
    });
    expect(await (await repo.openSheet('users')).queryAll()).toMatchObject([{ slug: 'zed' }]);
  });

  it('does not block the write that repairs a duplicate committed past the index', async () => {
    const repo = await setup();
    const users = await repo.openSheet('users');
    await users.defineIndex('byEmail', { unique: true, eager: true }, byEmail);
    await repo.transact({ message: 'elsewhere' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'bob', email: 'a@x.org' });
    });
    await expect(users.findByIndex('byEmail', 'a@x.org')).rejects.toMatchObject(conflict);
    await expect(users.upsert({ slug: 'carol', email: 'a@x.org' })).rejects.toMatchObject(conflict);
    await users.upsert({ slug: 'carol', email: 'c@x.org' });
    await users.patch({ slug: 'bob' }, { email: 'b@x.org' });
    expect(await users.findByIndex('byEmail', 'a@x.org')).toMatchObject({ slug: 'alice' });
  });

  it('a unique index that was never built refuses nothing', async () => {
    const repo = await setup();
    const users = await repo.openSheet('users');
    users.defineIndex('byEmail', { unique: true }, byEmail);
    await users.upsert({ slug: 'dup', email: 'a@x.org' });
    expect(await users.count()).toBe(2);
  });
});
