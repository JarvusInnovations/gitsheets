---
status: in-progress
depends: []
specs:
  - specs/api/http.md
  - specs/deferred.md
  - specs/architecture.md
  - specs/behaviors/distribution.md
  - specs/behaviors/attachments.md
awaits:
  - "the author's answers to the open questions below — on this draft planning PR"
issues: [356]
---

# Plan: specify gitsheets-api, the HTTP face

## Scope

The spec for `gitsheets-api`, a third package in this monorepo that serves a
gitsheets repository over HTTP, written ahead of any code at the author's
direction ("starting with the spec"). This plan is the first node of the
gitsheets-api arc; it rides a **draft planning PR** with the rest of the plan
set and is done when that PR merges with the open questions settled.

In scope:

- `specs/api/http.md` (new): the handler contract, the backend interface, the
  routes, formats, caching, write and submission semantics, attachments
  through the API, the per-sheet policy tables, and the error mapping.
- `specs/deferred.md`: the dropped `backend/server.js` entry and the
  out-of-scope HTTP entry amended (the library still ships no HTTP layer;
  `gitsheets-api` does), JSON:API kept dropped, and the API's first-version
  exclusions recorded.
- `specs/architecture.md`, `specs/behaviors/distribution.md`: the third
  package, lockstep on `v*`.
- `specs/behaviors/attachments.md`: a pointer from the library's size-limit
  rules to the API's policy table.

Out: all code (the downstream plans), docs-site pages (written with the
code), and the core changes the spec leans on, which are separate proposal
plans: [`trailers-repeated-keys`](trailers-repeated-keys.md),
[`merge-commit-shape`](merge-commit-shape.md),
[`merge-reference-check`](merge-reference-check.md),
[`attachment-policy-core`](attachment-policy-core.md).

## Implements

- `specs/api/http.md` — the whole surface (new).
- `specs/deferred.md` — the reversal of "the library doesn't ship one" as a
  stance, and seven new deferrals.
- `specs/architecture.md`, `specs/behaviors/distribution.md` — packaging.
- `specs/behaviors/attachments.md` — the cross-link.

## Approach

1. Spec commits first (`docs(specs):`), one for the new spec and one for the
   edits to existing specs, then this plan set (`docs(plans):`).
2. Open the draft planning PR with the open questions below in its body.
3. Fold the author's answers into the spec in further `docs(specs):` commits;
   amend the downstream plans to match.
4. Merge when the questions are settled, with this plan `done` and the
   downstream plans `planned` (a bootstrap batch, drained promptly) or the
   core proposals `blocked` where the author wants them gated.

## Validation

- [ ] Every claim the spec makes about existing behaviour cites the spec it
      rests on, and the links resolve (checked offline with a relative-link
      and anchor checker over the changed files).
- [ ] Each open question below is answered by the author, and the spec says
      what was decided.
- [ ] The downstream plans' `specs:` and Validation match the spec as merged.

## Risks / unknowns

### Open questions

For the author. The spec states one answer for each so it is complete and
testable; each is a default to confirm or change, not a decision taken.

1. **Error format.** The spec answers every failure with an RFC 9457 problem
   document (`application/problem+json`, `type` `urn:gitsheets:problem:<code>`).
   The design recommends it; it is not yet confirmed.
2. **Who owns the data-repo bootstrap?** With the layout settled (below), is the
   bootstrap part of `gitsheets-api`, meaning its Vite plugin and `serve` read
   an upstream and a ref from the environment and initialize a bare clone under
   a gitignored directory on first start? Or is it each application's own code?
   **Recommendation: `gitsheets-api` owns it**, so every app gets the same
   per-checkout data repository with no code of its own. The spec as written
   only binds to a git dir by the existing rules, and says an application may
   point it at such a clone
   ([api/http.md § Where the repository comes from](../specs/api/http.md#where-the-repository-comes-from)).
   If the API owns it, its knobs follow
   [principles.md § Behave like a first-party git extension](../specs/principles.md#behave-like-a-first-party-git-extension):
   a flag, a `GITSHEETS_<KEY>` environment variable that a `.env` file can set,
   and a `gitsheets.<key>` git config name. No names are chosen yet.
3. **Reference check on merge.** `repo.merge` does not run the reference pass
   ([behaviors/references.md § Where the pass does not run](../specs/behaviors/references.md#where-the-pass-does-not-run));
   the API's accept checks itself. Should `repo.merge` gain it
   ([`merge-reference-check`](merge-reference-check.md))? Until it does, an
   out-of-process writer that moves the target between the accept's check and
   its merge is outside the guarantee.
4. **Attachment limits in core.** Should `[gitsheet.attachments]` bind every
   writer (library and both CLIs), not only the API
   ([`attachment-policy-core`](attachment-policy-core.md))?
5. **The two domains.** Do gitsheets.app (UI and API) and gitsheets.io
   (contracts, [#271](https://github.com/JarvusInnovations/gitsheets/issues/271))
   split that way? The spec avoids depending on either (problem `type` is a URN;
   the default author host is `noreply.invalid`).
6. **The branch prefix.** Is `gitsheets/submissions/<target>/<id>` the right
   name?
7. **Staleness.** When direct writes and open submissions share a target, the
   target moves often. Accept already merges, so it works; how should review
   show a submission as stale? The detail's `check` is computed against the
   current tip, which is one answer.
8. **Reads at scale.** A sheet of tens of thousands of records needs an index
   keyed by commit (deferred). What shape, once in scope?
9. **Experimental versus the versioning rule.** The design marks `/v0`
   experimental; [api/conventions.md § Versioning](../specs/api/conventions.md#versioning)
   says a breaking change to speced surface needs a major. The spec keeps the
   existing rule. Should `/v0` be exempt until `/v1`?
10. **The accept commit needs two library changes.** The spec makes accept a
    two-parent merge commit with trailers (the design's acceptance check 6). Today
    `repo.merge` fast-forwards when the target has not moved
    ([behaviors/merge.md § Classification](../specs/behaviors/merge.md#classification))
    and takes no trailers (`MergeOptions` in `packages/gitsheets/src/repository.ts`).
    Proposed: [`merge-commit-shape`](merge-commit-shape.md). The alternative is to
    let a fast-forward stand and record the accept some other way.
11. **Repeated trailer keys.** The spec repeats `Subject-Type` / `Subject-Id`
    per change; `repo.transact` takes one value per key (`trailers:
    Record<string, string>`, [api/repository.md](../specs/api/repository.md#repotransactopts-handler)),
    though `readCommit` already keeps repeats. Proposed:
    [`trailers-repeated-keys`](trailers-repeated-keys.md).

### Settled

- **Layout** (formerly open question 2), decided by the author on 2026-12-20:
  "for the data repo, I think `.env` controls it (upstream, ref) and the app
  handles automatically initializing a bare clone under a gitignored directory".
  So the data repository is a bare clone per checkout, made from an upstream and
  a ref named in the application's environment, not a data submodule. Each
  checkout, and each linked worktree, has its own data repository and its own
  submissions. This is the existing bare-clone layout
  ([behaviors/default-branch.md § Bootstrapping](../specs/behaviors/default-branch.md#bootstrapping),
  `docs/recipes/headless-data.md` § Bare data clone). Who performs the
  bootstrap is the new open question 2.

### Choices the spec makes that the design left open

Flagged for review; each is easy to change before code exists.

- Accepted submissions keep their branch (status `accepted`, no longer
  listed as open); rejected ones are deleted, and the local backend keeps no
  record of the rejection or its reason.
- Filters reuse the CLI's `--filter` clause grammar as a repeatable `filter`
  query parameter, typed by the schema; sort is `sort=field` / `sort=-field`.
- The local `authorize` refuses non-loopback `Host` headers and cross-origin
  writes; `serve` binds `127.0.0.1:8484` and needs `--allow-remote` for
  anything else.
- `/v0` accepts only `image/jpeg`, `image/png` and `image/webp`, all
  re-encoded; every key of `[gitsheet.attachments]` is required.
- A patch that would rename a record is refused; renames and attachment
  removal are not part of `/v0`.
- Nine API codes beyond the design's list: `request_invalid`, `sheet_not_found`,
  `route_not_found`, `method_not_allowed`, `request_too_large`,
  `media_type_unsupported`, `attachment_count_exceeded`, `submission_not_open`,
  `internal_error`.
- `/records/{path}/attachments/{name}` wins over a record path whose
  next-to-last segment is `attachments`.

### Facts checked against the code (not run)

- The core ignores unknown keys under `[gitsheet]`: `parse_config` in
  `rust/gitsheets-core/src/config.rs` reads `path`, `root`, `fields`,
  `schema`, `format`, `implements`, `rollup` and rejects only `injectedFields`;
  the Node binding's `parseConfigEntry` in `packages/gitsheets/src/sheet.ts`
  likewise. No spec states this; the HTTP spec now cites it. A test that the
  three policy tables leave a sheet's behaviour unchanged belongs in
  [`gitsheets-api-read`](gitsheets-api-read.md).

## Notes

## Follow-ups
