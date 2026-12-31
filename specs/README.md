# Specs

This directory is the source of truth for what `gitsheets` *should be*. The implementation under `packages/gitsheets/src/` is brought into conformance with these specs — not the other way around.

If you're about to write code, you're in the wrong place. Start here, read the relevant spec, then go write code that matches it.

## Workflow

```text
1. Spec change  →  propose what should be true
2. Accept       →  reviewer agrees on desired state
3. Implement    →  bring code into conformance
4. Verify       →  compare running software to spec
```

Concretely:

- **Starting a feature** — write or update the spec first. Open the PR with the spec changes. Once reviewers agree, implement.
- **Fixing a bug** — if the spec covers the behavior, the spec is right and the code is wrong; fix the code. If the spec is silent, decide whether the spec should be amended.
- **Reviewing code** — compare the diff against the spec. The spec is the acceptance criteria.
- **Spec is ambiguous** — propose a spec amendment in the same PR; don't guess and code.

PRs that change runtime behavior should include a spec change. If they don't, that's a smell.

## Directory layout

```text
specs/
├── README.md             # This file — workflow + layout
├── principles.md         # Project-wide principles — decisive rules that resolve unspecified cases
├── architecture.md       # Tech stack, packaging, foundational decisions
├── rust-core.md          # v-next target: Rust core + thin language bindings (forward-looking)
├── concepts.md           # Vocabulary: Repository, Sheet, Record, Transaction, Store, Index
├── deferred.md           # Features intentionally not in scope for v1.0
├── api/                  # Per-symbol API contracts
│   ├── conventions.md
│   ├── repository.md
│   ├── sheet.md
│   ├── transaction.md
│   ├── store.md
│   ├── errors.md
│   ├── cli.md
│   ├── axi.md            # gitsheets-axi, the agent-facing CLI
│   ├── http.md           # gitsheets-api, the HTTP API
│   └── python-binding.md
├── behaviors/            # Cross-cutting rules referenced from multiple APIs
│   ├── path-templates.md
│   ├── validation.md
│   ├── checks.md
│   ├── generated-ids.md
│   ├── unique-fields.md
│   ├── normalization.md
│   ├── transactions.md
│   ├── freshness.md
│   ├── default-branch.md
│   ├── indexing.md
│   ├── push-sync.md
│   ├── aggregation.md
│   ├── rollups.md
│   ├── attachments.md
│   ├── content-types.md
│   ├── contracts.md
│   ├── geometry.md
│   ├── references.md
│   ├── sources.md
│   ├── merge.md
│   ├── patch-semantics.md
│   └── distribution.md
└── decisions/            # Decision records (NNNN-slug.md): the reasoning and rejected options behind rules
```

### Decision records

`specs/decisions/` is where a decision record goes when one is warranted (the directory is created with the first record): one record per question where substantial discussion weighed real alternatives, holding the options, the one chosen, and why the others lost. A record never states current behavior; where a record and a spec disagree, the spec wins. A spec rule a record shaped links to it in one line (`Why: [NNNN](decisions/...)`). Read the linked record before proposing to change such a rule. The protocol is the specops skill's [decisions-protocol reference](../.claude/skills/specops/references/decisions-protocol.md); list the records with `.claude/skills/specops/scripts/specops decisions`.

### Why no `data-model.md`?

Most spec-driven projects describe a domain (Person, Project, Order…). Gitsheets is a **library**, not a domain app. The closest equivalent — the vocabulary of types we expose to consumers — lives in [`concepts.md`](concepts.md). API surface lives under [`api/`](api/).

### Why no `screens/`?

Gitsheets has no UI. The pre-v1.0 Vue frontend is being removed (see [GitHub #128](https://github.com/JarvusInnovations/gitsheets/issues/128)). The only user-facing surfaces are the JS/TS API and the CLI — both speced in [`api/`](api/).

## What specs cover

- **API contracts** — function signatures, semantics, errors thrown
- **On-disk formats** — `.gitsheets/<name>.toml` config, record TOML files, attachment paths
- **Cross-cutting rules** — path templates, validation, normalization, transactions, indexing
- **CLI commands** — flags, defaults, behavior

## What specs do NOT cover

- **Implementation details** — internal class hierarchies, helper-function naming, file organization within `packages/gitsheets/src/`
- **Performance microbenches** — covered in PR descriptions and the [holo-tree migration](https://github.com/JarvusInnovations/gitsheets/issues/127), not here
- **Test cases** — tests derive from specs but aren't the spec
- **Repository housekeeping** — branch naming, release procedure, CI workflow specifics

## The right level of detail

Specs declare *what* must be true, not *how* to implement it.

**Good** — declarative, testable:
> "`Sheet.patch(query, partial)` reads the matched record via `queryFirst`, applies RFC 7396 JSON Merge Patch semantics to combine the patch with the existing record, validates the result against the sheet's JSON Schema and any consumer-supplied Standard Schema validator, then upserts the new record within the current transaction."

**Too vague** — implementer still has to guess:
> "Patch updates a record by merging in changes."

**Too detailed** — duplicates the code:
> "Open the record blob, parse the TOML into an object, deepclone it, walk the patch tree with a recursive merge function, then…"

## Spec drift auditing

Run `/audit-spec-drift` (the Claude Code command at `.claude/commands/audit-spec-drift.md`) to launch a comprehensive audit comparing this directory against the implementation. It produces three tables: specified-but-not-implemented, implemented-but-not-specified, and conflicts. Use it before starting major work and as part of the release checklist.

## Versioning relative to specs

These specs describe the **current shipped surface** of gitsheets. v1.0 sets the API contract; v1.1 adds the full CLI flag/command surface plus library additions (`diffFrom`, attachment iterator + deletes, query AbortSignal, push-daemon hardening, `--prefix`). v1.2 adds content-typed records (markdown/mdx with TOML frontmatter), lazy body loading, and the `check` CLI command. Items intentionally deferred to later releases (e.g., [`--working`](https://github.com/JarvusInnovations/gitsheets/issues/165), watch mode, field-level encryption) live in [`deferred.md`](deferred.md). The [Rust-core migration](https://github.com/JarvusInnovations/gitsheets/issues/127) is **done** — the engine lives in the `gitsheets-core` crate, the Node package is a thin marshalling shell over `@gitsheets/core-napi`, and a Python binding runs over the same core (see [`rust-core.md`](rust-core.md) and [`architecture.md`](architecture.md#holo-tree-migration-done)). It was built out as the (now-`done`) plans in [`plans/`](../plans/).

When work begins on a deferred item, the entry is promoted out of `deferred.md` into the active specs in the same PR that closes the issue; the spec authoring rules above apply.

## Authoring guidance

- Use the templates below. Sections may be empty during early drafts; mark them `_TBD_` rather than deleting them so readers know what's missing.
- Link liberally between specs. Specs form a graph.
- Prefer enumerations and tables over prose for anything with discrete cases.

### API template

```markdown
# API: <Symbol>

## Summary
One paragraph on what this is.

## Signature
TypeScript signature(s).

## Semantics
Per-method behavior. Rules for return values, side effects, errors.

## Errors
Which exception classes get thrown, under what conditions.

## Examples
Compact code snippets showing typical use.

## Coordinates with
Links to related specs.
```

### Behavior template

```markdown
# Behavior: <Name>

## Rule
The invariant or rule, stated declaratively.

## Applies To
Which APIs / concepts this behavior governs.

## Details
Edge cases, calculations, timing, error handling.
```
