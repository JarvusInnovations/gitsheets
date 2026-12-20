// Synthetic fixture repositories for the gitsheets-api tests, built in a temp
// dir through the library (configs with tx.writeFile, records with
// upsert/setAttachment), so every commit is the library's own.

import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { openRepo, type Repository } from 'gitsheets';

const exec = promisify(execFile);

export interface Fixture {
  dir: string;
  gitDir: string;
  repo: Repository;
  /** The first commit: three places, tagged `v1`. */
  first: string;
  /** The tip of `main`: two more places, one changed, an attachment. */
  second: string;
  git(...args: string[]): Promise<string>;
  cleanup(): Promise<void>;
}

export const PLACES_CONFIG = `[gitsheet]
root = 'places'
path = '\${{ kind }}/\${{ slug }}'

[gitsheet.schema]
type = 'object'
required = ['slug', 'kind']

[gitsheet.schema.properties.slug]
type = 'string'

[gitsheet.schema.properties.kind]
type = 'string'

[gitsheet.schema.properties.name]
type = 'string'

[gitsheet.schema.properties.rank]
type = 'integer'

[gitsheet.schema.properties.open]
type = 'boolean'

[gitsheet.schema.properties.lat]
type = 'number'

[gitsheet.schema.properties.lng]
type = 'number'

[gitsheet.schema.properties.tags]
type = 'array'

[gitsheet.submissions]
mode = 'submission'
allow = ['create', 'update']

[gitsheet.attachments]
maxSize = 1_048_576
types = ['image/jpeg', 'image/png']
maxCount = 3

[gitsheet.geometry]
point = { latitude = 'lat', longitude = 'lng' }
`;

/** No schema, no policy: every field accepted, geojson refused. */
export const NOTES_CONFIG = `[gitsheet]
root = 'notes'
path = '\${{ id }}'
`;

/** A config that opens, with a malformed policy table. */
export const ODD_CONFIG = `[gitsheet]
root = 'odd'
path = '\${{ id }}'

[gitsheet.schema]
type = 'object'
required = ['id']

[gitsheet.schema.properties.id]
type = 'string'

[gitsheet.geometry]
point = { latitude = 'lat' }
`;

/** A config the library refuses: an unknown schema keyword (strict mode). */
export const BROKEN_CONFIG = `[gitsheet]
root = 'broken'
path = '\${{ id }}'

[gitsheet.schema]
type = 'object'
propertees = { id = { type = 'string' } }
`;

export const PHOTO = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 1, 2, 3, 4]);

export interface FixtureOptions {
  /** Add the `broken` sheet (its config does not open). Default false. */
  broken?: boolean;
  /** A distinguishing value written into every place's name. */
  label?: string;
}

export async function makeFixture(opts: FixtureOptions = {}): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), 'gitsheets-api-test-'));
  const git = async (...args: string[]): Promise<string> => (await exec('git', args, { cwd: dir })).stdout.trim();
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.email', 'test@gitsheets.local');
  await git('config', 'user.name', 'gitsheets test');
  await git('config', 'commit.gpgsign', 'false');
  await git('config', 'core.hooksPath', '/dev/null');

  const repo = await openRepo({ gitDir: join(dir, '.git') });
  const label = opts.label ?? 'A';

  const first = await repo.transact({ message: 'fixture: first' }, async (tx) => {
    tx.writeFile('.gitsheets/places.toml', PLACES_CONFIG);
    tx.writeFile('.gitsheets/notes.toml', NOTES_CONFIG);
    tx.writeFile('.gitsheets/odd.toml', ODD_CONFIG);
    if (opts.broken === true) tx.writeFile('.gitsheets/broken.toml', BROKEN_CONFIG);
    const places = await tx.sheet('places');
    await places.upsert({ slug: 'w1', kind: 'water', name: `Fountain ${label}`, rank: 2, open: true, lat: 39.95, lng: -75.16, tags: ['a'] });
    await places.upsert({ slug: 'f1', kind: 'food', name: `Pantry ${label}`, rank: 10, open: false, lat: 39.96, lng: -75.2 });
    await places.upsert({ slug: 'b1', kind: 'bathroom', name: `Restroom ${label}`, rank: 1 });
    const notes = await tx.sheet('notes');
    await notes.upsert({ id: 'n1', text: 'hello, "world"', at: new Date('2026-01-02T03:04:05Z'), nested: { a: [1, 2] } });
    const odd = await tx.sheet('odd');
    await odd.upsert({ id: 'o1' });
  });
  await git('tag', 'v1', first.commitHash!);

  const second = await repo.transact({ message: 'fixture: second' }, async (tx) => {
    const places = await tx.sheet('places');
    await places.upsert({ slug: 'w2', kind: 'water', name: `Spring ${label}`, rank: 3, open: true, lat: 91, lng: -75.1 });
    await places.upsert({ slug: 'f2', kind: 'food', name: `Garden ${label}`, rank: 5, lat: 40, lng: -75 });
    await places.upsert({ slug: 'w1', kind: 'water', name: `Fountain ${label} (fixed)`, rank: 2, open: true, lat: 39.95, lng: -75.16, tags: ['a'] });
    await places.setAttachment('water/w1', 'photo.jpg', PHOTO);
    await places.setAttachment('water/w1', 'readme.txt', 'not an image\n');
  });

  return {
    dir,
    gitDir: join(dir, '.git'),
    repo,
    first: first.commitHash!,
    second: second.commitHash!,
    git,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}
