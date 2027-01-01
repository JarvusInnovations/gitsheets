// The rule for a record's title, without the expressions of its template:
// a twin of rust/gitsheets-core/src/title.rs. See specs/behaviors/titles.md.

import { ConfigError, GitsheetsError } from '../errors.js';
import type { Fields } from './record.js';
import { Template, type ExpressionText } from './template.js';
import { oneLine, openingHeading } from './text.js';
import type { RecordTitle, TitleConfig } from './types.js';

/** A failure of the `title` template is the config's. */
export const titleConfigError = (message: string): ConfigError =>
  new ConfigError('config_invalid', `gitsheet.title: ${message}`);

export class TitleRule {
  readonly path: Template;
  readonly title: Template | undefined;
  readonly #body: string | undefined;

  constructor(config: TitleConfig) {
    this.path = new Template(config.path);
    this.#body = config.format?.body;
    try {
      this.title = config.title === undefined ? undefined : new Template(config.title);
    } catch (error) {
      throw error instanceof GitsheetsError ? titleConfigError(error.message) : error;
    }
  }

  /**
   * The title the record's own content gives. `expressions` is what those of
   * the template gave; `undefined` leaves the template out.
   */
  contentTitle(record: Fields, expressions: readonly ExpressionText[] | undefined): RecordTitle | undefined {
    const label = expressions && this.title?.renderLabel(record, expressions);
    const text = label === undefined ? undefined : oneLine(label);
    if (text !== undefined) return { title: text, source: 'template' };
    const body = this.#body !== undefined && Object.hasOwn(record, this.#body) ? record[this.#body] : undefined;
    const heading = typeof body === 'string' ? openingHeading(body) : undefined;
    const title = heading === undefined ? undefined : oneLine(heading);
    return title === undefined ? undefined : { title, source: 'heading' };
  }
}
