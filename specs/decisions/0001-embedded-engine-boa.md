---
status: accepted
date: 2026-06-30
supersedes: []
superseded_by:
governs:
  - specs/rust-core.md
---

# 0001: Embed boa, not QuickJS, as the core's JS engine

## Question

The Rust core runs the definition snippets a sheet carries (path-template expressions and raw-JS sort comparators) in an embedded JS engine. Which engine?

## Constraints

- The snippets are simple and deterministic: sort comparators and partition derivations.
- The core ships as prebuilt binaries for six targets (musl and Windows included) and as Python wheels; a WASM binding is a plausible later target.
- The engine replaced `node:vm`, so its results must match `node:vm` on real snippets.
- The engine version is part of the canonical-behavior contract.

## Options

### A: `boa_engine` (pure Rust)

- **Buys:** The whole core stays free of C, so cross-platform prebuilds, Python wheels and a later WASM binding stay simple.
- **Costs:** Less complete than QuickJS. Divergence risk against `node:vm`, concentrated in `Intl` / locale behavior and exotic built-ins. It evolves quickly, so it needs an exact version pin.

### B: `rquickjs` (QuickJS)

- **Buys:** Maturity and spec completeness.
- **Costs:** A C toolchain, a permanent overhead that multiplies per binding and per target.

### C: Full V8

- **Buys:** Not stated in the sources beyond full JS.
- **Costs:** Overkill for snippet evaluation.

## Choice

A, boa. The snippet set is simple, so QuickJS's completeness buys little, while its C toolchain would be a cost on every binding and target. The divergence risk is accepted and caught by a hard `node:vm` parity gate on actual snippets; the version is pinned exactly and upgraded deliberately, re-running that gate.

- B lost because its edge in completeness is not needed by these snippets and its C toolchain is a lasting cost.
- C lost as overkill.

Consequence recorded at build time: a `localeCompare` probe diverged from `node:vm` (boa's default features exclude `intl`). It did not gate, because locale-aware sorting is the declarative `sort = true` path, run natively, not an embedded snippet.

Decided by the project owner. This record was written after the fact, on 2026-12-25, from `specs/rust-core.md` § Embedded code execution, commit `fb8c9b5` ("lock boa_engine as the embedded JS engine"), `plans/definition-logic-core.md` and pull request #207.

## Revisit if

- The `node:vm` parity gate fails on real snippets.
- A use case needs `Intl` or advanced built-ins inside the engine.
