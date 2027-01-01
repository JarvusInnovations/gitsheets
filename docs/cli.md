# CLI reference

`git sheet <command>` — the command-line interface. Installs as both
`gitsheets` and `git-sheet`.

The CLI is a thin wrapper around the JS API. Every command resolves to an
operation on a `Repository` (or `Sheet`/`Transaction`).

## Global flags

| Flag | Default | Env |
| --- | --- | --- |
| `--git-dir <path>` | discovered from cwd | `GIT_DIR` |
| `--root <path>` | `/` | `GITSHEETS_ROOT` |
| `--prefix <path>` | none | `GITSHEETS_PREFIX` |
| `--branch <name>` / `--no-branch` | `gitsheets.branch` git config, else `HEAD`'s branch | `GITSHEETS_BRANCH` |
| `--submodule <path>` / `--no-submodule` | `gitsheets.submodule` git config, else none | `GITSHEETS_SUBMODULE` |
| `--stage-pointer` / `--no-stage-pointer` | `gitsheets.stagePointer` git config, else off | `GITSHEETS_STAGE_POINTER` |
| `--at <superproject-ref>` | none | `GITSHEETS_AT` |
| `--ref <ref>` | the default branch (the pinned commit under `--at`) | `GITSHEETS_REF` |
| `--commit-to <ref>` | derived from `--ref` | — |
| `--message <msg>` | auto-generated | — |
| `--author-name <name>`, `--author-email <email>` | git config | — |
| `--trailer <Key>=<value>` (repeatable; written in order, a key may repeat) | none | — |

`--prefix` scopes records to a sub-tree under each sheet's configured root —
useful for multi-tenant deployments where one git repo holds many tenants
under `<root>/<tenant>/...`. With `--prefix tenant-a`, a sheet whose config
declares `root = 'users'` reads/writes records at `users/tenant-a/<path>.toml`.
The sheet's `.gitsheets/<name>.toml` config file is unaffected — only the
record data tree is scoped.

`--branch` selects the repository's **default branch** — the branch commands
read from and commit to. It resolves flag → `GITSHEETS_BRANCH` →
`gitsheets.branch` git config → the branch `HEAD` points at, the same order
the library's `openRepo` uses, so one `git config gitsheets.branch data` per
clone binds both the CLI and the application. `--ref` defaults to that
branch. Records on a branch that is never checked out need no working tree
and leave `git status` clean — see [Headless data](recipes/headless-data.md).

```bash
git config gitsheets.branch data     # once per clone
gitsheets query users                # reads the data branch
GITSHEETS_BRANCH=data gitsheets upsert users '{"slug":"jane"}'
gitsheets --branch data read users jane
```

`--submodule <path>` selects **submodule mode**: commands read and write the
data submodule at that path, whose `HEAD` is the superproject's pointer to a
data snapshot. A write advances it, so `git status` in the superproject
reports `modified: data (new commits)` and nothing else; commit the pointer
with your code. It resolves flag → `GITSHEETS_SUBMODULE` →
`gitsheets.submodule` git config, and combines with `--branch` (a branch *of
the submodule*). Set the submodule up with
[`submodule init`](#gitsheets-submodule-init-path).

```bash
git config gitsheets.submodule data  # once per clone
gitsheets upsert users '{"slug":"jane"}'
git add data && git commit -m "Add jane"
```

To skip an inherited binding for one run, `--no-submodule` reads and writes
the superproject itself and `--no-branch` uses the branch `HEAD` points at;
neither consults the environment variable or git config. An empty
`GITSHEETS_SUBMODULE=` or `GITSHEETS_BRANCH=` counts as unset and falls
through to git config, so use the flag to opt out.

```bash
GITSHEETS_SUBMODULE=data gitsheets --no-submodule query users  # the superproject's own users sheet
```

Two more flags apply in submodule mode:

- `--stage-pointer` also stages the moved gitlink in the superproject's index
  after each write, so `git commit -a` carries it. It resolves flag →
  `GITSHEETS_STAGE_POINTER` → the superproject's `gitsheets.stagePointer` →
  off, and takes git booleans (`true`/`false`, `yes`/`no`, `on`/`off`,
  `1`/`0`); `--no-stage-pointer` turns it off for one run. The library's
  `openRepo` reads the same environment variable and config.
- `--at <superproject-ref>` (or `GITSHEETS_AT`) reads the data snapshot that
  superproject commit pins — the data a given code revision shipped with.
  Writes are refused (`TransactionError`, exit `69`). It is a one-run pin,
  like `--ref`, so it has no git config setting.

```bash
gitsheets --submodule data --at v1.2.0 query users   # data as of the v1.2.0 release
git config gitsheets.stagePointer true               # stage the pointer after every write
```

`--ref <ref>` pins what a command reads and the commit it builds on:
`query`, `read`, and `aggregate` read `<ref>`; `normalize`,
`upsert --delete-missing`, `edit`, `infer`, and `rollup` read `<ref>` and
commit onto it. Without `--ref`, both are the default branch.

## Commands

### `gitsheets upsert <sheet> [input]`

Insert or update one or more records.

```bash
gitsheets upsert users users.json
gitsheets upsert users - < records.jsonl
gitsheets upsert users '{"slug":"jane","email":"jane@x.org"}'
gitsheets upsert users users.csv --format=csv
gitsheets upsert users users.toml --format=toml
```

`input` is inline JSON (single record `{...}` or array `[{...}, ...]`),
a file path, or `-` for stdin (leaving `input` off also reads stdin). JSON
input from a file or stdin can also be JSON Lines, one record per line, as in
a `.jsonl` file.

Flags:

- `--format <json|toml|csv>` — input format. Default: inferred from extension (`*.toml` → TOML, `*.csv` → CSV), otherwise JSON.
- `--encoding <enc>` — encoding for file/stdin input. Default `utf8`. Accepts any Node `BufferEncoding`.
- `--delete-missing` — **DESTRUCTIVE**: full-replace mode. After upserting every input record, deletes any record in the sheet whose path isn't in the input set, in the same transaction. If validation fails on any input record, the whole transaction rolls back and the tree is unchanged.
- `--attachment <name>=<source>` (repeatable) — attach a file alongside the (single) upserted record in the same transaction. `<source>` is a file path (relative to the input file's directory, or cwd when input is stdin) or `-` for stdin (only one `-` per command). Requires a single-record input set. On a sheet with an attachment policy (`[gitsheet.attachments]`, see the [API reference](api.md#attachments)) a refused attachment exits 22 and nothing is committed, the record included. Each attachment prints `+ <path>/<name>`; when the policy stripped its metadata, one stderr line gives the stored size and hash (`gitsheets: jane/photo.jpg: metadata stripped, stored 40 bytes as b2ac… (given 93 bytes)`).

```bash
gitsheets upsert users '{"slug":"jane"}' \
  --attachment avatar.jpg=./assets/jane.jpg \
  --attachment bio.md=-
```

- `--patch` — treat each input record as an [RFC 7396 JSON Merge Patch](https://datatracker.ietf.org/doc/html/rfc7396). Fields present in the sheet's path template are split out as the query (which existing record to find); the remaining fields are merged into that record. `null` deletes a field. Cannot be combined with `--delete-missing` or `--attachment`.

```bash
# Update jane's email; delete her bio; add a team field.
gitsheets upsert users '{"slug":"jane","email":"new@x.org","bio":null,"team":"eng"}' --patch
```

For sheets whose template uses expressions (e.g., `${{ slug.toLowerCase() }}`), the CLI does a best-effort identifier scan to find the query fields. If that doesn't yield the right split, use the library API `Sheet.patch(query, partial)` directly.

TOML input supports three layouts: a `[[records]]` array of tables (recommended for multi-record files), a top-level table where every value is itself a table (each value becomes one record), or a single-record document.

CSV input uses the first row as a header. Cell values stay as strings — type coercion belongs in the consumer schema, not in CSV parsing.

Output (per record):

```text
<blob-hash> <rendered-path>
```

### `gitsheets query <sheet>`

Read records. Output is newline-delimited JSON by default.

```bash
gitsheets query users
gitsheets query users --filter email=jane@x.org
gitsheets query users --filter status=active --filter project_id=p1
gitsheets query users --fields slug email --limit 100
gitsheets query users --format=csv --fields slug email
gitsheets query users --format=toml > users.toml
gitsheets query places --format=geojson > places.geojson
```

Flags:

- `--filter <field>=<value>` (repeatable) — equality filter. `field>=value`, `field<=value`, `field>value`, `field<value` build a range entry on the field (several bounds on one field merge into one range). Values are strings; an ISO 8601 value compares chronologically against datetime fields, and a range on a date-bucket path field prunes the tree walk — e.g. `--filter 'publishedAt>=2026-01-01' --filter 'publishedAt<2026-04-01'`.
- `--fields <name>...` — output column subset (order preserved)
- `--limit <n>`
- `--format <json|csv|tsv|toml|geojson>` — output format. Default `json` (newline-delimited).
- `--headers` / `--no-headers` — emit a header row for CSV/TSV. Default `true`.
- `--body` / `--no-body` — for content-typed (markdown/mdx) sheets, include or suppress the body field in the output. Default `true`. Use `--no-body` for bulk metadata pipelines on large bodies. No effect on TOML sheets.
- `--title` — add each record's [title](titles.md) as `_title`. `read` takes it too. Not with `--format=geojson`. On other commands it adds the title after the key in lines that name a record, as in `check staff --title`.

TOML output emits a `[[records]]` array of tables, round-trippable through `upsert --format=toml`.

GeoJSON output is one RFC 7946 `FeatureCollection` for a sheet whose schema or contract declares its geometry ([Geometry and GeoJSON](geometry.md)); `--fields` projects each feature's `properties`. A sheet with no declaration exits 64 (`geometry_undeclared`).

### `gitsheets aggregate <sheet>`

Compute ad-hoc aggregates over the records matching `--filter`. Output is one object with a key per `--agg` name.

```bash
gitsheets aggregate transactions --agg count=count --agg total=sum:amountCents
# {"count":1402,"total":98231100}
gitsheets aggregate transactions --filter 'postedAt>=2026-01-01' --agg total=sum:amountCents --group-by status
# {"total":{"pending":-500,"posted":3500}}
gitsheets aggregate repos --agg teams=distinct:targetTeam --format toml
```

Flags:

- `--agg <name>=<form>[:<field>]` (repeatable, at least one) — `count`, or `sum` / `min` / `max` / `avg` / `distinct` with a field.
- `--filter` — as on `query`.
- `--group-by <field>` — applies `groupBy` to every aggregate; each result becomes an object keyed by the field's string form. Records whose field isn't a string, integer, or boolean don't contribute.
- `--format <json|toml>` — default `json`.

The fold runs in the core over the matching records, read without bodies, in canonical path order. An aggregate with nothing to fold is left out of the output, except `count` and `sum` (`0`). `reduce` snippets are library-only ([`sheet.aggregate`](api.md#aggregation)). A field holding mixed kinds under `min`/`max`/`distinct` fails with `AggregationError` (exit `23`). A malformed `--agg` clause is an argument error (exit `2`).

### `gitsheets rollup <sheet>`

Materialize a [rollup sheet](recipes/rollups.md): recompute every stale or missing rollup record and delete orphaned ones, in one commit — none when everything is fresh. Honors the transaction flags (`--message`, `--author-*`, `--trailer`, `--ref`, `--commit-to`, `--prefix`). Prints one `<status> <partition>` line per partition touched.

```bash
gitsheets rollup transactions-monthly
# recomputed 2026/03
# deleted 2025/11
gitsheets rollup transactions-monthly --check
# stale 2026/03
# (exit 1 — nothing written)
```

`--check` writes nothing, prints one `stale` / `missing` / `orphaned` line per partition that is not fresh, and exits `1` if there are any — the CI gate for a data branch other tools write to. Writing to a rollup sheet (`upsert`, `edit`, …) fails with `TransactionError` (`sheet_derived`, exit `69`).

### `gitsheets read <sheet> <path>`

Read a single record by its rendered path.

```bash
gitsheets read users jane
gitsheets read users jane --format=toml
```

Flags:

- `--format <json|toml|csv|tsv>` — output format. Default: pretty-printed JSON.

### `gitsheets edit <sheet> <path>`

Open a record in `$EDITOR` for interactive editing. On save:

1. The CLI re-reads the tmpfile, parses it as TOML.
2. If the file is byte-identical to what was written out, no commit is made (idempotent — no empty commits).
3. Otherwise the parsed record is upserted in a transaction; validation, normalization, and path rendering all run.

Editor resolution: `$VISUAL` → `$EDITOR` → `vi`. The editor is spawned through a shell, so `EDITOR="code --wait"` and similar wrapped commands work. Exit-code 0 from the editor means "save"; anything else aborts without commit.

```bash
gitsheets edit users jane
```

Validation failures abort with a clear message rather than re-opening the editor — re-edit the input via `gitsheets read users <path> --format=toml` plus `upsert` if you need a second pass.

### `gitsheets check <sheet> [file]`

Without a file, check every **committed** record of the sheet (at `--ref` when given): its schema, its [checks](checks.md) and its [references](references.md). Writes nothing; prints `<record>: <field>: <message>` per issue and exits 22 when there are any.

```bash
gitsheets check datasets
```

With a file, verify a record file in the working tree is parseable, valid against the sheet's schema (contracts included) and [checks](checks.md), and in canonical form (references are not resolved in this mode). Designed for two distinct workflows:

**CI / pre-commit verification** — exit non-zero if the file isn't canonical; don't touch it:

```bash
gitsheets check posts posts/hello.md
```

**Post-edit auto-formatter** — rewrite to canonical form; exit 0:

```bash
gitsheets check posts posts/hello.md --fix
```

Useful as a post-edit hook for AI agents that modify record files directly: the hook runs `gitsheets check <sheet> $file --fix` after each edit, leaving the file in canonical form (deep-sorted keys, normalized markdown body for content-typed sheets) and rejecting it loudly if it fails the schema or a check.

Exit codes:

- `0` — file is canonical and valid (or `--fix` rewrote it)
- `1` — file is parseable + valid but not canonical (without `--fix`)
- `22` — `ValidationError` (schema)
- `64` — `ConfigError` (parse failed)

### `gitsheets normalize <sheet>`

Re-write every record in the sheet through canonical normalization in one
transaction. Use case: after upgrading `[gitsheet.fields.<name>.sort]` rules,
or after a manual edit that didn't preserve canonical key order.

```bash
gitsheets normalize users
```

### `gitsheets init <sheet>`

Commit a starter `.gitsheets/<sheet>.toml` with sensible defaults to the target ref (`--ref` / `--commit-to`, default the default branch). Useful as a first-step before bulk-importing records. The working tree is not written. When the target branch does not exist yet, it is created with a root commit holding only the config — the way to start a data branch:

```bash
gitsheets init users --commit --branch data
```

```bash
gitsheets init users
gitsheets init users --path='${{ slug }}'
gitsheets init users --schema=./schemas/user.schema.json
```

Defaults:

- `root = <sheet>` (the sheet name)
- `path = '${{ id }}'`

Flags:

- `--path <tpl>` — override the path template.
- `--schema <file>` — embed a JSON Schema file under `[gitsheet.schema]`. The schema is validated through the same loader the runtime uses; an invalid schema aborts before the transaction commits.
- `--force` — overwrite an existing `.gitsheets/<sheet>.toml`. Without `--force`, init refuses to clobber.
- `--commit` — the explicit spelling of what init does (commit the config); reads well in bootstrap scripts.

### `gitsheets infer <sheet>`

Scan every record in the sheet and write a conservative starter `[gitsheet.schema]` block into `.gitsheets/<sheet>.toml`. The committed schema captures observed types per field, plus `minimum`/`maximum` hints for numeric fields and `items.type` for arrays. Fields present in every record are listed under `required`.

```bash
gitsheets infer users
```

Existing `root`, `path`, and any non-schema `fields.<name>.sort` rules are preserved. The result is a starting point — review and tighten (add `pattern`, `format`, etc.) before relying on it.

### `gitsheets migrate-config <sheet>`

Convert a pre-v1.0 `[gitsheet.fields]` config to a v1.0 `[gitsheet.schema]` config in one transaction.

```bash
gitsheets migrate-config orders
```

Migration table (matches [`specs/behaviors/validation.md`](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/behaviors/validation.md#migration-of-pre-v10-gitsheetfields-config)):

| Pre-v1.0 field | v1.0 placement |
| --- | --- |
| `type: 'number' \| 'string' \| 'boolean'` | `[gitsheet.schema.properties.<name>].type` |
| `enum: [...]` | `[gitsheet.schema.properties.<name>].enum` |
| `default: <value>` | `[gitsheet.schema.properties.<name>].default` |
| `sort: ...` | `[gitsheet.fields.<name>.sort]` (unchanged) |
| `trueValues: [...]`, `falseValues: [...]` | Warning to stderr — move to CSV-ingest helper |

### `gitsheets merge <theirs>`

Sheet-aware merge ([spec](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/behaviors/merge.md)): record files changed on both sides since the merge base are merged **field by field** and written in canonical form, so a merged repo never carries a mix of serializations. Non-record files merge the way git merges them.

```bash
gitsheets merge import                      # into the default branch
gitsheets merge import --into published     # into another branch
gitsheets merge import --dry-run            # report the merged tree, move nothing
gitsheets merge import --prefer theirs      # resolve field / delete-modify / blob conflicts for one side
gitsheets merge import --no-ff --message 'Accept import' \
  --trailer 'Action: import.accept' --trailer 'Actor-Slug: jane'   # always a merge commit, with trailers
```

Without `--prefer`, any conflict is listed on stderr (`merge conflict: <path> (field <name> | delete-modify | blob)`) and the command exits 1 with nothing written. Up-to-date and fast-forward cases are reported as such. `--no-ff` writes a merge commit even when the merge could fast-forward; `--message`, `--trailer` and `--author-*` shape that commit and are unused when none is written. `--also-parent` and `--replace` are refused (exit 2).

A merge that would leave a [reference](references.md) dangling (one side deletes a record the other side's new record names) writes nothing and exits 22, listing each issue on stderr; `--dry-run` reports the same issues and exits 22 too.

### `gitsheets merge-driver <base> <ours> <theirs> <path>`

A git merge driver so a plain `git merge` / `rebase` / `cherry-pick` gets the same record-level behaviour for files changed on both sides. Register it once per clone:

```bash
gitsheets merge --install-driver
# set: merge.gitsheets.name = "gitsheets record merge"
# set: merge.gitsheets.driver = "git sheet merge-driver %O %A %B %P"
# added: users/**/*.toml merge=gitsheets
# wrote /path/to/repo/.gitattributes — review and commit it
```

That sets the two `merge.gitsheets.*` git-config keys (per clone — git config isn't versioned) and adds one `.gitattributes` line per sheet at `HEAD`, keeping whatever is already there; re-running adds nothing. Commit `.gitattributes` like any other file. By hand, it is the same three lines:

```bash
git config merge.gitsheets.name   "gitsheets record merge"
git config merge.gitsheets.driver "git sheet merge-driver %O %A %B %P"
printf 'users/**/*.toml merge=gitsheets\n' >> .gitattributes
```

The driver resolves the sheet owning `<path>` from HEAD's configs, field-merges the three files, and writes the canonical result over `<ours>` (exit 0). On a field conflict — or a path no sheet owns — it falls back to `git merge-file`, leaving git's usual markers, and exits 1.

### `gitsheets reconcile <source>[=<commit-ish>]...`

Move one or more [sources](references.md#references-into-a-source) in one reconcile commit. A bare `<source>` moves to what its declared `ref` names now; `<source>=<commit-ish>` moves to a commit on that ref's history, or, for a source not declared yet, declares it with that full ref in the same commit. Each source that moves becomes an additional parent with a `Reconciled: <source>=<id>` trailer. Prints the commit, or `no change`. A reconcile that loses a record a working record still references exits 22 listing the referrers; `--allow-unresolved` commits anyway and lists them on stderr. Takes `--message` and the commit-shape flags.

```bash
gitsheets reconcile crm
gitsheets reconcile crm=4f1c2e0 billing --allow-unresolved
gitsheets reconcile erp=refs/heads/mirror/erp     # declares erp
```

### `gitsheets sources [--check] [--no-resolve]`

List the declared sources at `--ref` (default: the default branch) as `<name> <ref> <commit> [description]`, the commit being the one its nearest reconcile names (`unreconciled` when none; `-` with `--no-resolve`, which reads no history). `--check` checks that commit instead: every `Reconciled` trailer names an additional parent of a declared source, and no merge dropped a later reconcile; one `<source>: <code>: <message>` line per problem, exit 22 when there are any.

### `gitsheets migrate-references <sheet> <config-file>`

Write the file as the sheet's config and rewrite every record whose references the change leaves in the old form, in one commit ([Widening or narrowing a declaration](references.md#widening-or-narrowing-a-declaration)). Lists each rewritten record on stderr.

### `gitsheets follow <sheet> <path> <field>`

Read through the references the record at `<path>` holds in `<field>`, local or into a source: one JSON line `{ path, target, record }` per reference (`--format toml` prints each target record as TOML after a `# [source:]sheet/key` comment). Exit 22 when a reference does not resolve.

### `gitsheets usage <[source:]sheet>`

Which records of the target sheet the working records reference: `total … unreferenced … once … multiple …`, then `unreferenced <key>` and `multiple <key> <sheet>/<record>,…` lines. `--json` prints the whole object.

### `gitsheets contracts <subcommand>`

Manage [schema contracts](contracts.md) — vendored, immutable JSON Schema documents that sheets declare via `implements` and that compose into write-time validation. All writes land under `.gitsheets/contracts/`; sheet configs are never rewritten by tooling.

```bash
gitsheets contracts adopt <source> [--sheet <name>]...     # vendor a document (file, https:// URL, or - for stdin)
gitsheets contracts verify [<sheet>]...                    # offline CI gate: documents + records all conform
gitsheets contracts test <sheet> --against <file-or-name>  # structural check against any sheet (duck typing)
gitsheets contracts sync [<name>]...                       # re-fetch recorded sources, report drift — never rewrites
gitsheets contracts export <name>                          # vendored contract as interchange JSON on stdout
gitsheets contracts prune [--dry-run] [--yes]              # remove vendored documents no sheet declares
```

`adopt --sheet` validates every existing record of the named sheet(s) against the would-be effective schema and refuses (tree untouched) until the data conforms. `verify` additionally warns when a declaring sheet's local schema sets `additionalProperties: false` (which can reject contract-conforming records under `allOf` composition). See the [contracts guide](contracts.md) for the full workflow.

### `gitsheets submodule init <path>`

Set up a data submodule with **no record checkout**, so its records never
sit in a working tree. Stages; never commits.

- With `--url <url>` (a new submodule): adds the `.gitmodules` entry (`path`,
  `url`, `branch`), clones into `.git/modules/<path>` without a checkout,
  writes the `<path>/.git` pointer file, puts the submodule's `HEAD` on the
  branch, sets `submodule.<name>.ignore = dirty`, and stages `.gitmodules`
  plus the pointer. The branch is `--branch`, else the remote's default
  branch; an empty remote needs `--branch` and the first write creates it.
- Without `--url` (an existing entry, e.g. a fresh clone of the
  superproject): fetches, puts `HEAD` on the `.gitmodules` branch at the
  commit the superproject pins, and sets `ignore`. Re-running is safe — an
  existing data branch is left where it is; a detached `HEAD` holding
  gitsheets writes (after `git submodule update`) is fast-forwarded onto the
  branch first, and a branch that diverged from it is refused, naming both
  commits.

`--url` reaches the remote before writing anything, so a failed clone leaves
`.gitmodules` and the git config untouched; re-run with a working URL.

```bash
gitsheets submodule init data --url git@github.com:org/app-data.git --branch main
gitsheets submodule init data        # fresh clone of the superproject
```

`ignore = dirty` keeps the empty working tree from showing as
`modified content`; it also hides hand edits under `<path>/`. See
[Headless data](recipes/headless-data.md#data-submodule).

### `gitsheets commit`

Commit without writing a record: `--allow-empty` for an empty commit, `--replace <tip>` to
commit in place of the branch tip (which must be `<tip>`), or both. `--message` is required.
Every mutating command also takes `--trailer 'Key: value'` (or `Key=Value`; repeatable, written in
command-line order, so a key given twice writes two lines),
`--also-parent <commit>` (an extra parent; gitsheets attaches no behaviour to it), and
`--replace <tip>`. These have no environment variable.

```bash
gitsheets --branch log commit --allow-empty --message 'cycle 1' --trailer 'Cycle-Id: 1'
```

### `gitsheets head`

The tip commit of the branch being read (`--ref`, default the default branch) as JSON:
hash, tree, parents, author, committer, subject, body, trailers. `null` on an unborn branch.

### `gitsheets push [--remote r] [--to <commit>]`

Push the default branch, or only up to `--to` (the tip or a first-parent ancestor), never
forced. Prints `pushed <hash>` or `up-to-date <hash>`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Generic / unknown error |
| 2 | Argument-parsing error: unknown flag or command, missing positional, malformed `--filter` / `--agg` / `--trailer` / `--attachment` / `--encoding` value, or an invalid flag combination |
| 22 | `ValidationError` |
| 23 | `AggregationError` |
| 64 | `ConfigError` |
| 65 | `RefError` |
| 66 | `NotFoundError` |
| 67 | `ContractError` |
| 69 | `TransactionError` |
| 70 | `IndexError` |

Per [`specs/api/cli.md`](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/api/cli.md#exit-codes).

Output through a pipe is whole: `gitsheets query places --format=geojson | jq .` gets the
same bytes as a redirect to a file. A reader that stops early, such as `| head`, is not an
error: the command finishes, a write command still commits, and the exit code is the
command's own.

## Error output

Errors print to stderr in this shape:

```text
gitsheets: ValidationError: record failed JSON Schema validation
  code:   validation_failed
  issue:  email: must match format "email" (json-schema)
```

An `AggregationError` names the sheet, the aggregate, and (for a rollup
partition) the partition:

```text
gitsheets: AggregationError: min over mixed value kinds
  code:   aggregation_failed
  sheet:  transactions
  aggregate: low
```

An argument error (exit `2`) prints one line:

```text
gitsheets: --agg n: sum needs a field (n=sum:<field>)
```
