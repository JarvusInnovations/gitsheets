// repo.merge() — sheet-aware merge (specs/behaviors/merge.md, #307).

import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { ValidationError } from './errors.js';
import { openRepo, type Repository } from './repository.js';
import { testRepo, type TestRepoHandle } from './test-helpers/test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.cleanup();
  }
});

const USERS = `[gitsheet]
root = 'users'
path = '\${{ slug }}'
`;

/** main: users sheet + jane. `import`: branched off main. Returns the repo and the base commit. */
async function seed(): Promise<{ fixture: TestRepoHandle; repo: Repository; base: string }> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  await mkdir(join(fixture.path, '.gitsheets'), { recursive: true });
  await writeFile(join(fixture.path, '.gitsheets', 'users.toml'), USERS);
  await fixture.git('add', '.gitsheets/');
  await fixture.git('commit', '-m', 'add users sheet');
  const repo = await openRepo({ gitDir: fixture.gitDir });
  await repo.transact({ message: 'jane' }, async (tx) => {
    await tx.sheet('users').upsert({ slug: 'jane', email: 'jane@x.org', name: 'Jane' });
  });
  const base = (await fixture.git('rev-parse', 'main')).stdout.trim();
  await fixture.git('branch', 'import');
  return { fixture, repo, base };
}

/** Commit raw record text on a branch through tx.writeFile (raw bytes survive; no working tree involved). */
async function rawCommit(repo: Repository, branch: string, path: string, text: string | null, message: string): Promise<string> {
  const { commitHash } = await repo.transact({ message, parent: branch }, async (tx) => {
    if (text === null) tx.deleteFile(path);
    else tx.writeFile(path, text);
  });
  return commitHash!;
}

describe('repo.merge()', () => {
  it('field-merges a record changed on both sides and writes it canonically', async () => {
    const { fixture, repo, base } = await seed();
    await repo.transact({ message: 'ours: new email' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'jane', email: 'jane@new.org', name: 'Jane' });
    });
    // theirs: an old serialization — different key order, underscored int.
    const theirs = await rawCommit(repo, 'import', 'users/jane.toml', 'slug = "jane"\nname = "Jane"\nemail = "jane@x.org"\ngithubUserId = 458_494\n', 'theirs');

    const users = await repo.openSheet('users');
    const r = await repo.merge({ theirs: 'import', author: { name: 'M', email: 'm@x.org' } });
    expect(r.outcome).toBe('merged');
    expect(r.base).toBe(base);
    expect(r.theirsCommit).toBe(theirs);
    expect(r.mergedRecords).toEqual(['users/jane.toml']);
    expect(r.conflicts).toEqual([]);
    const { stdout: blob } = await fixture.git('show', `${r.commit}:users/jane.toml`);
    expect(blob).toBe('email = "jane@new.org"\ngithubUserId = 458494\nname = "Jane"\nslug = "jane"\n');
    const { stdout: parents } = await fixture.git('log', '--format=%P', '-1', r.commit!);
    expect(parents.trim().split(' ')).toEqual([r.oursCommit, theirs]);
    expect((await fixture.git('rev-parse', 'main')).stdout.trim()).toBe(r.commit);
    // Live sheets were rebound: the merged record is visible without refresh().
    expect((await users.get('jane'))?.['githubUserId']).toBe(458494);
  });

  it("reports a field conflict and writes nothing by default; prefer: 'theirs' resolves it", async () => {
    const { fixture, repo } = await seed();
    await repo.transact({ message: 'ours' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'jane', email: 'ours@x.org', name: 'Jane' });
    });
    await rawCommit(repo, 'import', 'users/jane.toml', 'email = "theirs@x.org"\nname = "Jane"\nslug = "jane"\n', 'theirs');
    const before = (await fixture.git('rev-parse', 'main')).stdout.trim();

    const r = await repo.merge({ theirs: 'import' });
    expect(r.outcome).toBe('conflict');
    expect(r.commit).toBeNull();
    expect(r.conflicts).toEqual([expect.objectContaining({ path: 'users/jane.toml', kind: 'field', field: 'email' })]);
    expect((await fixture.git('rev-parse', 'main')).stdout.trim()).toBe(before);

    const resolved = await repo.merge({ theirs: 'import', prefer: 'theirs' });
    expect(resolved.outcome).toBe('merged');
    const { stdout: blob } = await fixture.git('show', `${resolved.commit}:users/jane.toml`);
    expect(blob).toBe('email = "theirs@x.org"\nname = "Jane"\nslug = "jane"\n');
  });

  it("delete/modify: reported by default; prefer: 'theirs' keeps their modified record", async () => {
    const { fixture, repo } = await seed();
    await repo.transact({ message: 'ours deletes jane' }, async (tx) => {
      await tx.sheet('users').delete('jane');
    });
    await rawCommit(repo, 'import', 'users/jane.toml', 'email = "jane@x.org"\nname = "Jane D"\nslug = "jane"\n', 'theirs modifies');
    const r = await repo.merge({ theirs: 'import' });
    expect(r.outcome).toBe('conflict');
    expect(r.conflicts[0]).toMatchObject({ path: 'users/jane.toml', kind: 'delete-modify' });
    const resolved = await repo.merge({ theirs: 'import', prefer: 'theirs' });
    expect(resolved.outcome).toBe('merged');
    const users = await repo.openSheet('users');
    expect((await users.get('jane'))?.['name']).toBe('Jane D');
  });

  it('dry-run writes the tree and moves nothing; up-to-date and fast-forward short-circuit', async () => {
    const { fixture, repo } = await seed();
    await rawCommit(repo, 'import', 'users/bob.toml', 'slug = "bob"\n', 'theirs adds bob');
    const before = (await fixture.git('rev-parse', 'main')).stdout.trim();
    const dry = await repo.merge({ theirs: 'import', commit: false });
    expect(dry.outcome).toBe('dry-run');
    expect(dry.tree).toMatch(/^[0-9a-f]{40}$/);
    expect(dry.commit).toBeNull();
    expect((await fixture.git('rev-parse', 'main')).stdout.trim()).toBe(before);

    const ff = await repo.merge({ theirs: 'import' });
    expect(ff.outcome).toBe('fast-forward');
    expect((await fixture.git('rev-parse', 'main')).stdout.trim()).toBe(ff.commit);
    const again = await repo.merge({ theirs: 'import' });
    expect(again.outcome).toBe('up-to-date');
    expect(dry.issues).toEqual([]);
    expect(ff.issues).toEqual([]);
  });
});

describe('repo.merge() commit shape (specs/behaviors/merge.md "Merge commits")', () => {
  const ACCEPT = [
    { key: 'Action', value: 'submission.accept' },
    { key: 'Actor-Slug', value: 'jane' },
    { key: 'Subject-Type', value: 'users' },
    { key: 'Subject-Id', value: 'bob' },
    { key: 'Subject-Type', value: 'users' },
    { key: 'Subject-Id', value: 'amy' },
    { key: 'Submission-Id', value: '3f9c0a1b2d4e5f607182' },
  ];

  it('fastForward: false writes a two-parent merge commit with theirs\' tree and the trailers', async () => {
    const { fixture, repo, base } = await seed();
    const theirs = await rawCommit(repo, 'import', 'users/bob.toml', 'slug = "bob"\n', 'theirs adds bob');
    const users = await repo.openSheet('users');
    const r = await repo.merge({
      theirs: 'import',
      fastForward: false,
      message: 'Accept submission 3f9c0a1b2d4e5f607182: Add bob',
      trailers: ACCEPT,
      author: { name: 'jane', email: 'jane@noreply.invalid' },
    });
    expect(r.outcome).toBe('merged');
    expect(r.base).toBe(base);
    expect(r.mergedRecords).toEqual([]);
    expect(r.issues).toEqual([]);
    expect((await fixture.git('rev-parse', 'main')).stdout.trim()).toBe(r.commit);
    const info = await repo.readCommit(r.commit!);
    expect(info!.parents).toEqual([base, theirs]);
    expect(info!.tree).toBe((await fixture.git('rev-parse', `${theirs}^{tree}`)).stdout.trim());
    expect(info!.subject).toBe('Accept submission 3f9c0a1b2d4e5f607182: Add bob');
    expect(info!.trailers).toEqual(ACCEPT);
    expect(info!.author).toMatchObject({ name: 'jane', email: 'jane@noreply.invalid' });
    expect(info!.committer).toMatchObject({ name: 'jane', email: 'jane@noreply.invalid' });
    // The default branch moved, so live sheets rebound.
    expect(await users.get('bob')).toBeDefined();
  });

  it('fastForward: false with commit: false is a dry run with theirs\' tree; nothing moves', async () => {
    const { fixture, repo, base } = await seed();
    const theirs = await rawCommit(repo, 'import', 'users/bob.toml', 'slug = "bob"\n', 'theirs adds bob');
    const r = await repo.merge({ theirs: 'import', fastForward: false, commit: false });
    expect(r.outcome).toBe('dry-run');
    expect(r.tree).toBe((await fixture.git('rev-parse', `${theirs}^{tree}`)).stdout.trim());
    expect(r.commit).toBeNull();
    expect((await fixture.git('rev-parse', 'main')).stdout.trim()).toBe(base);
  });

  it('with no author the merge commit takes git config\'s, as a transaction does; committer defaults to author', async () => {
    const { repo } = await seed();
    await rawCommit(repo, 'import', 'users/bob.toml', 'slug = "bob"\n', 'theirs adds bob');
    const r = await repo.merge({ theirs: 'import', fastForward: false, committer: { name: 'Svc', email: 'svc@x.org' } });
    const info = await repo.readCommit(r.commit!);
    expect(info!.author).toMatchObject({ name: 'gitsheets test', email: 'test@gitsheets.local' });
    expect(info!.committer).toMatchObject({ name: 'Svc', email: 'svc@x.org' });
  });

  it('trailers on a record-level merge; the record form works too', async () => {
    const { fixture, repo } = await seed();
    await repo.transact({ message: 'ours adds amy' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'amy', email: 'amy@x.org', name: 'Amy' });
    });
    await rawCommit(repo, 'import', 'users/bob.toml', 'slug = "bob"\n', 'theirs adds bob');
    const r = await repo.merge({ theirs: 'import', trailers: { Action: 'tag.merge' } });
    expect(r.outcome).toBe('merged');
    const raw = (await fixture.git('cat-file', 'commit', r.commit!)).stdout;
    expect(raw.endsWith('\nMerge import into main\n\nAction: tag.merge\n')).toBe(true);
  });

  it('without trailers the merge message is written exactly as before', async () => {
    const { fixture, repo } = await seed();
    await repo.transact({ message: 'ours adds amy' }, async (tx) => {
      await tx.sheet('users').upsert({ slug: 'amy', email: 'amy@x.org', name: 'Amy' });
    });
    await rawCommit(repo, 'import', 'users/bob.toml', 'slug = "bob"\n', 'theirs adds bob');
    const r = await repo.merge({ theirs: 'import', message: 'no newline' });
    const raw = (await fixture.git('cat-file', 'commit', r.commit!)).stdout;
    expect(raw.endsWith('\n\nno newline')).toBe(true);
  });

  it('a malformed trailer is trailer_invalid before any merge work, whatever the outcome would be', async () => {
    const { fixture, repo, base } = await seed();
    await rawCommit(repo, 'import', 'users/bob.toml', 'slug = "bob"\n', 'theirs adds bob');
    for (const trailers of [[{ key: 'bad key', value: 'v' }], { Action: 'a\nb' }, [{ key: 'Action' }]]) {
      for (const fastForward of [true, false]) {
        await expect(repo.merge({ theirs: 'import', fastForward, trailers: trailers as never })).rejects.toMatchObject({
          code: 'trailer_invalid',
        });
      }
    }
    expect((await fixture.git('rev-parse', 'main')).stdout.trim()).toBe(base);
  });

  it('trailers on a merge that fast-forwards are unused, not an error', async () => {
    const { fixture, repo } = await seed();
    const theirs = await rawCommit(repo, 'import', 'users/bob.toml', 'slug = "bob"\n', 'theirs adds bob');
    const r = await repo.merge({ theirs: 'import', trailers: ACCEPT });
    expect(r.outcome).toBe('fast-forward');
    expect((await fixture.git('rev-parse', 'main')).stdout.trim()).toBe(theirs);
  });
});

const ORGS = `[gitsheet]
root = 'orgs'
path = '\${{ slug }}'
`;
const MEMBERS = `[gitsheet]
root = 'members'
path = '\${{ slug }}'

[gitsheet.fields.org]
reference = { sheet = 'orgs' }
`;

/** main: orgs city + septa, member jane of city; `import` branched off it. */
async function refSeed(): Promise<{ fixture: TestRepoHandle; repo: Repository; base: string }> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  const repo = await openRepo({ gitDir: fixture.gitDir });
  await repo.transact({ message: 'seed' }, async (tx) => {
    tx.writeFile('.gitsheets/orgs.toml', ORGS);
    tx.writeFile('.gitsheets/members.toml', MEMBERS);
    tx.writeFile('orgs/city.toml', 'slug = "city"\n');
    tx.writeFile('orgs/septa.toml', 'slug = "septa"\n');
    tx.writeFile('members/jane.toml', 'org = "city"\nslug = "jane"\n');
  });
  const base = (await fixture.git('rev-parse', 'main')).stdout.trim();
  await fixture.git('branch', 'import');
  return { fixture, repo, base };
}

const exec = promisify(execFile);

/** Commit `text` at `path` on `branch` with git plumbing: no gitsheets pass runs, as for a plain git commit. */
async function plumbingCommit(fixture: TestRepoHandle, branch: string, path: string, text: string, message: string): Promise<string> {
  const env = { ...process.env, GIT_INDEX_FILE: join(fixture.gitDir, 'plumbing-index') };
  const run = async (...args: string[]) => (await exec('git', args, { cwd: fixture.path, env })).stdout.trim();
  const file = join(fixture.gitDir, 'plumbing-blob');
  await writeFile(file, text);
  await run('read-tree', branch);
  const blob = await run('hash-object', '-w', file);
  await run('update-index', '--add', '--cacheinfo', `100644,${blob},${path}`);
  const tree = await run('write-tree');
  const commit = await run('commit-tree', tree, '-p', branch, '-m', message);
  await run('update-ref', `refs/heads/${branch}`, commit);
  return commit;
}

describe('repo.merge() reference pass (specs/behaviors/references.md "On merge")', () => {
  it('refuses a merge whose sides combine into a dangling reference, and moves nothing', async () => {
    const { fixture, repo } = await refSeed();
    await repo.transact({ message: 'ours drops septa' }, async (tx) => {
      await tx.sheet('orgs').delete('septa');
    });
    const ours = (await fixture.git('rev-parse', 'main')).stdout.trim();
    await repo.transact({ message: 'theirs adds bob', parent: 'import' }, async (tx) => {
      await tx.sheet('members').upsert({ slug: 'bob', org: 'septa' });
    });
    const err = await repo.merge({ theirs: 'import' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).code).toBe('reference_unresolved');
    expect((err as ValidationError).issues).toEqual([
      expect.objectContaining({ path: ['org'], source: 'reference', record: 'bob', sheet: 'members', target: 'orgs', value: 'septa' }),
    ]);
    expect((await fixture.git('rev-parse', 'main')).stdout.trim()).toBe(ours);

    const dry = await repo.merge({ theirs: 'import', commit: false });
    expect(dry.outcome).toBe('dry-run');
    expect(dry.issues).toEqual((err as ValidationError).issues);
    expect((await fixture.git('rev-parse', 'main')).stdout.trim()).toBe(ours);
  });

  it('refuses a fast-forward (and a refused one) to a tip that dangles', async () => {
    const { fixture, repo, base } = await refSeed();
    // A raw commit outside gitsheets' pass: bob names an org that never existed.
    await plumbingCommit(fixture, 'import', 'members/bob.toml', 'org = "nobody"\nslug = "bob"\n', 'raw bob');
    for (const fastForward of [true, false]) {
      await expect(repo.merge({ theirs: 'import', fastForward })).rejects.toMatchObject({ code: 'reference_unresolved' });
      expect((await fixture.git('rev-parse', 'main')).stdout.trim()).toBe(base);
    }
  });

  it('a dangling reference already on ours does not refuse an unrelated merge', async () => {
    const { fixture, repo } = await refSeed();
    await plumbingCommit(fixture, 'main', 'members/old.toml', 'org = "gone"\nslug = "old"\n', 'raw old');
    await rawCommit(repo, 'import', 'orgs/new.toml', 'slug = "new"\n', 'theirs adds an org');
    const r = await repo.merge({ theirs: 'import' });
    expect(r.outcome).toBe('merged');
    expect(r.issues).toEqual([]);
  });
});
