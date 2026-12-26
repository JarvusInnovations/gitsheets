---
status: accepted
date: 2026-07-18
supersedes: []
superseded_by:
governs:
  - specs/behaviors/contracts.md
---

# 0007: Contracts are enforced by construction, never by comparing schemas

## Question

How does a consumer know that a producer's sheet conforms to a contract it expects, and how does a contract evolve?

## Constraints

- Contracts are JSON Schema documents. Deciding whether one schema is a subtype of another is a tar pit, up to undecidable.
- Adding a local field to a sheet that implements contracts must require nothing from anyone.
- Contract-unaware sheets should still be consumable.

## Options

### A: Conformance by construction

- **Buys:** Declared contracts compose into the sheet's write-time validation (`allOf`), so every record it commits conforms; a consumer checks by content identity, then by validating records. Drift is a commit-time failure in the producer. Evolution needs no entailment reasoning: a new version is a new name adopted alongside the old.
- **Costs:** A rung-1 miss (different bytes) can only fall back to scanning records; nothing can say that two different documents are compatible.

### B: Compare schemas to schemas (subtyping or equivalence reasoning)

- **Buys:** Could in principle accept a producer whose schema differs from the consumer's but entails it, without reading records.
- **Costs:** Subtyping is a tar pit up to undecidability.

## Choice

A. Composing the contract into write validation removes the question for producers, hashing the bytes removes it for consumers, and validating records removes it for strangers.

- B lost because schema subtyping is a tar pit, up to undecidable; no schema-versus-schema comparison exists anywhere in the design.

Consequences: a two-rung consumer ladder (declared identity, then structural); a mismatch is evidence to check, not grounds to refuse; refusal happens only at wiring time, never mid-read; published versions are immutable, and succession metadata is a registry concern, deferred.

Decided by the project owner. This record was written after the fact, on 2026-12-25, from `specs/behaviors/contracts.md` § Principles and § Evolution, and pull request #263.

## Revisit if

- A real consumer needs to accept documents that differ in bytes but are known compatible, and record-level validation is too costly for it.
