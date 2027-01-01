import { RECORD_PATH_KEY, type Sheet } from 'gitsheets';

/** The help line of a command that takes `--title`. */
export const TITLE_FLAG_HELP = `  --title              Show record titles (the sheet's \`title\` template, or the heading a
                       markdown body opens with, or the key)`;

/** The longest title a line of text shows, in characters. */
const TITLE_LIMIT = 120;

/**
 * What to call the record stored at `key`, for a command given `--title`
 * (gitsheets' specs/behaviors/titles.md "Where titles show"). Never fails: a
 * title that cannot be made is the key.
 */
export async function titleFor(sheet: Sheet, record: object, key: string): Promise<string> {
  try {
    return (await sheet.titleOf({ ...record, [RECORD_PATH_KEY]: key } as never)).title;
  } catch {
    return key;
  }
}

/** How a line names a record: its key, then its title when it is given one. */
export function keyWithTitle(key: string, title: string | undefined): string {
  if (title === undefined || title === key) return key;
  const chars = [...title];
  return `${key} (${chars.length > TITLE_LIMIT ? `${chars.slice(0, TITLE_LIMIT - 1).join('')}…` : title})`;
}
