import { Readable } from 'node:stream';

/** One record of a sheet, as the formats take it. */
export interface Entry {
  path: string;
  record: Record<string, unknown>;
}

/** Stream text chunks lazily, so a large export is never one string. */
export function linesStream(lines: Iterable<string>): Readable {
  return Readable.from(
    (function* () {
      for (const line of lines) yield Buffer.from(line, 'utf8');
    })(),
    { objectMode: false },
  );
}
