# API: CLI

`git sheet <command>` — the command-line interface. Installs as both `gitsheets` and `git-sheet`.

## Summary

The CLI is a thin wrapper around the JS API. Every command resolves to an operation on a `Repository` (or `Sheet`/`Transaction`); the CLI handles arg parsing, I/O encoding, and output formatting.

## Global flags

These apply to every command unless noted otherwise:

| Flag | Default | Source |
| --- | --- | --- |
| `--git-dir <path>` | discovered | `GIT_DIR` env var |
| `--root <path>` | `/` | `GITSHEETS_ROOT` env var |
| `--prefix <path>` | none | `GITSHEETS_PREFIX` env var |
| `--branch <name>` / `--no-branch` | `gitsheets.branch` git config, else `HEAD`'s branch | `GITSHEETS_BRANCH` env var |
| `--submodule <path>` / `--no-submodule` | `gitsheets.submodule` git config, else none | `GITSHEETS_SUBMODULE` env var |
| `--stage-pointer` / `--no-stage-pointer` | `gitsheets.stagePointer` git config, else off | `GITSHEETS_STAGE_POINTER` env var |
| `--at <superproject-ref>` | none | `GITSHEETS_AT` env var |
| `--ref <ref>` | the resolved default branch (the pinned commit under `--at`) | `GITSHEETS_REF` env var |
| `--commit-to <ref>` | derived from `--ref` (if ref is a branch) | none |
| `--title` | off | none |

`--ref` selects which commit/branch to read from or transact against. Read commands (`query`, `read`, `aggregate`, `rollup --check`, `check`'s sheet config) open the sheet **pinned at `--ref`** (`openSheet(name, { ref })`, [api/repository.md](repository.md)) and read nothing else. Write commands transact with `parent: --ref`, and a write command that reads first — `normalize`, `upsert --delete-missing` / `--patch`, `edit`, `infer`, `rollup` — does that read at the same `--ref` it then commits onto, never at the default branch.

`--branch` and `--submodule` select the repository's binding (branch mode / submodule mode: flag → `GITSHEETS_BRANCH` / `GITSHEETS_SUBMODULE` → `gitsheets.branch` / `gitsheets.submodule` git config → `HEAD`'s branch); `--ref`'s default is the resolved default branch, so a project that exports `GITSHEETS_BRANCH=data` or `GITSHEETS_SUBMODULE=data`, or a clone with the matching git config set, needs no flags ([behaviors/default-branch.md](../behaviors/default-branch.md)). `--no-submodule` and `--no-branch` opt out of an inherited binding for one run: `--no-submodule` reads and writes the superproject itself, `--no-branch` binds to the branch `HEAD` points at, and neither reads the environment variable or git config for its knob (`openRepo({ submodule: null })` / `openRepo({ branch: null })`). An empty `GITSHEETS_SUBMODULE=` / `GITSHEETS_BRANCH=` is unset — it falls through to git config — so the flag is the way to opt out. `--stage-pointer` (submodule mode) also stages the moved gitlink in the superproject's index after each commit (`openRepo({ stagePointer })`; flag → env → git config, git boolean values). `--at` (submodule mode) binds read-only to the commit the superproject's `<superproject-ref>` gitlinks (`openRepo({ at })`): reads see that snapshot, and every write command fails with `TransactionError` (`transaction_required`). `--at` is a per-invocation pin — like `--ref`, it has no git config tier ([principles.md](../principles.md#behave-like-a-first-party-git-extension)). `--commit-to` overrides which branch a write-transaction advances.

Every global flag applies to every command, `rollup` and `submodule init` included (`submodule init` uses `--git-dir` and `--branch` only: it operates on the superproject; `--no-branch` there is the same as no `--branch`).

`--title` shows record [titles](../behaviors/titles.md#where-titles-show): `query` and `read` add a field, and every command's lines that name a record (`check`, `contracts`, `merge`'s conflicts, `reconcile`'s unresolved references, the report of an error) give `<key> (<title>)`. Without it no output holds a title. A command that names no record ignores it.

A `--working` flag — read/write the working tree state instead of a committed tree — is documented but not yet implemented; it's tracked at [#165](https://github.com/JarvusInnovations/gitsheets/issues/165) and listed in [`deferred.md`](../deferred.md).

These options unify what [#106](https://github.com/JarvusInnovations/gitsheets/issues/106) asked for. Every mutating command implicitly uses `repo.transact` and accepts `--message`, `--author-name`, `--author-email`, and one or more `--trailer Key=Value` flags (repeatable).

### Commit-shape flags

Every mutating command also accepts the commit-shape options of [api/transaction.md](transaction.md#commit-shape-additional-parents-replace-empty):

| Flag | Library option | Meaning |
| --- | --- | --- |
| `--trailer <Key: value>` / `--trailer <Key=value>` | `trailers` | Repeatable. Split at the first `:` or `=`; in the `:` form, leading whitespace in the value is dropped ([behaviors/transactions.md](../behaviors/transactions.md#trailers-from-the-command-line)). A value with neither separator is an argument-parsing error (exit 2); a key or value the library rejects is `trailer_invalid` (exit 69). Every flag is written, in command-line order: a key given twice writes two trailer lines ([behaviors/transactions.md § Repeated keys and order](../behaviors/transactions.md#repeated-keys-and-order)). Before this release a repeated key kept only its last value |
| `--also-parent <commit>` | `alsoParents` | Repeatable, in order. An [additional parent](../behaviors/transactions.md#additional-parents) for the commit; one that does not resolve to a commit is `parent_not_found` (exit 65) |
| `--replace <commit>` | `replace` | [Replace the tip](../behaviors/transactions.md#replacing-the-tip) of the branch being written, which must be `<commit>`; otherwise `tip_mismatch` (exit 69) and nothing changes. A tip a remote-tracking ref already contains is `tip_published` (exit 69). With `--replace`, `--also-parent` replaces the tip's extra parents instead of adding to them |

`--allow-empty` is accepted by [`commit`](#git-sheet-commit) only: a record command that changes nothing has nothing to say in an empty commit that `commit` cannot say.

`--replace` with a `--ref` that is a commit hash, or with a `--commit-to` naming a branch other than the one `--ref` (or the default branch) names, is an argument-parsing error (exit 2): replace mode moves the branch it reads from.

These are per-call options ([principles.md](../principles.md#behave-like-a-first-party-git-extension)): command flags only. They have no `GITSHEETS_*` environment variable and no git config tier, and the CLI's environment folding must not give them one (`GITSHEETS_REPLACE` in the environment is ignored).

## Commands

### `git sheet upsert <sheet> [input]`

Insert or update one or more records.

```bash
git sheet upsert users users.json
git sheet upsert users - < records.csv --format=csv
git sheet upsert users '{"slug":"jane","email":"jane@x.org"}'
```

`input` is one of:

- **Inline JSON** — an argument whose first non-blank character is `{` or `[`.
- **`-`, or no `input` at all** — read stdin to its end. `-` is the stdin sentinel in every flag combination (`--patch -`, `--delete-missing -`, piped or redirected); it is never a file name.
- **A file path** — anything else, read with `--encoding`.

JSON input (the default format, and the format for any input whose extension is not `.toml` or `.csv`, stdin included) is a single object, an array of objects, or **JSON Lines** (one object per line, as in a `.jsonl` / `.ndjson` file). The whole text is parsed as one JSON value first; only when that fails is it read as JSON Lines, so a pretty-printed object is one record. When neither parse succeeds and the first non-blank line is a complete JSON value by itself, the text is taken to be JSON Lines and the error names the line that failed; otherwise the error is the whole-document parse error.

Flags:

- `--format <json|toml|csv>` — input format. Default: inferred from extension (`*.toml` → TOML, `*.csv` → CSV), otherwise JSON.
- `--encoding <enc>` — encoding for file/stdin input. Default `utf8`.
- `--delete-missing` — full-replace mode: records in the sheet but not in the input are deleted in the same transaction.
- `--attachment <name>=<source>` (repeatable) — attach a file alongside the (single) upserted record. `<source>` is a file path (relative to the input file's directory, or cwd for stdin input) or `-` for stdin. Requires a single-record input set. Each source's bytes are hashed verbatim through [`repo.writeBlob`](repository.md#repowriteblobcontent) and placed with `sheet.setAttachments`, so a sheet's [attachment policy](../behaviors/attachments.md#attachment-policy) applies: a refused attachment exits 22 (`attachment_type_refused`, `attachment_too_large`, `attachment_malformed`, `attachment_count_exceeded`) and nothing is committed, the record included. Each placed attachment prints `+ <rendered-path>/<name>` to stdout after the record's line. When the policy [stripped its metadata](../behaviors/attachments.md#metadata-stripping) and so changed its bytes, one line on stderr says so: `gitsheets: <rendered-path>/<name>: metadata stripped, stored <size> bytes as <hash> (given <given size> bytes)`; an attachment stored as given prints nothing more.
- `--patch` — treat each input record as an [RFC 7396 JSON Merge Patch](https://datatracker.ietf.org/doc/html/rfc7396). Path-template fields auto-derive the query; remaining fields are merged into the matched record. Cannot be combined with `--delete-missing` or `--attachment`. See [`behaviors/patch-semantics.md`](../behaviors/patch-semantics.md).
- `--message <msg>`, `--author-name`, `--author-email`, `--trailer Key=Value` (repeatable) — transaction metadata

Output (per record, to stdout):

```text
<blob-hash> <rendered-path>
```

### `git sheet commit`

Commit without writing any record: an empty commit, or a replacement of the tip that changes only its message, trailers, or parents.

```bash
git sheet commit --allow-empty --message 'cycle 42: end' --trailer 'Cycle-Id: 42'
git sheet commit --allow-empty --message 'cycle 43: start' --also-parent 01ab2c…
git sheet commit --replace 9f3e…  --message 'cycle 42: end (corrected)' --trailer 'Cycle-Id: 42'
```

Flags: `--message <msg>` (required; exit 2 without it), `--allow-empty`, `--replace <commit>`, `--also-parent <commit>` (repeatable), `--trailer` (repeatable), `--author-name`, `--author-email`, and the binding flags. At least one of `--allow-empty` / `--replace` is required: without either there is nothing to commit, which is an argument-parsing error (exit 2).

Runs `repo.transact` with a handler that stages nothing. Prints the new commit hash on one line. A replacement that leaves the tree equal to the new first parent's tree without `--allow-empty` commits nothing ([behaviors/transactions.md](../behaviors/transactions.md#replacing-the-tip)), prints nothing, and exits 0.

Why a command and not a flag on `upsert`: an empty commit has no record to upsert, so every record command would need a "no input" mode; one small command that does only this keeps the record commands' input rules as they are, and it mirrors `git commit --allow-empty`.

### `git sheet head`

Print the tip commit of the branch being read (`--ref`, default the default branch) as JSON: [`repo.readCommit`](repository.md#reporeadcommitrev)'s `CommitInfo`, pretty-printed. A `--ref` naming a commit prints that commit.

```bash
git sheet head
git sheet --branch data head | jq -r '.trailers[] | select(.key == "Cycle-Id") | .value'
```

An unborn default branch prints `null` and exits 0. A `--ref` that does not resolve exits 65.

### `git sheet push [--remote <r>] [--to <commit>]`

Push the default branch (or `--branch`) to `--remote` (default `origin`) through [`repo.push`](repository.md#repopushopts): up to `--to` when given (the tip or a first-parent ancestor of it), never forced. Prints `<outcome> <commit>` (`pushed` / `up-to-date`). A rejected push exits 1 with git's message on stderr (`non-fast-forward` or `failed`); `--to` that does not resolve, or is not a first-parent ancestor of the tip, exits 65.

```bash
git sheet --branch log push --to "$(git rev-parse log~1)"   # publish all but the open tip
```

### `git sheet query <sheet>`

Read records.

```bash
git sheet query users
git sheet query users --filter email=jane@x.org
git sheet query users --filter status=active --filter project_id=p1
git sheet query posts --filter 'publishedAt>=2026-01-01' --filter 'publishedAt<2026-04-01'
git sheet query users --format=csv --headers
git sheet query places --format=geojson > places.geojson
```

Flags:

- `--filter field=value` (repeatable) — equality filter. The comparison forms `field>=value`, `field<=value`, `field>value`, `field<value` build a range entry on the field (several clauses on one field combine into one range); values are passed as strings, so comparisons follow the string-bound rules of [api/sheet.md](sheet.md#sheetqueryfilter-opts) — an ISO 8601 value compares chronologically against datetime fields, and a range on a date-bucket path field prunes the walk. Operators are matched longest-first (`>=` before `>`), and a clause with no operator is an error.
- `--fields <name>...` — output column subset / reorder
- `--limit <n>`
- `--format <json|csv|tsv|toml|geojson>` (default: `json`). `geojson` writes one RFC 7946 `FeatureCollection` ([behaviors/geometry.md § GeoJSON](../behaviors/geometry.md#geojson)), streamed, ending in a newline: one `Feature` per record, `geometry` from the sheet's geometry marks. `--fields` projects each feature's `properties`; `--limit` caps the features. A sheet that marks no geometry is `ConfigError` (`geometry_undeclared`, exit 64) before any output. When some records hold geometry fields that do not make a geometry, they are written with `"geometry": null` and one line on stderr counts them: `` gitsheets: <n> record(s) with invalid geometry written with null geometry; run `git sheet check <sheet>` ``.
- `--headers` (CSV/TSV only; default: true)
- `--no-body` — for content-typed (markdown/mdx) sheets, suppress the body field in the output. No effect on TOML sheets. See [behaviors/content-types.md](../behaviors/content-types.md#lazy-body-loading).
- `--title` — add each record's [title](../behaviors/titles.md) as `_title`, after its fields (and after `--fields`). A record with a field of that name keeps it, and stderr says how many did. Not taken with `--format=geojson` (exit 2).

### `git sheet aggregate <sheet>`

Compute ad-hoc aggregates over the records matching `--filter` ([behaviors/aggregation.md § Ad-hoc aggregation](../behaviors/aggregation.md#ad-hoc-aggregation-query-time)).

```bash
git sheet aggregate transactions --agg count=count --agg total=sum:amountCents
git sheet aggregate transactions --filter 'postedAt>=2026-01-01' --agg total=sum:amountCents --group-by status
git sheet aggregate repos --agg teams=distinct:targetTeam
```

Flags:

- `--filter` — as on `query`.
- `--agg <name>=<form>[:<field>]` (repeatable, at least one) — `count`, or `sum` / `min` / `max` / `avg` / `distinct` with a field.
- `--group-by <field>` — applies `groupBy` to every aggregate.
- `--format <json|toml>` (default `json`) — one object with a key per `--agg` name.

`reduce` snippets are library-only.

### `git sheet read <sheet> <path>`

Read a single record by exact path — one blob read via [`sheet.get(path)`](sheet.md#sheetgetpath-opts), never a sheet scan.

```bash
git sheet read users users/janedoe
git sheet read users users/janedoe --format=toml
```

Flags:

- `--format <json|toml|csv|tsv>` — output format. Default: pretty-printed JSON.
- `--title` — add the record's [title](../behaviors/titles.md) as `_title`, unless it has a field of that name (stderr says so).

### `git sheet edit <sheet> <path>`

Open a record in `$EDITOR`. On save, validate and upsert.

```bash
git sheet edit users users/janedoe
```

Honors the same transaction flags as `upsert`.

### `git sheet check <sheet> [file]`

With a file: verify a record file in the working tree is parseable, valid, and in canonical form. Valid means [`sheet.validateRecord`](sheet.md#sheetvalidaterecordrecord): the sheet's effective schema, contracts included, and its [checks](../behaviors/checks.md). Doesn't commit — works against the working tree only. References are not resolved in this mode: the targets a working-tree file names may themselves be uncommitted files.

Without a file: check every **committed** record of the sheet (at `--ref` when given, else the default branch) with [`sheet.checkRecords()`](sheet.md#sheetcheckrecordsopts) — schema validity, [checks](../behaviors/checks.md) and [references](../behaviors/references.md). Writes nothing. Prints one line per issue to stdout, `<record>: <field path>: <message>`, where `<record>` is the key (with `--title`, `<key> (<title>)`), and exits `22` when there are any, `0` when there are none. This is how a project finds dangling references, or records that fail a check, in data that predates the declaration.

```bash
git sheet check datasets                          # every committed dataset: schema + checks + references
```

```bash
git sheet check posts posts/hello.md             # report-only
git sheet check posts posts/hello.md --fix       # rewrite to canonical if needed
```

Designed for post-edit hooks (`--fix`) and CI verification (no `--fix`):

- `gitsheets check <sheet> $FILE` — for CI / pre-commit verification. Exit 1 if the file isn't already canonical; doesn't touch the file.
- `gitsheets check <sheet> $FILE --fix` — for post-edit auto-formatting. Rewrites the file in canonical form and exits 0.

Exit codes:

- `0` — file is canonical and valid (or `--fix` rewrote it successfully)
- `1` — file is parseable + schema-valid but not canonical (without `--fix`)
- `22` — `ValidationError` (schema or check), or — without a file — any issue
- `64` — `ConfigError` (file failed to parse as the sheet's format)

### `git sheet normalize <sheet>`

Re-write every record in the sheet through the canonical-normalization pipeline. Commits a single transaction containing all changed records.

```bash
git sheet normalize users
```

Use case: after upgrading the sheet's `sort` config, or after a manual edit that didn't preserve sort order, recanonicalize all records.

### `git sheet infer <sheet>`

Scan existing records and write a starter `[gitsheet.schema]` to `.gitsheets/<sheet>.toml`.

```bash
git sheet infer users
```

Output is conservative — observed types only, no inferred regex/format constraints. The result is a starting point the user edits. `required` lists every field present on every record **plus the template's static fields** (always, so the written config passes the open-time template check — [behaviors/path-templates.md](../behaviors/path-templates.md#template-fields-must-be-schema-required)).

See [#130](https://github.com/JarvusInnovations/gitsheets/issues/130).

### `git sheet migrate-config <sheet>`

Convert a pre-v1.0 `[gitsheet.fields]` config to a v1.0 `[gitsheet.schema]` config. Lossless for `type`/`enum`/`default`; surfaces `trueValues`/`falseValues` as a warning suggesting the CSV-ingest helper. The written schema's `required` lists the template's static fields (pre-v1.0 configs had no notion of required; the template fields are the one set that must be present — [behaviors/path-templates.md](../behaviors/path-templates.md#template-fields-must-be-schema-required)).

```bash
git sheet migrate-config users
```

See [#130](https://github.com/JarvusInnovations/gitsheets/issues/130).

### `git sheet init <sheet>`

Commit a starter `.gitsheets/<sheet>.toml` with defaults `root = <sheet>` and `path = '${{ id }}'` to the target ref (`--ref` / `--commit-to`, default the default branch) through a transaction. The working tree is not written. Flags:

- `--path <tpl>` — override the path template.
- `--schema <file>` — embed a JSON Schema file at `[gitsheet.schema]`.
- `--force` — overwrite an existing config.
- `--commit` — the explicit spelling of what `init` does: commit the config to the target ref. When that branch does not exist yet, it is created with a root commit holding only the config ([behaviors/default-branch.md](../behaviors/default-branch.md#bootstrapping)). `--no-commit` is rejected — `init` always commits.

Only a plain branch name is bootstrapped: a `--ref` that does not resolve and is `HEAD`, a `refs/*` name outside `refs/heads/`, a name failing `git check-ref-format --branch`, or a branch that exists only as a remote-tracking ref keeps the usual error (`RefError` `ref_not_found`, or `ConfigError` `config_invalid` for the remote-only case) instead of creating a ref.

```bash
git sheet init users --path='${{ slug }}' --schema=./schemas/user.schema.json
```

### `git sheet submodule init <path> [--url <url>] [--branch <b>]`

Set up a data submodule with no record checkout ([behaviors/default-branch.md](../behaviors/default-branch.md)#bootstrapping): with `--url`, adds the `.gitmodules` entry, clones into the superproject's `modules/<path>` without a checkout, writes the gitdir pointer, puts the submodule `HEAD` on the branch, sets `submodule.<name>.ignore = dirty`, and stages `.gitmodules` plus the gitlink; without `--url`, initializes an existing entry the same way (fetch, `HEAD` on the `.gitmodules` branch at the gitlinked commit, `ignore`). Idempotent; never commits in the superproject.

```bash
git sheet submodule init data --url git@github.com:org/app-data.git --branch main
git sheet submodule init data        # fresh clone of the superproject
```

### `git sheet rollup <sheet>`

Materialize a rollup sheet ([behaviors/rollups.md](../behaviors/rollups.md)): recompute every stale or missing rollup record and delete orphaned ones, in one commit (none when everything is fresh). Honors the transaction flags of `upsert` and the binding flags (`--branch`, `--submodule`, `--at`, `--stage-pointer`) like every other command. Prints one `<status> <partition>` line per partition touched (`recomputed` / `deleted`). `--check` writes nothing (reading at `--ref` when given), reports [`sheet.rollupStatus()`](sheet.md#sheetrollupstatus), prints one `<status> <partition>` line per partition that is not fresh (`stale` / `missing` / `orphaned`), and exits **1** if there are any. A non-rollup `<sheet>` exits 1.

```bash
git sheet rollup transactions-monthly
git sheet rollup transactions-monthly --check    # list stale/missing/orphaned, write nothing, exit 1 if any
```

### `git sheet merge <theirs> [--into <ours>] [--prefer ours|theirs] [--no-ff] [--message <m>] [--trailer <Key: value> …] [--dry-run]`

Sheet-aware merge ([behaviors/merge.md](../behaviors/merge.md)): record files changed on both sides are field-merged and written canonically. `--into` defaults to the default branch ([behaviors/default-branch.md](../behaviors/default-branch.md)). Without `--prefer`, any conflict lists every conflicting path (and field) on stderr and exits **1** with nothing written; `--prefer ours|theirs` resolves them. `--no-ff` writes a merge commit even when the merge could fast-forward (`fastForward: false`). `--message`, `--trailer` (repeatable, in order, as on every committing command — [Commit-shape flags](#commit-shape-flags)), `--author-name` and `--author-email` shape the merge commit ([behaviors/merge.md § Merge commits](../behaviors/merge.md#merge-commits)) and are unused when none is written. `--dry-run` reports the merged tree hash and moves nothing. Prints the outcome and the merge commit on success. A merge that would leave a reference dangling ([behaviors/references.md § On merge](../behaviors/references.md#on-merge)) writes nothing and exits 22 (`reference_unresolved`), each issue on stderr; `--dry-run` reports the same issues the same way, after the tree hash, and exits 22.

```bash
git sheet merge gitsheets/submissions/main/3f9c0a1b2d4e5f607182 --no-ff \
  --message 'Accept submission 3f9c0a1b2d4e5f607182' \
  --trailer 'Action: submission.accept' --trailer 'Submission-Id: 3f9c0a1b2d4e5f607182'
# merged: 5d1e… (0 record(s) field-merged)
```

`--also-parent`, `--replace` and `--allow-empty` are not taken by `merge` (exit 2): a merge commit's parents are git's.

### `git sheet merge --install-driver`

Registers the merge driver ([behaviors/merge.md](../behaviors/merge.md#merge-driver)) so plain `git merge` / `rebase` / `cherry-pick` field-merge record files: sets `merge.gitsheets.name` and `merge.gitsheets.driver` in the repository's git config, and adds a `<root>/**/*<ext> merge=gitsheets` line per sheet discovered at `HEAD` to the working tree's `.gitattributes` (existing lines are kept; re-running adds nothing). Does not commit `.gitattributes`. In a bare repository, sets the config and prints the attribute lines. `<theirs>` is not accepted together with `--install-driver`.

### `git sheet merge-driver <base> <ours> <theirs> <path>`

The git merge driver ([behaviors/merge.md](../behaviors/merge.md#merge-driver)). Resolves the sheet owning `<path>` from `HEAD`'s configs, field-merges the three files, writes the canonical result over `<ours>`, exits 0. On a field conflict it writes git's own text merge (`git merge-file` markers) and exits 1. A `<path>` under no sheet is text-merged the same way. Install with `git config merge.gitsheets.driver "git sheet merge-driver %O %A %B %P"` and a `.gitattributes` `merge=gitsheets` pattern.

### `git sheet reconcile <source>[=<commit-ish>]... [--allow-unresolved] [--message <m>]`

Make a [reconcile commit](../behaviors/sources.md#reconciling) on the default branch (or `--branch`) through `repo.reconcile`. A bare `<source>` moves to the commit its declared ref names now; `<source>=<commit-ish>` moves to a commit that ref reaches, or, for an undeclared source, declares it with that full ref (`refs/…` or a full commit id) in the same commit. Takes the [commit-shape flags](#commit-shape-flags). Prints the new commit hash (and `gitsheets reconcile: <source> <commit>` on stderr per source moved), or `no change` when every source was already there. A reconcile that would leave a reference dangling is refused (exit `22`, one line per issue on stderr) unless `--allow-unresolved` is given, in which case it commits and prints each tolerated issue on stderr. Default message: `Reconcile <source>[, <source>…]`.

```bash
git sheet reconcile crm
git sheet reconcile crm=4f1c2e0 billing --allow-unresolved
git sheet reconcile erp=refs/remotes/origin/mirror/erp   # first reconcile: declares erp
```

### `git sheet sources [--check] [--no-resolve] [--ref <rev>]`

List the [sources](../behaviors/sources.md) declared at the default branch's tip (or `--ref`), one per line as `<name> <ref> <commit> <description>`, `<commit>` being the nearest reconcile's (`unreconciled` when none). `--no-resolve` reads no history and prints `-` for the commit (for a shallow clone). With `--check`, run [`repo.checkSources`](repository.md#repochecksourcesopts) on that commit instead and print one line per problem, `<source>: <code>: <message>`; exit `22` when there are any.

### `git sheet migrate-references <sheet> <config-file>`

Write `<config-file>` as the sheet's config and rewrite every record whose references the change leaves in the previous declaration's form, in one commit ([behaviors/references.md § Changing a declaration](../behaviors/references.md#changing-a-declaration)). Takes the commit-shape flags and `--message`. Prints the commit hash (or `no change`), and `gitsheets migrate-references: rewrote <sheet>/<record>` on stderr per record. A source that must be resolved and cannot be (a shallow clone) exits `65` with `source_history_incomplete` or `source_objects_missing`, as every command does.

### `git sheet follow <sheet> <path> <field>`

Read through a reference ([behaviors/references.md § Reading through a reference](../behaviors/references.md#reading-through-a-reference)): resolve every reference the record at `<path>` holds in `<field>` and print each target record as JSON lines (`--format json`, default) `{ path, target, record }`, or as the target's TOML after a `# [source:]sheet/key` comment (`--format toml`). An unresolved reference prints `record: null` with its `problem` and makes the exit code `22`. Reads at `--ref` when given.

### `git sheet usage <[source:]sheet>`

Which records of the target sheet the working records reference, through [`repo.referenceUsage`](repository.md#reporeferenceusagetarget-opts): a summary line `total <n> unreferenced <n> once <n> multiple <n>`, then one line per unreferenced key (`unreferenced <key>`) and per multiply-referenced key (`multiple <key> <sheet>/<record>,…`). `--json` prints the whole `ReferenceUsage` object instead. Reads at `--ref` when given.

### `git sheet contracts <subcommand>`

Manage schema contracts ([behaviors/contracts.md](../behaviors/contracts.md)). All state these commands write lives under `.gitsheets/contracts/`; sheet configs are never rewritten by tooling — adding a name to `implements` is the author's edit.

#### `git sheet contracts adopt <source> [--sheet <name>]...`

Read a contract document from `<source>` (local file path or HTTPS URL; JSON or TOML), enforce the [document requirements](../behaviors/contracts.md#contract-document-requirements), canonicalize, and vendor it at its derived path. Records provenance in `.gitsheets/contracts/sources.toml`. With `--sheet`, also validates **every existing record** of each named sheet against the new effective schema and [checks](../behaviors/contracts.md#checks) and refuses adoption (per-record issues on stderr) until the data conforms — the author adds the name to `implements` only after adopt succeeds.

```bash
git sheet contracts adopt https://raw.githubusercontent.com/org/contracts/main/meals/v1.schema.json --sheet meal-bank
git sheet contracts adopt ./meals-v1.schema.json
```

#### `git sheet contracts verify [<sheet>]...`

Offline conformance gate (CI-friendly; no network). For the named sheets (default: all declaring sheets): every declared name resolves to a vendored document; each document satisfies the document requirements, is byte-canonical, and its `$id` matches its path; every record validates against the sheet's effective schema and checks. Warns when a declaring sheet's local schema sets `additionalProperties: false`. A sheet whose config fails to open — including a path template naming a field the effective schema does not require ([behaviors/path-templates.md](../behaviors/path-templates.md#template-fields-must-be-schema-required)) — is a failure, reported with the config error. Non-zero exit on any failure.

#### `git sheet contracts test <sheet> --against <file-or-name>`

Consumer-side structural check (rung 2 of [consumer verification](../behaviors/contracts.md#consumer-verification)) from the CLI: validate `<sheet>`'s records against an arbitrary contract document (a file, or the name of a vendored contract), its [checks](../behaviors/contracts.md#checks) included. Reports conformance per record; non-zero exit on failure. Works against sheets that declare nothing — duck typing.

#### `git sheet contracts sync [<name>]...`

Re-fetch each contract's recorded source and report drift between upstream and vendored bytes. **Never rewrites a vendored contract** — published versions are immutable; upstream drift is a finding to investigate, not a change to pull.

#### `git sheet contracts export <name>`

Emit the vendored contract (its `checks` included) as interchange JSON on stdout, for the wider JSON Schema toolchain.

#### `git sheet contracts prune [--dry-run]`

List (and with confirmation, remove) vendored documents no sheet declares.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Generic error (unhandled exception) |
| 2 | Argument-parsing error — unknown flag or command, a missing positional, a malformed flag value (`--filter`, `--agg`, `--trailer`, `--attachment`, `--encoding`), or an invalid flag combination (including `--replace` with a commit-hash `--ref` or a different `--commit-to`, and `commit` with neither `--allow-empty` nor `--replace`) |
| 22 | `ValidationError` |
| 23 | `AggregationError` |
| 64 | `ConfigError` |
| 65 | `RefError` (not-found, including `parent_not_found`) |
| 66 | `NotFoundError` |
| 67 | `ContractError` |
| 69 | `TransactionError` |
| 70 | `IndexError` |

Following loose [`sysexits.h`](https://man.openbsd.org/sysexits.3) precedent where useful, otherwise improvised. Stable from v1.0.

## Streaming behavior

`upsert` and `query` stream records when possible. Large CSV inputs / outputs do not need to fit in memory.

## Output and exit

Output is whole on any stdout and stderr: a file, a pipe or a terminal. A command's output through a pipe is byte for byte what it writes to a file, however slowly the reader reads. The process ends only after everything it wrote to stdout and stderr has been taken, on success and on every error path alike; the exit code is set, and the process is never ended while output is still queued.

A reader that closes early (`git sheet query places | head`) is not an error. The output it did not take is dropped without a message or a stack trace, the command runs to its end (a write command still commits), and the exit code is the command's own: `0` on success.

## Error output

Errors print to stderr in this shape:

```text
gitsheets: <error-class>: <message>
  code:   <code>
  cause:  <optional cause>
```

Some error classes add lines between `code:` and `cause:`. A `ValidationError` adds one `issue:` line per issue (`<path>` is the dotted field path, `<root>` for the record itself; `<source>` is `json-schema`, `standard-schema`, or `reference`; the bracketed contract name appears when the issue comes from a contract). A `reference` issue's message names the value and the target sheet, and the line ends with the referring `[<sheet>/<record>]`:

```text
gitsheets: ValidationError: <message>
  code:   <code>
  issue:  <path>: <message> (<source>) [<contract>]
```

A `ContractError` with issues prints the same `issue:` lines without the `(<source>)`. An `AggregationError` names the sheet, the aggregate, and — for a rollup partition — the partition:

```text
gitsheets: AggregationError: <message>
  code:   aggregation_failed
  sheet:  <sheet>
  aggregate: <aggregate name>
  partition: <partition>
```

An argument-parsing error (exit 2) prints a single `gitsheets: <message>` line.

Plus a non-zero exit code per the table above.

## Coordinates with

- [api/repository.md](repository.md)
- [api/sheet.md](sheet.md)
- [api/transaction.md](transaction.md)
- [api/errors.md](errors.md)
- All [behaviors/](../behaviors/) specs — the CLI surfaces them through flags
