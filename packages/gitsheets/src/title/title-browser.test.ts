// `gitsheets/title` in a browser: specs/behaviors/titles.md "In a browser".
//
// The built entry is bundled as a browser application would bundle it, then
// run in a realm holding web globals and nothing of Node's. Needs
// `npm run build` and `npm run build:wasm`; without the module the tests are
// skipped on a developer's machine and fail in CI.

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';

import { build } from 'vite';
import { beforeAll, describe, expect, it } from 'vitest';

import { addon } from '../core.js';
import { createTitler } from './index.js';
import type { RecordTitle } from './types.js';

const dist = fileURLToPath(new URL('../../dist/title/', import.meta.url));
const wasmFile = `${dist}gitsheets-title.wasm`;
const built = existsSync(wasmFile);

const CONFIG = { path: '${{ slug }}', title: '${{ last_name }}, ${{ first_name.trim() }}', format: { body: 'body' } };

describe.skipIf(!built && !process.env['CI'])('gitsheets/title', () => {
  describe('bundled for a browser', () => {
    let modules: string[];
    let run: <T>(code: string) => Promise<T>;

    beforeAll(async () => {
      const entry = '\0page';
      const result = await build({
        configFile: false,
        logLevel: 'silent',
        plugins: [
          {
            name: 'page',
            resolveId: (id) => (id === 'page' ? entry : undefined),
            load: (id) =>
              id === entry ? `import { createTitler } from ${JSON.stringify(`${dist}index.js`)}; globalThis.createTitler = createTitler;` : undefined,
          },
        ],
        build: { write: false, minify: false, modulePreload: false, rollupOptions: { input: 'page' } },
      });
      const { output } = (Array.isArray(result) ? result[0] : result) as unknown as {
        output: Array<{ type: string; fileName: string; code: string; moduleIds: string[]; source: Uint8Array<ArrayBuffer> }>;
      };
      const chunks = output.filter((o) => o.type === 'chunk');
      expect(chunks).toHaveLength(1);
      modules = chunks[0]!.moduleIds.filter((id) => id !== entry);

      const site = 'https://example.com/';
      const page = createContext({
        WebAssembly,
        TextEncoder,
        TextDecoder,
        URL,
        // Serves what the build emitted, and nothing else.
        fetch: async (url: URL) => {
          const file = output.find((o) => o.type === 'asset' && `${site}${o.fileName}` === url.href);
          return new Response(file?.source, { status: file === undefined ? 404 : 200 });
        },
      });
      runInContext(chunks[0]!.code.replaceAll('import.meta.url', JSON.stringify(`${site}app.js`)), page);
      run = async (code) => JSON.parse((await runInContext(`(async () => JSON.stringify(await (${code})))()`, page)) as string);
    }, 60_000);

    it('pulls in nothing but its own files', () => {
      const own = fileURLToPath(new URL('../../dist/', import.meta.url));
      expect(modules).not.toEqual([]);
      expect(modules.filter((id) => !id.startsWith(own))).toEqual([]);
    });

    it('loads its module and titles records there', async () => {
      expect(await run('typeof process + typeof require + typeof Buffer')).toBe('undefined'.repeat(3));
      const title = (record: string): Promise<RecordTitle> =>
        run(`createTitler(${JSON.stringify(CONFIG)}).then((t) => t.titleOf(${record}))`);
      expect(await title("{ slug: 'i', last_name: 'Hollowbrook', first_name: ' Ines' }")).toEqual({ title: 'Hollowbrook, Ines', source: 'template' });
      expect(await title("{ slug: 'i', body: '# A day\\n' }")).toEqual({ title: 'A day', source: 'heading' });
      expect(await title("{ slug: 'i' }")).toEqual({ title: 'i', source: 'key' });
    });
  });

  // The same engine on both sides, so the same answer: compare with the addon.
  const wasm = built ? readFileSync(wasmFile) : undefined;

  it('answers as the library does, value for value', async () => {
    const title =
      "${{ [n, big, whole, tiny, huge, on, at.toISOString(), list.join('+'), deep.x, typeof gone, typeof none].join('|') }}";
    const config = { path: '${{ slug }}', title };
    const records = [
      { n: 1.5, big: 2n ** 62n, whole: 3, tiny: 1e-7, huge: 1e21, on: false, at: new Date(0), list: [1, 'a'], deep: { x: 'y' }, gone: null, none: undefined },
      { n: NaN, big: -0, whole: -7, tiny: Infinity, huge: 2 ** 63, on: true, at: new Date('2026-03-09T23:59:59.123Z'), list: [], deep: { x: { z: 1 } } },
    ];
    const titler = await createTitler(config, { wasm: wasm! });
    const compiled = new addon.CompiledTitle(config.path, config.title, null);
    for (const record of records) {
      expect(titler.titleOf(record, 'k').source).toBe('template');
      expect(titler.titleOf(record, 'k')).toEqual(compiled.titleOf(record, 'k'));
    }
  });

  it('lists the template fields, and uses a given key', async () => {
    const titler = await createTitler(CONFIG, { wasm: wasm! });
    expect(titler.fields).toEqual(['last_name', 'first_name']);
    expect(titler.titleOf({ slug: 'i' }, 'stored/at')).toEqual({ title: 'stored/at', source: 'key' });
    expect((await createTitler({ path: '${{ slug }}' }, { wasm: wasm! })).fields).toEqual([]);
  });

  it('throws the typed errors opening and rendering do', async () => {
    await expect(createTitler({ path: '${{ slug }}', title: '${{ a' }, { wasm: wasm! })).rejects.toMatchObject({
      name: 'ConfigError',
      code: 'config_invalid',
      message: expect.stringContaining('gitsheet.title: '),
    });
    const titler = await createTitler(CONFIG, { wasm: wasm! });
    const failed = { name: 'PathTemplateError', code: 'path_render_failed' };
    expect(() => titler.titleOf({})).toThrow(expect.objectContaining(failed));
    expect(() => titler.titleOf({ slug: 'a', list: [1, null] })).toThrow(
      expect.objectContaining({ ...failed, message: expect.stringContaining('list.1') }),
    );
    expect(() => titler.titleOf({ slug: 'a', n: 2n ** 64n })).toThrow(expect.objectContaining(failed));
  });
});
