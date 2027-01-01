/** A record's title and which source gave it. */
export interface RecordTitle {
  readonly title: string;
  /**
   * `template`: the sheet's `title` template. `heading`: the level-one heading
   * a markdown body opens with. `key`: the record's key.
   */
  readonly source: 'template' | 'heading' | 'key';
}

/** The parts of a sheet's config a title comes from. A `SheetConfig` is one. */
export interface TitleConfig {
  readonly path: string;
  readonly title?: string | undefined;
  readonly format?: { readonly body?: string | undefined } | undefined;
}

/** A title made without running code. */
export interface DraftTitle extends RecordTitle {
  /**
   * The `title` template has an expression this titler does not run, so this
   * is only the heading or the key; the sandboxed titler has the real title.
   */
  readonly pending?: true;
}

/** One sheet's title rule, for everything but expressions in a browser. */
export interface Titler {
  /**
   * The fields the sheet's `title` template names, in template order; empty
   * when it declares none. Inside an expression this is a scan for
   * identifiers, which may list a word that is no field.
   */
  readonly fields: readonly string[];
  /**
   * Whether the `title` template has an expression this titler does not run.
   * Always `false` in Node, where the library's own engine runs them.
   */
  readonly needsSandbox: boolean;
  /**
   * The title of `record`. `key` is where the record is stored; without it, a
   * record that needs its key has it rendered by `path`.
   *
   * @throws PathTemplateError when the title falls to the key and `path`
   *         cannot render it, or when the record holds a value no record can.
   */
  titleOf(record: Readonly<Record<string, unknown>>, key?: string): DraftTitle;
}

/**
 * Why a template's expressions gave no answer. `timeout`: one ran too long and
 * was stopped. `unavailable`: the sandbox could not run or answered nonsense.
 * `disposed`: the titler was. `invalid_record`: the record holds a value no
 * record can (`titlesOf` only).
 */
export type SandboxFailure = 'timeout' | 'unavailable' | 'disposed' | 'invalid_record';

export interface SandboxedTitle extends RecordTitle {
  /** Set when this is a fallback because the template could not be tried. */
  readonly reason?: SandboxFailure;
}

export interface SandboxOptions {
  /** How long the expressions of one record may run, in milliseconds. Default 250. */
  readonly timeoutMs?: number;
  /**
   * How long to wait for the sandbox to start, in milliseconds. Default
   * 10 000. A page whose content security policy blocks it waits this long.
   */
  readonly startTimeoutMs?: number;
  /**
   * Where the page serves `SANDBOX_FRAME_HTML` itself. By default the frame is
   * made from a string, and so is under the page's own content security policy
   * as well as its own.
   */
  readonly frameUrl?: string | URL;
}

/** One sheet's title rule, its expressions run in a sandbox. */
export interface SandboxedTitler {
  /** As {@link Titler.fields}. */
  readonly fields: readonly string[];
  /** As {@link Titler.titleOf}, with the template's expressions run. */
  titleOf(record: Readonly<Record<string, unknown>>, key?: string): Promise<SandboxedTitle>;
  /** The titles of many records, in one message to the sandbox. Never rejects. */
  titlesOf(
    entries: Iterable<{ readonly record: Readonly<Record<string, unknown>>; readonly key: string }>,
  ): Promise<SandboxedTitle[]>;
  /**
   * Remove the sandbox. Titles asked for afterwards, or still awaited, are
   * fallbacks. In Node there is none, and this does nothing.
   */
  dispose(): void;
}
