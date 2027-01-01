// `gitsheets/title` in Node: the same exports as ./index.ts, answered by the
// core itself, which runs expressions at once. Nothing needs a sandbox, so its
// options mean nothing here.

import { addon, callCore } from '../core.js';
import { GitsheetsError, PathTemplateError } from '../errors.js';
import type { RecordTitle, SandboxedTitler, SandboxOptions, TitleConfig, Titler } from './types.js';

export { FRAME_SCRIPT_HASH, SANDBOX_FRAME_HTML } from './frame.js';
export type * from './types.js';

export async function createTitler(config: TitleConfig): Promise<Titler> {
  const compiled = callCore(() => new addon.CompiledTitle(config.path, config.title ?? null, config.format?.body ?? null));
  return {
    fields: compiled.fieldNames(),
    needsSandbox: false,
    titleOf(record, key) {
      try {
        return callCore(() => compiled.titleOf(record, key)) as RecordTitle;
      } catch (error) {
        if (error instanceof GitsheetsError || !(error instanceof Error)) throw error;
        // A value the core cannot marshal: no record can hold it.
        throw new PathTemplateError('path_render_failed', `cannot title the record: ${error.message}`, { cause: error });
      }
    },
  };
}

export async function createSandboxedTitler(config: TitleConfig, _options: SandboxOptions = {}): Promise<SandboxedTitler> {
  const { fields, titleOf } = await createTitler(config);
  return {
    fields,
    async titleOf(record, key) {
      return titleOf(record, key);
    },
    async titlesOf(entries) {
      return Array.from(entries, ({ record, key }) => {
        try {
          return titleOf(record, key);
        } catch {
          return { title: key, source: 'key' as const, reason: 'invalid_record' as const };
        }
      });
    },
    dispose() {},
  };
}
