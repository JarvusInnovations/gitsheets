---
status: done
depends: []
specs:
  - specs/architecture.md
pr: 406
---

# Plan: raise the minimum Node.js to 22

## Scope

Node 20 reached end of life on 2026-04-30. Move every place the repo states
or tests a Node floor from 20 to 22: `engines.node` in the workspace root,
`gitsheets`, `gitsheets-axi`, `@gitsheets/core-napi` and its six platform
manifests; the CI test matrices (20 + 22 becomes 22 + 24); the core-napi
build job's Node; and the docs, READMEs and bundled skill that say
"Node ≥ 20".

Out of scope:

- No core-napi rebuild or release. The addon targets Node-API 6, which is
  ABI-stable across Node 22 and 24, so the published binaries need nothing.
  Its manifests' new `engines` ship with its next `core-napi-v*` release.
- No code removal. Code that exists only because of Node 20 is listed as a
  follow-up, not deleted.
- No `tsconfig` `target`/`lib` or `@types/node` change, and no
  `actions/setup-node` major bump.
- The `gitsheets-api` package lives on an unmerged branch (PR #397), which
  takes the same `engines` change after this lands.

## Implements

- **`specs/architecture.md`** — runtime row: Node.js ≥ 22 (Bun ≥ 1
  unchanged); each npm package's `engines.node` states the floor; CI tests
  22 and 24.

## Approach

1. Spec first (`docs(specs):`).
2. Manifests with `npm pkg set engines.node='>=22'` (root, `-w gitsheets`,
   `-w gitsheets-axi`, `rust/gitsheets-napi` and `npm/*`), then refresh the
   root lockfile with `npx npm@11 install`, as the napi sync commits do.
   This commit carries the `!` and the `BREAKING CHANGE:` footer.
3. CI under `.github/workflows/` as its own commit: `ci.yml` and
   `rust-core.yml` matrices to `['22', '24']`, `core-napi.yml` build job to
   Node 22, comments that name Node 20 brought up to date.
4. Docs: root and package READMEs, `docs/README.md`,
   `docs/migration-guide.md`, `skills/gitsheets/`, `CLAUDE.md`.

## Validation

- [x] No file outside `plans/` (frozen records) and vendored skills states a
      Node floor of 20 (`git grep` for `>=20`, `≥ 20`, `node 20`)
- [x] `npm ci`, `npm run build`, `npm run type-check` and `npm test` pass on
      Node 22
- [x] The workspace tests run on Node 20; what a Node 20 user sees is
      recorded in the PR
- [x] Every edited workflow parses as YAML and passes `actionlint`
- [x] CI is green on the pull request's Node 22 and 24 legs

## Risks / unknowns

- **Breaking for Node 20 users** — `npm install` warns (`EBADENGINE`), and
  fails under `engine-strict`. Whether the release is a major or a minor is
  the maintainer's call at the Release PR.

## Follow-ups

- The napi `test` script lists every test file and `rust-core.yml` explains
  why: `node --test "test/*.mjs"` does not expand a glob on Node 20. On
  Node ≥ 22 a glob would work; the explicit list still works and is left.
