// Record titles through the library: specs/behaviors/titles.md. The fallback
// and rendering rules have unit tests in the core (`title.rs`); these cover
// the Sheet methods, the index, config errors and messages.

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { addon } from './core.js';
import { ConfigError, IndexError, PathTemplateError, ValidationError } from './errors.js';
import { Template } from './path-template/index.js';
import { openRepo, type Repository } from './repository.js';
import { RECORD_PATH_KEY } from './sheet.js';
import { testRepo, type TestRepoHandle } from './test-helpers/test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (handles.length > 0) await handles.pop()!.cleanup();
});

const STAFF = `[gitsheet]
root = 'staff'
path = '\${{ slug }}'
title = '\${{ last_name }}, \${{ first_name }}'

[gitsheet.schema]
type = 'object'
required = ['slug']
[gitsheet.schema.properties]
slug = { type = 'string' }
first_name = { type = 'string' }
last_name = { type = 'string' }
phone = { type = 'string', pattern = '^[0-9]{4}$' }
`;
const NOTES = `[gitsheet]
root = 'notes'
path = '\${{ slug }}'
[gitsheet.format]
type = 'markdown'
body = 'body'
`;
const SEED = {
  '.gitsheets/staff.toml': STAFF,
  '.gitsheets/notes.toml': NOTES,
  'staff/ihollow.toml': 'first_name = "Ines"\nlast_name = "Hollowbrook"\nslug = "ihollow"\n',
  'staff/temp.toml': 'last_name = "Marsh"\nslug = "temp"\n',
  'notes/opens.md': '+++\nslug = "opens"\n+++\n\n# Opening day\n\nText.\n',
  'notes/later.md': '+++\nslug = "later"\n+++\n\nText first.\n\n# A section\n',
};

async function seed(files: Record<string, string> = SEED): Promise<{ repo: Repository; commit: (files: Record<string, string>) => Promise<void> }> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  const commit = async (more: Record<string, string>): Promise<void> => {
    for (const [path, text] of Object.entries(more)) {
      await mkdir(dirname(join(fixture.path, path)), { recursive: true });
      await writeFile(join(fixture.path, path), text);
    }
    await fixture.git('add', '.');
    await fixture.git('commit', '-m', 'files');
  };
  await commit(files);
  return { repo: await openRepo({ gitDir: fixture.gitDir }), commit };
}

describe('Sheet.titleOf', () => {
  it('takes the template, then an opening heading, then the key, and says which', async () => {
    const { repo } = await seed();
    const staff = await repo.openSheet('staff');
    const notes = await repo.openSheet('notes');
    expect(await staff.titleOf((await staff.get('ihollow'))!)).toEqual({ title: 'Hollowbrook, Ines', source: 'template' });
    expect(await staff.titleOf((await staff.get('temp'))!)).toEqual({ title: 'temp', source: 'key' });
    expect(await notes.titleOf((await notes.get('opens'))!)).toEqual({ title: 'Opening day', source: 'heading' });
    expect(await notes.titleOf((await notes.get('later'))!)).toEqual({ title: 'later', source: 'key' });
  });

  it('reads the body of a record that came without it', async () => {
    const { repo } = await seed();
    const notes = await repo.openSheet('notes');
    const bare = (await notes.get('opens', { withBody: false }))!;
    expect(bare).not.toHaveProperty('body');
    expect(await notes.titleOf(bare)).toEqual({ title: 'Opening day', source: 'heading' });
  });

  it('a body that cannot be read leaves the key', async () => {
    const { repo } = await seed({ ...SEED, 'notes/broken.md': '+++\nnot toml\n+++\n\n# Heading\n' });
    const notes = await repo.openSheet('notes');
    const bare = { slug: 'broken', [RECORD_PATH_KEY]: 'broken' };
    expect(await notes.titleOf(bare)).toEqual({ title: 'broken', source: 'key' });
  });

  it('titles a record that is not stored, and fails as the path does when only the key is left', async () => {
    const { repo } = await seed();
    const staff = await repo.openSheet('staff');
    expect(await staff.titleOf({ first_name: 'Ada', last_name: 'Pell' })).toEqual({ title: 'Pell, Ada', source: 'template' });
    expect(await staff.titleOf({ slug: 'new' })).toEqual({ title: 'new', source: 'key' });
    await expect(staff.titleOf({})).rejects.toBeInstanceOf(PathTemplateError);
    await expect(staff.titleOf({ slug: 'x', f: () => 1 })).rejects.toBeInstanceOf(PathTemplateError);
  });

  it("renders every expression to the text path renders", async () => {
    const record = { slug: 'a', n: 1.5, big: 2 ** 63, on: true, name: 'Mixed Case', at: new Date('2026-03-09T23:30:00Z'), deep: { x: 'y' } };
    for (const template of [
      '${{ slug }}-${{ n }}',
      '${{ big }}',
      '${{ on }}',
      '${{ name.toLowerCase().replace(/ /g, "-") }}',
      '${{ at: YYYY/MM/DD }}',
      '${{ at: YYYY/WW }}/${{ slug }}',
      '${{ at.getHours() }}',
      '${{ deep.x + n }}',
    ]) {
      const { repo } = await seed({ '.gitsheets/s.toml': `[gitsheet]\npath = '\${{ slug }}'\ntitle = '''${template}'''\n` });
      const title = await (await repo.openSheet('s')).titleOf(record);
      expect(title, template).toEqual({ title: Template.fromString(template).render(record), source: 'template' });
    }
  });
});

describe('Sheet.titleFields', () => {
  it('lists the fields in template order, and none without a template', async () => {
    const { repo } = await seed();
    expect(await (await repo.openSheet('staff')).titleFields()).toEqual(['last_name', 'first_name']);
    expect(await (await repo.openSheet('notes')).titleFields()).toEqual([]);
  });
});

describe('Sheet.titles', () => {
  const blobsRead = (spy: { mock: { results: Array<{ value: unknown }> } }): string[] =>
    (spy.mock.results.at(-1)!.value as Array<{ path: string; title?: unknown }>).filter((e) => e.title != null).map((e) => e.path);

  it('gives every title by key', async () => {
    const { repo } = await seed();
    expect([...(await (await repo.openSheet('staff')).titles())]).toEqual([
      ['ihollow', { title: 'Hollowbrook, Ines', source: 'template' }],
      ['temp', { title: 'temp', source: 'key' }],
    ]);
    expect([...(await (await repo.openSheet('notes')).titles())]).toEqual([
      ['later', { title: 'later', source: 'key' }],
      ['opens', { title: 'Opening day', source: 'heading' }],
    ]);
  });

  it('a record that does not parse has its key, and the others their titles', async () => {
    const { repo } = await seed({ ...SEED, 'staff/broken.toml': 'not toml\n', 'notes/broken.md': '+++\nnot toml\n+++\n\n# Heading\n' });
    const staff = await (await repo.openSheet('staff')).titles();
    expect(staff.get('broken')).toEqual({ title: 'broken', source: 'key' });
    expect(staff.get('ihollow')!.title).toBe('Hollowbrook, Ines');
    const notes = await (await repo.openSheet('notes')).titles();
    expect([notes.get('broken')!.source, notes.get('opens')!.title]).toEqual(['key', 'Opening day']);
  });

  it('does nothing when nothing moved, and reads only the records a commit changed', async () => {
    const { repo } = await seed();
    const staff = await repo.openSheet('staff');
    const spy = vi.spyOn(addon, 'recordTitles');
    const first = await staff.titles();
    expect(blobsRead(spy)).toEqual(['ihollow', 'temp']);
    expect(await staff.titles()).toBe(first);
    expect(spy).toHaveBeenCalledTimes(1);

    await staff.upsert({ slug: 'temp', first_name: 'Wren', last_name: 'Marsh' });
    const second = await staff.titles();
    expect(blobsRead(spy)).toEqual(['temp']);
    expect(second.get('temp')).toEqual({ title: 'Marsh, Wren', source: 'template' });
    expect(second.get('ihollow')).toEqual(first.get('ihollow'));
    expect(first.get('temp')!.title).toBe('temp'); // the earlier map stands

    await staff.delete('temp');
    expect([...(await staff.titles()).keys()]).toEqual(['ihollow']);
    expect(blobsRead(spy)).toEqual([]);
  });

  it('makes every title again when the config changes, though no record did', async () => {
    const { repo, commit } = await seed();
    const staff = await repo.openSheet('staff');
    await staff.titles();
    const spy = vi.spyOn(addon, 'recordTitles');
    await commit({ '.gitsheets/staff.toml': STAFF.replace(/^title = .*$/m, "title = '${{ last_name.toUpperCase() }}'") });
    await staff.refresh();
    expect([...(await staff.titles()).values()].map((t) => t.title)).toEqual(['HOLLOWBROOK', 'MARSH']);
    expect(blobsRead(spy)).toEqual(['ihollow', 'temp']);
  });

  it("follows a transaction's own writes", async () => {
    const { repo } = await seed();
    await repo.transact({ message: 'x' }, async (tx) => {
      const staff = tx.sheet('staff');
      expect((await staff.titles()).get('temp')!.source).toBe('key');
      await staff.upsert({ slug: 'temp', first_name: 'Wren', last_name: 'Marsh' });
      expect((await staff.titles()).get('temp')!.title).toBe('Marsh, Wren');
      expect((await staff.titles()).get('ihollow')!.title).toBe('Hollowbrook, Ines');
    });
  });

  it("titles a rollup sheet's records, which may be no stored blob", async () => {
    const { repo } = await seed({
      '.gitsheets/visits.toml': "[gitsheet]\nroot = 'visits'\npath = '${{ day: YYYY/MM }}/${{ slug }}'\n",
      '.gitsheets/monthly.toml':
        "[gitsheet]\nroot = 'monthly'\npath = '${{ day: YYYY/MM }}'\ntitle = '${{ n }} visits'\n[gitsheet.rollup]\nfrom = 'visits'\n[gitsheet.rollup.aggregates]\nn = { count = true }\n",
      'visits/2026/03/a.toml': 'day = 2026-03-09\nslug = "a"\n',
    });
    expect([...(await (await repo.openSheet('monthly')).titles())]).toEqual([['2026/03', { title: '1 visits', source: 'template' }]]);
  });

  it('two records may share a title, and each keeps its own key when they share bytes', async () => {
    const same = 'last_name = "Marsh"\n';
    const { repo } = await seed({
      '.gitsheets/s.toml': "[gitsheet]\nroot = 's'\npath = '${{ slug }}'\ntitle = '${{ first_name }}'\n",
      's/a.toml': same,
      's/b.toml': same,
    });
    const sheet = await repo.openSheet('s');
    expect([...(await sheet.titles())].map(([k, t]) => [k, t.title])).toEqual([['a', 'a'], ['b', 'b']]);
    await sheet.upsert({ slug: 'c', first_name: 'x' });
    await sheet.upsert({ slug: 'd', first_name: 'x' });
    expect([...(await sheet.titles())].map(([k, t]) => [k, t.title])).toEqual([['a', 'a'], ['b', 'b'], ['c', 'x'], ['d', 'x']]);
  });
});

describe('the title config key', () => {
  const open = async (title: string): Promise<unknown> => {
    const { repo } = await seed({ '.gitsheets/staff.toml': STAFF.replace(/^title = .*$/m, title) });
    return repo.openSheet('staff').then((s) => s.readConfig());
  };

  it('must be a non-empty string naming fields the schema declares', async () => {
    await expect(open("title = '${{ last_name }}'")).resolves.toMatchObject({ title: '${{ last_name }}' });
    for (const [title, message] of [
      ['title = 7', /staff\.toml: gitsheet\.title must be a non-empty string/],
      ["title = ''", /gitsheet\.title must be a non-empty string/],
      ["title = '${{ lastname }}'", /gitsheet\.title references field "lastname", which the sheet's schema does not declare/],
      ["title = '${{ last_name'", /staff\.toml: gitsheet\.title: .*not closed/],
    ] as const) {
      const error = await open(title).catch((e: unknown) => e);
      expect(error, title).toBeInstanceOf(ConfigError);
      expect(error, title).toMatchObject({ code: 'config_invalid', message: expect.stringMatching(message) });
    }
  });
});

// Data, never text: `message` reads as it would on a sheet with no titles.
describe('titles on issues and conflicts', () => {
  it('a unique-index conflict names the record that holds the key by its key alone', async () => {
    const { repo } = await seed();
    const staff = await repo.openSheet('staff');
    await staff.defineIndex('byLast', { unique: true, eager: true }, (r) => r['last_name'] as string);
    const record = { slug: 'other', last_name: 'Hollowbrook' };
    for (const write of [() => staff.upsert(record), () => staff.willChange(record)]) {
      const error = await write().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(IndexError);
      expect(error).toMatchObject({
        message: expect.stringMatching(/is already used by ihollow$/),
        conflictingPaths: ['ihollow', 'other'],
      });
    }
  });

  it('checkRecords gives the title beside the record, and none when it is the key', async () => {
    const { repo } = await seed({
      ...SEED,
      'staff/ihollow.toml': 'first_name = "Ines"\nlast_name = "Hollowbrook"\nphone = "555"\nslug = "ihollow"\n',
      'staff/temp.toml': 'phone = "x"\nslug = "temp"\n',
    });
    const [ines, temp] = await (await repo.openSheet('staff')).checkRecords();
    expect(ines).toMatchObject({ record: 'ihollow', title: 'Hollowbrook, Ines', path: ['phone'] });
    expect(temp).toMatchObject({ record: 'temp' });
    expect(temp).not.toHaveProperty('title');
  });

  it('an unresolved reference carries the title of the referring record', async () => {
    const { repo } = await seed({
      ...SEED,
      '.gitsheets/teams.toml': "[gitsheet]\nroot = 'teams'\npath = '${{ slug }}'\ntitle = 'Team ${{ name }}'\n[gitsheet.fields.lead]\nreference = { sheet = 'staff' }\n",
      'teams/blue.toml': 'lead = "ihollow"\nname = "Blue"\nslug = "blue"\n',
    });
    const error = await (await repo.openSheet('staff')).delete('ihollow').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error).toMatchObject({
      message: expect.stringMatching(/^teams\/blue: lead: /),
      issues: [expect.objectContaining({ sheet: 'teams', record: 'blue', title: 'Team Blue' })],
    });
  });

  it('a refused attachment carries the title of its record', async () => {
    const { repo } = await seed({
      ...SEED,
      '.gitsheets/staff.toml': `${STAFF}[gitsheet.attachments]\nmaxSize = 100\ntypes = ['image/png']\nmaxCount = 1\n`,
    });
    const staff = await repo.openSheet('staff');
    await expect(staff.setAttachment('ihollow', 'a.gif', 'x')).rejects.toMatchObject({
      message: expect.stringMatching(/^staff\/ihollow: a\.gif: /),
      issues: [expect.objectContaining({ record: 'ihollow', title: 'Hollowbrook, Ines' })],
    });
    await expect(staff.setAttachment('temp', 'a.gif', 'x')).rejects.toMatchObject({
      message: expect.stringMatching(/^staff\/temp: a\.gif: /),
    });
  });

  it('a contract report and a merge conflict carry the title', async () => {
    const { repo } = await seed();
    const schema = { $id: 'https://example.com/contracts/phoned/v1', type: 'object', required: ['phone'] };
    const report = await repo.openSheet('staff', { contract: { schema } }).catch((e: unknown) => e);
    expect((report as { issues: unknown[] }).issues).toEqual([
      expect.objectContaining({ record: 'ihollow', title: 'Hollowbrook, Ines' }),
      expect.not.objectContaining({ title: expect.anything() }),
    ]);

    const h = handles.at(-1)!;
    const branch = (await h.git('rev-parse', '--abbrev-ref', 'HEAD')).stdout.trim();
    const write = async (on: string, phone: string): Promise<void> => {
      await h.git('checkout', '-q', on);
      await writeFile(join(h.path, 'staff/ihollow.toml'), `first_name = "Ines"\nlast_name = "Hollowbrook"\nphone = "${phone}"\nslug = "ihollow"\n`);
      await h.git('commit', '-qam', phone);
    };
    await h.git('branch', 'side');
    await write(branch, '1111');
    await write('side', '2222');
    await h.git('checkout', '-q', branch);
    const merge = await (await openRepo({ gitDir: h.gitDir })).merge({ theirs: 'side' });
    expect(merge.conflicts).toEqual([
      expect.objectContaining({ path: 'staff/ihollow.toml', field: 'phone', title: 'Hollowbrook, Ines' }),
    ]);
  });
});
