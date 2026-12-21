---
status: planned
depends: [gitsheets-api-spec, gitsheets-api-read, gitsheets-api-write, gitsheets-api-github-pull-requests]
specs:
  - specs/api/http.md
issues: [356]
---

# Plan: gitsheets-api bootstraps its own data repository

## Scope

The author settled who owns the data-repo bootstrap on 2026-12-21
(open question 2 of [`gitsheets-api-spec`](gitsheets-api-spec.md), "your
picks all sound right"): **`gitsheets-api` owns it.** Its Vite plugin and
`gitsheets-api serve` read an upstream and a ref from the environment and,
on first start, initialize a bare clone of that upstream under a gitignored
directory of the checkout, then bind the local backend to it. Every
application then gets the same per-checkout data repository (the layout
settled on 2026-12-20, recorded in the same plan) with no code of its own.

This is decided, not built, and nothing of it is in the spec yet:
[api/http.md § Where the repository comes from](../specs/api/http.md#where-the-repository-comes-from)
still describes what is true today (the backend binds to a git dir by the
existing binding rules, and an application may point it at a bare clone it
made itself) and says the bootstrap is planned.

In scope, when this plan starts:

- The spec first (`docs(specs)`): § Where the repository comes from, the
  `gitsheets-api/vite` row of § Exports, and `serve`'s options, stating the
  settings, when the clone is made, what happens when it already exists, and
  what a failure on first start is.
- The Vite plugin and `serve` making and binding the clone.
- Tests and the package README.

Out: fetching or syncing the clone after it exists (the application's, with
`repo.fetch` / `repo.sync`, as the spec says now), the GitHub mirror (its own
option), and `createNodeHandler` or the plugin itself, which keep taking a
backend or binding options.

**The setting names are not chosen.** Choosing them is this plan's first
step, in the spec, and they must follow
[principles.md § Behave like a first-party git extension](../specs/principles.md#behave-like-a-first-party-git-extension):
a flag, a `GITSHEETS_<KEY>` environment variable (which a `.env` file can
set) and a `gitsheets.<key>` git config name, in that precedence, never a
bespoke dotfile or a package-only option.

**Alternatives that had merit**, for whoever writes the spec:

- *Each application's own code.* The spec's present text: the application
  makes the clone from its own environment and passes `gitDir` and `branch`.
  Nothing to build in the package; every app repeats the same steps.
- *A separate export an application calls* (a function that makes or finds
  the clone and returns binding options). The package owns the steps but not
  the moment; an app that does not use the Vite plugin or `serve` still gets
  them.

## Implements

- `specs/api/http.md` — § Where the repository comes from (the bootstrap),
  § Exports (`gitsheets-api/vite`), § `serve` (its options).

## Approach

n/a until the spec change is written and accepted; the first step is that
change, with the names chosen under the principle above. The existing pieces
it builds on: the bare-clone layout
([behaviors/default-branch.md § Bootstrapping](../specs/behaviors/default-branch.md#bootstrapping),
`docs/recipes/headless-data.md` § Bare data clone) and the binding rules
([behaviors/default-branch.md § Resolution](../specs/behaviors/default-branch.md#resolution)).

## Validation

- [ ] The spec names each new setting as a flag, a `GITSHEETS_<KEY>`
      environment variable and a `gitsheets.<key>` git config name, in that
      precedence, and says what the Vite plugin and `serve` do on a first
      start, on a later start, and when the upstream cannot be reached.
- [ ] With only the settings in the environment (or a `.env` file), a first
      `gitsheets-api serve` and a first Vite dev server each make a bare clone
      under a gitignored directory and answer `GET /v0/health` with the bound
      ref; `git status` in the checkout stays clean.
- [ ] A second start reuses the clone and makes no network call.
- [ ] Two checkouts (one a linked worktree) each get their own clone and
      their own submissions.
- [ ] Explicit binding options and the existing environment variables still
      win, and with no bootstrap setting nothing changes from today.
- [ ] `npm run build`, `npm run type-check` and `npm test` pass; README
      snippets type-check.
- [ ] `specs/api/http.md § Where the repository comes from` no longer calls
      the bootstrap planned: it states it as the contract, beside the
      binding rules (deferred from [`gitsheets-api-spec`](gitsheets-api-spec.md)).

## Risks / unknowns

- **Names and precedence.** The settings sit beside `GIT_DIR` and
  `GITSHEETS_BRANCH`; how a bootstrap setting and an explicit `gitDir` combine
  is for the spec to say.
- **Credentials.** Cloning a private upstream needs the host's git
  credentials; whether the package adds anything to that is open.

## Notes

## Follow-ups
