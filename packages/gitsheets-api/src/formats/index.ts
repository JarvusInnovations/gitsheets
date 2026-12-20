// The records route's representations. See specs/api/http.md § Formats.

import type { RecordsFormat } from '../wire.js';

export { csv } from './csv.js';
export { geojson, pointOf } from './geojson.js';
export { ndjson } from './ndjson.js';
export type { Entry } from './lines.js';

export const FORMATS: readonly RecordsFormat[] = ['json', 'ndjson', 'csv', 'geojson'];

export const CONTENT_TYPES: Record<RecordsFormat, string> = {
  json: 'application/json; charset=utf-8',
  ndjson: 'application/x-ndjson',
  csv: 'text/csv; charset=utf-8; header=present',
  geojson: 'application/geo+json',
};
