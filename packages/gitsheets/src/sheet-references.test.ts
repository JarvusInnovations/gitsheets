// References: specs/behaviors/references.md. The pass and its cases are
// covered in the core (rust/gitsheets-core/src/reference_tests.rs); these pin
// the Node surface: the typed error from a permissive write and from
// repo.transact, the issue fields, and sheet.checkRecords().

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ValidationError } from './errors.js';
import { openRepo } from './repository.js';
import { testRepo, type TestRepoHandle } from './test-helpers/test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.cleanup();
  }
});

const FILES: Record<string, string> = {
  '.gitsheets/orgs.toml': "[gitsheet]\nroot = 'orgs'\npath = '${{ slug }}'\n",
  '.gitsheets/datasets.toml':
    "[gitsheet]\nroot = 'datasets'\npath = '${{ slug }}'\n\n[gitsheet.fields.organization]\nreference = { sheet = 'orgs', field = 'title' }\n\n[gitsheet.fields.category]\nreference = { sheet = 'cats' }\n",
  '.gitsheets/cats.toml': "[gitsheet]\nroot = 'cats'\npath = '${{ slug }}'\n",
  'orgs/city.toml': 'slug = "city"\ntitle = "City of Philadelphia"\n',
  'cats/environment.toml': 'slug = "environment"\n',
  'datasets/trees.toml': 'category = ["environment"]\norganization = "City of Philadelphia"\nslug = "trees"\n',
};

async function seed(extra: Record<string, string> = {}): Promise<TestRepoHandle> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  for (const [path, text] of Object.entries({ ...FILES, ...extra })) {
    await mkdir(join(fixture.path, path, '..'), { recursive: true });
    await writeFile(join(fixture.path, path), text);
  }
  await fixture.git('add', '.');
  await fixture.git('commit', '-m', 'seed');
  return fixture;
}

describe('references', () => {
  it('refuses a permissive upsert whose reference resolves to nothing, naming field, value and target', async () => {
    const fixture = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const datasets = await repo.openSheet('datasets');
    const err = await datasets
      .upsert({ slug: 'bus', organization: 'City of Philly', category: ['environment'] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    const v = err as ValidationError;
    expect(v.code).toBe('reference_unresolved');
    expect(v.status).toBe(422);
    expect(v.message).toBe('datasets/bus: organization: "City of Philly" matches no orgs record (by title)');
    expect(v.issues).toEqual([
      {
        path: ['organization'],
        message: '"City of Philly" matches no orgs record (by title)',
        source: 'reference',
        code: 'reference',
        record: 'bus',
        sheet: 'datasets',
        target: 'orgs',
        value: 'City of Philly',
      },
    ]);
    expect(await datasets.queryFirst({ slug: 'bus' })).toBeUndefined();
  });

  it('commits a target and its referrer created in one transaction, and refuses deleting a target in use', async () => {
    const fixture = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const result = await repo.transact({ message: 'add patco' }, async (tx) => {
      await tx.sheet('datasets').upsert({ slug: 'rail', organization: 'PATCO', category: ['environment'] });
      await tx.sheet('orgs').upsert({ slug: 'patco', title: 'PATCO' });
    });
    expect(result.commitHash).toMatch(/^[0-9a-f]{40}$/);

    const err = await repo
      .transact({ message: 'drop environment' }, async (tx) => {
        await tx.sheet('cats').delete('environment');
      })
      .catch((e: unknown) => e);
    expect((err as ValidationError).code).toBe('reference_unresolved');
    expect((err as ValidationError).issues.map((i) => [i.record, i.path.join('.'), i.value])).toEqual([
      ['rail', 'category.0', 'environment'],
      ['trees', 'category.0', 'environment'],
    ]);
  });

  it('checkRecords reports dangling references in existing data and writes nothing', async () => {
    const fixture = await seed({
      'datasets/old.toml': 'category = ["environment", "health"]\norganization = "Gone"\nslug = "old"\n',
    });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const datasets = await repo.openSheet('datasets');
    const issues = await datasets.checkRecords();
    expect(issues.map((i) => `${i.record}: ${i.path.join('.')}: ${i.message}`)).toEqual([
      'old: category.1: "health" matches no cats record (by key)',
      'old: organization: "Gone" matches no orgs record (by title)',
    ]);
    // Untouched dangling records do not block other writes.
    await datasets.upsert({ slug: 'new', organization: 'City of Philadelphia', category: [] });
    expect(await (await repo.openSheet('orgs')).checkRecords()).toEqual([]);
  });

  it('checkRecords on a transaction-bound sheet sees the staged tree', async () => {
    const fixture = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    let issues: unknown[] = [];
    await repo
      .transact({ message: 'peek' }, async (tx) => {
        await tx.sheet('orgs').delete('city');
        issues = await tx.sheet('datasets').checkRecords();
        throw new Error('abort');
      })
      .catch(() => undefined);
    expect(issues).toHaveLength(1);
  });

  it('exposes the declaration on the parsed config', async () => {
    const fixture = await seed();
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const config = await (await repo.openSheet('datasets')).readConfig();
    expect(config.fields['organization']?.reference).toEqual({ sheet: 'orgs', field: 'title' });
    expect(config.fields['category']?.reference).toEqual({ sheet: 'cats' });
  });
});

// References alongside a schema held in a JSON file (`$ref`, validation.md
// "Schema files"): both checks see the same tree.
describe('references with a $ref schema file', () => {
  const REF_FILES: Record<string, string> = {
    '.gitsheets/schemas/dataset.schema.json': JSON.stringify({
      type: 'object',
      required: ['slug', 'organization'],
      properties: { slug: { type: 'string' }, organization: { type: 'string' }, year: { type: 'integer' } },
    }),
    '.gitsheets/datasets.toml':
      "[gitsheet]\nroot = 'datasets'\npath = '${{ slug }}'\n\n[gitsheet.fields.organization]\nreference = { sheet = 'orgs', field = 'title' }\n\n[gitsheet.schema]\n\"$ref\" = './schemas/dataset.schema.json'\n",
  };

  it('checkRecords validates through the schema file and resolves references, standing and tx-bound', async () => {
    const fixture = await seed({
      ...REF_FILES,
      'datasets/trees.toml': 'organization = "City of Philadelphia"\nslug = "trees"\n',
      'datasets/bad.toml': 'organization = "Gone"\nslug = "bad"\nyear = "1999"\n',
    });
    const repo = await openRepo({ gitDir: fixture.gitDir });
    const summary = (issues: { record?: string; path: string[]; source: string }[]) =>
      issues.map((i) => `${i.record}:${i.path.join('.')}:${i.source}`);
    const expected = ['bad:year:json-schema', 'bad:organization:reference'];
    expect(summary(await (await repo.openSheet('datasets')).checkRecords())).toEqual(expected);
    let txIssues: { record?: string; path: string[]; source: string }[] = [];
    await repo.transact({ message: 'peek' }, async (tx) => {
      txIssues = await tx.sheet('datasets').checkRecords();
    });
    expect(summary(txIssues)).toEqual(expected);
  });

  it('a tx-bound write is shape-checked through the file and reference-checked at commit, in one transaction', async () => {
    const fixture = await seed(REF_FILES);
    const repo = await openRepo({ gitDir: fixture.gitDir });

    // Target and referrer together: both checks pass.
    const ok = await repo.transact({ message: 'add' }, async (tx) => {
      await tx.sheet('orgs').upsert({ slug: 'patco', title: 'PATCO' });
      await tx.sheet('datasets').upsert({ slug: 'rail', organization: 'PATCO', year: 2020 });
    });
    expect(ok.commitHash).toMatch(/^[0-9a-f]{40}$/);

    // The schema file's shape rule fails the write itself.
    const shape = await repo
      .transact({ message: 'bad shape' }, async (tx) => {
        await tx.sheet('datasets').upsert({ slug: 'bus', organization: 'PATCO', year: 'soon' });
      })
      .catch((e: unknown) => e);
    expect((shape as ValidationError).code).toBe('validation_failed');

    // Shape-valid but dangling: refused at commit.
    const dangling = await repo
      .transact({ message: 'dangling' }, async (tx) => {
        await tx.sheet('datasets').upsert({ slug: 'bus', organization: 'Nobody', year: 2021 });
      })
      .catch((e: unknown) => e);
    expect((dangling as ValidationError).code).toBe('reference_unresolved');

    // A schema file written earlier in the same transaction governs the write,
    // and the reference pass still runs on the result.
    const tightened = JSON.stringify({
      type: 'object',
      required: ['slug', 'organization', 'year'],
      properties: { slug: { type: 'string' }, organization: { type: 'string' }, year: { type: 'integer' } },
    });
    const missingYear = await repo
      .transact({ message: 'tighten' }, async (tx) => {
        tx.writeFile('.gitsheets/schemas/dataset.schema.json', tightened);
        await tx.sheet('datasets').upsert({ slug: 'bus', organization: 'PATCO' });
      })
      .catch((e: unknown) => e);
    expect((missingYear as ValidationError).code).toBe('validation_failed');
  });
});
