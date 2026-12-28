import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { stringify as csvStringify } from 'csv-stringify/sync';
import { encodeGeoJSON, geometryOf, stringifyJson, type GeometryDeclaration } from 'gitsheets';

export type ExportFormat = 'json' | 'ndjson' | 'csv' | 'geojson';

export interface ExportResult {
  path: string;
  rows: number;
  cols: number;
  columns: string[];
}

/**
 * Write the full record set to a side-channel file — the metabase-axi export
 * pattern (see kunchenguid/axi#32). This is purely additive: stdout keeps the
 * agent-optimized TOON preview; the file carries the complete payload only when
 * an export flag is passed. A bare flag auto-generates an owner-only (0600)
 * file under the OS temp dir (which the OS prunes); an explicit `=path`
 * persists wherever the caller points it.
 *
 * The JSON/NDJSON files are written verbatim (no injected fields), so they
 * round-trip straight back into `gitsheets-axi upsert` — JSON array for `json`,
 * one object per line for `ndjson`. CSV is flat: nested values are JSON-encoded
 * into their cell, so it's a lossy view for reporting, not a round-trip format.
 */
export function exportRecords(
  records: Array<Record<string, unknown>>,
  format: ExportFormat,
  explicitPath: string | undefined,
  sheetName: string,
): ExportResult {
  const path = explicitPath ?? autoPath(sheetName, format);
  mkdirSync(dirname(path), { recursive: true });

  const columns = unionColumns(records);
  const body = serialize(records, format, columns);
  writeFileSync(path, body, { mode: 0o600 });

  return { path, rows: records.length, cols: columns.length, columns };
}

export interface GeoJSONExportResult extends ExportResult {
  /** Features whose geometry is not null. */
  withGeometry: number;
  /** Records holding geometry fields that make no valid geometry (written as null). */
  invalidGeometry: number;
}

/**
 * Write the full record set as one RFC 7946 FeatureCollection through the
 * library's encoder (specs/behaviors/geometry.md § GeoJSON). `rows` counts
 * features; `columns` are the union of the features' `properties` keys.
 */
export async function exportGeoJSON(
  records: Array<Record<string, unknown>>,
  declaration: GeometryDeclaration,
  explicitPath: string | undefined,
  sheetName: string,
): Promise<GeoJSONExportResult> {
  const path = explicitPath ?? autoPath(sheetName, 'geojson');
  mkdirSync(dirname(path), { recursive: true });

  let invalidGeometry = 0;
  let body = '';
  for await (const chunk of encodeGeoJSON(records, declaration, {
    onInvalidGeometry: () => {
      invalidGeometry++;
    },
  })) {
    body += chunk;
  }
  writeFileSync(path, `${body}\n`, { mode: 0o600 });

  const omit = 'field' in declaration ? declaration.field : undefined;
  const columns = unionColumns(records).filter((c) => c !== omit);
  const withGeometry = records.filter((r) => geometryOf(r, declaration) !== null).length;
  return { path, rows: records.length, cols: columns.length, columns, withGeometry, invalidGeometry };
}

function serialize(
  records: Array<Record<string, unknown>>,
  format: ExportFormat,
  columns: string[],
): string {
  if (format === 'ndjson') {
    return (
      records.map((r) => stringifyJson(r)).join('\n') +
      (records.length > 0 ? '\n' : '')
    );
  }
  if (format === 'csv') {
    // Flat CSV: a stable header (union of keys) + one row per record. Nested
    // values (arrays / tables) are JSON-encoded so cells never read as
    // "[object Object]"; this makes CSV a lossy reporting view, not lossless.
    return csvStringify(records, {
      header: true,
      columns,
      cast: {
        object: (v) => stringifyJson(v),
        boolean: (v) => (v ? 'true' : 'false'),
      },
    });
  }
  return stringifyJson(records);
}

function autoPath(sheetName: string, format: ExportFormat): string {
  const dir = join(tmpdir(), 'gitsheets-axi');
  const ext = format;
  const safe = sheetName.replace(/[^A-Za-z0-9_.-]/g, '_') || 'sheet';
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return join(dir, `${safe}-${stamp}.${ext}`);
}

/** Keys across all records, first-seen order — the exported file's columns. */
function unionColumns(records: Array<Record<string, unknown>>): string[] {
  const seen = new Set<string>();
  const cols: string[] = [];
  for (const record of records) {
    for (const key of Object.keys(record)) {
      if (!seen.has(key)) {
        seen.add(key);
        cols.push(key);
      }
    }
  }
  return cols;
}
