// Text rules shared by the title sources: rust/gitsheets-core/src/title.rs.

// Rust's `char::is_whitespace`, which `String#trim` differs from at U+0085
// and U+FEFF.
export const SPACE = '[\\t-\\r \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const IS_SPACE = new RegExp(`^${SPACE}$`);
const INNER_BREAK = /[\0-\x1f\x7f-\x9f\u2028\u2029]/;
const BLANK = new RegExp(`^(?:${SPACE}|[\\0-\\x1f\\x7f-\\x9f])*$`);

export function trim(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && IS_SPACE.test(text[start]!)) start++;
  while (end > start && IS_SPACE.test(text[end - 1]!)) end--;
  return text.slice(start, end);
}

/** Whether `text` shows a person nothing. */
export const isBlank = (text: string): boolean => BLANK.test(text);

/**
 * `text` as one line that is safe to print: control characters become spaces,
 * and the ends are trimmed. `undefined` when nothing is left.
 */
export function oneLine(text: string): string | undefined {
  return text.split(INNER_BREAK).map(trim).filter(Boolean).join(' ') || undefined;
}

/**
 * The level-one heading `body` opens with: its first line that is not blank,
 * when that is `# <text>` from the first column, less a closing run of `#`.
 */
export function openingHeading(body: string): string | undefined {
  for (let start = 0; start < body.length; ) {
    const end = body.indexOf('\n', start);
    const line = body.slice(start, end === -1 ? body.length : end);
    if (trim(line) !== '') {
      if (!line.startsWith('# ')) return undefined;
      const text = trim(line.slice(2));
      const open = text.replace(/#+$/, '');
      return trim(open === '' || /[ \t]$/.test(open) ? open : text) || undefined;
    }
    if (end === -1) break;
    start = end + 1;
  }
  return undefined;
}
