// `gitsheets/title` in a browser: record titles without a repository, for an
// editor. See specs/behaviors/titles.md "In a browser".
//
// The core's rule in JavaScript, in two layers. `createTitler` runs no code: it
// answers every template without expressions, at once. `createSandboxedTitler`
// runs expressions too, in a frame that can reach neither page nor network.
// Node resolves this entry to ./node.ts, which has the same exports. Nothing
// here may need Node, and nothing may evaluate text in the page's own realm.

import { PathTemplateError } from '../errors.js';
import { toEngine, toFields, type Fields } from './record.js';
import { titleConfigError, TitleRule } from './rule.js';
import { Sandbox, type Outcome } from './sandbox.js';
import type {
  RecordTitle,
  SandboxedTitle,
  SandboxedTitler,
  SandboxFailure,
  SandboxOptions,
  TitleConfig,
  Titler,
} from './types.js';

export { FRAME_SCRIPT_HASH, SANDBOX_FRAME_HTML } from './frame.js';
export type * from './types.js';

/**
 * Prepare one sheet's title rule. Its `titleOf` is then synchronous. A `title`
 * with an expression needs {@link createSandboxedTitler}: see `needsSandbox`.
 *
 * @throws ConfigError | PathTemplateError for a template that does not parse.
 *         Whether an expression is JavaScript is not checked here.
 */
export async function createTitler(config: TitleConfig): Promise<Titler> {
  const rule = new TitleRule(config);
  const needsSandbox = (rule.title?.expressions.length ?? 0) > 0;
  return {
    fields: rule.title?.fields() ?? [],
    needsSandbox,
    titleOf(record, key) {
      const fields = toFields(record);
      const title =
        rule.contentTitle(fields, needsSandbox ? undefined : []) ?? keyTitle(key ?? renderPath(rule, fields, undefined));
      return needsSandbox ? { ...title, pending: true } : title;
    },
  };
}

/**
 * Prepare one sheet's title rule, with its expressions run in a sandboxed
 * frame added to the page (none is, when neither template has one). Call
 * `dispose` when done with it.
 *
 * @throws ConfigError | PathTemplateError for a template that does not parse,
 *         or an expression that is not JavaScript; Error when the sandbox does
 *         not start.
 */
export async function createSandboxedTitler(config: TitleConfig, options: SandboxOptions = {}): Promise<SandboxedTitler> {
  const rule = new TitleRule(config);
  const inTitle = rule.title?.expressions ?? [];
  const sources = [...inTitle, ...rule.path.expressions];
  const titleRun = inTitle.map((_, i) => i);
  const pathRun = rule.path.expressions.map((_, i) => inTitle.length + i);

  const started = sources.length > 0 ? await Sandbox.start(sources, options) : undefined;
  const sandbox = started?.sandbox;
  const broken = started?.broken[0];
  if (broken !== undefined) {
    sandbox!.dispose();
    const message = `expression "${sources[broken]}" is not a JavaScript expression`;
    throw broken < inTitle.length ? titleConfigError(message) : new PathTemplateError('path_render_failed', message);
  }

  async function evaluate(run: readonly number[], records: readonly Fields[]): Promise<Outcome[]> {
    if (run.length === 0 || records.length === 0) return records.map(() => []);
    return sandbox!.evaluate(run, records.map(toEngine));
  }

  /** The title of each record's own content, and why its template was not tried. */
  async function contentTitles(
    records: readonly Fields[],
  ): Promise<{ title: RecordTitle | undefined; reason: SandboxFailure | undefined }[]> {
    const outcomes = await evaluate(titleRun, records);
    return records.map((record, i) => {
      const outcome = outcomes[i]!;
      const reason = typeof outcome === 'string' ? outcome : undefined;
      return { title: rule.contentTitle(record, typeof outcome === 'string' ? undefined : outcome), reason };
    });
  }

  return {
    fields: rule.title?.fields() ?? [],
    async titleOf(record, key) {
      const fields = toFields(record);
      const [{ title, reason }] = (await contentTitles([fields])) as [Awaited<ReturnType<typeof contentTitles>>[number]];
      if (title) return withReason(title, reason);
      if (key !== undefined) return withReason(keyTitle(key), reason);
      const [outcome] = await evaluate(pathRun, [fields]);
      if (typeof outcome === 'string') throw new PathTemplateError('path_render_failed', `cannot render "${config.path}": ${outcome}`);
      return withReason(keyTitle(renderPath(rule, fields, outcome)), reason);
    },
    async titlesOf(entries) {
      const list = Array.from(entries, ({ record, key }) => {
        try {
          return { key, fields: toFields(record) };
        } catch {
          return { key, fields: undefined };
        }
      });
      const titled = (await contentTitles(list.flatMap(({ fields }) => (fields ? [fields] : [])))).values();
      return list.map(({ key, fields }) => {
        if (!fields) return withReason(keyTitle(key), 'invalid_record');
        const { title, reason } = titled.next().value!;
        return withReason(title ?? keyTitle(key), reason);
      });
    },
    dispose: () => sandbox?.dispose(),
  };
}

const keyTitle = (title: string): RecordTitle => ({ title, source: 'key' });

const withReason = (title: RecordTitle, reason: SandboxFailure | undefined): SandboxedTitle =>
  reason === undefined ? title : { ...title, reason };

/** The key `path` gives; `outcome` is what its expressions gave, when they were run. */
function renderPath(rule: TitleRule, record: Fields, outcome: Exclude<Outcome, string> | undefined): string {
  if (outcome === undefined && rule.path.expressions.length > 0) {
    throw new PathTemplateError('path_render_failed', 'the key needs an expression of `path`: pass the key, or use createSandboxedTitler');
  }
  return rule.path.renderPath(record, outcome ?? []);
}
