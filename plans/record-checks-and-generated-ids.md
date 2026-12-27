---
status: in-progress
depends: [references-and-sources]
specs:
  - specs/behaviors/checks.md
  - specs/behaviors/generated-ids.md
  - specs/behaviors/validation.md
  - specs/behaviors/contracts.md
  - specs/behaviors/path-templates.md
  - specs/behaviors/transactions.md
  - specs/behaviors/merge.md
  - specs/rust-core.md
  - specs/api/sheet.md
  - specs/api/errors.md
  - specs/api/cli.md
  - specs/api/axi.md
  - specs/api/python-binding.md
  - specs/api/http.md
  - specs/concepts.md
  - specs/deferred.md
issues: []
---

# Plan: record checks and generated ids

## Scope

Two additions to a sheet's definition.

- **Record checks**: `[[gitsheet.checks]]`, named JS expressions over one
  record that must hold for it to be written, carried by contracts too.
- **Generated ids**: `[gitsheet.fields.<f>] generate = "microid" | "ulid"`,
  filled by the core when a record is created.

In scope: the core, the napi and Python bindings, the JS library, both CLIs,
the HTTP API, the docs and the bundled skill.

Out of scope: rules across records (references, rollups and unique indexes
cover those), sequential ids ([deferred](../specs/deferred.md#sequential-or-counter-ids)),
re-running validation on merge.

## Implements

- `specs/behaviors/checks.md` (new) — the whole behavior.
- `specs/behaviors/generated-ids.md` (new) — the whole behavior.
- `specs/behaviors/contracts.md` — the `checks` list: document requirement 6,
  composition, identity, adoption, verification at both rungs.
- `specs/behaviors/validation.md`, `specs/rust-core.md` — the check layer and
  order; checks under the determinism rule; why generation is outside it.
- `specs/api/*.md` — `sheet.validateRecord`, `sheet.generateFields`,
  `checkRecords({ references })`, `UpsertResult.record`, issue source `check`,
  `id_generation_failed`, and the CLI, AXI, Python and HTTP surfaces.

## Approach

1. **Core `checks.rs`**: one parser for the list (used for a config and a
   contract document alike), `CompiledChecks` holding engine handles, and
   evaluation to `ValidationIssue`s. The path renderer's record binding becomes
   a shared function. `contract.rs` splits `checks` out of a document before the
   schema compiles; `EffectiveSchema` gains the contract checks.
2. **Core `generate.rs`**: the two kinds, `IdSource` (system, or a fixed clock
   and entropy). `Sheet::fill_generated` decides whether the write is a create,
   draws, and redraws while the rendered path is taken. `prepare_upsert` fills,
   then validates; `will_change` runs the same pipeline without filling.
3. **Core conformance**: `check_records` runs checks; `verify_sheet_contract`
   rung 2 runs the consumer document's; a candidate-contract conformance pass
   replaces the CLI's host-side `allOf` assembly.
4. **Bindings**: expose the above; injectable clock and entropy on
   `CoreTransaction.begin` for tests.
5. **JS library**: host-side validation goes through the core sheet, so the
   effective schema and checks precede the consumer validator on every path,
   the standalone upsert included.
6. **CLIs, API, docs, skill.**

## Validation

- [ ] Config: malformed `checks` and `generate` are `config_invalid` at open,
      naming the check or field; a non-compiling `expr` is too.
- [ ] A failing check refuses the write; every failing check is reported; a
      throw fails with the thrown message; a schema failure keeps checks from
      running; checks precede the consumer validator and re-run on its output.
- [ ] Checks run in the deterministic realm, and compile once: the snippet
      count does not grow over writes and whole-sheet checks.
- [ ] Contract checks: composed, attributed to their contract, part of the
      hash, compiled at open and adopt, run by adopt, verify, test and both
      verification rungs; same-named checks in two contracts coexist.
- [ ] `ulid` and `microid` match their layouts for a known clock and entropy,
      and sort by time.
- [ ] A create fills a missing or empty field; a supplied value, a loaded
      record and an existing path are left alone; a required generated field
      validates.
- [ ] A clash in the tree or earlier in the transaction redraws; exhaustion is
      `id_generation_failed` with nothing staged.
- [ ] `willChange`, `pathForRecord`, `normalizeRecord` do not generate.
- [ ] Two branches that made the same path conflict on merge.
- [ ] Node and Python give the same ids, paths, bytes and check issues for the
      same clock, entropy and records.
- [ ] AXI single and batch upserts and API creates work on a sheet with a
      generated id and report it.
- [ ] Full checks as CI runs them.

## Risks / unknowns

- **`microid` in bulk.** 15 random bits a minute: a few hundred creates in one
  minute already redraw. The clash check has to see records staged earlier in
  the same transaction.
- **Order in Node.** The standalone `upsert` validated host-side before it
  opened a transaction, against the local schema only. Contract checks must run
  before the consumer validator, so that step has to move.

## Notes

## Follow-ups
