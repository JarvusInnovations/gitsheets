// Unique fields (specs/behaviors/unique-fields.md): the whole-sheet check
// reports duplicates, a plain write never looks for them, and a built unique
// index refuses them. Plus the partition refresh behind the indexes
// (specs/behaviors/indexing.md "Refreshing by partition").

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { addon } from './core.js';
import { ConfigError, IndexError } from './errors.js';
import { openRepo, uniqueKey, type Repository } from './index.js';
import { testRepo, type TestRepoHandle } from './test-helpers/test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (handles.length > 0) await handles.pop()!.cleanup();
});

const ITEMS = `[gitsheet]
root = 'items'
path = '\${{ area }}/\${{ slug }}'

[gitsheet.fields.externalId]
unique = true
`;

type Item = { area: string; slug: string; externalId?: string | number; note?: string };

async function setup(records: Item[] = [], config = ITEMS): Promise<{ fixture: TestRepoHandle; repo: Repository }> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  await mkdir(join(fixture.path, '.gitsheets'), { recursive: true });
  await writeFile(join(fixture.path, '.gitsheets', 'items.toml'), config);
  await fixture.git('add', '.gitsheets/');
  await fixture.git('commit', '-m', 'add items');
  const repo = await openRepo({ gitDir: fixture.gitDir });
  if (records.length > 0) await seed(repo, records);
  return { fixture, repo };
}

async function seed(repo: Repository, records: Item[]): Promise<void> {
  await repo.transact({ message: 'seed' }, async (tx) => {
    for (const r of records) await tx.sheet<Item>('items').upsert(r);
  });
}

const conflict = { code: 'index_unique_conflict' };

describe('a field declared unique', () => {
  it('lets a plain write through with no scan; the check then reports it', async () => {
    const { repo } = await setup([{ area: 'a', slug: 'one', externalId: 'x1' }]);
    const items = await repo.openSheet<Item>('items');

    const reads = [vi.spyOn(addon, 'recordQuery'), vi.spyOn(addon, 'recordQueryPartitions'), vi.spyOn(addon, 'checkRecords')];
    await items.upsert({ area: 'b', slug: 'two', externalId: 'x1' });
    for (const read of reads) expect(read).not.toHaveBeenCalled();

    expect(await items.checkRecords()).toEqual([
      {
        path: ['externalId'],
        message: '"x1" is held by 2 records: a/one, b/two',
        source: 'unique',
        code: 'unique',
        record: 'a/one',
        value: 'x1',
        records: ['a/one', 'b/two'],
      },
    ]);
  });

  it('is checked on any ref, and in a transaction against its own tree', async () => {
    const { repo } = await setup([{ area: 'a', slug: 'one', externalId: 7 }]);
    const before = await repo.resolveRef('HEAD');
    await seed(repo, [{ area: 'b', slug: 'two', externalId: 7 }]);
    expect(await (await repo.openSheet('items', { ref: before! })).checkRecords()).toEqual([]);
    expect(await (await repo.openSheet('items')).checkRecords()).toHaveLength(1);
    await repo.transact({ message: 'repair' }, async (tx) => {
      await tx.sheet<Item>('items').upsert({ area: 'b', slug: 'two', externalId: 8 });
      expect(await tx.sheet('items').checkRecords()).toEqual([]);
    });
  });

  it('must be a boolean', async () => {
    const { repo } = await setup([], ITEMS.replace('unique = true', "unique = 'yes'"));
    await expect(repo.openSheet('items').then((s) => s.readConfig())).rejects.toThrow(ConfigError);
  });
});

describe('Sheet.defineUniqueIndexes', () => {
  it('builds an index per declared field, keyed by type', async () => {
    const { repo } = await setup([
      { area: 'a', slug: 'one', externalId: '5' },
      { area: 'a', slug: 'two', externalId: 5 },
      { area: 'a', slug: 'three' },
    ]);
    const items = await repo.openSheet<Item>('items');
    expect(await items.defineUniqueIndexes()).toEqual(['unique:externalId']);
    expect(await items.findByIndex('unique:externalId', uniqueKey('5'))).toMatchObject({ slug: 'one' });
    expect(await items.findByIndex('unique:externalId', uniqueKey(5))).toMatchObject({ slug: 'two' });
  });

  it('rejects when the sheet already holds a duplicate, and then enforces nothing', async () => {
    const { repo } = await setup([
      { area: 'a', slug: 'one', externalId: 'x' },
      { area: 'b', slug: 'two', externalId: 'x' },
    ]);
    const items = await repo.openSheet<Item>('items');
    await expect(items.defineUniqueIndexes()).rejects.toMatchObject({ ...conflict, conflictingPaths: ['a/one', 'b/two'] });
    await items.upsert({ area: 'c', slug: 'three', externalId: 'x' });
  });

  it('refuses a duplicate on every later write of a standing handle, and commits nothing', async () => {
    const { repo } = await setup([{ area: 'a', slug: 'one', externalId: 'x1' }]);
    const items = await repo.openSheet<Item>('items');
    await items.defineUniqueIndexes();
    await items.upsert({ area: 'a', slug: 'two', externalId: 'x2' });
    // Another handle commits a record this one has not read.
    await seed(repo, [{ area: 'b', slug: 'three', externalId: 'x3' }]);

    const head = await repo.resolveRef('HEAD');
    for (const externalId of ['x1', 'x2', 'x3']) {
      const dup = { area: 'z', slug: 'dup', externalId };
      await expect(items.upsert(dup)).rejects.toMatchObject(conflict);
      await expect(items.willChange(dup)).rejects.toMatchObject(conflict);
    }
    expect(await repo.resolveRef('HEAD')).toBe(head);

    // The same record again, a move, and a value given up are not conflicts.
    await items.upsert({ area: 'a', slug: 'two', externalId: 'x2', note: 'same' });
    await items.patch({ slug: 'two' }, { area: 'moved' });
    await items.delete('a/one');
    await items.upsert({ area: 'z', slug: 'new', externalId: 'x1' });
    expect(await items.checkRecords()).toEqual([]);
  });

  it('refuses a duplicate of a record written earlier in the same transaction', async () => {
    const { repo } = await setup([{ area: 'a', slug: 'one', externalId: 'x1' }]);
    await repo.transact({ message: 'batch' }, async (tx) => {
      const items = tx.sheet<Item>('items');
      await items.defineUniqueIndexes();
      await items.upsert({ area: 'b', slug: 'two', externalId: 'x2' });
      await expect(items.upsert({ area: 'b', slug: 'dup', externalId: 'x2' })).rejects.toThrow(IndexError);
      await expect(items.upsert({ area: 'b', slug: 'dup', externalId: 'x1' })).rejects.toThrow(IndexError);
      // Values given up by a change, a delete and a clear are free again.
      await items.upsert({ area: 'b', slug: 'two', externalId: 'x3' });
      await items.upsert({ area: 'b', slug: 'three', externalId: 'x2' });
      await items.delete('a/one');
      await items.upsert({ area: 'b', slug: 'four', externalId: 'x1' });
      await items.clear();
      await items.upsert({ area: 'b', slug: 'five', externalId: 'x1' });
    });
    expect(await (await repo.openSheet('items')).count()).toBe(1);
  });

  it('does not block the write that repairs a duplicate committed elsewhere', async () => {
    const { repo } = await setup([{ area: 'a', slug: 'one', externalId: 'x1' }]);
    const items = await repo.openSheet<Item>('items');
    await items.defineUniqueIndexes();
    await seed(repo, [{ area: 'b', slug: 'two', externalId: 'x1' }]);

    await expect(items.findByIndex('unique:externalId', uniqueKey('x1'))).rejects.toMatchObject(conflict);
    await items.upsert({ area: 'c', slug: 'other', externalId: 'x9' });
    await items.upsert({ area: 'b', slug: 'two', externalId: 'x2' });
    expect(await items.findByIndex('unique:externalId', uniqueKey('x1'))).toMatchObject({ slug: 'one' });
  });
});

describe('index refresh by partition', () => {
  /** The partitions each `recordQueryPartitions` call read records from. */
  function watchReads(): string[][] {
    const reads: string[][] = [];
    const real = addon.recordQueryPartitions;
    vi.spyOn(addon, 'recordQueryPartitions').mockImplementation((...args) => {
      const out = real(...args);
      reads.push(out.filter((p) => p.records != null).map((p) => p.path));
      return out;
    });
    return reads;
  }

  it('reads only the partitions that changed, and matches a fresh build', async () => {
    const { repo } = await setup([
      { area: 'a', slug: 'one', externalId: 1 },
      { area: 'b', slug: 'two', externalId: 2 },
      { area: 'c', slug: 'three', externalId: 3 },
    ]);
    const reads = watchReads();
    const items = await repo.openSheet<Item>('items');
    items.defineIndex('byNote', (r) => r.note ?? 'none');
    expect(await items.findByIndex('byNote', 'none')).toHaveLength(3);

    await seed(repo, [{ area: 'b', slug: 'four', externalId: 4, note: 'new' }]);
    expect(await items.findByIndex('byNote', 'new')).toHaveLength(1);
    // A whole partition goes away.
    await repo.transact({ message: 'drop c' }, async (tx) => tx.sheet('items').delete('c/three'));
    expect((await items.findByIndex('byNote', 'none')) as unknown[]).toHaveLength(2);
    // A commit outside the sheet changes no partition.
    await repo.transact({ message: 'elsewhere' }, async (tx) => tx.writeFile('other.txt', 'x'));
    await items.findByIndex('byNote', 'none');
    expect(reads).toEqual([['a', 'b', 'c'], ['b'], [], []]);

    const fresh = await repo.openSheet<Item>('items');
    fresh.defineIndex('byNote', (r) => r.note ?? 'none');
    expect(await items.findByIndex('byNote', 'none')).toEqual(await fresh.findByIndex('byNote', 'none'));
  });

  it('reads everything again when the sheet layout changes', async () => {
    const { repo } = await setup([{ area: 'a', slug: 'one', externalId: 1 }]);
    const items = await repo.openSheet<Item>('items');
    items.defineIndex('bySlug', { unique: true }, (r) => r.slug);
    expect(await items.findByIndex('bySlug', 'one')).toBeDefined();
    await repo.transact({ message: 'one level' }, async (tx) => {
      await tx.writeFile('.gitsheets/items.toml', ITEMS.replace('${{ area }}/', ''));
      await tx.writeFile('items/flat.toml', 'area = "a"\nslug = "flat"\n');
    });
    expect(await items.findByIndex('bySlug', 'flat')).toBeDefined();
    expect(await items.findByIndex('bySlug', 'one')).toBeUndefined();
  });
});
