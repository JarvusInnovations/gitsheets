---
status: done
depends: []
specs:
  - specs/behaviors/attachments.md
  - specs/concepts.md
  - specs/api/sheet.md
  - specs/api/errors.md
  - specs/api/conventions.md
  - specs/api/cli.md
  - specs/api/axi.md
  - specs/api/python-binding.md
issues: [356]
pr: 407
---

# Plan: attachment policy enforced by the library

## Scope

A sheet's `[gitsheet.attachments]` table (`maxSize`, `types`, `maxCount`)
binds every attachment write: `setAttachment(s)` in Node and Python, inside a
transaction or in permissive mode, and so both CLIs (`git sheet upsert
--attachment`, `gitsheets-axi attachment set`). Until now the library imposed
no size or type limit and ignored the table; the HTTP API was to enforce it
alone.

This was a proposal on the API's draft planning PR (#397), blocked on open
question 4 of its plan: whether `[gitsheet.attachments]` binds every writer.
The author answered yes, size and type, on 2026-12-20 ("yes to all five"),
which is the decision it awaited.

The keys, their types, the "every key required" rule and the type table
(`image/jpeg`, `image/png`, `image/webp` with their extensions and leading
bytes) are taken from the API spec's policy section so one table means the
same to the API and the library. Two rules are the library's own:

- **Absent means no limits** (the API's "absent: no attachments through the
  API" stays the API's rule on top).
- **Count refuses a write that adds a name past `maxCount`**; replacing
  existing names never fails it, so a record that predates a tighter policy
  can still have an attachment replaced.

Out: re-encoding and metadata stripping (they need an image codec the core
does not carry; they stay the API's); a sniffing type detector; checks on
`tx.writeFile`, renames that move attachment directories, deletes, merges,
syncs and plain git commits; a policy report in `checkRecords`.

## Implements

- `specs/behaviors/attachments.md` § Attachment policy (table, type table,
  what is checked, only writes), § Naming, § Size limits.
- `specs/concepts.md` § Sheet (the table, and which `[gitsheet]` keys are
  read; the rest ignored).
- `specs/api/errors.md` (three codes, `source: 'attachment'`).
- `specs/api/sheet.md` § Attachments, `specs/api/conventions.md`
  (`AttachmentPolicy`, `SheetConfig.attachments`).
- `specs/api/cli.md` (`upsert --attachment` exit 22), `specs/api/axi.md`
  (`attachment set`, error codes), `specs/api/python-binding.md`.

## Approach

Where it lives today: attachment writes are `Sheet::set_attachments` in
**`rust/gitsheets-core/src/sheet.rs`** (places blob hashes into the
transaction's tree); config parsing is `parse_config` in
**`rust/gitsheets-core/src/config.rs`**, run at every sheet open in every
binding (the Node binding's own `parseConfigEntry` in `sheet.ts` only mirrors
fields for introspection, after the core's open-time check). The TS
`Sheet.setAttachments` writes raw bytes to the object store and passes hashes
to the core; Python's `set_attachment(s)` passes hashes. MIME inference
(`inferMimeType`) is TS-only and used only by the iterator. So the policy is
parsed and enforced in the core, and both bindings get it at once.

**Type determination (decision).** By the name's extension (case-insensitive,
after the last `.`), as the attachments spec already infers `mimeType`, plus
the type's leading bytes as a check (not a detector): a PNG named `.jpg` is
refused, never re-typed. The core gets its own three-row table, not the TS
`MIME_BY_EXT` map (that map is iterator sugar with forty types and no
signatures). Alternative: sniff the bytes and ignore the extension. Rejected:
the served `Content-Type` comes from the extension, so the two must agree.

**Order of checks (decision).** Per attachment, in the order given: type by
extension, size from the object header (`blob_header`, no inflate), then the
signature (reads the blob, only when it is within `maxSize`); then the count
for the whole call. The first failure refuses the whole call before anything
is staged.

**Errors (decision).** Three new `ValidationError` codes with the API's names
and statuses: `attachment_type_refused` (415), `attachment_too_large` (413),
`attachment_count_exceeded` (422), each with one issue `{ path: [name],
source: 'attachment', code: 'types' | 'maxSize' | 'maxCount', record,
message }`. `ValidationError` keeps `instanceof` catch blocks and the CLI's
exit 22 working; a new class would not. The API then needs no translation
("library errors keep their code and status"). Alternative: reuse
`validation_failed`. Rejected: a caller could not tell a policy refusal from a
schema failure without parsing the message.

**Config (decision).** `SheetConfig.attachments: Option<AttachmentPolicy>`;
present-but-malformed is `config_invalid` naming the key, at open, so reads
fail too (the table is part of the sheet's definition, like `[gitsheet.format]`).
The Node `SheetConfig` carries `attachments?: AttachmentPolicy` for
introspection.

**Steps.**

1. Core `config.rs`: `AttachmentPolicy { max_size, types, max_count }` and
   `AttachmentType` (mime, extensions, signature check); parse
   `[gitsheet.attachments]` strictly.
2. Core `error.rs`: three variants (class `ValidationError`), `IssueSource::Attachment`
   (`"attachment"`); the code table test; `lib.rs`'s `simulate_core_error`
   fixtures.
3. Core `sheet.rs`: `set_attachments` checks the policy against `ctx.repo`
   and the transaction tree before staging.
4. napi / Python: errors and issue `source` marshal through the existing
   generic paths; add the codes wherever a binding enumerates them.
5. TS: `errors.ts` codes and statuses, `ValidationIssue.source` union;
   `SheetConfig.attachments` + exported `AttachmentPolicy`; nothing else
   (enforcement is the core's).
6. `gitsheets-axi` error mapping: `ATTACHMENT_TYPE_REFUSED`,
   `ATTACHMENT_TOO_LARGE`, `ATTACHMENT_COUNT_EXCEEDED`.
7. Tests: core config (valid, absent, each malformed form), core sheet (each
   refusal, whole-call atomicity, replace past count allowed, existing
   violators stay readable, no policy → unchanged); napi (`sheet-attachments.mjs`);
   Python; TS (`sheet-attachments.test.ts`: permissive and in a transaction,
   readConfig, errors); CLI `upsert --attachment` exit 22; axi `attachment
   set` codes.
8. Docs (`docs/api.md`, `docs/concepts.md`, `docs/cli.md`, `docs/axi.md`) and
   the skill references.

## Validation

- [x] A sheet with the table refuses an oversized, mistyped (extension), or
      mis-signed attachment, and a surplus one, with
      `attachment_too_large` / `attachment_type_refused` /
      `attachment_count_exceeded`, from Node, Python, `git sheet upsert
      --attachment` and `gitsheets-axi attachment set`, and nothing is
      staged or committed.
- [x] A call that only replaces existing names on a record already over
      `maxCount` succeeds; one that adds a name is refused.
- [x] Attachments that break a newly declared policy stay readable; the sheet
      still reads and takes record writes.
- [x] A malformed table (missing key, unknown key, wrong type, non-positive,
      empty `types`, unknown type) is `config_invalid` naming the key at
      sheet open.
- [x] A sheet without the table behaves exactly as today (the existing
      attachment suites pass unchanged).
- [x] The policy read in a transaction is the transaction tree's config (a
      table staged with `tx.writeFile` before the sheet is first used binds
      that transaction).

## Risks / unknowns

- **Existing repositories may already carry a `[gitsheet.attachments]`
  table** written for the API's pre-release; if it is malformed, the sheet now
  fails to open everywhere instead of only being unwritable through the API.
  The API spec (on #397) must change its "reads are unaffected" sentence.
- A core change: a `core-napi-v*` release precedes the JS release that uses it.

## Notes

- The author agreed on 2026-12-20 ("yes to all five", recommendation 4:
  attachment limits bind in the core when a sheet declares them, size and
  type). That was the `awaits:` entry on #397.
- The core carries its own three-row type table; the TypeScript
  `MIME_BY_EXT` stays iterator sugar.
- Count rule differs from the API spec's literal text on #397 ("after the
  write ... at most maxCount"): the library refuses only a call that adds a
  name, so a record over a newly tightened limit can still have an
  attachment replaced. #397 should adopt the library's rule or state why the
  API is stricter.
- Found while testing: `gitsheets-axi attachment set --file` (and stdin)
  re-encoded binary bytes as UTF-8, corrupting every image. Fixed on this
  branch (`fix(axi)`), as the policy's signature check made it fail.
- **Release order.** The Rust core changed on this branch (merge, config,
  errors, sheet), so: merge the PR → tag `core-napi-v0.15.0` on `develop` (do
  not bump the napi manifests first) → wait for the 7 packages on npm → PR the
  manifest sync (`rust/gitsheets-napi` version and `optionalDependencies`,
  `npm/*/package.json`, `packages/gitsheets`' `@gitsheets/core-napi` range to
  `^0.15.0`, lockfile) → merge → the `Release: v2.19.0` PR for `gitsheets` and
  `gitsheets-axi`. Python: bump `rust/gitsheets-py/Cargo.toml` to `0.12.0` on
  `develop`, then tag `py-v0.12.0` from a commit where `rust-core.yml` is
  green. Version numbers are the expected next ones, not yet decided.
- **Checks run** on the branch (Node 22.23.4, Rust 1.99.1, local release
  addon): `cargo build --workspace --all-targets`, `cargo test -p
  gitsheets-core` (441 passed), `cargo clippy --workspace --all-targets -D
  warnings` (clean), napi `npm test` (167 passed), Python wheel + `pytest
  tests/` in a scratch uv venv (154 passed, cross-binding parity included),
  workspace `npm run build`, `npm run type-check`, `npm test` (gitsheets 768,
  gitsheets-axi 202 passed), `specops next`, `git diff --check`. CI itself has
  not run: nothing is pushed.
- **Closeout pending.** `status` stays `in-progress` until a PR number exists;
  the closeout commit then sets `done` and `pr:`.

## Follow-ups

- Tracked as: `tx.writeFile` can place a file inside an attachment directory
  without the policy, and a rename that merges attachment directories is not
  counted; both are stated in specs/behaviors/attachments.md as unchecked.
