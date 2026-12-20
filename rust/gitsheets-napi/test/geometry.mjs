// Geometry boundary suite for gitsheets-napi (specs/behaviors/geometry.md).
//
// The keyword's rules are covered in the core (gitsheets-core
// geometry_tests.rs); this pins the binding surface: `sheetGeometry` and
// `CoreTransaction.geometry` return the effective declaration as a plain
// object (or null), a write's geometry issue crosses the boundary with its
// code / schemaPath / contract, and `validateBatch` asserts a standalone
// schema carrying the keyword.
//
// Requires the addon to be built first: `npm run build:debug` (or `build`).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const require = createRequire(import.meta.url);
const binding = require('../binding.cjs');
const { sheetGeometry, validateBatch, CoreTransaction, ConfigError } = binding;

const POINT_CONFIG = `[gitsheet]
root = 'places'
path = '\${{ slug }}'

[gitsheet.schema]
type = 'object'
required = ['slug']
x-gitsheets-geometry = { latitude = 'lat', longitude = 'lng' }

[gitsheet.schema.properties.lat]
type = 'number'

[gitsheet.schema.properties.lng]
type = 'number'
`;

function setupRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'gitsheets-geometry-'));
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Seed']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'seed@x.org']);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  execFileSync('git', ['-C', dir, 'add', '.']);
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'init']);
  return { dir, gitDir: join(dir, '.git') };
}

const txOpts = {
  parent: undefined,
  branch: undefined,
  author: { name: 'Jane Doe', email: 'jane@x.org' },
  committer: undefined,
  message: 'geometry',
  trailers: undefined,
  timeSeconds: 1_700_000_000,
  offsetMinutes: 0,
};

test('sheetGeometry returns the declaration, or null when there is none', () => {
  const { dir, gitDir } = setupRepo({
    '.gitsheets/places.toml': POINT_CONFIG,
    '.gitsheets/plain.toml': "[gitsheet]\nroot = 'plain'\npath = '${{ slug }}'\n",
  });
  try {
    assert.deepEqual(
      sheetGeometry(gitDir, 'HEAD', 'places', '.gitsheets/places.toml', '.', ''),
      { latitude: 'lat', longitude: 'lng' },
    );
    assert.equal(sheetGeometry(gitDir, 'HEAD', 'plain', '.gitsheets/plain.toml', '.', ''), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a transaction reads the declaration and refuses an out-of-range write', () => {
  const { dir, gitDir } = setupRepo({ '.gitsheets/places.toml': POINT_CONFIG });
  const tx = CoreTransaction.begin(gitDir, txOpts);
  try {
    tx.openSheet('places', '.gitsheets/places.toml', '.', '');
    assert.deepEqual(tx.geometry('places'), { latitude: 'lat', longitude: 'lng' });
    assert.throws(
      () => tx.prepareUpsert('places', { slug: 'x', lat: 91, lng: 0 }),
      (err) => {
        // CoreTransaction is exported raw: its errors carry the structured
        // code and issues without the typed-class wrapping.
        assert.equal(err.code, 'validation_failed');
        assert.equal(err.issues.length, 1);
        const [issue] = err.issues;
        assert.deepEqual(issue.path, ['lat']);
        assert.equal(issue.message, 'latitude must be between -90 and 90');
        assert.equal(issue.code, 'x-gitsheets-geometry');
        assert.equal(issue.schemaPath, '#/x-gitsheets-geometry');
        return true;
      },
    );
  } finally {
    tx.discard();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validateBatch asserts a standalone schema and rejects the keyword when nested', () => {
  const schema = {
    type: 'object',
    'x-gitsheets-geometry': { field: 'route' },
    properties: { route: { type: 'object' } },
  };
  const [ok, bad] = validateBatch(schema, [
    { route: { type: 'LineString', coordinates: [[0, 0], [1, 1]] } },
    { route: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1]]] } },
  ]);
  assert.deepEqual(ok, []);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].message, 'route: Polygon ring must end where it starts');

  assert.throws(
    () => validateBatch({ type: 'object', properties: { p: { 'x-gitsheets-geometry': { field: 's' } } } }, [{}]),
    (err) => err instanceof ConfigError && err.code === 'config_invalid',
  );
});
