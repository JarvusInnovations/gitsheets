// AXI check command — post-edit hook for agents that wrote a record directly.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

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

[gitsheet.schema]
type = 'object'
required = ['slug', 'email']

[gitsheet.schema.properties.slug]
type = 'string'
pattern = '^[a-z0-9-]+$'

[gitsheet.schema.properties.email]
type = 'string'

[gitsheet.schema.properties.name]
type = 'string'
`;

async function seedRepo(): Promise<TestRepoHandle> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  await mkdir(join(fixture.path, '.gitsheets'), { recursive: true });
  await writeFile(join(fixture.path, '.gitsheets', 'users.toml'), USERS_TOML);
  await fixture.git('add', '.gitsheets/');
  await fixture.git('commit', '-m', 'add users sheet');
  await mkdir(join(fixture.path, 'users'), { recursive: true });
  return fixture;
}

describe('check', () => {
  it('reports canonical=true when the file is already in canonical form', async () => {
    const fixture = await seedRepo();
    // Canonical TOML: keys sorted alphabetically, double-quoted strings.
    const canonical = `email = "jane@x.org"\nslug = "jane"\n`;
    const target = join(fixture.path, 'users', 'jane.toml');
    await writeFile(target, canonical, 'utf-8');

    const { stdout, exitCode } = await runCli(
      ['check', 'users', 'users/jane.toml'],
      fixture.path,
    );

    expect(exitCode).toBe(0);
    expect(stdout).toContain('result: ok');
    expect(stdout).toContain('canonical: true');
  });

  it('reports error on non-canonical file without --fix', async () => {
    const fixture = await seedRepo();
    // Non-canonical: keys reversed (slug should come after email alphabetically).
    const messy = `slug = "jane"\nemail = "jane@x.org"\n`;
    const target = join(fixture.path, 'users', 'jane.toml');
    await writeFile(target, messy, 'utf-8');

    const { stdout, exitCode } = await runCli(
      ['check', 'users', 'users/jane.toml'],
      fixture.path,
    );

    expect(exitCode).not.toBe(0);
    expect(stdout).toContain('error:');
    expect(stdout).toContain('NOT_CANONICAL');
    expect(stdout).toContain('--fix');
  });

  it('rewrites the file in canonical form when --fix is passed', async () => {
    const fixture = await seedRepo();
    const messy = `slug = "jane"\nemail = "jane@x.org"\n`;
    const target = join(fixture.path, 'users', 'jane.toml');
    await writeFile(target, messy, 'utf-8');

    const { stdout, exitCode } = await runCli(
      ['check', 'users', 'users/jane.toml', '--fix'],
      fixture.path,
    );

    expect(exitCode).toBe(0);
    expect(stdout).toContain('result: fixed');
    expect(stdout).toContain('canonical: true');

    const after = await readFile(target, 'utf-8');
    // Canonical: alphabetically sorted keys.
    expect(after.indexOf('email')).toBeLessThan(after.indexOf('slug'));
  });

  it('returns ok (not fixed) when --fix on already-canonical file', async () => {
    const fixture = await seedRepo();
    const canonical = `email = "jane@x.org"\nslug = "jane"\n`;
    const target = join(fixture.path, 'users', 'jane.toml');
    await writeFile(target, canonical, 'utf-8');

    const { stdout, exitCode } = await runCli(
      ['check', 'users', 'users/jane.toml', '--fix'],
      fixture.path,
    );

    expect(exitCode).toBe(0);
    expect(stdout).toContain('result: ok');
  });

  it('reports ValidationError code for invalid records', async () => {
    const fixture = await seedRepo();
    const invalid = `email = "jane@x.org"\nslug = "INVALID UPPERCASE"\n`;
    const target = join(fixture.path, 'users', 'jane.toml');
    await writeFile(target, invalid, 'utf-8');

    const { stdout, exitCode } = await runCli(
      ['check', 'users', 'users/jane.toml'],
      fixture.path,
    );

    expect(exitCode).not.toBe(0);
    expect(stdout).toContain('error:');
    expect(stdout).toContain('VALIDATION');
  });

  it('reports CONFIG_INVALID for unparseable files', async () => {
    const fixture = await seedRepo();
    const garbage = `this is not !!! valid TOML at all\n[ [ broken\n`;
    const target = join(fixture.path, 'users', 'jane.toml');
    await writeFile(target, garbage, 'utf-8');

    const { stdout, exitCode } = await runCli(
      ['check', 'users', 'users/jane.toml'],
      fixture.path,
    );

    expect(exitCode).not.toBe(0);
    expect(stdout).toContain('error:');
    expect(stdout).toContain('CONFIG_INVALID');
  });

  it('reports NOT_FOUND when the target file is missing', async () => {
    const fixture = await seedRepo();
    const { stdout, exitCode } = await runCli(
      ['check', 'users', 'users/never-existed.toml'],
      fixture.path,
    );
    expect(exitCode).not.toBe(0);
    expect(stdout).toContain('error:');
    expect(stdout).toContain('NOT_FOUND');
  });
});

describe('check with a schema $ref to a JSON file (#391)', () => {
  it('validates through the referenced schema file', async () => {
    const fixture = await testRepo({ withInitialCommit: true });
    handles.push(fixture);
    await mkdir(join(fixture.path, '.gitsheets', 'schemas'), { recursive: true });
    await writeFile(
      join(fixture.path, '.gitsheets', 'items.toml'),
      `[gitsheet]\nroot = 'items'\npath = '\${{ slug }}'\n\n[gitsheet.schema]\n"$ref" = './schemas/item.schema.json'\n`,
    );
    await writeFile(
      join(fixture.path, '.gitsheets', 'schemas', 'item.schema.json'),
      JSON.stringify({ type: 'object', required: ['slug'], properties: { slug: { type: 'string' }, n: { type: 'integer' } } }),
    );
    await fixture.git('add', '.gitsheets/');
    await fixture.git('commit', '-m', 'add items sheet');
    await mkdir(join(fixture.path, 'items'), { recursive: true });

    await writeFile(join(fixture.path, 'items', 'a.toml'), 'n = 1\nslug = "a"\n', 'utf-8');
    const ok = await runCli(['check', 'items', 'items/a.toml'], fixture.path);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toContain('result: ok');

    await writeFile(join(fixture.path, 'items', 'b.toml'), 'n = "x"\nslug = "b"\n', 'utf-8');
    const bad = await runCli(['check', 'items', 'items/b.toml'], fixture.path);
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stdout).not.toContain('No base URI');

    // The whole-sheet check (no file) resolves the same `$ref` from the tree.
    await fixture.git('add', 'items/');
    await fixture.git('commit', '-m', 'add items');
    const sheetCheck = await runCli(['check', 'items'], fixture.path);
    expect(sheetCheck.exitCode).toBe(1);
    expect(sheetCheck.stdout).toContain('VALIDATION_FAILED');
    expect(sheetCheck.stdout).toContain('1 issue(s) in 1 of 2 record(s) of items');
    expect(sheetCheck.stdout).toContain('b: n:');
    expect(sheetCheck.stdout).not.toContain('No base URI');
  });
});

describe('check <sheet> (no file) — committed records, schema + references', () => {
  async function seedReferences(): Promise<TestRepoHandle> {
    const fixture = await testRepo({ withInitialCommit: true });
    handles.push(fixture);
    const files: Record<string, string> = {
      '.gitsheets/orgs.toml': "[gitsheet]\nroot = 'orgs'\npath = '${{ slug }}'\n",
      '.gitsheets/datasets.toml':
        "[gitsheet]\nroot = 'datasets'\npath = '${{ slug }}'\n\n[gitsheet.fields.organization]\nreference = { sheet = 'orgs', field = 'title' }\n",
      'orgs/city.toml': 'slug = "city"\ntitle = "City"\n',
      'datasets/ok.toml': 'organization = "City"\nslug = "ok"\n',
      'datasets/old.toml': 'organization = "Gone"\nslug = "old"\n',
    };
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(fixture.path, path, '..'), { recursive: true });
      await writeFile(join(fixture.path, path), text);
    }
    await fixture.git('add', '.');
    await fixture.git('commit', '-m', 'seed');
    return fixture;
  }

  it('lists every dangling reference under VALIDATION_FAILED', async () => {
    const fixture = await seedReferences();
    const { stdout, exitCode } = await runCli(['check', 'datasets'], fixture.path);
    expect(exitCode).toBe(1);
    expect(stdout).toContain('VALIDATION_FAILED');
    expect(stdout).toContain('1 issue(s) in 1 of 2 record(s) of datasets');
    expect(stdout).toContain('old: organization: \\"Gone\\" matches no orgs record (by title)');
  });

  it('reports result: ok on a clean sheet', async () => {
    const fixture = await seedReferences();
    const { stdout, exitCode } = await runCli(['check', 'orgs'], fixture.path);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('result: ok');
    expect(stdout).toContain('records: 1');
  });

  it('rejects --fix without a file', async () => {
    const fixture = await seedReferences();
    const { stdout, exitCode } = await runCli(['check', 'datasets', '--fix'], fixture.path);
    expect(exitCode).toBe(2);
    expect(stdout).toContain('VALIDATION_ERROR');
  });

  it('a refused upsert surfaces the reference issue', async () => {
    const fixture = await seedReferences();
    const { stdout, exitCode } = await runCli(
      ['upsert', 'datasets', '--data', JSON.stringify({ slug: 'bus', organization: 'Nobody' })],
      fixture.path,
    );
    expect(exitCode).toBe(1);
    expect(stdout).toContain('VALIDATION_FAILED');
    expect(stdout).toContain('matches no orgs record (by title)');
  });

  it('the whole-sheet check reports a duplicate in a unique field', async () => {
    const fixture = await testRepo({ withInitialCommit: true });
    handles.push(fixture);
    const files: Record<string, string> = {
      '.gitsheets/items.toml': "[gitsheet]\nroot = 'items'\npath = '${{ slug }}'\n\n[gitsheet.fields.code]\nunique = true\n",
      'items/a.toml': 'code = 7\nslug = "a"\n',
      'items/b.toml': 'code = 7\nslug = "b"\n',
      'items/c.toml': 'code = "7"\nslug = "c"\n',
    };
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(fixture.path, path, '..'), { recursive: true });
      await writeFile(join(fixture.path, path), text);
    }
    await fixture.git('add', '.');
    await fixture.git('commit', '-m', 'seed');

    const res = await runCli(['check', 'items'], fixture.path);
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toContain('VALIDATION_FAILED');
    expect(res.stdout).toContain('1 issue(s) in 2 of 3 record(s) of items');
    expect(res.stdout).toContain('a: code: 7 is held by 2 records: a, b');
  });
});
