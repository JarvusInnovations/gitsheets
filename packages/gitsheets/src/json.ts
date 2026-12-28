// The one JSON writer for record data. The core's integers are 64-bit, so a
// record may hold an integer beyond 2^53 − 1, which the binding surfaces as a
// BigInt and `JSON.stringify` refuses. See specs/api/conventions.md "Public
// helper exports".

/**
 * `JSON.stringify` with BigInt integers written as JSON numbers, exactly.
 *
 * `JSON.rawJSON` would do it where the runtime has it; one path that needs no
 * newer built-in serves everywhere: each BigInt becomes a placeholder string
 * holding a random marker and its digits, and each quoted placeholder in the
 * output is swapped for the bare digits. A placeholder is replaced only when
 * the output holds exactly as many markers as BigInts were written; a
 * record string or key that happens to contain the marker makes the counts
 * differ, and the call retries with a fresh marker.
 */
export function stringifyJson(value: unknown, space?: number): string {
  for (;;) {
    const marker = `\u0000gitsheets-bigint-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}:`;
    let written = 0;
    const text = JSON.stringify(
      value,
      (_key, v: unknown) => {
        if (typeof v !== 'bigint') return v;
        written++;
        return `${marker}${v.toString()}`;
      },
      space,
    );
    if (written === 0) return text;
    // The marker as JSON writes it inside a string ("\u0000…").
    const quoted = JSON.stringify(marker).slice(1, -1);
    if (text.split(quoted).length - 1 !== written) continue;
    const pattern = new RegExp(`"${quoted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(-?\\d+)"`, 'g');
    let replaced = 0;
    const out = text.replace(pattern, (_m, digits: string) => {
      replaced++;
      return digits;
    });
    if (replaced === written) return out;
  }
}
