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
x-gitsheets-role = 'latitude'

[gitsheet.schema.properties.lng]
type = 'number'
x-gitsheets-role = 'longitude'

[gitsheet.schema.properties.tags]
type = 'array'

[gitsheet.submissions]
mode = 'submission'
allow = ['create', 'update']

[gitsheet.attachments]
maxSize = 1_048_576
types = ['image/jpeg', 'image/png']
maxCount = 3

# Left over from before geometry was the library's: ignored, though it names other fields.
[gitsheet.geometry]
point = { latitude = 'rank', longitude = 'rank' }
`;

/**
 * No schema, no policy: every field accepted, geojson refused (no geometry
 * marked). Its leftover `[gitsheet.geometry]` table, malformed by the old
 * rules, is ignored.
 */
export const NOTES_CONFIG = `[gitsheet]
root = 'notes'
path = '\${{ id }}'

[gitsheet.geometry]
point = { latitude = 'lat' }
`;

/** A config that opens, with a malformed policy table, and geometry marked. */
export const ODD_CONFIG = `[gitsheet]
root = 'odd'
path = '\${{ id }}'

[gitsheet.schema]
type = 'object'
required = ['id']

[gitsheet.schema.properties.id]
type = 'string'

[gitsheet.schema.properties.y]
type = 'number'
x-gitsheets-role = 'latitude'

[gitsheet.schema.properties.x]
type = 'number'
x-gitsheets-role = 'longitude'

[gitsheet.submissions]
mode = 'sometimes'
`;

/** The field form: one property holds a GeoJSON geometry. */
export const ZONES_CONFIG = `[gitsheet]
root = 'zones'
path = '\${{ id }}'

[gitsheet.schema]
type = 'object'
required = ['id']

[gitsheet.schema.properties.id]
type = 'string'

[gitsheet.schema.properties.area]
type = 'object'
format = 'geometry-polygon'
x-ogc-role = 'primary-geometry'
`;

/** An integer beyond 2^53, which the binding surfaces as a BigInt. */
export const BIG = 9_007_199_254_740_993n;

/** A config the library refuses: an unknown schema keyword (strict mode). */
export const BROKEN_CONFIG = `[gitsheet]
root = 'broken'
path = '\${{ id }}'

[gitsheet.schema]
type = 'object'
propertees = { id = { type = 'string' } }
`;

/**
 * The smallest JPEG the library's strip rule walks: SOI, a JFIF APP0 with no
 * thumbnail, EOI. It holds no metadata, so it is stored as given under the
 * places sheet's policy (specs/behaviors/attachments.md § JPEG).
 */
export const PHOTO = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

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
    tx.writeFile('.gitsheets/zones.toml', ZONES_CONFIG);
    if (opts.broken === true) tx.writeFile('.gitsheets/broken.toml', BROKEN_CONFIG);
    const places = await tx.sheet('places');
    await places.upsert({ slug: 'w1', kind: 'water', name: `Fountain ${label}`, rank: 2, open: true, lat: 39.95, lng: -75.16, tags: ['a'] });
    await places.upsert({ slug: 'f1', kind: 'food', name: `Pantry ${label}`, rank: 10, open: false, lat: 39.96, lng: -75.2 });
    await places.upsert({ slug: 'b1', kind: 'bathroom', name: `Restroom ${label}`, rank: 1 });
    const notes = await tx.sheet('notes');
    await notes.upsert({ id: 'n1', text: 'hello, "world"', at: new Date('2026-01-02T03:04:05Z'), nested: { a: [1, 2] } });
    const odd = await tx.sheet('odd');
    await odd.upsert({ id: 'o1' });
    const zones = await tx.sheet('zones');
    await zones.upsert({
      id: 'z1',
      area: { type: 'Polygon', coordinates: [[[-75.2, 39.9], [-75.1, 39.9], [-75.1, 40], [-75.2, 39.9]]] },
      population: BIG,
    });
    await zones.upsert({ id: 'z2', area: { type: 'Circle', radius: 3 } });
    await zones.upsert({ id: 'z3' });
  });
  await git('tag', 'v1', first.commitHash!);

  const second = await repo.transact({ message: 'fixture: second' }, async (tx) => {
    const places = await tx.sheet('places');
    await places.upsert({ slug: 'w2', kind: 'water', name: `Spring ${label}`, rank: 3, open: true, lat: 91, lng: -75.1 });
    await places.upsert({ slug: 'f2', kind: 'food', name: `Garden ${label}`, rank: 5, lat: 40, lng: -75 });
    await places.upsert({ slug: 'w1', kind: 'water', name: `Fountain ${label} (fixed)`, rank: 2, open: true, lat: 39.95, lng: -75.16, tags: ['a'] });
    await places.setAttachment('water/w1', 'photo.jpg', PHOTO);
    // A file the sheet's attachment policy would refuse, placed the way the
    // policy does not check (a plain tree write, as an older commit or plain
    // git could have left it): reads still serve it.
    tx.writeFile('places/water/w1/readme.txt', 'not an image\n');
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
