// `git sheet query --format=geojson` — specs/api/cli.md § query,
// specs/behaviors/geometry.md § GeoJSON.
//
// A sheet carrying `x-gitsheets-geometry` opens only under a core that knows
// the keyword, so the declared case stubs Sheet.geometry() on a sheet whose
// schema has the coordinate fields but not the keyword; the records are read
// through the core as usual.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { main } from './index.js';
import { Sheet } from '../sheet.js';
import { testRepo, type TestRepoHandle } from '../test-helpers/test-repo.js';

const handles: TestRepoHandle[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (handles.length > 0) {
    const h = handles.pop();
    if (h) await h.cleanup();
  }
});

const FILES: Record<string, string> = {
  '.gitsheets/places.toml':
    "[gitsheet]\nroot = 'places'\npath = '${{ slug }}'\n\n[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n\n[gitsheet.schema.properties.lat]\ntype = 'number'\n\n[gitsheet.schema.properties.lng]\ntype = 'number'\n",
  'places/alpha.toml': "lat = 39.95\nlng = -75.16\nname = 'Alpha'\nslug = 'alpha'\n",
  'places/bravo.toml': "name = 'Bravo'\nslug = 'bravo'\n",
  'places/charlie.toml': "lat = 0\nlng = 200\nname = 'Charlie'\nslug = 'charlie'\n",
};

async function seed(): Promise<TestRepoHandle> {
  const fixture = await testRepo({ withInitialCommit: true });
  handles.push(fixture);
  for (const [path, text] of Object.entries(FILES)) {
    await mkdir(join(fixture.path, path, '..'), { recursive: true });
    await writeFile(join(fixture.path, path), text);
  }
  await fixture.git('add', '.');
  await fixture.git('commit', '-m', 'seed places');
  return fixture;
}

function captureStreams(): { restore: () => { stdout: string; stderr: string } } {
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const out: string[] = [];
  const err: string[] = [];
  const toText = (c: string | Uint8Array): string => (typeof c === 'string' ? c : Buffer.from(c).toString('utf8'));
  process.stdout.write = ((c: string | Uint8Array): boolean => {
    out.push(toText(c));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array): boolean => {
    err.push(toText(c));
    return true;
  }) as typeof process.stderr.write;
  return {
    restore: () => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
      return { stdout: out.join(''), stderr: err.join('') };
    },
  };
}

async function run(fixture: TestRepoHandle, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const cap = captureStreams();
  let streams: { stdout: string; stderr: string } | undefined;
  let code: number;
  try {
    code = await main(['--git-dir', fixture.gitDir, 'query', 'places', '--format', 'geojson', ...args]);
  } finally {
    streams = cap.restore();
  }
  return { code, ...streams };
}

interface FC {
  type: string;
  features: Array<{ type: string; id: string; geometry: unknown; properties: Record<string, unknown> }>;
}

describe('query --format=geojson', () => {
  it('refuses a sheet with no geometry declaration: exit 64, no output', async () => {
    const fixture = await seed();
    const { code, stdout, stderr } = await run(fixture);
    expect(code).toBe(64);
    expect(stdout).toBe('');
    expect(stderr).toContain('ConfigError');
    expect(stderr).toContain('geometry_undeclared');
  });

  it('writes one FeatureCollection ending in a newline, null for absent and invalid geometry', async () => {
    const fixture = await seed();
    vi.spyOn(Sheet.prototype, 'geometry').mockResolvedValue({ latitude: 'lat', longitude: 'lng' });
    const { code, stdout, stderr } = await run(fixture);
    expect(code).toBe(0);
    expect(stdout.endsWith(']}\n')).toBe(true);
    expect(stdout.startsWith('{"type":"FeatureCollection","features":[\n')).toBe(true);
    const doc = JSON.parse(stdout) as FC;
    expect(doc.type).toBe('FeatureCollection');
    const byId = Object.fromEntries(doc.features.map((f) => [f.id, f]));
    expect(byId['alpha']).toEqual({
      type: 'Feature',
      id: 'alpha',
      geometry: { type: 'Point', coordinates: [-75.16, 39.95] },
      properties: { lat: 39.95, lng: -75.16, name: 'Alpha', slug: 'alpha' },
    });
    expect(byId['bravo']!.geometry).toBeNull();
    expect(byId['charlie']!.geometry).toBeNull();
    expect(stderr).toBe(
      'gitsheets: 1 record(s) with invalid geometry written with null geometry; run `git sheet check places`\n',
    );
  });

  it('honors --filter, --fields and --limit', async () => {
    const fixture = await seed();
    vi.spyOn(Sheet.prototype, 'geometry').mockResolvedValue({ latitude: 'lat', longitude: 'lng' });

    const one = await run(fixture, '--filter', 'slug=alpha', '--fields', 'name');
    expect(JSON.parse(one.stdout)).toEqual({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 'alpha',
          geometry: { type: 'Point', coordinates: [-75.16, 39.95] },
          properties: { name: 'Alpha' },
        },
      ],
    });
    expect(one.stderr).toBe('');

    const none = await run(fixture, '--filter', 'slug=nobody');
    expect(none.stdout).toBe('{"type":"FeatureCollection","features":[]}\n');

    const two = await run(fixture, '--limit', '2');
    expect((JSON.parse(two.stdout) as FC).features).toHaveLength(2);
  });
});
