---
status: done
depends: []
specs:
  - specs/behaviors/geometry.md
  - specs/api/conventions.md
  - specs/api/cli.md
  - specs/api/axi.md
  - specs/api/http.md
issues: [404]
pr: 434
---

# Plan: JSON output writes an integer beyond 2^53 exactly

## Scope

GeoJSON output threw on a record holding an integer the binding surfaces as a
`bigint`. So did every other JSON output of the library and both CLIs. Put them
all on one writer. Out of scope: JSON input, which rounds such an integer.

## Implements

- `specs/behaviors/geometry.md`: "GeoJSON", `properties` and coordinates.
- `specs/api/conventions.md`: "JSON output" and the `stringifyJson` export.
- `specs/api/cli.md`, `axi.md`, `http.md`: the same rule on each surface.

## Approach

1. Move `gitsheets-api`'s bigint-safe writer into the library as `stringifyJson`,
   exported so `gitsheets-axi` and `gitsheets-api` use the same one.
2. Use it wherever record data becomes JSON: the GeoJSON encoder; `query`, `read`,
   `follow` and `aggregate`; nested CSV cells; axi's exports and `diff --patches`.

## Validation

- [x] Encoder test: an integer beyond 2^53 in properties and in coordinates.
- [x] CLI tests: `query` (json, geojson, nested csv), `read`, `follow`, `aggregate`.
- [x] axi tests: each export format and `diff --patches`.
- [x] `gitsheets-api`'s existing writer tests pass on the shared writer.
- [x] Full local suites and CI green.

## Risks / unknowns

- None of note: output that did not throw before is unchanged.

## Notes

- Plain JSON output threw too, which the issue had left unchecked: `query`, `read`,
  `follow`, `aggregate`, nested CSV cells, axi's exports and `diff --patches`.
- The writer came from `gitsheets-api` unchanged, with an indent argument added for
  `read`'s pretty output.
- JSON input still rounds an integer beyond 2^53 − 1, since `JSON.parse` does. The spec
  says so; a JSON export of one does not survive `upsert`.

## Follow-ups

None.
