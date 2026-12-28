---
status: in-progress
depends: []
specs:
  - specs/behaviors/normalization.md
  - specs/behaviors/contracts.md
  - specs/behaviors/geometry.md
  - specs/behaviors/aggregation.md
  - specs/rust-core.md
  - specs/api/sheet.md
awaits:
  - "owner decision on PR for #389: accept a canonical form that rewrites whole floats already on disk (1.0 becomes 1)"
issues: [389]
---

# Plan: one canonical form for a whole-valued float

## Scope

Python wrote `lat = 0.0`, Node wrote `lat = 0`, and each rewrote the other's
file. Give a whole float one canonical form, the integer, in the core.

The spec said the float form was canonical, so this changes a rule, and it changes
the canonical form of data already on disk. **It needs the owner's decision before
it merges.**

## Implements

- `specs/behaviors/normalization.md`: "Numbers", and the note on existing records.
- `specs/behaviors/contracts.md`: contract documents keep their numbers.
- `specs/api/sheet.md`: equality filters compare numbers by value.
- `specs/rust-core.md`, `geometry.md`, `aggregation.md`: the statements it touches.

## Approach

1. Core: one rule (`value::whole_float`), already the rule for JS numbers and for
   `reduce` results, applied when a record enters the write path and when it is
   serialized or normalized.
2. Contract documents serialize without it, so no identity or vendored file changes.
3. Equality filters compare integer and float by value, or a Python filter `1.0`
   would stop finding a stored `1`.
4. Record merges compare folded values, so a rewritten `1.0` is not a change that
   conflicts with an edit on the other side.

## Validation

- [ ] Core tests: the rule and its limits, filters, merge, contract identity.
- [ ] Cross-binding tests: identical bytes from Python and Node, and no flip when a
      record is written again.
- [ ] A real 50,000-record corpus re-normalizes with no change from this rule.
- [ ] Full local suites and CI green.
- [ ] The owner accepts the change to existing data.

## Risks / unknowns

- Repositories written from Python, and rollup records with a whole `avg`, see each
  such line change once.
- Python callers read back an `int` where they wrote a whole `float`.
