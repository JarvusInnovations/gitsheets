// `gitsheets/title` without expressions, its two builds side by side, and what
// its browser build may contain. specs/behaviors/titles.md "In a browser".

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

import { GitsheetsError } from '../errors.js';
import { BAD_TEMPLATES, PARITY } from '../test-helpers/title-parity.js';
import { WORKER_SOURCE } from './frame.js';
import * as browser from './index.js';
import * as node from './node.js';

const CONFIG = { path: '${{ slug }}', title: '${{ last }}, ${{ first }}', format: { body: 'body' } };
const WITH_CODE = { ...CONFIG, title: '${{ last }}, ${{ first.trim() }}' };

/** What a call gave: a title, or the class and code of its error. */
async function outcome<T>(call: () => T | Promise<T>): Promise<T | { name: string; code: string }> {
  try {
    return await call();
  } catch (error) {
    expect(error).toBeInstanceOf(GitsheetsError);
    const { name, code } = error as GitsheetsError;
    return { name, code };
  }
}

describe('the plain evaluator', () => {
  it('titles every record of the parity table it can as the core does', async () => {
    let compared = 0;
    for (const { config, record, key } of PARITY) {
      const plain = await browser.createTitler(config);
      const core = await node.createTitler(config);
      expect(plain.fields, config.title).toEqual(core.fields);
      if (plain.needsSandbox) continue;
      if (key === undefined && /\(/.test(config.path)) continue; // the key needs an expression
      compared++;
      const label = `${config.path} | ${config.title} | ${JSON.stringify(record, (_, v) => (typeof v === 'bigint' ? `${v}n` : v))}`;
      expect.soft(await outcome(() => plain.titleOf(record, key)), label).toEqual(await outcome(() => core.titleOf(record, key)));
    }
    expect(compared).toBeGreaterThan(500);
  });

  it('refuses the templates the core refuses, but for expressions, which it does not read', async () => {
    for (const template of BAD_TEMPLATES) {
      for (const config of [{ path: '${{ slug }}', title: template }, { path: template }]) {
        const core = await outcome(async () => (await node.createTitler(config)).fields);
        const plain = await outcome(async () => (await browser.createTitler(config)).needsSandbox);
        if (typeof plain === 'boolean') {
          expect('title' in config ? plain : false, template).toBe('title' in config);
          expect(core).toHaveProperty('code');
        } else {
          expect(plain, template).toEqual(core);
        }
      }
    }
  });

  it('gives the heading or the key, pending, when the template has an expression', async () => {
    const titler = await browser.createTitler(WITH_CODE);
    expect(titler).toMatchObject({ needsSandbox: true, fields: ['last', 'first'] });
    const record = { slug: 'i', last: 'Hollowbrook', first: 'Ines' };
    expect(titler.titleOf(record)).toEqual({ title: 'i', source: 'key', pending: true });
    expect(titler.titleOf({ ...record, body: '# A day' }, 'k')).toEqual({ title: 'A day', source: 'heading', pending: true });
    expect((await browser.createTitler(CONFIG)).titleOf(record)).toEqual({ title: 'Hollowbrook, Ines', source: 'template' });
  });

  it('asks for the key when `path` needs an expression for it', async () => {
    const titler = await browser.createTitler({ path: '${{ slug.trim() }}' });
    expect(titler.needsSandbox).toBe(false);
    expect(titler.titleOf({ slug: 'a' }, 'k')).toEqual({ title: 'k', source: 'key' });
    expect(() => titler.titleOf({ slug: 'a' })).toThrow(expect.objectContaining({ code: 'path_render_failed' }));
  });

  it('refuses a record that holds itself, or a date that is none', async () => {
    const titler = await browser.createTitler({ path: '${{ slug }}' });
    expect(() => titler.titleOf({ slug: 'a', d: new Date(NaN) })).toThrow(expect.objectContaining({ code: 'path_render_failed' }));
    const record: Record<string, unknown> = { slug: 'a' };
    record['self'] = record;
    expect(() => titler.titleOf(record)).toThrow(expect.objectContaining({ code: 'path_render_failed' }));
  });
});

describe('the Node build', () => {
  it('has the exports of the browser build', () => {
    expect(Object.keys(node).sort()).toEqual(Object.keys(browser).sort());
  });

  it('runs expressions at once, through either function', async () => {
    const record = { slug: 'i', last: 'Hollowbrook', first: ' Ines ' };
    const title = { title: 'Hollowbrook, Ines', source: 'template' };
    const plain = await node.createTitler(WITH_CODE);
    expect(plain.needsSandbox).toBe(false);
    expect(plain.titleOf(record)).toEqual(title);
    const sandboxed = await node.createSandboxedTitler(WITH_CODE);
    expect(await sandboxed.titleOf(record)).toEqual(title);
    expect(await sandboxed.titlesOf([{ record, key: 'a' }, { record: { f: () => 1 }, key: 'b' }])).toEqual([
      title,
      { title: 'b', source: 'key', reason: 'invalid_record' },
    ]);
    sandboxed.dispose();
  });

  it('is what Node resolves the entry to', () => {
    expect(createRequire(import.meta.url).resolve('gitsheets/title')).toMatch(/dist\/title\/node\.js$/);
  });
});

describe('the browser build', () => {
  const dist = new URL('../../dist/title/', import.meta.url);

  /** The entry and every module it loads, as built. */
  async function modules(): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const load = async (url: URL): Promise<void> => {
      if (found.has(url.href)) return;
      const code = await readFile(url, 'utf8');
      found.set(url.href, code);
      for (const [, from] of code.matchAll(/^(?:import|export)\b[^;]*?from '([^']+)'/gm)) {
        expect(from, `${url.href} imports it`).toMatch(/^\.\.?\//);
        await load(new URL(from!, url));
      }
    };
    await load(new URL('index.js', dist));
    return found;
  }

  it('evaluates no text outside the frame’s own source, and loads only its own files', async () => {
    const code = [...(await modules()).values()].join('\n');
    const literal = /export const WORKER_SOURCE = `[\s\S]*?\n\}\)\(\)`;/;
    expect(code).toMatch(literal);
    const realm = /const DETERMINISTIC_REALM = String\.raw `[\s\S]*?\n`;/;
    expect(code).toMatch(realm);
    const page = code.replace(literal, '').replace(realm, '');
    // `eval` and `unsafe-eval` remain as words: a name to keep, and a policy.
    expect(page.match(/.*\b(?:eval\s*\(|eval\)|=\s*eval\b|Function\s*\(|importScripts|import\s*\(|execScript).*/g)).toBeNull();
    expect(page.match(/set(?:Timeout|Interval)\s*\(\s*['\"`]/g)).toBeNull();
    expect(page).not.toMatch(/\b(?:process|require|Buffer)\b\s*[.(]|WebAssembly/);
  });

  it('names its frame’s script by the right hash', () => {
    const html = browser.SANDBOX_FRAME_HTML;
    const script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
    expect(script).not.toContain('</script');
    expect(script.length).toBeGreaterThan(WORKER_SOURCE.length);
    expect(browser.FRAME_SCRIPT_HASH).toBe(`sha256-${createHash('sha256').update(script).digest('base64')}`);
  });
});
