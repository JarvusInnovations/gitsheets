// `format=geojson`: an RFC 7946 FeatureCollection, geometry from the sheet's
// `[gitsheet.geometry]` point hint. See specs/api/http.md § [gitsheet.geometry].

import type { Readable } from 'node:stream';

import { toJson } from '../errors.js';
import type { GeometryPolicy } from '../wire.js';
import { linesStream, type Entry } from './lines.js';

function coordinate(v: unknown, limit: number): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= -limit && n <= limit ? n : null;
}

/** A record's Point, or `null` when either coordinate is missing, not a number, or out of range. */
export function pointOf(record: Record<string, unknown>, geometry: GeometryPolicy): { type: 'Point'; coordinates: [number, number] } | null {
  const lat = coordinate(record[geometry.point.latitude], 90);
  const lng = coordinate(record[geometry.point.longitude], 180);
  return lat !== null && lng !== null ? { type: 'Point', coordinates: [lng, lat] } : null;
}

export function geojson(entries: readonly Entry[], geometry: GeometryPolicy): Readable {
  return linesStream(
    (function* () {
      yield '{"type":"FeatureCollection","features":[';
      let first = true;
      for (const e of entries) {
        const feature = { type: 'Feature', id: e.path, geometry: pointOf(e.record, geometry), properties: e.record };
        yield `${first ? '' : ','}${toJson(feature)}`;
        first = false;
      }
      yield ']}\n';
    })(),
  );
}
