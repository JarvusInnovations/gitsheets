// `format=ndjson`: one verbatim record per line, no injected fields, so a
// line round-trips into a write. See specs/api/http.md § Formats.

import type { Readable } from 'node:stream';

import { toJson } from '../errors.js';
import { linesStream, type Entry } from './lines.js';

export function ndjson(entries: readonly Entry[]): Readable {
  return linesStream(
    (function* () {
      for (const e of entries) yield `${toJson(e.record)}\n`;
    })(),
  );
}
