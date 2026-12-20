# Behavior: Geometry

## Rule

A record's schema may say where the record's **geometry** is: which fields hold
its coordinates. The statement is the `x-gitsheets-geometry` keyword, written
at the root of a sheet's `[gitsheet.schema]` or of a [contract](contracts.md)
document, so it travels with the record's shape: every tool reading the sheet,
and every repository adopting the contract, sees the same declaration.

gitsheets knows the keyword. Strict compilation accepts it (at a document's
root, nowhere else), checks it against the document it sits in, and asserts it
on every write as part of the JSON Schema layer of
[validation](validation.md): coordinates, when present, are in range. A record
with no coordinates is valid and has no geometry. The declaration also drives
one shared **GeoJSON encoder**: a sheet that declares geometry can be read as
an [RFC 7946](https://www.rfc-editor.org/rfc/rfc7946) `FeatureCollection`
(`sheet.queryGeoJSON()`, `git sheet query --format=geojson`,
`gitsheets-axi query --geojson-out`). Coordinates are WGS 84 longitude and
latitude in decimal degrees, as RFC 7946 requires; there is no other
coordinate reference system.

## Applies To

- [`.gitsheets/<sheet>.toml`](../concepts.md#sheet) — `[gitsheet.schema]`
- [behaviors/contracts.md](contracts.md) — the keyword in a contract document, composition, verification
- [behaviors/validation.md](validation.md) — strict mode's one gitsheets keyword; the write-time assertion
- [api/sheet.md](../api/sheet.md) — `sheet.geometry()`, `sheet.queryGeoJSON()`
- [api/cli.md](../api/cli.md) — `query --format=geojson`
- [api/axi.md](../api/axi.md) — `query --geojson-out`
- [api/errors.md](../api/errors.md) — `geometry_undeclared`; the geometry issue

## Concepts

- **Geometry declaration** — the value of `x-gitsheets-geometry`: a table naming
  the record's geometry fields, in one of two forms (below).
- **Point form** — two top-level number fields, one latitude and one
  longitude. The record's geometry is the point they make.
- **Object form** — one top-level field that holds a GeoJSON geometry object
  (`Point`, `LineString`, `Polygon`, and the `Multi*` forms). Lines and areas
  need this form.
- **Effective geometry** — the declaration that governs a sheet: the one its
  local schema and its implemented contracts carry. All of them must agree.
- **Feature** — one record encoded as an RFC 7946 `Feature`.

## Declaration

```toml
# Point form: a place stored as two numbers
[gitsheet.schema]
type = 'object'
required = ['slug']
x-gitsheets-geometry = { latitude = 'latitude', longitude = 'longitude' }

[gitsheet.schema.properties.latitude]
type = 'number'

[gitsheet.schema.properties.longitude]
type = 'number'
```

```toml
# Object form: a route stored as a GeoJSON geometry
[gitsheet.schema]
type = 'object'
x-gitsheets-geometry = { field = 'route' }

[gitsheet.schema.properties.route]
type = 'object'
```

The same keyword at the root of a contract document (TOML or JSON) declares
the geometry of every record conforming to the contract:

```json
{
  "$id": "https://example.org/places/v1",
  "type": "object",
  "x-gitsheets-geometry": { "latitude": "lat", "longitude": "lng" },
  "properties": { "lat": { "type": "number" }, "lng": { "type": "number" } }
}
```

| Key | Form | Meaning |
| --- | --- | --- |
| `latitude` | point | The top-level field holding the latitude |
| `longitude` | point | The top-level field holding the longitude |
| `field` | object | The top-level field holding a GeoJSON geometry object |

A declaration has either both point keys or `field`, never both. Every other
key is reserved: a later version may add one (an altitude field, a restriction
on the object form's geometry types) without changing what these mean.

### Compile-time rules

Checked wherever a schema document is compiled: at sheet open, at
`contracts adopt`, in `contracts verify`, and when a standalone schema is
compiled (`validateRecord`, Python `validate_batch`, a consumer's contract
document in [consumer verification](contracts.md#consumer-verification)).

1. **Root only.** The keyword is accepted at the root of `[gitsheet.schema]`
   as written in the sheet config, and at the root of a contract document.
   Anywhere else (inside a property, under `allOf`, in a [schema
   file](validation.md#schema-files-ref-to-a-json-file)) it is an unknown
   keyword and fails strict compilation as any other would.
2. **One form, known keys.** The value is a table with exactly `latitude` and
   `longitude`, or exactly `field`. Each is a non-empty string naming a
   top-level field. `latitude` and `longitude` name different fields.
3. **The fields are declared, with the right type, in the same document.** The
   named fields are keys of the document's top-level `properties` (for
   `[gitsheet.schema]`, read through a root `$ref` chain, as the
   [template check](path-templates.md#template-fields-must-be-schema-required)
   reads `required`). A point field's `type` is `'number'` or `'integer'` (or
   an array of only those); the object field's `type` is `'object'`. A declaration is therefore meaningful
   alone: a contract that declares geometry defines the fields it names.
4. **Declarations agree.** When more than one document of a sheet's effective
   schema declares geometry (its local schema and any implemented contract),
   all the declarations are equal: same form, same field names. Equal
   declarations are one declaration. Unequal ones are a configuration error
   at sheet open naming the two documents.

The declaration does **not** make its fields required. A record without
coordinates is valid; its geometry is `null`. A sheet that needs every record
placed lists the fields in `required`, as for any other field.

### Failure modes

| Condition | Error | When |
| --- | --- | --- |
| Rule 1 or 2 or 3 broken in `[gitsheet.schema]` | `ConfigError` (`config_invalid`) | sheet open |
| Rule 1 or 2 or 3 broken in a contract document | `ContractError` (`contract_invalid`) | adopt; sheet open |
| Rule 4: two documents of one sheet declare different geometry | `ConfigError` (`config_invalid`), naming both documents | sheet open |
| A record's coordinates out of range, or not a valid geometry | `ValidationError` (`validation_failed`), geometry issue below | write; `check`; `checkRecords`; adopt's existing-records pass; `contracts verify`; rung-2 verification |
| GeoJSON asked of a sheet with no effective geometry | `ConfigError` (`geometry_undeclared`) | `queryGeoJSON`, before any record is read |

## Validation

The declaration is an assertion of the JSON Schema layer (layer 1 of
[validation.md](validation.md#order)). It runs wherever that layer runs, on the
same record, in the same pass, and its issues join the same list.

### Point form

For a record holding either declared field:

| Condition | Issue `path` | Issue `message` |
| --- | --- | --- |
| One field present, the other absent | `[<absent field>]` | `<absent field> is required with <present field> (x-gitsheets-geometry)` |
| The latitude field holds a number outside [-90, 90], or not finite | `[<latitude field>]` | `latitude must be between -90 and 90` |
| The longitude field holds a number outside [-180, 180], or not finite | `[<longitude field>]` | `longitude must be between -180 and 180` |

A field holding something other than a number is already an issue of the
schema's own `type` keyword (rule 3 guarantees one); the geometry assertion
does not report it again. Integer and float values are the same here: `40` and
`40.0` are both a latitude of 40.

### Object form

A record holding the declared field must hold a GeoJSON geometry object there
([RFC 7946 §3.1](https://www.rfc-editor.org/rfc/rfc7946#section-3.1)):

- A table with exactly the members `type` and `coordinates`. No `bbox`, no
  foreign members: the record stores the geometry, and a bounding box is
  derived, not stored.
- `type` is one of `Point`, `MultiPoint`, `LineString`, `MultiLineString`,
  `Polygon`, `MultiPolygon`. `GeometryCollection` is not accepted
  ([deferred.md](../deferred.md#geometry-collections-and-other-geometry-forms)).
- A **position** is an array of two or three numbers: longitude in
  [-180, 180], latitude in [-90, 90], and an optional altitude.
- `Point`: a position. `MultiPoint`: one or more positions. `LineString`: two
  or more positions. `MultiLineString`: one or more `LineString` coordinate
  arrays. `Polygon`: one or more linear rings, each four or more positions
  whose first and last are equal. `MultiPolygon`: one or more `Polygon`
  coordinate arrays.
- Ring winding order is not checked (RFC 7946 §3.1.6 lets a parser accept
  either), and nothing is checked about the antimeridian.

A violation is one issue at `path: [<field>]` whose message names the first
problem found, prefixed by the field (`route: LineString needs at least 2
positions`, `route: position 3 latitude must be between -90 and 90`,
`route: Polygon ring must end where it starts`,
`route: must have exactly the members type and coordinates`). Positions are
numbered from 1 across the whole geometry. A field holding something other
than a table is left to the schema's own `type` keyword, as in the point form.

### The issue

A geometry issue has the shape of every JSON Schema issue
([api/errors.md](../api/errors.md#validationissue)):

- `source: 'json-schema'` — it is a layer-1 assertion.
- `code: 'x-gitsheets-geometry'` — the keyword, as `code` is the failing keyword for every layer-1 issue.
- `schemaPath` — where the keyword sits: `#/x-gitsheets-geometry` in a bare
  schema, `#/allOf/<i>/x-gitsheets-geometry` in a composed one.
- `contract` — the contract's name when the declaration that failed came from
  a contract. When the local schema and a contract carry the same
  declaration, each reports, as two copies of any other keyword would.

### What it does not do

- It does not re-check records already committed when a declaration is added,
  as no schema change does. `check <sheet>` (`sheet.checkRecords()`) reports
  every stored record that does not meet it; `contracts adopt --sheet` refuses
  a contract whose geometry the existing records break.
- It does not round, snap or reorder coordinates.

## Effective geometry

`sheet.geometry()` returns the effective declaration of a sheet: the table as
declared (`{ latitude, longitude }` or `{ field }`), or `null` when nothing
declares one. It is read from the same documents the effective schema is
composed of, so a consumer (the GeoJSON encoder, an HTTP layer, a map) reads
one answer without parsing the schema itself. Rule 4 makes the answer
independent of which document it came from.

## GeoJSON

One encoder, in the library, turns records into an RFC 7946
`FeatureCollection`. Every surface uses it: `sheet.queryGeoJSON()`,
`git sheet query --format=geojson`, and `gitsheets-axi query --geojson-out`.

```json
{"type":"FeatureCollection","features":[
{"type":"Feature","id":"fishtown-library","geometry":{"type":"Point","coordinates":[-75.1335,39.9712]},"properties":{"latitude":39.9712,"longitude":-75.1335,"name":"Fishtown Library","slug":"fishtown-library"}}
]}
```

- **One `Feature` per record**, in the order the query yields them, with its
  members in the order `type`, `id`, `geometry`, `properties`.
- **`id`** is the record's path: the rendered path template with no extension,
  the string `query` annotates on each record and `get` / `read` take. It is
  unique within the sheet and stable while the record's path fields are.
- **`geometry`** comes from the effective declaration:
  - point form: `{"type":"Point","coordinates":[<longitude>,<latitude>]}`
    (longitude first, as RFC 7946 orders a position);
  - object form: the stored object, re-emitted as `{"type":…,"coordinates":…}`.
  - `null` when the record has no geometry, and also when the stored values
    do not make a valid geometry (written before the declaration, or edited
    outside gitsheets). The encoder never fails on a record; the CLIs say how
    many records had geometry that was present but invalid, and `check`
    names them.
- **`properties`** is the record as the JSON output of `query` writes it,
  with one exception: in the object form the geometry field is left out,
  since it is the feature's `geometry`. In the point form the coordinate
  fields stay. A content-typed sheet's body is included unless the read is
  body-less. Field projection (`--fields`) applies to `properties`.
- **Nothing else.** No `bbox`, no `crs` member (RFC 7946 removed it), no
  foreign members. Coordinates are written as stored, without rounding.
- **No geometry declared:** `ConfigError` (`geometry_undeclared`) before any
  record is read. There is no per-call geometry option: the declaration lives
  with the shape.
- **Streaming.** The collection is produced as text chunks as records are read;
  a large sheet is not held in memory to encode it. An empty result is
  `{"type":"FeatureCollection","features":[]}`.
- The media type, for a consumer serving it, is `application/geo+json`.

## Canonical form

Nothing about [normalization](normalization.md) changes. Coordinates are
ordinary TOML numbers, canonicalized like every other number; an object-form
geometry is an ordinary table, so its keys are sorted like every other table's
(`coordinates` before `type` on disk) and its arrays keep their order, as all
arrays do. GeoJSON output does not depend on either: JSON has one number type,
so the open question of whole-valued floats across bindings
([#389](https://github.com/JarvusInnovations/gitsheets/issues/389)) changes
the bytes on disk but not the encoded feature, and the encoder writes a
geometry's members in RFC order whatever the stored order.

## Contracts

Unlike a [reference](references.md#contracts), a geometry declaration is about
the record alone: a consumer can check it against one record with nothing else
in hand. So it belongs in a contract, and it behaves as any other part of the
document there:

- It is part of the canonical bytes, so it is part of the contract's identity.
  Rung 1 of [consumer verification](contracts.md#consumer-verification) covers
  it with no new rule: the same bytes mean the same declaration.
- Rung 2 validates records against the consumer's document, the declaration
  included, so a consumer holding a contract that declares geometry finds
  out-of-range coordinates at wiring time.
- A sheet may add geometry to a contract that declares none, in its local
  schema; producer-local growth costs no coordination. A sheet may not
  declare a different geometry from a contract it implements (rule 4).

## Principles

**Inherited:**

- [Records carry their own path](../principles.md#records-carry-their-own-path)
  — the same reasoning for place: which fields make a record's geometry is a
  fact about the record, so it is stated where the record's shape is stated,
  not in a per-repository table a consumer has to be told about.

**Local:**

- **One declaration, every surface.** The schema says where the geometry is;
  validation, the encoder and every CLI read that one statement. There is no
  per-call override that could disagree with it.
- **Absent is not invalid.** A place not yet located is a record without
  coordinates, not a broken one. Presence is the schema's business
  (`required`); geometry only checks what is there.
- **Output never fails on stored data.** A read that turns records into
  GeoJSON writes `null` for geometry it cannot trust and says so; refusing
  belongs to writes and checks.
- **WGS 84 or nothing.** RFC 7946 fixed the reference system, and so does
  this: a coordinate is longitude and latitude in decimal degrees, and no
  declaration names another system.
