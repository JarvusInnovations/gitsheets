// `format=geojson`: an RFC 7946 FeatureCollection from the library's encoder,
// under the sheet's effective geometry. See specs/api/http.md § Formats and
// specs/behaviors/geometry.md § GeoJSON.
//
// The route has already filtered, sorted and paged the records, and holds
// each record's path beside it, so each is encoded with the library's
// `toGeoJSONFeature` (id: the path). The collection is framed exactly as the
// library's `encodeGeoJSON` frames it (one feature per line), ends with a
// newline as `git sheet query --format=geojson` does, and is written
// with the API's `toJson`, so an integer beyond 2^53 (a BigInt from the
// binding) is written exactly instead of failing the response.

import type { Readable } from 'node:stream';

import { toGeoJSONFeature, type GeometryDeclaration } from 'gitsheets';

import { toJson } from '../errors.js';
import { linesStream, type Entry } from './lines.js';

export function geojson(entries: readonly Entry[], geometry: GeometryDeclaration): Readable {
  return linesStream(
    (function* () {
      yield '{"type":"FeatureCollection","features":[';
      let count = 0;
      for (const e of entries) {
        const feature = toGeoJSONFeature(e.record, geometry, { id: e.path });
        yield `${count === 0 ? '\n' : ',\n'}${toJson(feature)}`;
        count++;
      }
      yield count === 0 ? ']}\n' : '\n]}\n';
    })(),
  );
}
