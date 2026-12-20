# Geometry and GeoJSON

A sheet whose records describe places can mark where their geometry is, on the
properties themselves, and gitsheets can then read the sheet out as
[GeoJSON](https://www.rfc-editor.org/rfc/rfc7946).

The marks are annotations: they say *where* the geometry is and never change
whether a record is valid. Ranges and shapes are ordinary JSON Schema you write
on the property, shown below ready to copy.

## A geometry field

Mark the property that holds a GeoJSON geometry with OGC API Features'
`x-ogc-role = 'primary-geometry'`. A `format` from OGC's list
(`geometry-point`, `geometry-linestring`, `geometry-polygon`, the `multi`
forms, `geometry-any`, …) is optional and informational.

A Point, validated, in a sheet config (TOML):

```toml
[gitsheet.schema.properties.location]
type = 'object'
required = ['type', 'coordinates']
format = 'geometry-point'
x-ogc-role = 'primary-geometry'

[gitsheet.schema.properties.location.properties.type]
const = 'Point'

[gitsheet.schema.properties.location.properties.coordinates]
type = 'array'
minItems = 2
maxItems = 2
items = [ { type = 'number', minimum = -180, maximum = 180 }, { type = 'number', minimum = -90, maximum = 90 } ]
```

The same property in a contract (JSON):

```json
"location": {
  "type": "object",
  "required": ["type", "coordinates"],
  "format": "geometry-point",
  "x-ogc-role": "primary-geometry",
  "properties": {
    "type": { "const": "Point" },
    "coordinates": {
      "type": "array",
      "minItems": 2,
      "maxItems": 2,
      "items": [
        { "type": "number", "minimum": -180, "maximum": 180 },
        { "type": "number", "minimum": -90, "maximum": 90 }
      ]
    }
  }
}
```

A record then stores it as a table:

```toml
slug = 'market-east'
[location]
coordinates = [-75.1588, 39.9516]
type = 'Point'
```

## Latitude and longitude fields

Two number fields make a point with gitsheets' `x-gitsheets-role`. The
`minimum`/`maximum` lines are what keep them in range.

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

```json
"latitude": { "type": "number", "minimum": -90, "maximum": 90, "x-gitsheets-role": "latitude" },
"longitude": { "type": "number", "minimum": -180, "maximum": 180, "x-gitsheets-role": "longitude" }
```

## Rules

- Marks are read only from the top-level properties of the record's schema
  (the sheet's `[gitsheet.schema]` and its contracts). Anywhere else they are
  plain annotations.
- One primary geometry per record: one `primary-geometry` property, or one
  `latitude` and one `longitude` property, not both. A sheet's own schema and
  its contracts must not mark different geometry. A mark gitsheets cannot use
  is refused when the sheet opens.
- Marking a field does not make it required. A record without it has no
  geometry.
- Any keyword starting with `x-` is accepted anywhere in a schema as an
  annotation, and is part of a contract's bytes.

## Reading GeoJSON

```bash
gitsheets query places --format=geojson > places.geojson
gitsheets-axi query places --filter 'district=5' --geojson-out=places.geojson
```

```typescript
const places = await repo.openSheet('places');
await places.geometry(); // { form: 'pair', latitude: 'latitude', longitude: 'longitude' }
for await (const chunk of places.queryGeoJSON({ open: true })) res.write(chunk);
```

The output is one `FeatureCollection` with a `Feature` per record: `id` is the
record's path, `geometry` comes from the marked field or fields (`null` when
the record has none, or holds values that do not make a geometry; the CLIs
count those), and `properties` is the record (minus a geometry field). Asking
for GeoJSON from a sheet that marks no geometry is an error
(`geometry_undeclared`).

Authoritative behavior:
[`specs/behaviors/geometry.md`](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/behaviors/geometry.md)
