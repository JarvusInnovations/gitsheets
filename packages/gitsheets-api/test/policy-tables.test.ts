// [gitsheet.submissions] is the API's own table: the library, `git sheet` and
// gitsheets-axi read a sheet that carries it, and a leftover
// [gitsheet.geometry] table, exactly as one that does not (specs/api/http.md
// § Sheet policy config). [gitsheet.attachments] is the library's attachment
// policy since #407: it reads it (SheetConfig.attachments), and reads of
// records and attachments are unchanged by it. Two branches differ only in
// the API's tables; every reader must give the same answers on both.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { openRepo } from 'gitsheets';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeFixture, PLACES_CONFIG, type Fixture } from './fixture.js';

const exec = promisify(execFile);

/** PLACES_CONFIG without [gitsheet.submissions] and the leftover [gitsheet.geometry]; the attachment policy stays. */
const PLAIN_CONFIG =
  PLACES_CONFIG.slice(0, PLACES_CONFIG.indexOf('[gitsheet.submissions]')) +
  PLACES_CONFIG.slice(PLACES_CONFIG.indexOf('[gitsheet.attachments]'), PLACES_CONFIG.indexOf('# Left over'));

let fx: Fixture;

beforeAll(async () => {
  fx = await makeFixture();
  expect(PLAIN_CONFIG).not.toMatch(/submissions|geometry/);
  expect(PLAIN_CONFIG).toMatch(/\[gitsheet\.attachments\]/);
  await fx.repo.transact({ message: 'drop the API tables', branch: 'plain', parent: fx.second }, async (tx) => {
    tx.writeFile('.gitsheets/places.toml', PLAIN_CONFIG);
  });
});

afterAll(async () => {
  await fx?.cleanup();
});

describe('a sheet carrying [gitsheet.submissions] and a leftover [gitsheet.geometry]', () => {
  it('opens and reads in the library exactly as without them', async () => {
    const read = async (branch: string) => {
      const repo = await openRepo({ gitDir: fx.gitDir, branch });
      const sheet = await repo.openSheet('places');
      const config = await sheet.readConfig();
      const records = [];
      for await (const r of sheet.query({})) records.push(r);
      const one = await sheet.get('water/w1');
      const filtered = [];
      for await (const r of sheet.query({ rank: { $gte: 3 } })) filtered.push(r);
      const attachments = [];
      for await (const a of sheet.attachments('water/w1')) attachments.push([a.name, a.blob.hash]);
      const check = await sheet.checkRecords();
      return { config, records, one, filtered, attachments, check };
    };
    const withTables = await read('main');
    const without = await read('plain');
    expect(withTables).toEqual(without);
    expect(withTables.records).toHaveLength(5);
    // The attachment policy is the library's, read on both branches.
    expect(withTables.config.attachments).toEqual({ maxSize: 1_048_576, types: ['image/jpeg', 'image/png'], maxCount: 3, metadata: 'strip' });
  });

  const GIT_SHEET = fileURLToPath(new URL('../../gitsheets/bin/gitsheets', import.meta.url));
  const AXI = fileURLToPath(new URL('../../gitsheets-axi/dist/bin/gitsheets-axi.js', import.meta.url));
  const libraryBuilt = existsSync(fileURLToPath(new URL('../../gitsheets/dist/cli/index.js', import.meta.url)));

  it.skipIf(!libraryBuilt)('reads the same through `git sheet`', async () => {
    const run = async (branch: string, ...args: string[]) =>
      (await exec(process.execPath, [GIT_SHEET, ...args, '--branch', branch], { cwd: fx.dir })).stdout;
    for (const args of [['query', 'places'], ['query', 'places', '--filter', 'kind=water'], ['read', 'places', 'water/w1']]) {
      const withTables = await run('main', ...args);
      expect(withTables.length, args.join(' ')).toBeGreaterThan(0);
      expect(withTables, args.join(' ')).toBe(await run('plain', ...args));
    }
  });

  it.skipIf(!existsSync(AXI))('reads the same through gitsheets-axi', async () => {
    const run = async (branch: string, ...args: string[]) =>
      (await exec(process.execPath, [AXI, ...args, '--branch', branch], { cwd: fx.dir, env: { ...process.env, GITSHEETS_AXI_NO_STDIN: '1' } })).stdout;
    for (const args of [['query', 'places'], ['read', 'places', 'water/w1'], ['check', 'places']]) {
      const withTables = await run('main', ...args);
      expect(withTables, args.join(' ')).toMatch(/places|w1/);
      expect(withTables, args.join(' ')).toBe(await run('plain', ...args));
    }
  });
});
