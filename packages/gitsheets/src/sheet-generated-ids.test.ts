// Generated ids: specs/behaviors/generated-ids.md. The kinds, the clash rule
// and the config rules are covered in the core with a fixed clock and entropy;
// these pin the Node surface, on the real ones.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ConfigError, PathTemplateError, TransactionError, ValidationError } from './errors.js';
import { openRepo, type Repository } from './repository.js';
import { RECORD_PATH_KEY } from './sheet.js';
import { testRepo, type TestRepoHandle } from './test-helpers/test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.cleanup();
});

const NOTES = `[gitsheet]
root = 'notes'
path = '\${{ id }}'

[gitsheet.fields.id]
generate = 'microid'

[gitsheet.schema]
type = 'object'
required = ['id', 'title']

[gitsheet.schema.properties.id]
type = 'string'
`;
const PAGES = `[gitsheet]
root = 'pages'
path = '\${{ slug }}'

[gitsheet.fields.uid]
generate = 'ulid'
`;
const MICROID = /^[0-9a-hjkmnp-tv-z]{8}$/;
const ULID = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/;

/** A record's fields, without the path annotations a write result carries. */
const fieldsOf = (record: object): object => Object.fromEntries(Object.entries(record));

type Note = { id?: string; title: string; note?: string };

async function seed(files: Record<string, string> = {}): Promise<Repository> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  for (const [path, text] of Object.entries({ '.gitsheets/notes.toml': NOTES, '.gitsheets/pages.toml': PAGES, ...files })) {
    await mkdir(join(fixture.path, path, '..'), { recursive: true });
    await writeFile(join(fixture.path, path), text);
  }
  await fixture.git('add', '.');
  await fixture.git('commit', '-m', 'seed');
  return openRepo({ gitDir: fixture.gitDir });
}

describe('generated ids', () => {
  it('a create returns the full record, and upserting that is an update', async () => {
    const repo = await seed();
    const notes = await repo.openSheet<Note>('notes');
    expect((await notes.readConfig()).fields['id']).toEqual({ generate: 'microid' });

    const { path, record } = await notes.upsert({ title: 'Buy paint' });
    expect(record.id).toMatch(MICROID);
    expect(fieldsOf(record)).toEqual({ id: path, title: 'Buy paint' });
    expect((record as Record<symbol, unknown>)[RECORD_PATH_KEY]).toBe(path);
    expect(await notes.get(path)).toMatchObject(record);

    const again = await notes.upsert({ ...record, title: 'Buy primer' });
    expect(again.path).toBe(path);
    expect(await notes.count()).toBe(1);
    // An empty string is missing too, for a typed sheet that requires the field.
    expect((await notes.upsert({ id: '', title: 'B' })).record.id).toMatch(MICROID);
    // A value of the caller's own is kept.
    expect((await notes.upsert({ id: 'mine', title: 'C' })).path).toBe('mine');
    // Patch is an update: it neither draws nor loses the id.
    expect(fieldsOf((await notes.patch({ id: 'mine' }, { note: 'x' })).record)).toEqual({ id: 'mine', note: 'x', title: 'C' });
  });

  it('many records of one transaction get distinct paths, usable within it', async () => {
    const repo = await seed();
    const { value: paths } = await repo.transact({ message: 'many' }, async (tx) => {
      const sheet = tx.sheet<Note>('notes');
      const out: string[] = [];
      for (let i = 0; i < 400; i++) out.push((await sheet.upsert({ title: `n${i}` })).record.id!);
      expect(await sheet.get(out[0]!)).toMatchObject({ title: 'n0' });
      return out;
    });
    expect(new Set(paths).size).toBe(400);
    expect(await (await repo.openSheet('notes')).count()).toBe(400);
  });

  it('the consumer validator sees the filled record', async () => {
    const repo = await seed();
    const schema = z.object({ id: z.string().regex(MICROID), title: z.string() }).transform((r) => ({ ...r, note: `see ${r.id}` }));
    const notes = await repo.openSheet<Note>('notes', { validator: schema as never });
    const { path, record } = await notes.upsert({ title: 'A' });
    expect(fieldsOf(record)).toEqual({ id: path, title: 'A', note: `see ${path}` });
  });

  it('a field beside the path is filled on create and never on replace', async () => {
    const repo = await seed();
    const pages = await repo.openSheet<{ slug: string; uid?: string; v?: number }>('pages');
    const first = await pages.upsert({ slug: 'home' });
    expect(first.record.uid).toMatch(ULID);
    // A full replace that leaves the id out drops it, as for any field.
    expect(fieldsOf((await pages.upsert({ slug: 'home', v: 2 })).record)).toEqual({ slug: 'home', v: 2 });
  });

  it('preflights and path helpers do not generate', async () => {
    const repo = await seed({ '.gitsheets/loose.toml': "[gitsheet]\nroot = 'loose'\npath = '${{ id }}'\n[gitsheet.fields.id]\ngenerate = 'ulid'\n" });
    const notes = await repo.openSheet<Note>('notes');
    const loose = await repo.openSheet<Note>('loose');
    await expect(notes.willChange({ title: 'A' })).rejects.toBeInstanceOf(ValidationError);
    await expect(loose.willChange({ title: 'A' })).rejects.toBeInstanceOf(PathTemplateError);
    await expect(notes.pathForRecord({ title: 'A' })).rejects.toMatchObject({ code: 'path_render_failed' });
    await expect(notes.validateRecord({ title: 'A' })).rejects.toBeInstanceOf(ValidationError);
    expect(await notes.normalizeRecord({ title: 'A' })).toEqual({ title: 'A' });
  });

  it('generateFields fills a batch without writing, and upsert refuses one whose path was taken', async () => {
    const repo = await seed();
    const notes = await repo.openSheet<Note>('notes');
    const input: Note[] = [{ title: 'A' }, { id: 'mine', title: 'B' }, ...Array.from({ length: 300 }, (_, i) => ({ title: `n${i}` }))];
    const filled = await notes.generateFields(input);
    expect(input[0]).toEqual({ title: 'A' });
    expect(filled[0]!.generated).toEqual({ id: filled[0]!.record.id });
    expect(filled[1]).toEqual({ record: { id: 'mine', title: 'B' }, generated: {} });
    expect(new Set(filled.map((f) => f.record.id)).size).toBe(302);
    expect(await notes.count()).toBe(0);

    const { record } = filled[0]!;
    expect(await notes.willChange(record)).toMatchObject({ changed: true, path: record.id });
    await notes.upsert({ id: record.id!, title: 'took it' });
    for (const write of [() => notes.upsert(record), () => notes.upsert({ ...record, note: 'spread' })]) {
      const err = await write().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TransactionError);
      expect(err).toMatchObject({ code: 'id_generation_failed', status: 409 });
    }
    expect(await notes.get(record.id!)).toMatchObject({ title: 'took it' });
    expect((await notes.upsert(filled[2]!.record)).path).toBe(filled[2]!.record.id);

    // On a transaction's own tree, and on a sheet that generates nothing.
    await repo.transact({ message: 'x' }, async (tx) => {
      const [f] = await tx.sheet<Note>('notes').generateFields([{ title: 'T' }]);
      expect(f!.record.id).toMatch(MICROID);
    });
    const loaded = (await notes.get(record.id!))!;
    const [kept] = await notes.generateFields([loaded]);
    expect((kept!.record as Record<symbol, unknown>)[RECORD_PATH_KEY]).toBe(record.id);
  });

  it('a bad declaration fails the open, naming the field', async () => {
    const repo = await seed({
      '.gitsheets/kind.toml': "[gitsheet]\npath = '${{ id }}'\n[gitsheet.fields.id]\ngenerate = 'serial'\n",
      '.gitsheets/typed.toml': NOTES.replace("type = 'string'", "type = 'integer'"),
    });
    for (const name of ['kind', 'typed']) {
      const err = await repo.openSheet(name).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toContain('gitsheet.fields.id.generate');
    }
  });
});
