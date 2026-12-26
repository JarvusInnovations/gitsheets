---
status: accepted
date: 2026-07-18
supersedes: []
superseded_by:
governs:
  - specs/behaviors/contracts.md
---

# 0008: The vendored contract bytes are the lock; no separate integrity hash

## Question

How does a repository pin the exact contract it enforces, so a consumer can tell it holds the same document?

## Constraints

- The contract document is committed in the repository, and git already content-addresses committed files.
- The core already has a canonical TOML encoder: same data, same bytes, across bindings.

## Options

### A: The vendored canonical-TOML bytes are both the lock and the enforced artifact

- **Buys:** What validation compiles is what identity hashes, so the two cannot diverge. Identity is the git blob id, for free. Identity is content, not location: hosts can change and registries can vanish without affecting it.
- **Costs:** Contracts are restricted to the TOML data model (the sources call this alignment, since contracts describe TOML-resident records).

### B: A separately recorded integrity hash beside the document (a lockfile)

- **Buys:** Not stated in the sources.
- **Costs:** When the artifact is committed, a separately recorded hash is a cache that can lie.

## Choice

A. One source of truth with no divergence possible: trust computations over declarations.

- B lost because a separately recorded hash can disagree with the committed bytes.

Consequences: `.gitsheets/contracts/sources.toml` records provenance only and nothing at runtime reads it; contracts are fetched at adopt or sync time, never at runtime.

Decided by the project owner. This record was written after the fact, on 2026-12-25, from `specs/behaviors/contracts.md` (§ Concepts, § The sources sidecar, § Principles) and pull request #263.

## Revisit if

- Contracts must describe data outside the TOML data model.
