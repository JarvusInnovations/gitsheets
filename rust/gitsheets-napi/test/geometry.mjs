// Geometry boundary suite for gitsheets-napi (specs/behaviors/geometry.md).
//
// The rules are covered in the core (gitsheets-core geometry_tests.rs); this
// pins the binding surface: `sheetGeometry` and `CoreTransaction.geometry`
// return the effective declaration as a plain object (or null), an unusable
// mark is a typed ConfigError, and `x-` annotations change no validation result
// across the boundary.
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

const PAIR_CONFIG = `[gitsheet]
root = 'places'
path = '\${{ slug }}'

[gitsheet.schema]
type = 'object'
required = ['slug']

[gitsheet.schema.properties.lat]
type = 'number'
minimum = -90
maximum = 90
x-gitsheets-role = 'latitude'

[gitsheet.schema.properties.lng]
type = 'number'
minimum = -180
maximum = 180
x-gitsheets-role = 'longitude'
`;

const FIELD_CONFIG = `[gitsheet]
root = 'routes'
path = '\${{ slug }}'

[gitsheet.schema]
type = 'object'
required = ['slug']

[gitsheet.schema.properties.route]
type = 'object'
format = 'geometry-linestring'
x-ogc-role = 'primary-geometry'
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

test('sheetGeometry returns either form, or null when nothing is marked', () => {
  const { dir, gitDir } = setupRepo({
    '.gitsheets/places.toml': PAIR_CONFIG,
    '.gitsheets/routes.toml': FIELD_CONFIG,
    '.gitsheets/plain.toml': "[gitsheet]\nroot = 'plain'\npath = '${{ slug }}'\n",
  });
  try {
    assert.deepEqual(sheetGeometry(gitDir, 'HEAD', 'places', '.gitsheets/places.toml', '.', ''), {
      form: 'pair',
      latitude: 'lat',
      longitude: 'lng',
    });
    assert.deepEqual(sheetGeometry(gitDir, 'HEAD', 'routes', '.gitsheets/routes.toml', '.', ''), {
      form: 'field',
      field: 'route',
      format: 'geometry-linestring',
    });
    assert.equal(sheetGeometry(gitDir, 'HEAD', 'plain', '.gitsheets/plain.toml', '.', ''), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unusable mark is ConfigError(config_invalid)', () => {
  const { dir, gitDir } = setupRepo({
    '.gitsheets/places.toml': PAIR_CONFIG.replace("x-gitsheets-role = 'longitude'\n", ''),
  });
  try {
    assert.throws(
      () => sheetGeometry(gitDir, 'HEAD', 'places', '.gitsheets/places.toml', '.', ''),
      (err) => err instanceof ConfigError && err.code === 'config_invalid' && /none is marked 'longitude'/.test(err.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a transaction reads the declaration; ranges come from minimum/maximum', () => {
  const { dir, gitDir } = setupRepo({ '.gitsheets/places.toml': PAIR_CONFIG });
  const tx = CoreTransaction.begin(gitDir, txOpts);
  try {
    tx.openSheet('places', '.gitsheets/places.toml', '.', '');
    assert.deepEqual(tx.geometry('places'), { form: 'pair', latitude: 'lat', longitude: 'lng' });
    assert.throws(
      () => tx.prepareUpsert('places', { slug: 'x', lat: 91, lng: 0 }),
      (err) => {
        // CoreTransaction is exported raw: structured code and issues, no typed class.
        assert.equal(err.code, 'validation_failed');
        assert.deepEqual(err.issues.map((i) => [i.path, i.code]), [[['lat'], 'maximum']]);
        return true;
      },
    );
  } finally {
    tx.discard();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('x- annotations change no validation result', () => {
  const plain = { type: 'object', properties: { lat: { type: 'number', maximum: 90 } } };
  const annotated = {
    type: 'object',
    'x-note': { type: 'bogus' },
    properties: { lat: { type: 'number', maximum: 90, 'x-gitsheets-role': 'latitude', 'x-unit': 'degree' } },
  };
  const records = [{ lat: 1 }, { lat: 95 }, { lat: 'x' }];
  const codes = (schema) => validateBatch(schema, records).map((issues) => issues.map((i) => i.code));
  assert.deepEqual(codes(annotated), codes(plain));

  assert.throws(
    () => validateBatch({ type: 'object', frobnicate: true }, [{}]),
    (err) => err instanceof ConfigError && err.code === 'config_invalid',
  );
});
