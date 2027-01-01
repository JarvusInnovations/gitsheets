# gitsheets-axi reference

`gitsheets-axi` is the **agent-facing** companion to `gitsheets`. Same underlying library, different ergonomics: TOON output by default, errors on stdout, idempotent mutations, format-aware schemas, and opt-in session hooks installed via `gitsheets-axi setup hooks`.

**Use `gitsheets-axi` when an agent is reading or mutating gitsheets data via shell execution.** Use the `gitsheets` library (TypeScript imports) when authoring code that runs inside an application.

**Getting the tool.** If `gitsheets-axi` isn't already on `PATH`, don't stop — you don't need to install anything to start:

```bash
gitsheets-axi query users            # if it's already installed
npx -y gitsheets-axi query users     # zero-install: runs the published package on demand
npm install -g gitsheets-axi         # optional: install once for a persistent global command
```

`npx -y gitsheets-axi <args>` runs the latest published package with no install step, so a fresh environment that has **only this skill** can use every command below by prefixing `npx -y`. For repeated use in a session, `npm install -g gitsheets-axi` once (then drop the prefix). To check availability: `command -v gitsheets-axi`. Every example in this reference writes the bare `gitsheets-axi` — prefix `npx -y` when it isn't installed.

`gitsheets-axi` shares the gitsheets minor version (1.3.x ↔ 1.3.x). Major and minor stay in lockstep; patch versions are independent. Run `gitsheets-axi setup hooks` once to install opt-in `SessionStart` hooks for Claude Code, Codex, and OpenCode — once installed, every new agent session sees a TOON home view of the current repo's sheets.

## Output: TOON

[TOON](https://toonformat.dev/) is a compact JSON-like format that's ~40% cheaper in tokens. A `gitsheets-axi query users` invocation looks like:

```
count: 2 of 2 total
records[2]{slug,email,name,path}:
  bob,bob@x.org,Bob Smith,bob
  jane,jane@x.org,Jane Doe,jane
help[1]: Run `gitsheets-axi read users <path>` to view a single record
```

The leading row in a list (`records[2]{slug,email,...}`) declares the column schema; subsequent lines are the rows. Object detail views use `key: value` shape. Help suggestions arrive as `help[N]: ...` lists, one per useful next command.

## Idempotency

Every mutation runs a pre-flight check against the current on-disk state. When the resulting bytes would be identical to what's already there, the command exits 0 with `result: "no-op"` and **no commit is produced**. Re-running the same `upsert` ten times produces one commit (or zero, if the record already exists with those bytes).

This makes agent workflows safe to retry without bookkeeping. An agent that wrote a record, lost connection, and reconnected to re-run the same upsert won't double-commit.

The exception is a sheet that [generates ids](sheet-config.md#generate): an input that leaves the id out creates a new record each time. Take the id from the first run's `generated` output, or supply your own.

## Errors

All errors go to **stdout** (not stderr — agents typically don't read stderr). Format:

```
error: <human-readable message>
code: <STABLE_CODE>
help[N]: <actionable next-step suggestion>
```

The exit code is `0` for success and `(no-op)`, `2` for `VALIDATION_ERROR` (a usage error: unknown command or flag, missing argument, malformed `--filter` / `--agg` or global flag), `1` for everything else. Stable codes include `VALIDATION_ERROR`, `VALIDATION_FAILED` (a record failed its schema or a check — a data error, exit 1), `ID_GENERATION_FAILED` (no free generated id; nothing committed, run it again), `NOT_FOUND`, `CONFIG_MISSING`, `CONFIG_INVALID`, `CONFIG_EXISTS`, `NOT_CANONICAL`, `INDEX_CONFLICT`, `NOT_A_REPOSITORY`, `INVALID_JSON`, `NO_RECORDS`, `PATH_TEMPLATE_ERROR`, `REF_ERROR`, `SHEET_DERIVED`, `TRANSACTION_ERROR`, `ROLLUP_STALE`, `AGGREGATION_FAILED`, `CONTRACT_MISSING` / `CONTRACT_INVALID` / `CONTRACT_UNSATISFIED`, `WRITE_ERROR`, `NON_FAST_FORWARD`, `PUSH_FAILED`, `HOOK_INSTALL_FAILED`, `UNKNOWN_ERROR`.

## Command surface

### `gitsheets-axi` (bare)

Home view. Repo path + table of sheets (name, format, record count, root) + 2-3 suggested next commands. Runs as the SessionStart hook so this state is in agent context from turn 1.

### `gitsheets-axi sheets [list]`

List sheets configured in the current repo. Same data as the home view, separated command for explicit invocation.

### `gitsheets-axi sheets view <name>`

Single-sheet detail: config summary (root, format, path template), schema property types, record count. Surfaces `body_field` for content-typed sheets. Each schema field renders as `type [required] enum: a|b|c`, so you see allowed enum values (and which fields are required) **before** writing rather than from a rejected upsert.

### `gitsheets-axi query <sheet> [flags]`

List records.

| Flag | Notes |
| --- | --- |
| `--filter <expr>` | Filter clause; repeatable, clauses AND. See the filter DSL below. |
| `--fields <list>` | Extra columns beyond the default schema |
| `--sort <field>` | Sort records by a field (missing values sort last) |
| `--desc` | Sort descending (with `--sort`) |
| `--group-by <field>` | Emit `{value,count}` facets instead of a record list |
| `--limit <n>` | Caps the **stdout preview**. Default 100, max 10000 |
| `--prefix <p>` | Tenant sub-tree scope (matches the library's `prefix` option) |
| `--json-out[=path]` | Also write the **full** result set to a JSON array file |
| `--ndjson-out[=path]` | Also write the full result set to an NDJSON file |
| `--csv-out[=path]` | Also write the full result set to a CSV file (flat, lossy) |
| `--geojson-out[=path]` | Also write the full result set as a GeoJSON FeatureCollection (needs a geometry mark; else `GEOMETRY_UNDECLARED`); reports `with_geometry` / `invalid_geometry` |

**Filter DSL** (`--filter`, repeatable, AND-combined) — shared by `query`, `count`, `distinct`, and bulk `delete`:

| Form | Meaning |
| --- | --- |
| `k=v` / `k!=v` | equality / inequality |
| `k<v` `k>v` `k<=v` `k>=v` | comparison (numeric for number fields, time for dates, else lexical — ISO dates sort right). **On a date-bucket path field** (`${{ k: YYYY/MM/DD }}` etc.) these are pushed down to the core, which walks only the partitions inside the bounds instead of scanning the sheet — the fast path for "last 30 days" on a big partitioned sheet. Use a date-only (`2026-01-01`) or `Z`/offset-qualified bound; an offset-less `T…` datetime stays host-side. |
| `k~regex` | `String(value)` matches the JS regex |
| `"k in (a,b,c)"` | value is one of the listed strings |
| `k:present` / `k:empty` | field exists and is non-empty / is absent, null, `""`, or `[]` |

`--group-by <field>` aggregates over the **filtered** set (ignores `--limit`), biggest bucket first: `groups[K]{value,count}:`. Any value kind groups (Dates as ISO strings); records missing the field count under the empty value. For sums, extremes, or averages per group, use `aggregate … --group-by`.

**Default schema is format-aware:**

- **TOML sheets** — path-template fields + first scalar schema properties, capped at 4 columns.
- **Markdown/MDX sheets** — path-template fields + `title` (if in schema) + `body_size` (byte count). Body content itself never appears in lists — that belongs in `read`. Reads are **body-less by default** on these sheets (`query` / `count` / `distinct` parse only frontmatter) unless a `--filter` targets the body field, `--fields` names it, or an export flag is set — so listing a few thousand markdown records is a sub-second read, not a scan of every body.

`--title` adds a `_title` column after `path`: each record's [title](sheet-config.md#record-titles-title). The flag also gives `read` a `_title`, `diff` and `reconcile` a `title` column, single-record `upsert` / `patch` / `delete` results a `title`, and `check` / `contracts verify` lines `key (title)`. Nothing shows a title without it. Exports never carry one.

The summary line `count: N of M total` is always present so agents know when results are paginated.

**Bulk export — the round-trip out of gitsheets.** The `--*-out` flags are a side-channel: stdout stays the token-cheap TOON preview, and the file carries **every matched record** (ignoring `--limit`). A bare flag auto-writes an owner-only (`0600`) file under `$TMPDIR/gitsheets-axi/`; `=path` persists it wherever you point it. At most one export flag per invocation. On write, stdout gains `wrote:` / `columns:` / a `jq` hint so you can compose the follow-up without opening the file:

```
wrote: /tmp/gitsheets-axi/repos-….ndjson
rows: 463
cols: 12
columns[12]: name,visibility,archived,...
help[1]: Run `jq '.name' /tmp/gitsheets-axi/repos-….ndjson` to process all 463 rows
```

`--json-out` and `--ndjson-out` are written **verbatim** (record fields only, no injected keys), so they pipe straight back into `gitsheets-axi upsert` — export → transform → re-import is a clean loop. `--csv-out` is flat (nested values JSON-encoded into their cell): a lossy reporting view, not a round-trip format.

### `gitsheets-axi count <sheet> [--filter expr ...]`

Record count. With no `--filter`, counts candidate tree paths **without parsing** (cheap — the fast path for totals). A filter scans body-less records and reports `count: <matched>` + `of: <total>` (the total stays the cheap full-sheet count). Same filter DSL as `query`, including the date-bucket range pushdown — `count posts --filter 'publishedAt>=2026-01-01'` opens only the 2026 partitions. Use this instead of `query … --limit 1 | grep count`.

### `gitsheets-axi distinct <sheet> <field> [--filter expr ...]`

Unique values of `<field>` with counts, sorted alphabetically (`values[K]{value,count}:`). `query --group-by <field>` is the same facets ordered by count. Kills the `--ndjson-out | jq 'group_by'` loop for "what values does this field take?".

### `gitsheets-axi aggregate <sheet> --agg <name>=<form>[:<field>] ... [flags]`

Named aggregates computed in the gitsheets core — the same fold as the library's `sheet.aggregate` — over the filtered records (body-less, canonical path order). One call answers "how many / how much / what range / which values".

| Flag | Notes |
| --- | --- |
| `--agg <name>=<form>[:<field>]` | Repeatable, at least one: `n=count`, `total=sum:amountCents`, `lo=min:f`, `hi=max:f`, `mean=avg:f`, `vals=distinct:f` |
| `--group-by <field>` | Group every aggregate: each result becomes a table keyed by the field's string form |
| `--filter <expr>` | Same DSL as `query` (the clauses pick the records, date-bucket ranges also prune; the core folds over the picked records). A body-field clause on a markdown sheet → `VALIDATION_ERROR` |
| `--prefix <p>` | Tenant sub-tree scope |

```
$ gitsheets-axi aggregate tx --agg n=count --agg total=sum:amountCents --group-by status
sheet: tx
results:
  n:
    pending: 12
    posted: 1390
  total:
    pending: -500
    posted: 98231600
```

`sum` stays an integer when every value is one (store money as integer cents). An aggregate with nothing to fold is omitted, except `count` and `sum` (`0`). Mixed kinds in one field under `min`/`max`/`distinct` → `AGGREGATION_FAILED`. Custom folds (`reduce`) are library-only.

### `gitsheets-axi rollup <sheet> [--check] [--prefix p] [--message m]`

Maintains a rollup sheet (`[gitsheet.rollup]` — stored per-partition aggregates). Reads of a rollup sheet are always correct (stale partitions recompute on read); this persists the repair after a plain `git merge` or an outside writer.

```text
$ gitsheets-axi rollup transactions-monthly --check
error: 1 partition(s) of transactions-monthly are not fresh: stale 2026/03
code: ROLLUP_STALE
$ gitsheets-axi rollup transactions-monthly
result: committed
partitions[1]{path,status}:
  2026/03,recomputed
```

Fresh → `result: no-op`, no commit. Writing a rollup sheet → `SHEET_DERIVED`; a non-rollup sheet → `VALIDATION_ERROR`.

### `gitsheets-axi read <sheet> <path> [--full]`

Single-record detail. For markdown/mdx sheets, the body field is truncated to ~500 chars with `(truncated, N chars total)` and a `--full` hint. Surfaces `_path` and `_sheet` as plain fields (the `RECORD_PATH_KEY` / `RECORD_SHEET_KEY` Symbol annotations), and with `--title` the record's [title](sheet-config.md#record-titles-title) as `_title`.

### `gitsheets-axi upsert <sheet> [--data <json>] [flags]`

Create or replace one **or many** records.

| Flag | Notes |
| --- | --- |
| `--data <json>` | Record JSON inline. If omitted, reads stdin. |
| `--delete-missing` | After the batch, delete existing records **not** in the input set (exact re-sync). One commit. |
| `--dry-run` | Preview `{willChange, noOp, invalid, willDelete}` (+ invalid rows) — no commit. |
| `--allow-missing-body` | Content-typed sheets only — opt in to upserting without body field |
| `--prefix <p>` | Tenant scope |
| `--message <m>` | Commit message (default: `<sheet> upsert <path>`) |

**Bulk import — this is the path for loading a databank.** The input shape is autodetected, no flag needed:

- a single JSON object → one record
- a **JSON array** of objects → batch
- **NDJSON** (one compact object per line) → batch

A batch upserts every record in **one transaction that produces ONE commit** — not one commit per record. Feed it a file or a pipe:

```bash
cat repos.array.json | gitsheets-axi upsert repos          # JSON array → one commit
jq -c '.[]' repos.json | gitsheets-axi upsert repos        # NDJSON → one commit
```

**Idempotent, per record.** Each record's canonical bytes are compared against what's on disk; unchanged records are skipped. A batch where nothing changed exits 0 with `result: "no-op"` and no commit. In a batch, a **single invalid record aborts the whole transaction** (nothing committed) and the error names the offending row. The whole batch is checked in one read of the tree (`sheet.willChangeAll`), so a few thousand records preflight in seconds.

Single-record output on commit:

```
result: committed
sheet: users
path: jane
hash: 4d3f...
commit: a1b2c3...
help[1]: records live on the checked-out branch, so your working tree now lags the commit — keep them off it with `--branch data` or `--submodule data` (docs/recipes/headless-data.md), or run `git checkout HEAD -- .` to refresh the files
```

Batch output:

```
result: committed
sheet: repos
upserted: 5
unchanged: 458
commit: a1b2c3...
help[1]: records live on the checked-out branch, so your working tree now lags the commit — keep them off it with `--branch data` or `--submodule data` (docs/recipes/headless-data.md), or run `git checkout HEAD -- .` to refresh the files
```

Output on no-op mirrors the shape with `result: no-op` and no `commit`. When the sheet generated ids, a single upsert adds `generated: { id: … }` and a batch adds a `generated[N]{row,path,id}` table.

**`--delete-missing`** makes the sheet exactly match the input set (upsert the batch, delete anything else) — the primitive for a periodic re-sync from a source. **`--dry-run`** validates a whole batch up front and reports `willChange` / `noOp` / `invalid` (with the offending rows) / `willDelete` without committing — use it before a big import instead of finding out about a bad row mid-batch.

> **Working-tree gotcha.** gitsheets writes to the git **ref** via plumbing; it never touches your working tree. When records live on the checked-out branch, `git status` shows them *deleted* or *modified* right after a commit — not data loss. The `help` line above appears only in that case. **Prefer a headless layout** so there is no working tree of records to lag: a data branch (`--branch data`, `GITSHEETS_BRANCH`, or `git config gitsheets.branch data`) or a data submodule (`--submodule data`, `GITSHEETS_SUBMODULE`, or `git config gitsheets.submodule data`; set up with `git sheet submodule init data --url …`). Writes there print no hint. Only if records must stay on the code branch, run `git checkout HEAD -- .` to refresh the files.

### `gitsheets-axi patch <sheet> [<query-json>] [flags]`

RFC 7396 JSON Merge Patch — update fields without replacing the whole record. `null` deletes a field, arrays replace, objects merge recursively. Two modes:

| Flag | Notes |
| --- | --- |
| `--patch <json>` | **Single mode**: partial JSON for the record matched by `<query-json>`. If omitted, reads stdin. |
| `--data <json>` | **Bulk mode**: a JSON array / NDJSON of combined records. If omitted, reads stdin. |
| `--on-missing <m>` | Bulk: when a record's query matches nothing — `abort` (default) \| `skip` \| `insert` (upsert it as new). |
| `--delete-missing` | Bulk: delete existing records **not** targeted by the batch (exact re-sync). One commit. |
| `--dry-run` | Bulk: preview `{willChange, insert, noOp, missing, invalid, willDelete}` — no commit. |
| `--prefix <p>` | Tenant scope |
| `--message <m>` | Commit message |

**Single** — explicit query + partial:

```bash
gitsheets-axi patch users '{"slug":"jane"}' --patch '{"name":"Jane O. Doe"}'
```

**Bulk — this is the classification primitive.** Drop the `<query-json>` positional and pass an array / NDJSON of **combined** records. In each record the sheet's **path-template fields** form the query (which record to patch); the **remaining fields** are the merge patch. Every patch runs in **one transaction → one commit** — the per-row preflight (resolve + will-change) runs *inside* that same transaction as pruned reads of the private tree, so a 3,000-row batch costs seconds, not a sheet scan per row; batches over 200 rows print `preflight: N/total` / `apply: N/total` progress on stderr, and `--dry-run` discards the transaction without committing:

```bash
# classify many repos at once — one commit, merge-not-replace
jq -c '.[] | {name, target_team, status}' decisions.json | gitsheets-axi patch repos
```

Prefer bulk `patch` over bulk `upsert` for updates: `upsert` is a full-record *replace* (you must carry every existing field or lose it), while `patch` merges — you emit only the fields you're setting, and untouched fields are safe.

**Idempotent.** Unchanged records are skipped; a batch where nothing changed is a `no-op` with no commit. By default a record whose query matches nothing **aborts the whole transaction** (nothing committed) and names the offending row — but `--on-missing skip` tolerates stale rows (handy re-running a classification pass after new records were ingested) and `--on-missing insert` upserts them as new. Output mirrors bulk `upsert` (`patched:` / `unchanged:` / `skipped:` / the materialize hint).

Single mode throws `NOT_FOUND` if the query matches no record.

### `gitsheets-axi rename <sheet> <old-path> <new-path>`

Re-key a record: read it, write it at `<new-path>` with rename semantics (the old file goes and the record's attachments move with it, v2.8+) — atomically in **one commit**. Supported for a bare single-field path template (`path = '${{ field }}'`), where `<new-path>` maps directly onto the field's value; refuses to overwrite an existing target, errors on a missing source. For decorated/multi-field templates, use `patch` to change the path fields (or `upsert --delete-missing`). This reads as intent in git history vs. a manual write-new + delete-old.

### `gitsheets-axi delete <sheet> <path> [flags]` · bulk: `delete <sheet> --filter … | --stdin`

Delete the record at `<path>`, or many records at once.

| Flag | Notes |
| --- | --- |
| `--filter <expr>` | Bulk: delete every record matching the filter DSL (repeatable). No `<path>`. |
| `--stdin` | Bulk: delete records named one-per-line on stdin. No `<path>`. |
| `--dry-run` | Bulk: report `willDelete` (of total) — no commit. |
| `--prefix <p>` | Tenant scope |
| `--message <m>` | Commit message |

**Idempotent on already-missing.** Agents can call `delete` without checking existence; an already-absent record exits 0 with `result: "no-op"`. **Bulk delete** removes every matching record in **one commit** (absent ids skipped) — e.g. `delete repos --filter disposition=delete-candidate`. Always `--dry-run` first to confirm the count.

### `gitsheets-axi check <sheet> <file> [--fix]`

Verify a record file in the working tree is parseable, valid against the sheet's schema, and in canonical form. Reads from the working tree (not git). **Never commits.**

| Flag | Notes |
| --- | --- |
| `--fix` | Rewrite the file in canonical form if not already canonical |
| `--prefix <p>` | Tenant scope |

Designed as a post-edit hook for agents that wrote a record directly:

- With `--fix` (post-edit): `gitsheets-axi check users users/jane.toml --fix` lands the file in canonical form
- Without `--fix` (pre-commit): non-zero exit blocks the commit when the file isn't canonical

Outputs:

- `result: ok` — already canonical
- `result: fixed` — rewritten by --fix
- `NOT_CANONICAL` error (exit 1) when not canonical and --fix wasn't passed
- `VALIDATION_FAILED` (exit 1) when the record fails the schema or a check
- `CONFIG_INVALID` (exit 1) when the file fails to parse as the sheet's format
- `NOT_FOUND` when the target file doesn't exist

#### Claude Code post-edit hook

Add to `.claude/settings.json` (project) or `~/.claude/settings.json` (user-wide):

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Edit|Write|MultiEdit",
        "command": "gitsheets-axi check ${SHEET} \"$FILE\" --fix"
      }
    ]
  }
}
```

Substitute `${SHEET}` with the sheet name. For multi-sheet repos, point the hook at a wrapper script that infers the sheet from `$FILE`'s path (e.g. `users/jane.toml` → `users`).

#### Pre-commit verification

Drop `--fix` for a non-destructive verification — exits non-zero (with structured `NOT_CANONICAL` / `VALIDATION_FAILED` on stdout) when the file isn't already canonical. Suitable for a git pre-commit hook or a CI step that runs over staged record files.

### `gitsheets-axi diff <sheet> [<src-ref>] [--patches]`

TOON change summary between a source ref and the current tree. With no `<src-ref>`, compares against the empty tree — every current record shows as `added`, useful for one-shot snapshots.

Default columns: `status` (added/modified/deleted/renamed), `path`, `src_hash`, `dst_hash`. `--patches` adds an RFC 6902 patch column with the per-change ops as JSON-encoded TOON.

### `gitsheets-axi normalize <sheet>`

Bulk re-canonicalize every record in a sheet. Per-record idempotency via `sheet.willChangeAll` (one read of the tree for the whole sheet) means only records whose canonical bytes differ from disk get rewritten; if every record is already canonical, exits with `result: "no-op"` and no commit.

Use this when migrating sheets to a new schema or after a normalization-rule change in the sheet config. For single-file fixes, `check --fix` is cheaper.

### `gitsheets-axi init <sheet> [--path <template>] [--schema <file>] [--force]`

Scaffold a starter `.gitsheets/<sheet>.toml`. `--path` defaults to `${{ id }}`; `--schema` loads a JSON file and embeds it as the sheet's JSON Schema. Refuses to overwrite an existing config unless `--force` is set; if the rendered config matches the existing one byte-for-byte, returns `result: "no-op"`.

### `gitsheets-axi infer <sheet>`

Walks the sheet's records, observes which fields appear with which types and how often, and writes back a generated `[gitsheet.schema]` block. Fields present in every record become `required`. Idempotent when the inferred schema matches the current config. Errors with `NO_RECORDS` if there's nothing to observe.

### `gitsheets-axi migrate-config <sheet>`

Translates a pre-v1.0 `[gitsheet.fields]` block into the modern `[gitsheet.schema]` block. `type`/`enum`/`default` move into JSON Schema properties; `sort` rules stay on the field (they're a normalization concern, not validation). `trueValues`/`falseValues` are dropped with a warning. No-op when there's no `[gitsheet.fields]` block.

### `gitsheets-axi attachment <subcommand>`

Manage binary blobs colocated with records. Subcommands:

| Subcommand | Flags / Notes |
| --- | --- |
| `list <sheet> <path>` | Table of attachment names + mime types + blob hashes |
| `get <sheet> <path> <name>` | Base64-encoded content + metadata; truncated at ~64 KB unless `--full` |
| `set <sheet> <path> <name> [--file f / --data t / stdin]` | Idempotent on byte-match. (v2.19+) A sheet's `[gitsheet.attachments]` policy can refuse it: `ATTACHMENT_TYPE_REFUSED` / `ATTACHMENT_TOO_LARGE` / `ATTACHMENT_COUNT_EXCEEDED`. (v2.20+) Under the policy's default `metadata = 'strip'` the output's `hash`/`bytes` are the stripped blob's, with `metadata: stripped` and `given_bytes` when the bytes changed; a file too broken to strip is `ATTACHMENT_MALFORMED` |
| `delete <sheet> <path> [<name>]` | Delete one (idempotent on already-missing) or all if name omitted |

### `gitsheets-axi commit` / `head` / commit-shape flags (v2.15+)

Every committing command takes `--trailer 'Key: value'`, `--also-parent <commit>`, `--replace <tip>`. `commit --message m [--allow-empty] [--replace <tip>]` commits with no record change; `head [<commit>] [--json-out]` shows the tip (parents, trailers one per row). `push --to <commit>` publishes only up to a commit, so an open tip can keep being replaced. Codes: `TRAILER_INVALID`, `PARENT_NOT_FOUND`, `TIP_MISMATCH`, `TIP_PUBLISHED`. (v2.19+) `--trailer` may repeat a key: every flag is written, in order.

### `gitsheets-axi reconcile` / `sources` / `follow` / `usage` / `migrate-references`

`reconcile <source>[=<commit-ish>]... [--allow-unresolved] [--message m]` moves sources in one reconcile commit (extra parent + `Reconciled` trailer each): a bare name to its declared ref's commit, `=<commit>` to a commit on that ref, or `=refs/…` to declare a new source; `result: reconciled` with the sources moved, or `result: unchanged`; a lost referenced record is `VALIDATION_FAILED` unless `--allow-unresolved` (then listed under `unresolved`). `sources [--check] [--no-resolve]` lists `name,ref,commit,description`; `--check` is `result: ok` or `SOURCES_INVALID`. `migrate-references <sheet> <config-file>` writes a widened or narrowed declaration and rewrites the records in one commit. `follow <sheet> <path> <field> [--fields a,b]` reads through every reference (local or source) to its record; an unresolved one is `REFERENCE_UNRESOLVED`. `usage <[source:]sheet> [--limit n] [--json-out[=path]]` counts unreferenced / once / multiple target keys. A bad reconcile or a hand-written `Reconciled` trailer: `RECONCILE_INVALID`. In a shallow clone, what needs a source fails with `SOURCE_HISTORY_INCOMPLETE` (deepen) or `SOURCE_OBJECTS_MISSING` (fetch the commit).

### `gitsheets-axi push [--remote r] [--branch b]`

One-shot `git push <remote> <branch>` from the repo's git dir. Defaults: `origin`, the repo's default branch (`--branch` is the global flag every command accepts: `GITSHEETS_BRANCH`, `gitsheets.branch` git config, else HEAD's branch). With `--submodule <path>` (also global: `GITSHEETS_SUBMODULE`, `gitsheets.submodule`) every command — `push` included — acts on the data submodule's repository; a detached submodule `HEAD` has no branch to push. Two more global flags work with `--submodule`: `--stage-pointer` (else `GITSHEETS_STAGE_POINTER`, else `gitsheets.stagePointer`; `--no-stage-pointer` turns it off) also stages the moved gitlink in the superproject after each write, and `--at <superproject-ref>` (else `GITSHEETS_AT`) reads the data snapshot that superproject commit pins and refuses writes. `--no-submodule` / `--no-branch` (no value) opt out of an inherited binding for one run — the superproject itself / `HEAD`'s branch — ignoring env and git config; an empty `GITSHEETS_SUBMODULE=` is unset, not an opt-out. Reports `result: "pushed"` or `result: "no-op"` when the remote is already up to date.

Errors map to:

- `NON_FAST_FORWARD` — remote has work the local doesn't; reconcile externally before retrying
- `PUSH_FAILED` — network/auth/transient; safe to retry

This is **not** a daemon lifecycle command — for retry-with-backoff semantics in a long-running consumer, use `Repository.startPushDaemon` from the library.

### `gitsheets-axi setup hooks`

Explicit, opt-in installer for the agent `SessionStart` hooks (see [Hook installation](#hook-installation)). Installs into Claude Code, Codex, and OpenCode. Idempotent and self-repairing — re-running repairs a stale executable path. `--help` prints usage; any action other than `hooks` exits non-zero with a `VALIDATION_ERROR`. Restart the agent session afterward to pick up the ambient context.

## Bulk data engineering (loading a databank)

Populating a sheet from an external source (a GitHub API dump, a CSV, another system) is the canonical gitsheets job. The path that works:

1. **Author the sheet config, then commit it.** `gitsheets-axi init <sheet>` scaffolds `.gitsheets/<sheet>.toml`; edit the schema, then `git add .gitsheets/<sheet>.toml && git commit`. **You must commit before any record command sees the sheet** — configs are read from the committed tree, not the working tree. (If you skip this, upsert/query return a targeted "commit the config first" error.)
2. **Build a JSON array or NDJSON stream of records** with `jq` — do **not** hand-serialize TOML. gitsheets owns TOML serialization, key-sorting, canonical form, and validation; your job is to produce JSON.
3. **Pipe it into one `upsert`** → one commit for the whole batch:

   ```bash
   jq -c '.[] | {name, visibility, description}' raw.json \
     | gitsheets-axi upsert repos --message "seed repos from GitHub"
   ```

4. **Keep records off the checked-out branch** for a large databank: bind a data branch (`--branch data`) or data submodule (`--submodule data`) from step 1 so no working tree of records goes stale. If they must live on the code branch, `git checkout HEAD -- .` refreshes the files after the import (see the gotcha under `upsert`).
5. **Round-trip to reshape:** `gitsheets-axi query <sheet> --ndjson-out` → transform the file with `jq` → pipe back into `upsert`. Exported JSON/NDJSON is verbatim, so re-import is clean and idempotent.

**Incrementally classifying / updating records** (adding `target_team`, `status`, etc. to records that already exist) is a **bulk `patch`** job, not upsert:

```bash
# pull the worklist, decide, patch the whole pass in one commit
gitsheets-axi query repos --filter status=unclassified --ndjson-out
# → transform into {name, target_team, status} decisions with jq/logic, then:
jq -c '.[]' decisions.json | gitsheets-axi patch repos --message "classify batch 1"
gitsheets-axi diff repos HEAD~1        # review what changed
gitsheets-axi query repos --filter status=unclassified   # what's left
```

`patch` merges, so you emit only the fields you're setting and the rest of each record is safe — whereas `upsert` would replace the whole record and drop anything you didn't re-send. Idempotency makes each pass re-runnable (already-classified records no-op), and `diff` per batch is your review surface. Re-running a pass after new records were ingested? Add `--on-missing skip`.

**Reviewing / auditing the data** — reach for the analytics commands, not `--ndjson-out | jq`: `count <sheet> --filter …` for totals, `query <sheet> --group-by <field>` for distributions (e.g. `--group-by target_team` → `{archive:110, sencha:49, …}`), `distinct <sheet> <field>` for the value set, and the filter operators (`k<v`, `k!=v`, `"k in (a,b)"`, `k:empty`) for slices like "delete-candidates not pushed since 2022".

**Periodic re-sync from a source** — to make a sheet exactly match an upstream (repos created/archived since last sync), `upsert --delete-missing` (full replace) or `patch --on-missing insert --delete-missing` (merge + insert new + prune gone). Preview with `--dry-run` first. Purge a class of records with `delete --filter <expr>` (again, `--dry-run` first).

Do **not** loop `upsert --data` (or `patch`) once per record — that produces one commit per record (hundreds of junk commits). Pass the whole array/stream to a single `upsert` / `patch`.

## When to use `gitsheets-axi` vs `gitsheets`

| Scenario | Use |
| --- | --- |
| Agent is reading/writing records via shell | `gitsheets-axi` |
| Writing TypeScript that imports `gitsheets` | `gitsheets` library |
| Authoring `.gitsheets/<name>.toml` configs | Either (the configs are the same) |
| Building a long-running consumer service | `gitsheets` library (with push daemon) |
| Post-edit / pre-commit hook for record files | `gitsheets-axi check` |
| Interactive human workflow | `gitsheets` (human CLI) |

When in doubt: `gitsheets-axi` for agent shell invocations; `gitsheets` for everything else. Sheet configs (`.gitsheets/*.toml`) are shared — both tools read the same files.

## Hook installation

Hooks are **opt-in** (AXI principle 7 — explicit consent, never implicit). Nothing is installed until you run the explicit installer:

```bash
gitsheets-axi setup hooks
```

This installs SessionStart hooks into:

- **Claude Code** — `~/.claude/settings.json` SessionStart entry
- **Codex** — `~/.codex/hooks.json` SessionStart entry + `[features].hooks = true` in `config.toml`
- **OpenCode**

The hook runs `gitsheets-axi` (the bare home view), so every new session opens with a compact view of the current repo's sheets already in context. `setup hooks` is **idempotent and self-repairing**: re-running re-checks each hook's binary path and updates it if the executable moved (reinstall, asdf version change). Restart the agent session afterward to pick up the ambient context.

## See also

- `references/cli.md` — the human-facing `gitsheets` / `git sheet` CLI
- `references/api.md` — the TypeScript library API
- `references/sheet-config.md` — `.gitsheets/<name>.toml` grammar (shared)
