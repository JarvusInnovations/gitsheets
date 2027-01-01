# API: gitsheets-axi (agent-facing CLI)

## Summary

`gitsheets-axi` is the agent-facing companion CLI to the `gitsheets` library, published as its own npm package (`packages/gitsheets-axi/`) in lockstep with `gitsheets` on the `v*` track ([behaviors/distribution.md](../behaviors/distribution.md)). It drives the same library and the same `.gitsheets/*.toml` configs as the human `git sheet` CLI ([api/cli.md](cli.md)), but follows the [AXI](https://github.com/kunchenguid/axi) conventions for tools an agent calls through a shell:

- **TOON on stdout.** Every result, list, and error is [TOON](https://toonformat.dev/) (Token-Oriented Object Notation): `key: value` objects, `name[N]{col,…}:` tables, and a trailing `help[N]:` list of suggested next commands.
- **Errors on stdout** as `error:` / `code:` / `help[N]:`, with a stable code and a non-zero exit.
- **Idempotent mutations.** Every write pre-flights through `Sheet.willChange` (or an equivalent bytes comparison). When nothing would change, the command exits `0` with `result: no-op` and produces no commit. `commit` steps outside this on purpose: an empty commit, or a replacement that changes only the tip's message, trailers, or parents, is the point.
- **Minimal default schemas.** List views show a few format-aware columns; `--fields` opts in to more.
- **Live content on bare invocation.** `gitsheets-axi` with no command renders the home view, not usage.

Mutations commit to the repository's default branch through `repo.transact`; they never write the working tree, except `check --fix`, which rewrites a working-tree file and never commits.

## Signature

```text
gitsheets-axi [command] [args] [flags]
gitsheets-axi --help | -v | -V | --version
gitsheets-axi <command> --help
```

The binary is `gitsheets-axi`. A command's `--help` prints a short reference with 2–3 examples; `--help` anywhere in a command's arguments wins over running it. An unknown command is `VALIDATION_ERROR`. The SDK's reserved `update` built-in (self-update) is also available.

### Global flags

Accepted on any command, in any position (before or after the command name), as `--flag value` or `--flag=value` (the `--no-*` forms take no value; when a flag and its `--no-` form both appear, the last wins):

| Flag | Meaning |
| --- | --- |
| `--branch <name>` | Bind the repository to this default branch ([behaviors/default-branch.md](../behaviors/default-branch.md)); else `GITSHEETS_BRANCH`, else `gitsheets.branch` git config, else `HEAD`'s branch. A tag, commit, or malformed name is `CONFIG_INVALID` |
| `--no-branch` | Bind to the branch `HEAD` points at, ignoring `GITSHEETS_BRANCH` and `gitsheets.branch` (`openRepo({ branch: null })`). Takes no value |
| `--submodule <path>` | Submodule mode: read and write this data submodule; each write advances its `HEAD` (the superproject's pointer). Else `GITSHEETS_SUBMODULE`, else `gitsheets.submodule`. A path that is not a submodule is `CONFIG_INVALID`; one not set up yet is `CONFIG_MISSING`, naming `git sheet submodule init <path>` |
| `--no-submodule` | Read and write the superproject itself, ignoring `GITSHEETS_SUBMODULE` and `gitsheets.submodule` (`openRepo({ submodule: null })`). Takes no value. An empty `GITSHEETS_SUBMODULE=` is unset, not an opt-out ([behaviors/default-branch.md](../behaviors/default-branch.md#resolution)) |
| `--stage-pointer` / `--no-stage-pointer` | Submodule mode: also stage the moved gitlink in the superproject index after each commit ([behaviors/default-branch.md](../behaviors/default-branch.md#submodule-mode)). Else `GITSHEETS_STAGE_POINTER`, else the superproject's `gitsheets.stagePointer` git config, else off. A non-boolean value is `CONFIG_INVALID` |
| `--at <superproject-ref>` | Submodule mode: read every sheet pinned at the data snapshot that superproject commit gitlinks; writes are refused. Else `GITSHEETS_AT`. Outside submodule mode it is `CONFIG_INVALID`; a ref with no gitlink for the submodule is `REF_ERROR` |

Per-command flags shared by most commands:

| Flag | Commands | Meaning |
| --- | --- | --- |
| `--prefix <p>` | every command that opens a sheet (`query`, `count`, `distinct`, `aggregate`, `read`, `upsert`, `patch`, `delete`, `rename`, `diff`, `normalize`, `rollup`, `check`, `infer`, `attachment`) | Tenant sub-tree scope, as `openSheet({ prefix })` ([api/repository.md](repository.md#repoopensheetname-opts)) |
| `--message <m>` | every committing command | Commit message; each command has a default naming the sheet and operation (`commit` has none: it is required) |
| `--trailer <Key: value>` | every committing command | Repeatable commit trailer, `Key: value` or `Key=value` ([Commit-shape flags](#commit-shape-flags)) |
| `--also-parent <commit>` | every committing command | Repeatable additional parent ([Commit-shape flags](#commit-shape-flags)) |
| `--replace <commit>` | every committing command | Replace the branch tip, which must be `<commit>` ([Commit-shape flags](#commit-shape-flags)) |
| `--allow-empty` | `commit` | Commit even though no record changes |
| `--json-out[=path]`, `--ndjson-out[=path]`, `--csv-out[=path]`, `--geojson-out[=path]` | `query` | Side-channel export; see [`query`](#query) |
| `--json-out[=path]` | `head` | The commit as JSON; see [`head`](#head) |

There is no `--format` flag: stdout is always TOON. A malformed value for any global flag is `VALIDATION_ERROR` (exit 2).

## Semantics

### Commit-shape flags

The committing commands are `upsert`, `patch`, `delete`, `rename`, `normalize`, `rollup` (without `--check`), `init`, `infer`, `migrate-config`, `attachment set`, `attachment delete`, and `commit`. Each takes the commit-shape options of [api/transaction.md](transaction.md#commit-shape-additional-parents-replace-empty) as flags; a flag a command does not take is `VALIDATION_ERROR`, like any unknown flag.

- **`--trailer <Key: value>`** (repeatable) → `trailers`. The value is split at the first `:` or `=`; in the `:` form leading whitespace in the value is dropped ([behaviors/transactions.md](../behaviors/transactions.md#trailers-from-the-command-line)). No separator, an empty key, or a key that is not HTTP-header style is `TRAILER_INVALID` (exit `1`; the SDK reserves exit `2` for `VALIDATION_ERROR`), before the repository is touched. Every flag is written, in command-line order, so a key given twice writes two trailer lines ([behaviors/transactions.md § Repeated keys and order](../behaviors/transactions.md#repeated-keys-and-order)), as in the human CLI. Before this release a repeated key was `TRAILER_INVALID`: the library could write only one value per key, and a silently dropped trailer is a lost fact.
- **`--also-parent <commit>`** (repeatable, in order) → `alsoParents`: an [additional parent](../behaviors/transactions.md#additional-parents). One that does not resolve to a commit is `PARENT_NOT_FOUND`. On a record command whose write turns out to be a no-op, no commit is made and the additional parent is not recorded: it rides on a commit, it does not cause one.
- **`--replace <commit>`** → `replace`: [replace the tip](../behaviors/transactions.md#replacing-the-tip) of the bound branch, which must be `<commit>`. Anything else is `TIP_MISMATCH` and nothing changes; a tip that a remote-tracking ref already contains is `TIP_PUBLISHED`. A record command whose preflight finds nothing to change makes no commit under `--replace` either (rewriting only the tip's message, trailers, or parents is `commit --replace`'s job), and `--also-parent` replaces the tip's extra parents instead of adding to them. A successful replacement adds `replaced: <old tip>` to the output.
- **`--allow-empty`** (`commit` only) → `allowEmpty`.

These are per-call options: flags only, with no environment variable and no git config ([principles.md](../principles.md#behave-like-a-first-party-git-extension)). They work the same under `--branch`, `--submodule` (the ref replaced is the submodule's branch, or its `HEAD` when detached), and their environment and config tiers, and they never touch a working tree. Under `--at` every committing command is refused, as before.

### Sheet resolution

Commands read sheet configs from the **committed** tree of the default branch, never the working tree. When `.gitsheets/<name>.toml` is missing from the committed tree but present in the working tree, the error is `CONFIG_INVALID` with a hint to commit the config first.

### The `--filter` mini-DSL

`query`, `count`, `distinct`, `aggregate`, and bulk `delete` take repeatable `--filter <expr>` clauses, ANDed together. Forms, matched in this order:

| Form | Matches when |
| --- | --- |
| `k:present` | the field is present and non-empty (not absent, `null`, `''`, or `[]`) |
| `k:empty` | the opposite of `k:present` |
| `k in (a,b,c)` | the field's string form is one of the listed values |
| `k!=v`, `k=v` | inequality / equality — numeric for number fields, `true`/`false` for booleans, ISO string for datetimes, string otherwise; an absent field equals `''` |
| `k>=v`, `k<=v`, `k>v`, `k<v` | ordered comparison — numeric for numbers, chronological for datetimes (`v` parsed as a date), lexical otherwise; an absent field never matches |
| `k~regex` | the field's string form matches the JS regular expression |

An unparseable clause or an invalid regex is `VALIDATION_ERROR`. The filter runs host-side as the authoritative predicate over the records the library returns.

**Date-bucket pushdown.** When the sheet's path template partitions by a date bucket (`${{ field: YYYY }}`, `YYYY/MM`, `YYYY/MM/DD`, `YYYY/WW`), ordered clauses on that field whose bound is a date-only ISO string or a datetime with an explicit offset or `Z` are also passed to `Sheet.query` as a range filter, so the core prunes the walk to the bounded span of partitions ([behaviors/path-templates.md § Range-pruned traversal](../behaviors/path-templates.md#range-pruned-traversal)). An offset-less datetime bound is not pushed down (host and core would read it in different zones). At most one bound per side is pushed down. Pushdown never changes results: the host predicate still filters what comes back.

### Body-less reads on content-typed sheets

On a markdown or mdx sheet, `query`, `count`, and `distinct` read records **body-less** (frontmatter only — [behaviors/content-types.md § Lazy body loading](../behaviors/content-types.md#lazy-body-loading)) unless a `--filter` clause targets the body field, `--fields` names it, or an export flag is set (an export's contract is the verbatim record). `aggregate` is always body-less; a filter on the body field there is `VALIDATION_ERROR`. `read` loads one record with its body.

### The materialize hint

After a commit from `upsert`, `patch`, `delete`, or `rename`, the output carries a hint when the write left the working tree behind: the default branch is the branch `HEAD` points at, no submodule mode, and the command ran inside a working tree. The hint leads with the lasting fix (a headless layout: `--branch data` or `--submodule data`) and offers `git checkout HEAD -- .` as the stopgap. A write to a bound data branch or a data submodule shows no hint, since it touched no checked-out branch.

### Commands

#### Home (bare invocation)

`gitsheets-axi` with no command lists the repository (`repo:`) and a `sheets` table (`name`, `format`, `records`, `root`), sorted by name, with suggested next commands. A sheet whose config fails to load still gets a row (with a zero count). Outside a git repository it prints `status: no gitsheets repo here` with hints and exits `0`. This is the view the session hooks inject.

#### `sheets`

- `sheets` / `sheets list` — every configured sheet, as in the home view.
- `sheets view <name>` — one sheet's `name`, `root`, `format`, `path` template, `path_fields`, record count, `title` and `title_fields` (sheets with a [title](../behaviors/titles.md) template), and `body_field` (content-typed sheets), plus its schema properties with types, formats, enums, and required markers.

#### `query`

`query <sheet> [--filter expr …] [--fields a,b] [--sort f [--desc]] [--limit n] [--group-by f] [--prefix p] [export flags]`

- Lists matching records as a `records` table, `count: <shown> of <matched> total`, plus each record's `path`.
- Default columns are format-aware: on TOML sheets the path-template fields plus the first scalar fields (capped at 4); on markdown sheets the path fields, the title field, and `body_size`. `--fields` appends columns. `--title` adds a `_title` column after `path`, each record's [title](../behaviors/titles.md); a record with a field of that name shows the field, and a hint says so.
- `--sort` orders by a field (missing values last); `--desc` reverses.
- `--limit` caps the stdout preview (default 100, clamped to 1–10000). Rows hidden by the limit are reported in a hint.
- `--group-by <field>` replaces the record list with `{value,count}` facets over the whole matched set, biggest first. It is computed host-side, not through `aggregate`: any value kind groups (datetimes by ISO string), and records missing the field count under the empty value.
- **Export.** `--json-out`, `--ndjson-out`, `--csv-out`, or `--geojson-out` additionally writes **every** matched record (ignoring `--limit`; sorted when `--sort` is given) to a file and reports `wrote`, `rows`, `cols`, and `columns`. A bare flag writes an owner-only (`0600`) file under the OS temp dir; `=path` writes there. JSON and NDJSON are verbatim records with no injected fields, so they round-trip into `upsert`; CSV is flat (nested values JSON-encoded) and lossy. Only one export flag per invocation. Stdout stays the TOON preview.
- **GeoJSON export.** `--geojson-out` writes one RFC 7946 `FeatureCollection` from the library's encoder ([behaviors/geometry.md § GeoJSON](../behaviors/geometry.md#geojson)): `rows` counts features, `columns` the `properties` keys, and it also reports `with_geometry` and `invalid_geometry` (present but invalid, written as `null`; a hint points at `check <sheet>` when non-zero). A sheet that marks no geometry is `GEOMETRY_UNDECLARED`, before any record is read. With `--group-by`, as for the other export flags, the file carries the matched records, not the facets.

#### `count`

`count <sheet> [--filter expr …] [--prefix p]` — the number of matching records. With no filter it counts candidate record paths without parsing records (`sheet.count()`); with a filter it scans body-less records.

#### `distinct`

`distinct <sheet> <field> [--filter expr …] [--prefix p]` — each distinct value of `<field>` over the matched records with its count, sorted alphabetically by value. (`query --group-by` gives the same facets by count.)

#### `aggregate`

`aggregate <sheet> --agg <name>=<form>[:<field>] … [--group-by f] [--filter expr …] [--prefix p]` — named aggregates computed in the core by `sheet.aggregate` ([behaviors/aggregation.md](../behaviors/aggregation.md)). Forms: `count`, or `sum` / `min` / `max` / `avg` / `distinct` over a field. `--agg` is repeatable and at least one is required; a name given twice is `VALIDATION_ERROR`. `--group-by` applies `groupBy` to every aggregate. The `--filter` clauses pick the records host-side (with date-bucket pushdown as above); the core folds over exactly those. `reduce` is library-only. A malformed spec or a body-field clause is `VALIDATION_ERROR`; a data-dependent failure (mixed kinds under `min` / `max` / `distinct`) is `AGGREGATION_FAILED`. Output: `sheet` and a `results` object.

#### `read`

`read <sheet> <path> [--full] [--title] [--prefix p]` — one record by its rendered path (a trailing `.toml` / `.md` / `.mdx` is stripped), as a single blob read through `sheet.get` with no scan. All fields are shown, then `_path`, `_sheet`, and with `--title` the record's [title](../behaviors/titles.md) as `_title`, unless it has a field of that name; on a content-typed sheet the body is truncated to about 500 characters unless `--full`. No record at the path is `NOT_FOUND`.

#### `upsert`

`upsert <sheet> [--data <json>] [--delete-missing] [--dry-run] [--allow-missing-body] [--prefix p] [--message m]`

- Input is `--data` or stdin: a single JSON object, a JSON array, or NDJSON (auto-detected). Unparseable input is `INVALID_JSON`.
- A batch upserts in **one** commit. Unchanged records are skipped; a batch where nothing changed is `result: no-op` with no commit.
- A batch is preflighted with `sheet.willChangeAll` ([api/sheet.md](sheet.md#sheetwillchangeallrecords-opts)): one read of the default branch and one read-only core transaction for the whole batch, never a `git` process or a transaction per record.
- One invalid record aborts the whole batch (nothing committed) and names the row; `--dry-run` reports every row's outcome (`will-change`, `no-op`, `invalid`, and `delete` with `--delete-missing`) without committing.
- `--delete-missing` also deletes existing records not in the input set, in the same commit (an exact re-sync).
- **Generated ids.** On a sheet that declares [`generate`](../behaviors/generated-ids.md), a record that lacks the field is a create. The preflight fills it with [`sheet.generateFields`](sheet.md#sheetgeneratefieldsrecords), so the path and the outcome it reports are the ones written. A single upsert adds `generated` (each field and its value) to its output; a batch adds a `generated` table (`row`, `path`, and the values), one row per record that got one. `--dry-run` counts such rows as `will-change` and shows no ids, since the real run draws its own.
- `--allow-missing-body` maps to `upsert`'s `allowMissingBody` ([api/sheet.md](sheet.md#sheetupsertrecord-opts)).

`--title` adds the record's [title](../behaviors/titles.md) to a single committed result, as it does to `patch`'s and `delete`'s.

#### `patch`

- **Single:** `patch <sheet> <query-json> [--patch <json>]` (the patch from stdin when `--patch` is omitted) applies an RFC 7396 merge patch to the record matching the query ([behaviors/patch-semantics.md](../behaviors/patch-semantics.md)). No match is `NOT_FOUND`; an unchanged result is `result: no-op`.
- **Bulk:** `patch <sheet> [--data <json>]` with no query reads a JSON array or NDJSON of combined records: the sheet's path-template fields form each row's query, the remaining fields its patch. Every row runs in **one** transaction and one commit, preflighted inside it with pruned lookups on the transaction's tree. `--on-missing abort` (default) aborts the batch when a row matches nothing (`NOT_FOUND`), `skip` drops such rows, `insert` upserts them as new records. `--delete-missing` deletes records no row targeted. `--dry-run` reports `will-change`, `no-op`, `missing`, `invalid`, and `delete` counts and discards the transaction. Batches over 200 rows print progress to stderr every 100 rows.

#### `delete`

- **Single:** `delete <sheet> <path>`. An already-missing record is `result: no-op`, not an error.
- **Bulk:** `delete <sheet> --filter expr …` (every match) or `delete <sheet> --stdin` (one id or path per line), never both. All deletions land in **one** commit; `--dry-run` reports the count without committing; nothing to delete is `result: no-op`.

#### `rename`

`rename <sheet> <old-path> <new-path>` re-keys a record — reads it at `<old-path>`, writes it at `<new-path>`, and deletes the old one in one commit (`result: renamed`). Supported only for a bare single-field path template (`${{ field }}`); any other template is `VALIDATION_ERROR` pointing at `patch`. A missing `<old-path>` is `NOT_FOUND`; an existing `<new-path>` is `VALIDATION_ERROR` (never overwrites).

#### `diff`

`diff <sheet> [<src-ref>] [--patches] [--title] [--limit n] [--prefix p]` — `sheet.diffFrom(<src-ref>)` as a table of `status` (`added` / `modified` / `deleted` / `renamed`), `path`, `src_hash`, `dst_hash`; `--title` adds `title`, from the new version of each row shown (a deleted record's last version; the key when it does not parse); `--patches` adds RFC 6902 ops per change. `<src-ref>` defaults to the empty tree (every record `added`). `--limit` defaults to 1000. An unresolvable ref is `REF_ERROR`.

#### `normalize`

`normalize <sheet>` re-validates and re-serializes every record and writes back those whose canonical bytes differ, in one commit; all already canonical (or an empty sheet) is `result: no-op`. Which records differ is found with one `sheet.willChangeAll` over the sheet, not a check per record.

#### `rollup`

`rollup <sheet> [--check] [--prefix p] [--message m]` maintains a [rollup sheet](../behaviors/rollups.md). Without `--check` it runs `materialize()` in one transaction and lists each partition as `recomputed` or `deleted` (`result: committed` with the commit, or `result: no-op` when everything was fresh). With `--check` it writes nothing: fresh is `result: fresh`, exit `0`; otherwise `ROLLUP_STALE` (exit `1`) naming each `stale` / `missing` / `orphaned` partition (`sheet.rollupStatus()` — [api/sheet.md](sheet.md#sheetrollupstatus)). A non-rollup sheet is `VALIDATION_ERROR`. Any write to a rollup sheet through another command is `SHEET_DERIVED`.

#### `init`

`init <sheet> [--path <template>] [--schema <file>] [--force] [--message m]` commits a starter `.gitsheets/<sheet>.toml` with `root = <sheet>`, the path template (default `${{ id }}`), and the JSON schema file's contents as `[gitsheet.schema]`. A config with identical bytes is `result: no-op`; a differing existing config is `CONFIG_EXISTS` unless `--force` (then `result: overwritten`; a new one is `result: created`). A missing schema file is `NOT_FOUND`; one that is not JSON is `INVALID_JSON`.

#### `infer`

`infer <sheet>` walks every record, infers each field's type, marks fields present in every record `required`, and commits the result as the config's `[gitsheet.schema]`. A sheet with no records is `NO_RECORDS`; no config is `NOT_FOUND`; an identical inferred schema is `result: no-op`.

#### `migrate-config`

`migrate-config <sheet>` rewrites a pre-v1.0 `[gitsheet.fields]` block into `[gitsheet.schema]` (type / enum / default move into JSON Schema properties; sort rules stay on the field; `trueValues` / `falseValues` are dropped with a warning) and commits it. No `[gitsheet.fields]` block, or identical bytes, is `result: no-op`.

#### `attachment`

- `attachment list <sheet> <path>` — the record's attachments (`name`, `mime_type`, `hash`).
- `attachment get <sheet> <path> <name>` — metadata plus base64-encoded content, capped at 64 KiB unless `--full`. Missing is `NOT_FOUND`.
- `attachment set <sheet> <path> <name> [--file f | --data <text>]` (or bytes on stdin) — sets the attachment in one commit and reports the stored blob's `hash` and `bytes`; bytes identical to the stored attachment, given or after stripping, are `result: no-op`. On a sheet with an [attachment policy](../behaviors/attachments.md#attachment-policy) a refused attachment is `ATTACHMENT_TYPE_REFUSED`, `ATTACHMENT_TOO_LARGE`, `ATTACHMENT_MALFORMED` or `ATTACHMENT_COUNT_EXCEEDED` and nothing is committed. When the policy [stripped metadata](../behaviors/attachments.md#metadata-stripping) and so changed the bytes, the output adds `metadata: stripped` and `given_bytes: <n>`; otherwise neither field appears.
- `attachment delete <sheet> <path> [<name>]` — deletes one attachment, or all of the record's when `<name>` is omitted; nothing to delete is `result: no-op`.

See [behaviors/attachments.md](../behaviors/attachments.md).

#### `contracts`

Read-only views of [contracts](../behaviors/contracts.md); adopting, syncing, or pruning vendored contracts stays with the human `git sheet contracts` CLI.

- `contracts` / `contracts list` — every vendored contract under `.gitsheets/contracts/` (name, canonical hash, declaring sheets) and every sheet's `implements`.
- `contracts verify [<sheet>…]` — the offline producer gate: for each sheet declaring `implements` (default: every sheet), resolve every named contract and validate every record against it and the sheet's own schema and [checks](../behaviors/checks.md). Per-sheet outcome `ok` / `warning` / `failed` / `skipped`; any `failed` is `CONTRACT_UNSATISFIED` (exit `1`). `--title` gives each record named its [title](../behaviors/titles.md) after the key.
- `contracts test <sheet> --against <file-or-name>` — rung-2 (structural) consumer verification of every record against a JSON / TOML schema file or a vendored contract name, whether or not the sheet declares it. Conforming is `result: conforms`; failure is `CONTRACT_UNSATISFIED`.

#### `check`

`check <sheet>` (no file) runs [`sheet.checkRecords()`](sheet.md#sheetcheckrecordsopts) over every **committed** record of the sheet: schema validity, [checks](../behaviors/checks.md) and [references](../behaviors/references.md). Writes nothing. Clean is `result: ok` with the record count; otherwise `VALIDATION_FAILED` (exit `1`) whose message counts the issues and whose `help` lists every one as `<record>: <field path>: <message>` (with `--title`, `<record> (<title>): …`).

`check <sheet> <file> [--fix] [--prefix p]` verifies a **working-tree** record file (references are not resolved in this mode): parse it with the sheet's format, validate it with [`sheet.validateRecord`](sheet.md#sheetvalidaterecordrecord) (effective schema and [checks](../behaviors/checks.md)), and compare it with its canonical serialization. Canonical is `result: ok`; with `--fix` a non-canonical file is rewritten in place (`result: fixed`); without it, `NOT_CANONICAL`. Never commits. Built as a post-edit hook for agents that wrote a record file directly. A file that fails to parse is `CONFIG_INVALID`; a schema failure is `VALIDATION_FAILED`; an unreadable file is `NOT_FOUND`; a failed rewrite is `WRITE_ERROR`.

#### `reconcile`

`reconcile <source>[=<commit-ish>]... [--allow-unresolved] [--title] [--message m]` makes a [reconcile commit](../behaviors/sources.md#reconciling) through `repo.reconcile` on the default branch (`--branch`), with the commit-shape flags. A bare `<source>` moves to what its declared ref names now; `=<commit-ish>` to a commit that ref reaches, or declares an undeclared source with that full ref. Output: `result: reconciled` with `commit` and one `sources` row per source moved (`name`, `commit`), or `result: unchanged`. With `--allow-unresolved`, a reconcile that loses referenced records commits and lists the tolerated issues under `unresolved` (`--title` adds a `title` column); without it, it is `VALIDATION_FAILED` with every issue in `help`. A bad reconcile is `RECONCILE_INVALID`.

#### `sources`

`sources [--check] [--no-resolve]` lists the [sources](../behaviors/sources.md) declared at the default branch's tip (`name`, `ref`, `commit`, `description`; `commit` is the nearest reconcile's, `unreconciled` when none, `-` with `--no-resolve`, which reads no history). With `--check` it runs `repo.checkSources` on that commit: clean is `result: ok`; otherwise `SOURCES_INVALID` (exit `1`) whose `help` lists each problem as `<source>: <code>: <message>`.

#### `migrate-references`

`migrate-references <sheet> <config-file> [--message m]` writes the file as the sheet's config and rewrites every record whose references the change leaves in the previous declaration's form, in one commit ([behaviors/references.md § Changing a declaration](../behaviors/references.md#changing-a-declaration)), with the commit-shape flags. Output: `result: migrated` with `commit`, and a `rewritten` row per record (`record`), or `result: unchanged`.

#### `follow`

`follow <sheet> <path> <field>` reads through every reference the record holds in `field` ([behaviors/references.md](../behaviors/references.md#reading-through-a-reference)), at the default branch's tip: one row per reference (`path`, `source`, `sheet`, `key`) with the target record under `record`, or `problem` when it does not resolve (then exit `1`, code `REFERENCE_UNRESOLVED`, after printing the rows). `--fields a,b` keeps those fields of each target record.

#### `usage`

`usage <[source:]sheet>` reports which records of the target sheet the working records reference, at the default branch's tip ([behaviors/references.md § Who refers to a record](../behaviors/references.md#who-refers-to-a-record)): `total`, the counts of `unreferenced`, `once` and `multiple` keys, then the `unreferenced` keys and the `multiple` keys with their holders, truncated to `--limit` (default 50) rows each with a hint naming `--json-out <file>` for the full object.

#### `commit`

`commit --message <m> [--allow-empty] [--replace <commit>] [--also-parent <commit> …] [--trailer <Key: value> …]` makes a commit that writes no record: an empty commit on top of the tip, or a replacement of the tip that changes only its message, trailers, or parents. At least one of `--allow-empty` / `--replace` is required, and `--message` is required; either missing is `VALIDATION_ERROR`.

Output: `result: committed`, `commit`, `branch`, `replaced` (with `--replace`), and a `parents` list (hashes, first parent first). A replacement that would leave the tree equal to the new first parent's tree, without `--allow-empty`, commits nothing: `result: no-op` with the unchanged `tip`.

It is a command rather than a flag on `upsert` because an empty commit has no record to upsert; giving every record command a "no input" mode would loosen their input rules for one case. The shape is `git commit --allow-empty` / `git commit --amend`, with the amend made safe by naming the tip.

```text
$ gitsheets-axi --branch log commit --allow-empty --message 'cycle 42: end' --trailer 'Cycle-Id: 42' --also-parent 01ab2c…
result: committed
commit: 7c1d…
branch: refs/heads/log
parents[2]: 9f3e…,01ab…
```

#### `head`

`head [<commit>] [--json-out[=path]]` shows the tip commit of the bound branch, or `<commit>` when given (`REF_ERROR` when it does not resolve), (the default branch; under `--at`, the pinned data commit) from `repo.readCommit()` ([api/repository.md](repository.md#reporeadcommitrev)): `branch`, `commit`, `tree`, `author` (name, email, date), `subject`, `body` (omitted when empty), a `parents` list (hashes, first parent first), and a `trailers` table (`key`, `value`, one row per trailer, in order, repeated keys kept). The trailers come from the core's reading of the commit; a caller never parses the message. With `--json-out` it also writes the `CommitInfo` object as JSON (a bare flag: an owner-only file under the OS temp dir; `=path`: there) and reports `wrote`; stdout stays TOON. An unborn branch prints `branch` and `commit: null` with a hint, exits `0`, and `--json-out` writes `null`.

This is the read-back for a caller that resumes from what it last wrote. There is no `log`: one commit is what resuming needs.

```text
$ gitsheets-axi --branch log head
branch: refs/heads/log
commit: 7c1d…
tree: 4b80…
author: Loop <loop@example.org> 2026-11-19T10:02:11-05:00
subject: cycle 42: end
parents[2]: 9f3e…,01ab…
trailers[1]{key,value}:
  Cycle-Id,"42"
```

#### `push`

`push [--remote r] [--to <commit>]` pushes the bound branch once through `repo.push` (remote default `origin`): the whole branch, or with `--to` the branch up to that commit, which must be the tip or a first-parent ancestor of it ([behaviors/push-sync.md § Pushing part of a branch](../behaviors/push-sync.md#pushing-part-of-a-branch)). Output: `result` (`pushed`, or `no-op` when already up to date), `remote`, `branch`, `commit`. A rejected non-fast-forward is `NON_FAST_FORWARD` (never force-pushes); any other failure is `PUSH_FAILED`; a detached-`HEAD` binding, or a `--to` that does not resolve or is not a first-parent ancestor of the tip, is `REF_ERROR`. On success the remote-tracking ref is updated, so `--replace` on the published commit is then `TIP_PUBLISHED` while the open tip above it can still be replaced. Not a daemon: retry-with-backoff belongs to `repo.startPushDaemon` ([behaviors/push-sync.md](../behaviors/push-sync.md)).

```text
$ gitsheets-axi --branch log push --to 9f3e…
result: pushed
remote: origin
branch: log
commit: 9f3e…
```

#### `setup hooks`

`setup hooks` installs or repairs **opt-in** `SessionStart` hooks for Claude Code, Codex, and OpenCode that run the home view at session start. Idempotent; re-running repairs a stale executable path. Nothing is installed implicitly. A failed install is `HOOK_INSTALL_FAILED`. Any other `setup` action is `VALIDATION_ERROR`.

### Exit codes

| Exit | When |
| --- | --- |
| `0` | Success, including `result: no-op`, `result: fresh`, `check` ok / fixed, and home outside a repository |
| `2` | `VALIDATION_ERROR` — a usage error: unknown command or flag, missing argument, malformed `--filter` / `--agg`, a command applied to the wrong kind of sheet |
| `1` | Every other error code |

## Errors

Every error prints `error: <message>`, `code: <CODE>`, and an optional `help[N]:` list to **stdout**. Codes are stable; agents switch on `code`, never on the message.

| Code | Source |
| --- | --- |
| `VALIDATION_ERROR` | Usage errors (exit `2`) — see [Exit codes](#exit-codes) |
| `VALIDATION_FAILED` | `ValidationError` — a record failed the sheet's JSON Schema, a [check](../behaviors/checks.md) or a contract, or a commit left a reference unresolved (`reference_unresolved`); the first issue is in the message, the rest in `help` |
| `ATTACHMENT_TYPE_REFUSED`, `ATTACHMENT_TOO_LARGE`, `ATTACHMENT_MALFORMED`, `ATTACHMENT_COUNT_EXCEEDED` | `ValidationError` from a sheet's [attachment policy](../behaviors/attachments.md#attachment-policy), by its code; the message names the attachment and the limit |
| `NOT_FOUND` | `NotFoundError`, or a command's own missing record / attachment / file |
| `CONFIG_MISSING` | Submodule mode: the data submodule is not set up |
| `CONFIG_INVALID` | Any other `ConfigError`: a malformed or missing sheet config, a config committed nowhere but the working tree, a bad `--branch` / `--submodule` binding |
| `GEOMETRY_UNDECLARED` | `query --geojson-out` on a sheet whose schema and contracts mark no geometry (`ConfigError` `geometry_undeclared`) |
| `CONFIG_EXISTS` | `init` would overwrite a differing config without `--force` |
| `INVALID_JSON` | Unparseable `--data` / stdin / `--patch` / `--schema` input |
| `NO_RECORDS` | `infer` on an empty sheet |
| `NOT_A_REPOSITORY` | No git repository at the working directory |
| `NOT_CANONICAL` | `check` without `--fix` on a non-canonical file |
| `INDEX_CONFLICT` | `IndexError` |
| `PATH_TEMPLATE_ERROR` | `PathTemplateError` |
| `REF_ERROR` | Any other `RefError`; `push` on a detached-`HEAD` binding |
| `SHEET_DERIVED` | A write to a rollup sheet (`TransactionError` `sheet_derived`) |
| `TRAILER_INVALID` | A malformed `--trailer`; also `TransactionError` `trailer_invalid` |
| `PARENT_NOT_FOUND` | An `--also-parent` that does not resolve to a commit (`RefError` `parent_not_found`) |
| `TIP_MISMATCH` | `--replace` named a commit that is not the branch tip (`TransactionError` `tip_mismatch`); the message names the expected and actual tips, and the help suggests `gitsheets-axi head` |
| `TIP_PUBLISHED` | `--replace` on a tip a remote-tracking ref already contains (`TransactionError` `tip_published`) |
| `RECONCILE_INVALID` | `TransactionError` `reconcile_invalid`: a bad `reconcile` (name, undeclared source, off-channel commit, unresolvable declared ref), or a hand-written `Reconciled` trailer |
| `SOURCE_HISTORY_INCOMPLETE` | `RefError` `source_history_incomplete`: a source had to be resolved and the history ends before its nearest reconcile; the help says to deepen |
| `SOURCE_OBJECTS_MISSING` | `RefError` `source_objects_missing`: the source commit the nearest reconcile names is not in the repository; the help says to fetch it |
| `SOURCES_INVALID` | `sources --check` found problems |
| `REFERENCE_UNRESOLVED` | `follow` found a reference that does not resolve |
| `TRANSACTION_ERROR` | Any other `TransactionError` |
| `ROLLUP_STALE` | `rollup --check` found partitions that are not fresh |
| `AGGREGATION_FAILED` | `AggregationError` |
| `CONTRACT_MISSING`, `CONTRACT_INVALID`, `CONTRACT_UNSATISFIED` | `ContractError`, by its code |
| `WRITE_ERROR` | `check --fix` could not write the file |
| `NON_FAST_FORWARD`, `PUSH_FAILED` | `push` |
| `HOOK_INSTALL_FAILED` | `setup hooks` |
| `UNKNOWN_ERROR` | An unexpected non-gitsheets error |

A `GitsheetsError` with no dedicated mapping surfaces its library code upper-cased ([api/errors.md](errors.md)).

## Examples

```text
$ gitsheets-axi query repos --filter status=unclassified --sort slug --limit 2
count: 2 of 37 total
records[2]{slug,status,path}:
  alpha,unclassified,alpha
  beta,unclassified,beta
help[2]:
  Run `gitsheets-axi read repos <path>` to view a single record
  35 records hidden by --limit 2; raise --limit or use --json-out to capture all

$ gitsheets-axi upsert users --data '{"slug":"jane","email":"jane@x.org"}'
result: no-op
sheet: users
path: jane
hash: 5e1c…

$ jq -c '.[]' classify.json | gitsheets-axi patch repos --on-missing skip
$ gitsheets-axi rollup transactions-monthly --check
$ gitsheets-axi --branch data aggregate tx --agg total=sum:amountCents --group-by status
```

## Coordinates with

- [api/cli.md](cli.md) — the human `git sheet` CLI over the same configs
- [api/sheet.md](sheet.md) — `query`, `count`, `get`, `willChange`, `aggregate`, `materialize`, `rollupStatus`, `diffFrom`
- [api/repository.md](repository.md) — `openRepo` bindings, `transact`, `openSheet({ prefix })`
- [api/errors.md](errors.md) — the library codes the AXI codes translate
- [behaviors/default-branch.md](../behaviors/default-branch.md) — `--branch`, `--submodule`, the materialize hint's premise
- [behaviors/path-templates.md](../behaviors/path-templates.md) — date-bucket range pruning
- [behaviors/content-types.md](../behaviors/content-types.md) — body-less reads
- [behaviors/aggregation.md](../behaviors/aggregation.md), [behaviors/rollups.md](../behaviors/rollups.md)
- [behaviors/patch-semantics.md](../behaviors/patch-semantics.md), [behaviors/attachments.md](../behaviors/attachments.md), [behaviors/contracts.md](../behaviors/contracts.md)
- [behaviors/distribution.md](../behaviors/distribution.md) — lockstep publishing on `v*`
- `docs/axi.md` — the user guide
