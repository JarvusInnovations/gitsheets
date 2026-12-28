# Behavior: Geometry

## Rule

A record's schema may mark where the record's **geometry** is, with annotations
on the record's own properties, so the mark travels with the record's shape:
every tool reading the sheet, and every repository adopting a
[contract](contracts.md), sees the same one. There are two forms:

- **Field form** — one property holds a GeoJSON geometry object and carries
  OGC API Features Part 5's `x-ogc-role: primary-geometry` (and, optionally,
  OGC's `format: geometry-*`).
- **Pair form** — two number properties hold a point, one marked
  `x-gitsheets-role: latitude`, the other `x-gitsheets-role: longitude`.

The marks are **annotations**: like every `x-` keyword they never affect
validation ([validation.md](validation.md#validation-engine)). What a stored
geometry must look like — coordinates in range, a GeoJSON shape — is ordinary
JSON Schema the author writes on the property (`minimum`/`maximum`, a geometry
subschema); gitsheets adds no hidden check. gitsheets only *reads* the marks:
to tell consumers where the geometry is (`sheet.geometry()`), and to encode a
sheet as an RFC 7946 GeoJSON `FeatureCollection` from one shared encoder
(`sheet.queryGeoJSON()`, `git sheet query --format=geojson`,
`gitsheets-axi query --geojson-out`). Coordinates are WGS 84 longitude and
latitude in decimal degrees, as RFC 7946 requires; there is no other
coordinate reference system.

## Applies To

- [`.gitsheets/<sheet>.toml`](../concepts.md#sheet) — `[gitsheet.schema]`
- [behaviors/contracts.md](contracts.md) — marks in a contract document; agreement across a sheet's documents; identity
- [behaviors/validation.md](validation.md) — `x-` keywords are annotations
- [api/sheet.md](../api/sheet.md) — `sheet.geometry()`, `sheet.queryGeoJSON()`
- [api/cli.md](../api/cli.md) — `query --format=geojson`
- [api/axi.md](../api/axi.md) — `query --geojson-out`
- [api/python-binding.md](../api/python-binding.md) — `sheet_geometry`
- [api/http.md](../api/http.md) — `gitsheets-api`: `SheetInfo.geometry`, `format=geojson`
- [api/errors.md](../api/errors.md) — `geometry_undeclared`

## Concepts

- **Geometry mark** — a role annotation on a top-level property of the
  record's schema: `x-ogc-role = 'primary-geometry'`, or
  `x-gitsheets-role = 'latitude'` / `'longitude'`.
- **Effective geometry** — what a sheet's marks say, across its
  `[gitsheet.schema]` and every implemented contract (all must agree):
  `{ form: 'field', field, format? }`, `{ form: 'pair', latitude, longitude }`,
  or none.
- **Feature** — one record encoded as an RFC 7946 `Feature`.

## Marking geometry

### Field form

```toml
# .gitsheets/stops.toml
[gitsheet.schema.properties.location]
type = 'object'
format = 'geometry-point'
x-ogc-role = 'primary-geometry'
```

```json
{ "location": { "type": "object", "format": "geometry-point", "x-ogc-role": "primary-geometry" } }
```

- `x-ogc-role` and its value `primary-geometry` are OGC API Features Part 5's
  (Schemas). Other OGC role values (`id`, `secondary-geometry`, …) are plain
  annotations to gitsheets.
- `format` may be any of OGC's values: `geometry-point`, `geometry-multipoint`,
  `geometry-linestring`, `geometry-multilinestring`, `geometry-polygon`,
  `geometry-multipolygon`, `geometry-geometrycollection`, `geometry-any`,
  `geometry-point-or-multipoint`, `geometry-linestring-or-multilinestring`,
  `geometry-polygon-or-multipolygon`. It is **informational**: the validator
  ignores formats it does not know (and asserts formats only on strings), and
  `sheet.geometry()` reports it. It is optional.
- The property's shape is checked only by the schema written on it. OGC's
  logical schemas carry no `type` on a spatial property; a gitsheets schema
  usually does, because it validates what is stored. Both open.

### Pair form

```toml
[gitsheet.schema.properties.latitude]
type = 'number'
minimum = -90
maximum = 90
x-gitsheets-role = 'latitude'

[gitsheet.schema.properties.longitude]
type = 'number'
minimum = -180
maximum = 180
x-gitsheets-role = 'longitude'
```

`x-gitsheets-role` is gitsheets' own annotation, in the same placement and
style as OGC's role. The `minimum`/`maximum` lines are what keep coordinates in
range; the roles do not.

### Where marks are read

Only the **top-level `properties` of the record's root schema** — the schema
object Draft 7 evaluates at the root of `[gitsheet.schema]` (following a root
`$ref` chain into a [schema file](validation.md#schema-files-ref-to-a-json-file),
as the [template check](path-templates.md#template-fields-must-be-schema-required)
reads `required`) and the root of each contract document. A role anywhere else
(a nested object's properties, `definitions`, `items`, an `allOf` branch) is a
plain annotation with no effect.

A record need not hold its geometry: the marks never make a field required.
A record without it has `null` geometry; a sheet that needs every record
placed lists the fields in `required`, as for any field.

## Config errors

The marks never decide whether a *record* is valid. gitsheets does refuse a
*schema* whose marks it could not use, at the time it reads them — sheet open,
`contracts adopt`, `contracts verify`, and `sheet.geometry()` — because each
case below would otherwise make GeoJSON output silently pick one field over
another, or silently be all `null`:

| Condition | Why it is refused |
| --- | --- |
| More than one property marked `primary-geometry` | A feature has one `geometry`; picking one silently drops the other. OGC calls it *the* primary geometry. |
| More than one property marked `latitude`, or more than one `longitude` | Same: which pair is the point would be a guess. |
| A `latitude` mark without a `longitude` mark, or the reverse | A half-marked pair is never a point; every feature would be `null`. |
| A `primary-geometry` mark and pair marks together | One primary geometry per record. |
| An `x-gitsheets-role` value other than `latitude` / `longitude` | gitsheets owns this vocabulary; a typo (`lattitude`) would otherwise drop the geometry without a word. Unknown `x-ogc-role` values stay plain annotations: that vocabulary is OGC's. |
| A pair mark on a property whose `type` cannot be a number, or the field mark on one whose `type` cannot be an object | The mark points at a property that can never hold what it names. A property with no `type` is accepted. |
| A sheet's documents (its `[gitsheet.schema]` and implemented contracts) mark different geometry | Two parties' maps would disagree. Equal marks are one mark (a differing informational `format` does not count); a document that marks nothing takes no part. |

The first six apply to each document alone; the last to a sheet. The error is
`ConfigError` (`config_invalid`) for a sheet's `[gitsheet.schema]` and for the
disagreement, naming the document(s), and `ContractError` (`contract_invalid`)
for a contract document. A schema compiled where gitsheets does not read
marks (`validateRecord`, Python `validate_batch`, a consumer's document in
[consumer verification](contracts.md#consumer-verification)) is never refused
for its marks.

These refusals are tooling, not evaluation: no record ever passes or fails
because of a mark. The type rule is the closest to "the annotation affecting
evaluation"; if the author prefers, it is the one to turn into a warning.

## Effective geometry

`sheet.geometry()` (Python `sheet_geometry`) returns the sheet's effective
geometry as the core read it at open: `{ form: 'field', field, format? }`,
`{ form: 'pair', latitude, longitude }`, or `null`. A consumer — the encoder,
an HTTP layer, a map — reads one answer without parsing the schema itself.

## GeoJSON

One encoder, in the library, turns records into an RFC 7946
`FeatureCollection`. Every surface uses it: `sheet.queryGeoJSON()`,
`git sheet query --format=geojson`, `gitsheets-axi query --geojson-out`, and
`gitsheets-api`'s `format=geojson` ([api/http.md](../api/http.md)).

```json
{"type":"FeatureCollection","features":[
{"type":"Feature","id":"fishtown-library","geometry":{"type":"Point","coordinates":[-75.1335,39.9712]},"properties":{"latitude":39.9712,"longitude":-75.1335,"name":"Fishtown Library","slug":"fishtown-library"}}
]}
```

- **One `Feature` per record**, in the order the query yields them, one per
  line, with its members in the order `type`, `id`, `geometry`, `properties`.
- **`id`** is the record's path: the rendered path template with no extension,
  the string `query` annotates on each record and `get` / `read` take.
- **`geometry`**:
  - field form: the field's value when it is **structurally** a GeoJSON
    geometry — an object whose `type` is one of `Point`, `MultiPoint`,
    `LineString`, `MultiLineString`, `Polygon`, `MultiPolygon` with
    `coordinates` nested to match (positions of two or three finite numbers,
    no empty arrays), or a `GeometryCollection` whose `geometries` all are —
    re-emitted with `type` first; otherwise `null`. Ranges, ring closure and
    winding are not checked here: they are whatever schema the author wrote.
  - pair form: `{"type":"Point","coordinates":[<longitude>,<latitude>]}` when
    both are finite numbers, latitude in [-90, 90] and longitude in
    [-180, 180]; otherwise `null`.
  - The encoder never fails on a record. A record whose geometry fields are
    present but do not make a geometry (stored before the schema said so, or
    edited outside gitsheets) is written with `null` and counted: a line on
    stderr in the CLI, `invalid_geometry` in axi.
- **`properties`** is the record as `query`'s JSON writes it, minus the field
  form's geometry field (it is the feature's `geometry`); the pair form's two
  fields stay. An integer beyond ±(2^53 − 1) is written exactly, as a JSON number
  ([api/conventions.md § JSON output](../api/conventions.md#json-output)), wherever
  in the feature it sits. Field projection (`--fields`) applies to `properties`.
- **Nothing else.** No `bbox`, no `crs` (RFC 7946 removed it), no foreign
  members. Coordinates are written as stored, without rounding.
- **No geometry marked:** `ConfigError` (`geometry_undeclared`) before any
  record is read. There is no per-call geometry option: the mark lives with the
  shape.
- **Streaming.** Text chunks as records are read. An empty result is
  `{"type":"FeatureCollection","features":[]}`.
- The media type, for a consumer serving it, is `application/geo+json`.

## Canonical form

Nothing about [normalization](normalization.md) changes. Coordinates are
ordinary TOML numbers; a stored geometry object is an ordinary table (keys
sorted on disk, `coordinates` before `type`; arrays in order). GeoJSON output
does not depend on either: JSON has one number type, so whole-valued floats
([#389](https://github.com/JarvusInnovations/gitsheets/issues/389)) change the
bytes on disk but not the feature, and the encoder writes `type` first.

## Contracts

A mark is about the record alone, so it rides a contract like any other part of
the document ([contracts.md](contracts.md#geometry-and-other-annotations)):
it is in the canonical bytes and so in the contract's identity; rung 2 of
consumer verification is unaffected by it (annotations change no validation
result); a sheet may mark geometry its contracts do not, and may not mark
different geometry from them.

## Principles

**Inherited:**

- [Records carry their own path](../principles.md#records-carry-their-own-path)
  — the same reasoning for place: which fields make a record's geometry is a
  fact about the record, stated where its shape is stated.

**Local:**

- **Mark, don't validate.** An `x-` annotation says where the geometry is and
  nothing more; what makes a coordinate valid is ordinary schema anyone's
  validator can run. That is the JSON Schema draft's rule for `x-` keywords and
  the reason the marks borrow OGC's.
- **Borrow the keyword, not the dialect.** gitsheets stays on Draft-07 and
  takes only OGC's role and format names, so an OGC-aware tool recognizes the
  property and nothing else about gitsheets changes.
- **One geometry, every surface.** The schema says where the geometry is;
  `sheet.geometry()`, the encoder and every CLI read that one statement. There
  is no per-call override that could disagree with it.
- **Absent is not invalid.** A place not yet located is a record without
  coordinates, not a broken one.
- **Output never fails on stored data.** A read writes `null` for geometry it
  cannot use and says so; refusing belongs to writes and checks.
- **WGS 84 or nothing.** RFC 7946 fixed the reference system, and so does this.
