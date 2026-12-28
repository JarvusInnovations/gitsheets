---
status: done
depends: []
specs:
  - specs/behaviors/content-types.md
  - specs/behaviors/validation.md
  - specs/behaviors/contracts.md
  - specs/api/sheet.md
issues: [427]
pr: 433
---

# Plan: a body-less markdown write validates as it reads back

## Scope

On a content-typed sheet, a write with a null (or opted-in missing) body was
validated without the body field, then stored and read back as `''`, which a later
check of the same record could reject. Validate the write with the body `''`.

Out of scope: reading an empty body back as `null` (#318). This plan keeps that
open: what a missing body reads back as is decided in one place in the core.

## Implements

- `specs/behaviors/content-types.md`: "Upsert with a body-less record".
- `specs/behaviors/validation.md`: "Order", step 2.
- `specs/behaviors/contracts.md`: a contract constrains fields, not storage.
- `specs/api/sheet.md`: `validateRecord` and `allowMissingBody`.

## Approach

1. Core `Sheet`: fill a missing body with `''` before the persisted layers run, in
   the upsert pipeline (so `willChange` and `patch` too) and in `validate_record`.
2. Python: a `None` body needs no opt-in, as in Node. The binding reads it before
   the marshal drops the key.
3. The host's body guard and the consumer validator's input do not change.

## Validation

- [x] Core test: a rule the empty string breaks refuses the write, one it
      satisfies accepts it, and the stored record equals the candidate.
- [x] Node test: `upsert`, `willChange`, `patch` and `checkRecords` agree.
- [x] Python test: the same rule, and the bytes Node writes.
- [x] Full local suites and CI green.

## Risks / unknowns

- A sheet whose body rule refuses `''` accepted null bodies until now; those
  writes are refused from here on. Records already stored that way already fail
  `check`.

## Notes

- The gap ran both ways: a null body was accepted where `''` is not, and refused under
  `required` where `''` is fine.
- Python refused a `None` body outright, which the content-types spec did not allow for;
  it now follows the same rule as Node.
- Validation still sees the body before the formatter runs. A body the formatter
  empties (only spaces, say) passes `minLength = 1` and reads back as `''`.

## Follow-ups

- Issue [#318](https://github.com/JarvusInnovations/gitsheets/issues/318) — reading an
  empty body back as `null`, still parked. It would change the one core function that
  fills a missing body.
