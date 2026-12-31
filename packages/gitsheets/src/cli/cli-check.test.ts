// CLI `check` command — validate + (optionally) normalize a record file in
// the working tree without committing.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { main } from './index.js';
import { testRepo, type TestRepoHandle } from '../test-helpers/test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.cleanup();
  }
});

const USERS_CONFIG_WITH_SCHEMA = `[gitsheet]
root = 'users'
path = '\${{ slug }}'

[gitsheet.schema]
type = 'object'
required = ['slug', 'email']

[gitsheet.schema.properties.slug]
type = 'string'
minLength = 1

[gitsheet.schema.properties.email]
type = 'string'
format = 'email'
`;

async function seedRepo(): Promise<TestRepoHandle> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  await mkdir(join(fixture.path, '.gitsheets'), { recursive: true });
  await writeFile(join(fixture.path, '.gitsheets', 'users.toml'), USERS_CONFIG_WITH_SCHEMA);
  await fixture.git('add', '.gitsheets/');
  await fixture.git('commit', '-m', 'add users sheet');
  return fixture;
}

function captureStreams(): { restore: () => { stdout: string; stderr: string } } {
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  process.stdout.write = ((c: string | Uint8Array): boolean => {
    outChunks.push(typeof c === 'string' ? c : Buffer.from(c).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array): boolean => {
    errChunks.push(typeof c === 'string' ? c : Buffer.from(c).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;
  return {
    restore: () => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
      return { stdout: outChunks.join(''), stderr: errChunks.join('') };
    },
  };
}

describe('CLI check', () => {
  it('exits 0 with `ok` when the file is already canonical', async () => {
    const fixture = await seedRepo();
    const recordPath = join(fixture.path, 'users', 'jane.toml');
    await mkdir(join(fixture.path, 'users'), { recursive: true });
    // Deep-sorted, two-spaces-after-marker normalized form
    await writeFile(recordPath, 'email = "jane@x.org"\nslug = "jane"\n');

    const cap = captureStreams();
    const code = await main(['--git-dir', fixture.gitDir, 'check', 'users', recordPath]);
    const { stdout } = cap.restore();
    expect(code).toBe(0);
    expect(stdout).toContain('ok');
  });

  it('exits 1 when the file is parseable + valid but not canonical', async () => {
    const fixture = await seedRepo();
    const recordPath = join(fixture.path, 'users', 'jane.toml');
    await mkdir(join(fixture.path, 'users'), { recursive: true });
    // Keys are not deep-sorted (slug before email) → not canonical
    await writeFile(recordPath, 'slug = "jane"\nemail = "jane@x.org"\n');

    const cap = captureStreams();
    const code = await main(['--git-dir', fixture.gitDir, 'check', 'users', recordPath]);
    const { stderr } = cap.restore();
    expect(code).toBe(1);
    // Exactly the one line: exit 1 comes back through main, not process.exit (#403).
    expect(stderr).toBe(`gitsheets check: ${recordPath} is not in canonical form. Run with --fix to rewrite.\n`);
  });

  it('--fix rewrites the file to canonical form and exits 0', async () => {
    const fixture = await seedRepo();
    const recordPath = join(fixture.path, 'users', 'jane.toml');
    await mkdir(join(fixture.path, 'users'), { recursive: true });
    await writeFile(recordPath, 'slug = "jane"\nemail = "jane@x.org"\n');

    const cap = captureStreams();
    const code = await main([
      '--git-dir',
      fixture.gitDir,
      'check',
      'users',
      recordPath,
      '--fix',
    ]);
    const { stdout } = cap.restore();
    expect(code).toBe(0);
    expect(stdout).toContain('fixed');

    const after = await readFile(recordPath, 'utf8');
    // Canonical = deep-sorted keys (alphabetical: email before slug)
    expect(after).toBe('email = "jane@x.org"\nslug = "jane"\n');
  });

  it('exits 22 (ValidationError) on schema failure', async () => {
    const fixture = await seedRepo();
    const recordPath = join(fixture.path, 'users', 'jane.toml');
    await mkdir(join(fixture.path, 'users'), { recursive: true });
    await writeFile(recordPath, 'slug = "jane"\nemail = "not-an-email"\n');

    const cap = captureStreams();
    let code: number;
    try {
      code = await main(['--git-dir', fixture.gitDir, 'check', 'users', recordPath]);
    } catch {
      code = 99;
    }
    cap.restore();
    expect(code).toBe(22);
  });

  it('exits 64 (ConfigError) when the file fails to parse as TOML', async () => {
    const fixture = await seedRepo();
    const recordPath = join(fixture.path, 'users', 'jane.toml');
    await mkdir(join(fixture.path, 'users'), { recursive: true });
    await writeFile(recordPath, 'this is not valid toml = =');

    const cap = captureStreams();
    let code: number;
    try {
      code = await main(['--git-dir', fixture.gitDir, 'check', 'users', recordPath]);
    } catch {
      code = 99;
    }
    cap.restore();
    expect(code).toBe(64);
  });

  it('works on a markdown sheet (normalizes the body via markdownlint --fix)', async () => {
    const fixture = await testRepo({ withInitialCommit: true });
    handles.push(fixture);
    await mkdir(join(fixture.path, '.gitsheets'), { recursive: true });
    await writeFile(
      join(fixture.path, '.gitsheets', 'posts.toml'),
      `[gitsheet]
root = 'posts'
path = '\${{ slug }}'

[gitsheet.format]
type = 'markdown'
body = 'body'
`,
    );
    await fixture.git('add', '.gitsheets/');
    await fixture.git('commit', '-m', 'add posts sheet');

    const recordPath = join(fixture.path, 'posts', 'hello.md');
    await mkdir(join(fixture.path, 'posts'), { recursive: true });
    // Two-space list marker — the native dprint formatter normalizes it on --fix
    await writeFile(
      recordPath,
      '+++\nslug = "hello"\n+++\n\n* item one\n*  item two\n',
    );

    const cap = captureStreams();
    const code = await main([
      '--git-dir',
      fixture.gitDir,
      'check',
      'posts',
      recordPath,
      '--fix',
    ]);
    cap.restore();
    expect(code).toBe(0);

    const after = await readFile(recordPath, 'utf8');
    expect(after).toContain('- item one\n- item two');
    expect(after).not.toContain('*  item two');
  });

  it('accepts a relative file path', async () => {
    const fixture = await seedRepo();
    await mkdir(join(fixture.path, 'users'), { recursive: true });
    await writeFile(
      join(fixture.path, 'users', 'jane.toml'),
      'email = "jane@x.org"\nslug = "jane"\n',
    );

    const cwd = process.cwd();
    process.chdir(fixture.path);
    try {
      const cap = captureStreams();
      const code = await main([
        '--git-dir',
        fixture.gitDir,
        'check',
        'users',
        'users/jane.toml',
      ]);
      cap.restore();
      expect(code).toBe(0);
    } finally {
      process.chdir(cwd);
    }
  });
});

describe('CLI check <sheet> (no file) — committed records, schema + references', () => {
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

  it('prints one line per dangling reference and exits 22', async () => {
    const fixture = await seedReferences();
    const cap = captureStreams();
    const code = await main(['--git-dir', fixture.gitDir, 'check', 'datasets']);
    const { stdout, stderr } = cap.restore();
    expect(code).toBe(22);
    expect(stdout).toBe('old: organization: "Gone" matches no orgs record (by title)\n');
    expect(stderr).toContain('check: 1 issue(s) in 1 record(s) of datasets');
  });

  it('reports a duplicate in a unique field, at the default branch and at --ref', async () => {
    const fixture = await seedReferences();
    await fixture.git('tag', 'before');
    await writeFile(
      join(fixture.path, '.gitsheets', 'orgs.toml'),
      "[gitsheet]\nroot = 'orgs'\npath = '${{ slug }}'\n\n[gitsheet.fields.title]\nunique = true\n",
    );
    await writeFile(join(fixture.path, 'orgs', 'city2.toml'), 'slug = "city2"\ntitle = "City"\n');
    await fixture.git('add', '.');
    await fixture.git('commit', '-m', 'duplicate');

    let cap = captureStreams();
    expect(await main(['--git-dir', fixture.gitDir, 'check', 'orgs'])).toBe(22);
    const { stdout, stderr } = cap.restore();
    expect(stdout).toBe('city: title: "City" is held by 2 records: city, city2\n');
    expect(stderr).toContain('check: 1 issue(s) in 2 record(s) of orgs');

    cap = captureStreams();
    expect(await main(['--git-dir', fixture.gitDir, '--ref', 'before', 'check', 'orgs'])).toBe(0);
    cap.restore();
  });

  it('exits 0 with no output on a clean sheet', async () => {
    const fixture = await seedReferences();
    const cap = captureStreams();
    const code = await main(['--git-dir', fixture.gitDir, 'check', 'orgs']);
    const { stdout } = cap.restore();
    expect(code).toBe(0);
    expect(stdout).toBe('');
  });

  it('a refused upsert prints the reference issue with its record', async () => {
    const fixture = await seedReferences();
    const input = join(fixture.path, 'bus.json');
    await writeFile(input, JSON.stringify({ slug: 'bus', organization: 'Nobody' }));
    const cap = captureStreams();
    const code = await main(['--git-dir', fixture.gitDir, 'upsert', 'datasets', input]);
    const { stderr } = cap.restore();
    expect(code).toBe(22);
    expect(stderr).toContain('code:   reference_unresolved');
    expect(stderr).toContain(
      'issue:  organization: "Nobody" matches no orgs record (by title) (reference) [datasets/bus]',
    );
  });
});

describe('CLI check argument handling (file vs. whole sheet)', () => {
  async function seedRef(): Promise<TestRepoHandle> {
    const fixture = await testRepo({ withInitialCommit: true });
    handles.push(fixture);
    const files: Record<string, string> = {
      '.gitsheets/schemas/item.schema.json': JSON.stringify({
        type: 'object',
        required: ['slug'],
        properties: { slug: { type: 'string' }, n: { type: 'integer' } },
      }),
      '.gitsheets/items.toml': "[gitsheet]\nroot = 'items'\npath = '${{ slug }}'\n\n[gitsheet.schema]\n\"$ref\" = './schemas/item.schema.json'\n",
      'items/a.toml': 'n = 1\nslug = "a"\n',
      'items/b.toml': 'n = "x"\nslug = "b"\n',
    };
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(fixture.path, path, '..'), { recursive: true });
      await writeFile(join(fixture.path, path), text);
    }
    await fixture.git('add', '.');
    await fixture.git('commit', '-m', 'seed');
    return fixture;
  }

  it('check <sheet> validates committed records through a $ref schema file', async () => {
    const fixture = await seedRef();
    const cap = captureStreams();
    const code = await main(['--git-dir', fixture.gitDir, 'check', 'items']);
    const { stdout } = cap.restore();
    expect(code).toBe(22);
    expect(stdout).toMatch(/^b: n: /);
    expect(stdout.trim().split('\n')).toHaveLength(1);
  });

  it('check <sheet> <file> still checks one working-tree file through the same schema', async () => {
    const fixture = await seedRef();
    const cap = captureStreams();
    const code = await main(['--git-dir', fixture.gitDir, 'check', 'items', join(fixture.path, 'items', 'a.toml')]);
    const { stdout } = cap.restore();
    expect(code).toBe(0);
    expect(stdout).toContain('ok');
  });

  it('check <sheet> --fix without a file is a usage error', async () => {
    const fixture = await seedRef();
    const cap = captureStreams();
    const code = await main(['--git-dir', fixture.gitDir, 'check', 'items', '--fix']);
    const { stderr } = cap.restore();
    expect(code).toBe(2);
    expect(stderr).toContain('check --fix needs a file');
  });
});
