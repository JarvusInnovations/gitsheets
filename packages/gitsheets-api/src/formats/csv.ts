// `format=csv`: flat and lossy, as `gitsheets-axi query --csv-out`.
// See specs/api/http.md § Formats.

import type { Readable } from 'node:stream';

import { toJson } from '../errors.js';
import { compareCodePoints } from '../query.js';
import { linesStream, type Entry } from './lines.js';

function csvCell(v: unknown): string {
  let s: string;
  if (v === undefined || v === null) s = '';
  else if (typeof v === 'string') s = v;
  else if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') s = String(v);
  else if (v instanceof Date) s = v.toISOString();
  else s = toJson(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * A header row of the union of the records' top-level fields, sorted by code
 * point, then one row per record; nested values JSON-encoded, datetimes as
 * ISO 8601 in UTC. CRLF line ends (RFC 4180).
 */
export function csv(entries: readonly Entry[]): Readable {
  const columns = new Set<string>();
  for (const e of entries) for (const k of Object.keys(e.record)) columns.add(k);
  const header = [...columns].sort(compareCodePoints);
  return linesStream(
    (function* () {
      yield `${header.map(csvCell).join(',')}\r\n`;
      for (const e of entries) yield `${header.map((h) => csvCell(e.record[h])).join(',')}\r\n`;
    })(),
  );
}
