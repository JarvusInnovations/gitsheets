// Schema files: a `[gitsheet.schema]` `$ref` to a JSON file in the tree
// (specs/behaviors/validation.md "Schema files", #391), through every Node
// surface that compiles a sheet schema.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { main } from './cli/index.js';
import { ConfigError, ValidationError } from './errors.js';
import { openRepo } from './repository.js';
import { openStore } from './store.js';
import { testRepo, type TestRepoHandle } from './test-helpers/test-repo.js';
import { validateRecord, type StandardSchemaV1 } from './validation.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.cleanup();
});

const ITEMS = `[gitsheet]
root = 'items'
path = '\${{ slug }}'

[gitsheet.schema]
"$ref" = './schemas/item.schema.json'
`;

const ITEM_SCHEMA = JSON.stringify({
  type: 'object',
  required: ['slug'],
  properties: { slug: { type: 'string' }, n: { type: 'integer' } },
});

/** The #391 reproduction: a sheet whose whole schema is a `$ref` to a JSON file. */
async function makeRepo(opts: { schemaPath?: string; ref?: string } = {}): Promise<TestRepoHandle> {
  const h = await testRepo({ withInitialCommit: true });
  handles.push(h);
  const schemaPath = opts.schemaPath ?? '.gitsheets/schemas/item.schema.json';
  await mkdir(join(h.path, schemaPath, '..'), { recursive: true });
  await mkdir(join(h.path, '.gitsheets'), { recursive: true });
  await writeFile(join(h.path, schemaPath), ITEM_SCHEMA);
  await writeFile(
    join(h.path, '.gitsheets', 'items.toml'),
    opts.ref ? ITEMS.replace('./schemas/item.schema.json', opts.ref) : ITEMS,
  );
  await h.git('add', '-A');
  await h.git('commit', '-m', 'items sheet');
  return h;
}

function passthrough(): StandardSchemaV1<Record<string, unknown>> {
  return {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value) => ({ value: { ...(value as Record<string, unknown>), seen: true } }),
    },
  };
}

async function runCli(args: string[]): Promise<{ code: number; stderr: string }> {
  const err: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => {
    err.push(typeof c === 'string' ? c : Buffer.from(c).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { code: await main(args), stderr: err.join('') };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

describe('schema $ref to a JSON file (#391)', () => {
  it('Sheet.upsert validates through the referenced file', async () => {
    const h = await makeRepo();
    const repo = await openRepo({ gitDir: h.gitDir });
    const sheet = await repo.openSheet('items');
    await sheet.upsert({ slug: 'a', n: 1 });
    await expect(sheet.upsert({ slug: 'b', n: 'x' })).rejects.toBeInstanceOf(ValidationError);
  });

  it('resolves a ../ ref outside .gitsheets/', async () => {
    const h = await makeRepo({ schemaPath: 'schemas/item.schema.json', ref: '../schemas/item.schema.json' });
    const repo = await openRepo({ gitDir: h.gitDir });
    await (await repo.openSheet('items')).upsert({ slug: 'a' });
  });

  it('runs the JSON-Schema step of a Standard Schema validator through the file', async () => {
    const h = await makeRepo();
    const repo = await openRepo({ gitDir: h.gitDir });
    const sheet = await repo.openSheet('items', { validator: passthrough() });
    await sheet.upsert({ slug: 'a', n: 1 });
    await expect(sheet.upsert({ slug: 'b', n: 'x' })).rejects.toBeInstanceOf(ValidationError);
    await sheet.patch({ slug: 'a' }, { n: 2 });
    await expect(sheet.patch({ slug: 'a' }, { n: 'y' } as never)).rejects.toBeInstanceOf(ValidationError);
  });

  it('works for tx-bound sheets carrying a Store validator', async () => {
    const h = await makeRepo();
    const repo = await openRepo({ gitDir: h.gitDir });
    const store = await openStore(repo, { validators: { items: passthrough() } });
    await store.transact({ message: 'add' }, async (tx) => {
      await tx.items!.upsert({ slug: 'a', n: 1 });
    });
    await expect(
      store.transact({ message: 'bad' }, async (tx) => {
        await tx.items!.upsert({ slug: 'b', n: 'x' });
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('a transaction sees a schema file written earlier in it', async () => {
    const h = await makeRepo();
    const repo = await openRepo({ gitDir: h.gitDir });
    const strict = JSON.stringify({
      type: 'object',
      required: ['slug'],
      properties: { slug: { type: 'string' }, n: { type: 'string' } },
    });
    await expect(
      repo.transact({ message: 'tighten' }, async (tx) => {
        tx.writeFile('.gitsheets/schemas/item.schema.json', strict);
        await tx.sheet('items', { validator: passthrough() }).upsert({ slug: 'a', n: 1 });
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('reads the schema file from the commit, not the working directory', async () => {
    const h = await makeRepo();
    // An uncommitted loosening of the file has no effect.
    await writeFile(join(h.path, '.gitsheets/schemas/item.schema.json'), JSON.stringify({ type: 'object', required: ['slug'] }));
    const repo = await openRepo({ gitDir: h.gitDir });
    const sheet = await repo.openSheet('items');
    await expect(sheet.upsert({ slug: 'b', n: 'x' })).rejects.toBeInstanceOf(ValidationError);
  });

  it('validateRecord resolves file refs given schemaSource, and says so without it', async () => {
    const h = await makeRepo();
    const schema = { $ref: './schemas/item.schema.json' };
    const schemaSource = { gitDir: h.gitDir, treeRef: 'HEAD', configPath: '.gitsheets/items.toml' };
    await validateRecord({ record: { slug: 'a', n: 1 }, schema, schemaSource });
    await expect(
      validateRecord({ record: { slug: 'a', n: 'x' }, schema, schemaSource }),
    ).rejects.toBeInstanceOf(ValidationError);
    const err = await validateRecord({ record: { slug: 'a' }, schema }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).code).toBe('config_invalid');
    expect((err as ConfigError).message).toContain('./schemas/item.schema.json');
  });

  it('CLI upsert into the sheet succeeds', async () => {
    const h = await makeRepo();
    await writeFile(join(h.path, 'rec.json'), '{"slug":"a"}');
    const r = await runCli(['--git-dir', h.gitDir, 'upsert', 'items', join(h.path, 'rec.json')]);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
  });

  it('CLI exits non-zero when a schema file is missing', async () => {
    const h = await makeRepo({ ref: './schemas/missing.json' });
    const r = await runCli(['--git-dir', h.gitDir, 'upsert', 'items', '{"slug":"a"}']);
    expect(r.stderr).toContain('ConfigError');
    expect(r.stderr).toContain('.gitsheets/schemas/missing.json');
    expect(r.code).not.toBe(0);
  });

  it('CLI check validates a working-tree file through the referenced schema', async () => {
    const h = await makeRepo();
    await mkdir(join(h.path, 'items'), { recursive: true });
    await writeFile(join(h.path, 'items', 'a.toml'), "n = 'x'\nslug = 'a'\n");
    const r = await runCli(['--git-dir', h.gitDir, 'check', 'items', join(h.path, 'items', 'a.toml')]);
    expect(r.stderr).toContain('ValidationError');
    expect(r.code).not.toBe(0);
  });
});
