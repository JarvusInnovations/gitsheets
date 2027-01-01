# Behavior: Distribution and release tracks

## Rule

Every published gitsheets artifact ships from this repo on a prefix-namespaced git-tag track with its own publish workflow, and every workflow authenticates via trusted publishing (OIDC) — no long-lived registry tokens anywhere. Tag prefixes never collide; a tag on one track must never trigger another track's workflow.

## Applies To

- `publish-npm.yml` (`v*`), `core-napi.yml` (`core-napi-v*`), and `python-publish.yml` (`py-v*`)
- `publish-website.yml` (the docs site; not a registry track)
- CLAUDE.md's Releases section (the operator-facing summary of this spec)

## The tracks

| Artifact | Registry | Tag track | Version source |
| --- | --- | --- | --- |
| `gitsheets` (JS lib + CLI) | npm | `v*` via the develop→main Release-PR flow | Release PR title; stamped at publish |
| `gitsheets-axi` (agent CLI) | npm | `v*` — **lockstep** with `gitsheets`, same workflow run | Stamped at publish with the same version; its `gitsheets` dependency is pinned at publish to `^<version>` for a release, and to exactly `<version>` for a pre-release ([Pre-releases](#pre-releases-pin-exactly)) |
| `gitsheets-api` (HTTP API) | npm | `v*` — **lockstep** with `gitsheets`, same workflow run | As `gitsheets-axi`: stamped at publish with the same version, its `gitsheets` dependency pinned as `gitsheets-axi`'s is; `fastify` is a peer dependency (`^5`), never stamped ([api/http.md](../api/http.md)) |
| `@gitsheets/core-napi` (+6 platform packages) | npm | `core-napi-v*` | **Tag-stamped at publish; never pre-committed.** Workspace manifests sync to the released version *after* publish |
| `gitsheets` (Python) | PyPI | `py-v*` | **Committed in `rust/gitsheets-py/Cargo.toml`** (maturin reads it); the tag must match the committed version, and the workflow fails loudly on mismatch |

### The WebAssembly module ships inside `gitsheets`

`dist/title/gitsheets-title.wasm`, which the `gitsheets/title` entry loads ([titles.md § In a browser](titles.md#in-a-browser)), is not a package of its own. `publish-npm.yml` builds it from `rust/gitsheets-wasm` at the tagged commit, with the Rust toolchain's `wasm32-unknown-unknown` target, before the tests run, and the tests fail in CI without it. It is never committed. Because the [ordering rule](#release-sequencing-across-tracks) has a core change released as `@gitsheets/core-napi` first, the module and the addon a release depends on hold the same evaluator.

`npm run build` does not build it, so that other work needs no wasm toolchain; `npm run build:wasm -w gitsheets` does.

### Pre-releases pin exactly

A semver range admits a pre-release only when one of its comparators names a pre-release of the same `major.minor.patch`: `^2.19.0` does not match `2.19.0-rc.1`, and neither does `*`. So a pre-release of `gitsheets-axi` or `gitsheets-api` whose `gitsheets` range were `^<major.minor.patch>` would install a published `gitsheets` release beside it (or none, before the release exists), not the pre-release it was built and tested with. For a pre-release version (one with a `-` suffix) the workflow therefore pins `gitsheets` to that exact version; for a release, to `^<version>`. Pre-releases are published under the `next` dist-tag, releases under `latest`.

The three version-source rules differ deliberately; each matches its toolchain's grain. The npm-addon rule and its rationale are recorded in `plans/core-napi-0.2.0-release.md` (learned from the v2.3.0 publish failure).

## Python wheels

- **abi3-py39**: one wheel per platform covers CPython >= 3.9. The wheel matrix is the same platform spread as `core-napi.yml`: manylinux x86_64 + aarch64, musllinux x86_64, macOS x86_64 + arm64, Windows x86_64 — built with `maturin-action`, natively where runners exist, plus an sdist. The macOS x86_64 wheel is cross-compiled on `macos-latest` (Apple Silicon; GitHub's Intel macOS runners are retired), so it skips the import smoke test.
- **Ordering rule**: a `py-v*` release must be built from a commit whose `gitsheets-core` passes the cross-binding byte-parity suite against the *same commit's* Node binding — the parity guarantee is the product; a Python release that could disagree with npm's bytes is a defect. In practice: tag only commits where CI is green on `rust-core.yml`.
- **Trusted publishing bootstrap**: unlike npm (which required packages to exist before configuring trusted publishers), PyPI supports **pending publishers** — the publisher is configured on pypi.org before the project exists, and the first workflow publish creates and claims the project name. No manual first upload.

## Docs site

The documentation site is not a registry artifact and has no tag track: `publish-website.yml` projects the `docs-site` holobranch onto `gh-pages` on every push to `develop`, so the site tracks `develop`, not the latest release.

## Release sequencing across tracks

When a batch touches `gitsheets-core`, releases order as: `core-napi-v*` → workspace manifest sync → `v*` (npm). The Python track is independent of the npm sequencing (it builds the core from source at the tagged commit) but follows the same parity gate.

## Principles

- Registry trust is workflow-shaped: OIDC everywhere, no tokens to leak or rotate.
- A release's provenance is its git tag; nothing publishes from a branch tip.
