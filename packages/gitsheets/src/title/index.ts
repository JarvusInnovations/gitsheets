// `gitsheets/title`: record titles without a repository, for an editor in a
// browser. See specs/behaviors/titles.md "In a browser".
//
// The core's template evaluator runs here as WebAssembly (the `gitsheets-wasm`
// crate), so a record titled before it is committed gets the title it will
// have afterwards. Nothing this module imports, directly or not, may need
// Node: src/title/title-browser.test.ts holds it to that.

import { ConfigError, PathTemplateError } from '../errors.js';
import type { RecordTitle } from './types.js';

export type { RecordTitle } from './types.js';

/** The parts of a sheet's config a title comes from. A `SheetConfig` is one. */
export interface TitleConfig {
  readonly path: string;
  readonly title?: string | undefined;
  readonly format?: { readonly body?: string | undefined } | undefined;
}

export interface TitlerOptions {
  /**
   * The module `gitsheets-title.wasm`, compiled or as bytes. By default it is
   * fetched from beside this file, which a bundler that understands
   * `new URL(…, import.meta.url)` arranges.
   */
  readonly wasm?: WebAssembly.Module | ArrayBuffer | Uint8Array<ArrayBuffer>;
}

/** One sheet's title rule. */
export interface Titler {
  /**
   * The fields the sheet's `title` template names, in template order; empty
   * when it declares none. Inside an expression this is a scan for
   * identifiers, which may list a word that is no field.
   */
  readonly fields: readonly string[];
  /**
   * The title of `record`. `key` is where the record is stored; without it, a
   * record that needs its key has it rendered by `path`.
   *
   * @throws PathTemplateError when the title falls to the key and `path`
   *         cannot render it, or when the record holds a value no record can.
   */
  titleOf(record: Readonly<Record<string, unknown>>, key?: string): RecordTitle;
}

interface Exports {
  readonly memory: WebAssembly.Memory;
  gs_alloc(length: number): number;
  gs_compile(pointer: number, length: number): number;
  gs_title(pointer: number, length: number): number;
  gs_reply(): number;
}

type Reply<T> = { ok: T } | { error: { class: string; code: string; message: string } };

let bundled: Promise<WebAssembly.Module> | undefined;

async function fetchBundled(): Promise<WebAssembly.Module> {
  const url = new URL('./gitsheets-title.wasm', import.meta.url);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`cannot load ${url.href}: HTTP ${response.status}`);
  return WebAssembly.compile(await response.arrayBuffer());
}

async function loadModule(given: TitlerOptions['wasm']): Promise<WebAssembly.Module> {
  if (given instanceof WebAssembly.Module) return given;
  if (given !== undefined) return WebAssembly.compile(given);
  bundled ??= fetchBundled();
  try {
    return await bundled;
  } catch (error) {
    bundled = undefined; // a failed load is tried again
    throw error;
  }
}

/** Prepare one sheet's title rule. Its `titleOf` is then synchronous. */
export async function createTitler(config: TitleConfig, options: TitlerOptions = {}): Promise<Titler> {
  const module = await loadModule(options.wasm);
  const { exports } = await WebAssembly.instantiate(module, {});
  const core = exports as unknown as Exports;

  function call<T>(fn: 'gs_compile' | 'gs_title', input: unknown): T {
    const bytes = new TextEncoder().encode(JSON.stringify(input));
    const pointer = core.gs_alloc(bytes.length);
    new Uint8Array(core.memory.buffer, pointer, bytes.length).set(bytes);
    const length = core[fn](pointer, bytes.length);
    const text = new TextDecoder().decode(new Uint8Array(core.memory.buffer, core.gs_reply(), length));
    const reply = JSON.parse(text) as Reply<T>;
    if ('ok' in reply) return reply.ok;
    const { class: kind, code, message } = reply.error;
    if (kind === 'ConfigError') throw new ConfigError('config_invalid', message);
    throw new PathTemplateError(code === 'path_invalid_chars' ? code : 'path_render_failed', message);
  }

  const fields = call<string[]>('gs_compile', {
    path: config.path,
    title: config.title,
    body: config.format?.body,
  });
  return {
    fields,
    titleOf: (record, key) => call<RecordTitle>('gs_title', { record: encode(record, []), key }),
  };
}

/**
 * A record value as the JSON the module reads (`decode` in the crate), under
 * the marshalling rules every write follows: a `null` or `undefined` field is
 * absent, and a whole `number` in the safe range is an integer.
 */
function encode(value: unknown, at: readonly (string | number)[]): unknown {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isSafeInteger(value) ? ['i', String(BigInt(value))] : ['f', String(value)];
    case 'bigint':
      return ['i', String(value)];
    case 'object': {
      if (value === null) break;
      if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) break;
        return ['d', value.toISOString()];
      }
      if (Array.isArray(value)) return ['a', ...value.map((item, i) => encode(item, [...at, i]))];
      return Object.fromEntries(
        Object.entries(value)
          .filter(([, v]) => v !== null && v !== undefined)
          .map(([k, v]) => [k, encode(v, [...at, k])]),
      );
    }
  }
  throw new PathTemplateError(
    'path_render_failed',
    `cannot title the record: ${at.join('.') || 'it'} holds a value no record can (${value === null ? 'null' : value instanceof Date ? 'an invalid date' : typeof value})`,
  );
}
