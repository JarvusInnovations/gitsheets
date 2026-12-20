# Geometry and GeoJSON

Records that describe places can say where their geometry is, in the schema,
and gitsheets can then validate their coordinates and read them out as
[GeoJSON](https://www.rfc-editor.org/rfc/rfc7946).

## Declaring geometry

Put `x-gitsheets-geometry` at the root of the sheet's `[gitsheet.schema]`, or of
a [contract](contracts.md), naming the fields:

```toml
[gitsheet.schema]
type = 'object'
required = ['slug']
x-gitsheets-geometry = { latitude = 'latitude', longitude = 'longitude' }

[gitsheet.schema.properties.latitude]
type = 'number'

[gitsheet.schema.properties.longitude]
type = 'number'
```

For lines and areas, name one field that holds a GeoJSON geometry object
(`Point`, `LineString`, `Polygon` or a `Multi*` form) instead:

```toml
x-gitsheets-geometry = { field = 'route' }

[gitsheet.schema.properties.route]
type = 'object'
```

The named fields must be declared in the same schema with `type = 'number'`
(point) or `type = 'object'` (geometry object). Coordinates are WGS 84 degrees.

## What it checks

On every write, when the fields are present: latitude in [-90, 90], longitude in
[-180, 180], both or neither of the pair, and, for a geometry object, a valid
GeoJSON geometry (closed polygon rings, at least two points on a line). A record
without coordinates is valid; the declaration does not make the fields
required (add them to `required` if every record must be placed). Failures are
ordinary validation issues with `code: 'x-gitsheets-geometry'`.

A sheet's contracts and its own schema must not declare different geometry.
Adding the declaration does not re-check stored records: run
`gitsheets check <sheet>` to find any that fail it.

## Reading GeoJSON

```bash
gitsheets query places --format=geojson > places.geojson
gitsheets-axi query places --filter 'district=5' --geojson-out=places.geojson
```

```typescript
const places = await repo.openSheet('places');
await places.geometry();                       // { latitude: 'latitude', longitude: 'longitude' }
for await (const chunk of places.queryGeoJSON({ open: true })) res.write(chunk);
```

The output is one `FeatureCollection` with a `Feature` per record: `id` is the
record's path, `geometry` comes from the declaration (`null` when the record
has none, or holds coordinates that are not valid), and `properties` is the
record. Asking for GeoJSON from a sheet that declares no geometry is an error
(`geometry_undeclared`).

Authoritative behavior:
[`specs/behaviors/geometry.md`](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/behaviors/geometry.md)
