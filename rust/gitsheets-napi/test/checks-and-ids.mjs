// Record checks and generated ids through the napi surface
// (specs/behaviors/checks.md, specs/behaviors/generated-ids.md).
//
// Requires the addon to be built first: `npm run build:debug` (or `build`).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const binding = require('../binding.cjs');
const { CoreTransaction } = binding;

const LEDGER = `[gitsheet]
root = 'ledger'
path = '\${{ id }}'

[gitsheet.fields.id]
generate = 'microid'

[[gitsheet.checks]]
name = 'balanced'
expr = 'lines.reduce((s, l) => s + l, 0) === 0'
message = 'lines must sum to zero'
`;
const BALANCED = [{ name: 'balanced', expr: 'lines.reduce((s, l) => s + l, 0) === 0', message: 'lines must sum to zero' }];

function withRepo(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'gitsheets-checks-'));
  try {
    const git = (...args) => execFileSync('git', ['-C', dir, ...args]).toString();
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Seed');
    git('config', 'user.email', 'seed@x.org');
    mkdirSync(join(dir, '.gitsheets'));
    writeFileSync(join(dir, '.gitsheets/ledger.toml'), LEDGER);
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    fn(join(dir, '.git'), git);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function withTx(gitDir, opts, fn) {
  const tx = CoreTransaction.begin(gitDir, {
    author: { name: 'Jane Doe', email: 'jane@x.org' },
    message: 'x',
    timeSeconds: 1_700_000_000,
    offsetMinutes: 0,
    ...opts,
  });
  tx.openSheet('ledger', '.gitsheets/ledger.toml', '.', '');
  try {
    return fn(tx);
  } finally {
    tx.discard();
  }
}

test('a failing check is a structured ValidationError, and compiling happens once', () => {
  withRepo((gitDir) => {
    withTx(gitDir, {}, (tx) => {
      const compiled = tx.snippetCount('ledger');
      for (let i = 0; i < 50; i++) {
        tx.prepareUpsert('ledger', { lines: [i, -i] });
        assert.throws(
          () => tx.prepareUpsert('ledger', { lines: [1, i] }),
          (err) =>
            err.code === 'validation_failed' &&
            err.gitsheetsClass === 'ValidationError' &&
            err.issues.length === 1 &&
            err.issues[0].source === 'check' &&
            err.issues[0].code === 'balanced' &&
            err.issues[0].message === 'lines must sum to zero' &&
            err.issues[0].path.length === 0,
        );
      }
      assert.equal(tx.snippetCount('ledger'), compiled);
      assert.deepEqual(tx.validateRecord('ledger', { lines: [1, -1] }), []);
      assert.equal(tx.validateRecord('ledger', { lines: [1] })[0].source, 'check');
    });
  });
});

test('validateBatch runs checks where the schema passes, and refuses a malformed one', () => {
  const schema = { type: 'object', required: ['lines'] };
  const [ok, bad, short] = binding.validateBatch(schema, [{ lines: [1, -1] }, { lines: [1] }, {}], undefined, BALANCED);
  assert.deepEqual(ok, []);
  assert.equal(bad[0].source, 'check');
  assert.deepEqual(short.map((i) => i.source), ['json-schema']);
  assert.throws(
    () => binding.validateBatch(schema, [], undefined, [{ name: 'x', expr: '(' }]),
    (err) => err.code === 'config_invalid',
  );
});

test('ids come from the injected clock and entropy, and a taken path draws again', () => {
  withRepo((gitDir) => {
    // 2020-01-01T00:01Z: one minute in. Entropy 0,0,0 then 1,1,1: the second
    // record's first draw clashes with the first record's path.
    const hooks = { idClockMs: 1_577_836_860_000, idEntropy: Buffer.from([0, 0, 0, 0, 0, 0, 1, 1, 1]) };
    withTx(gitDir, hooks, (tx) => {
      const paths = [0, 1].map(() => {
        const c = tx.prepareUpsert('ledger', { lines: [] });
        tx.stageUpsert('ledger');
        assert.deepEqual(c.generated, { id: c.path });
        assert.equal(c.record.id, c.path);
        return c.path;
      });
      assert.equal(new Set(paths).size, 2);
      for (const p of paths) assert.match(p, /^00001[0-9a-hjkmnp-tv-z]{3}$/);
      assert.throws(
        () => tx.prepareUpsert('ledger', { id: paths[0], lines: [] }, undefined, undefined, { mustCreate: true }),
        (err) => err.code === 'id_generation_failed' && err.status === 409 && err.gitsheetsClass === 'TransactionError',
      );
      assert.throws(
        () => tx.prepareUpsert('ledger', { lines: [] }, undefined, undefined, { noGenerate: true }),
        (err) => err.code === 'path_render_failed',
      );
    });
    // Constant entropy: the draws run out.
    withTx(gitDir, { idClockMs: 1_577_836_860_000, idEntropy: Buffer.from([7]) }, (tx) => {
      tx.prepareUpsert('ledger', { lines: [] });
      tx.stageUpsert('ledger');
      assert.throws(
        () => tx.prepareUpsert('ledger', { lines: [] }),
        (err) => err.code === 'id_generation_failed',
      );
    });
  });
});

test('standalone generateFields and validateSheetRecords read a commit, writing nothing', () => {
  withRepo((gitDir, git) => {
    const at = [gitDir, 'HEAD', 'ledger', '.gitsheets/ledger.toml', '.', ''];
    const [filled, own] = binding.generateFields(...at, [{ lines: [] }, { id: 'mine', lines: [] }], [undefined, undefined]);
    assert.match(filled.id, /^[0-9a-hjkmnp-tv-z]{8}$/);
    assert.deepEqual(own, {});
    const [good, bad] = binding.validateSheetRecords(...at, [{ lines: [1, -1] }, { lines: [2] }]);
    assert.deepEqual(good, []);
    assert.equal(bad[0].code, 'balanced');
    assert.equal(git('rev-list', '--count', 'HEAD').trim(), '1');
  });
});
