import { RECORD_PATH_KEY, type Sheet } from 'gitsheets';

/**
 * A record's title for output that already shows its key
 * (specs/behaviors/titles.md "Where titles show"): `undefined` when the title
 * is only the key, or repeats it, so it would say nothing. Pass `key` for a record that does
 * not carry its path, as a diff's does not.
 */
export async function titleBeside(
  sheet: Sheet,
  record: object,
  key?: string,
): Promise<string | undefined> {
  const keyed = key === undefined ? record : { ...record, [RECORD_PATH_KEY]: key };
  const { title, source } = await sheet.titleOf(keyed as never);
  const shown = (keyed as Record<symbol, unknown>)[RECORD_PATH_KEY];
  return source === 'key' || title === shown ? undefined : title;
}

/** `{ title }` for a result object that names one record, or nothing to add. */
export async function titleEntry(sheet: Sheet, record: object): Promise<{ title?: string }> {
  const title = await titleBeside(sheet, record);
  return title === undefined ? {} : { title };
}

/** How a message names a record: its key, then its title when it has one. */
export function keyWithTitle(key: string, title: string | undefined): string {
  return title === undefined ? key : `${key} (${title})`;
}
