# gitsheets (Python)

The Python binding for [gitsheets](https://github.com/JarvusInnovations/gitsheets) —
a git-backed document store for low-volume, high-touch, human-scale data.
Records are canonical TOML files in a git tree; every write is a real git
commit you can diff, review, revert, and sync like any other.

**The guarantee that defines this package: a record written from Python and
the same record written from the Node.js `gitsheets` package produce
byte-identical trees, blobs, and commits.** The binding is a thin
[pyo3](https://pyo3.rs) layer over the shared Rust `gitsheets-core` engine;
everything that determines on-disk bytes (canonical TOML, path-template
rendering, JSON-Schema validation, the embedded JS engine, the
Sheet/Transaction/Store state machine) lives in the core, and a cross-binding
parity suite proves the byte equivalence in CI on every change.

## Install

```bash
pip install gitsheets
```

Prebuilt abi3 wheels (any CPython >= 3.9) ship for Linux x86_64 + aarch64
(glibc), Linux x86_64 (musl), macOS x86_64 + arm64, and Windows x86_64. Other
platforms install from the sdist, which needs a Rust toolchain.

## Quick start

A sheet is declared by a TOML config committed in the repo — here, one record
file per person, keyed by `slug`, under `people/`:

```bash
mkdir crm && cd crm && git init -b main
mkdir .gitsheets
cat > .gitsheets/people.toml <<'EOF'
[gitsheet]
path = '${{ slug }}'
root = 'people'
EOF
git add .gitsheets && git commit -m "declare the people sheet"
```

Write records inside a transaction — commit on success, discard on error:

```python
import time
import gitsheets

with gitsheets.transact(
    ".git",                       # the repo's GIT_DIR
    "people: add jane",           # commit message
    int(time.time()),
    author=("Jane Doe", "jane@example.org"),
    branch="refs/heads/main",
) as tx:
    tx.open_sheet("people", ".gitsheets/people.toml")
    tx.upsert("people", {"slug": "jane", "email": "jane@example.org"})

print(tx.result["commit_hash"])
```

The round-trip is plain git — and the bytes are canonical, identical to what
the Node binding would have written:

```console
$ git show main:people/jane.toml
email = "jane@example.org"
slug = "jane"
```

## Default branch and data submodules

The binding honors the same
[default-branch binding](https://jarvusinnovations.github.io/gitsheets/recipes/headless-data/)
as the CLI and the Node package, so a clone bound with
`git config gitsheets.branch data` (or `GITSHEETS_BRANCH`, or
`gitsheets.submodule` / `GITSHEETS_SUBMODULE` for a data submodule) gets the
same answer from every tool. Resolve it once:

```python
repo = gitsheets.resolve_binding(".git")   # or branch="data", submodule="data"
repo.branch      # 'data'  (None when bound to a detached HEAD)
repo.submodule   # None    (the path, in submodule mode)
```

`branch=` / `submodule=` set the binding, `False` opts out (the CLI's
`--no-branch` / `--no-submodule`), and leaving them out resolves the
environment variable, then git config, then `HEAD`. The result is a
`Binding`: a `str` holding the bound git dir, so it goes anywhere a
`git_dir` does. With it (or a plain git dir, resolved per call):

- `transact(repo, ...)` with no `parent` commits to the default branch, and
  creates it with a root commit when it doesn't exist yet.
- Reads take `None` for the default branch's tree:
  `gitsheets.record_query(repo, None, "people", "${{ slug }}", {})`.
- `tag_set(repo, "v1")` tags the default branch's tip.

An explicit ref (`"HEAD"`, `parent="refs/heads/main"`) means what it always
did. Resolution runs `git`, so `git` must be on `PATH` when a call takes a
default; resolve once and reuse the `Binding` in a loop.

## Type fidelity

The binding marshals Python natives ↔ the core's TOML-faithful value type:

| Python                | core `Value`      | TOML                       |
| --------------------- | ----------------- | -------------------------- |
| `int`                 | `Integer` (`i64`) | integer (distinct from float) |
| `float`               | `Float` (`f64`)   | float (`1` ≠ `1.0`)        |
| `str`                 | `String`          | string                     |
| `bool`                | `Boolean`         | boolean                    |
| `datetime.datetime`   | `Datetime`        | datetime (aware UTC instant) |
| `dict`                | `Table`           | table                      |
| `list` / `tuple`      | `Array`           | array                      |

Python's `int` is arbitrary-precision, so small ids stay ergonomic and large
values never lose precision (an `int` outside the `i64` range TOML permits
raises `OverflowError`).

## Consumer validators

The runtime consumer-validator hook runs Python-side on the normalized record
before the core writes any bytes — pass any callable (a Pydantic
`Model.model_validate`, a Zod-style check, a plain assertion):

```python
import gitsheets
from pydantic import BaseModel

class Person(BaseModel):
    slug: str
    email: str

with gitsheets.transact(git_dir, "add jane", time_seconds, author=("Jane", "jane@x.org"), branch="refs/heads/main") as tx:
    tx.open_sheet("people", ".gitsheets/people.toml")
    tx.upsert("people", {"slug": "jane", "email": "jane@x.org"}, validate=Person.model_validate)
```

JSON-Schema validation and [record checks](https://github.com/JarvusInnovations/gitsheets/blob/develop/docs/checks.md)
declared in the sheet config run in-core, identically to the Node binding, before
this hook. A failed check is an issue with `source: "check"` and the check's name
in `code`. `gitsheets.validate_batch(schema, records, checks=[...])` runs both
standalone, and `gitsheets.check_records(git_dir, "HEAD", "people")` reports every
committed record that fails.

## Generated ids

When the sheet config declares
[`generate`](https://github.com/JarvusInnovations/gitsheets/blob/develop/docs/generated-ids.md)
on a field, a create that leaves it out gets a value, and the result carries the
full record:

```python
note = tx.upsert("notes", {"title": "Buy paint"})
note["path"], note["record"]["id"]    # the same generated id
```

`will_change` generates nothing.

## Schema contracts

The full [contracts](https://jarvusinnovations.github.io/gitsheets/contracts/)
surface ships in this binding (0.2.0+), in its batch-first shape:

- **Write-time enforcement** needs nothing Python-specific — a sheet declaring
  `implements` rejects non-conforming writes through the shared core,
  byte-identically to Node, with the violated contract named on each issue.
- `canonical_contract_hash(document, format=None)` — a contract document's
  identity: parsed data (a `dict`), or JSON/TOML text with an explicit
  `format`. Two parties holding the same logical document compute the same
  hash from either language.
- `verify_sheet_contract(git_dir, tree_ref, sheet, document, ...)` — consumer-side
  verification, the module-level equivalent of Node's
  `openSheet(name, { contract })`:

```python
report = gitsheets.verify_sheet_contract(
    git_dir, "HEAD", "meals", contract_doc, mode="verify",
)
# {'name': 'gitsheets.io/meals/v1', 'rung': 'declared', 'conforming': True,
#  'issues': [], 'tree': '9c41...'}
```

Modes: `'verify'` (declared-identity fast path, falling back to structural
record validation — the default), `'declared'` (fast path only, never reads
records), `'structural'` (duck-typing any sheet, contract-aware or not).
A failed verification raises `ContractError` (code `contract_unsatisfied`)
carrying per-record issues.

## Rollup sheets

A [rollup sheet](https://jarvusinnovations.github.io/gitsheets/recipes/rollups/)
holds per-partition aggregates over a source sheet — a monthly total, a
yearly count — regenerated in every commit gitsheets produces and stamped
with the source partition's tree id. The pass runs in the shared core, so a
Python transaction maintains rollups byte-identically to Node with no extra
call. The explicit surface:

```python
# Read through the stamp: stale or missing partitions are recomputed on read.
rows = gitsheets.record_query(
    git_dir, "HEAD", "", "", {"postedAt": {"$gte": "2026-01-01"}},
    sheet="transactions-monthly",          # opens the sheet; a rollup reads through
    stale="recompute",                     # or "serve": the records as committed
)

# What a plain `git merge` or an outside writer left stale (writes nothing).
gitsheets.rollup_status(git_dir, "HEAD", "transactions-monthly")
# [{'path': '2026/03', 'status': 'stale'}]

# Repair: recompute stale/missing, delete orphans, in one commit.
with gitsheets.transact(git_dir, "rollup: materialize", int(time.time()), branch="refs/heads/main") as tx:
    tx.open_sheet("transactions-monthly", ".gitsheets/transactions-monthly.toml")
    tx.materialize_rollups("transactions-monthly")   # {'recomputed': [...], 'deleted': [...]}
```

Writes to a rollup sheet raise `TransactionError` (code `sheet_derived`); a
failed aggregate raises `AggregationError` with `sheet`, `aggregate`, and
`partition` set, and aborts the commit.

## What 0.x is (and isn't)

The 0.x releases are honestly scoped as a **transactional writer with
parity-proven reads**: `transact`/`Transaction` (`open_sheet`, `upsert`,
`delete`, `clear`, `will_change`), attachments
(`set_attachment(s)`/`get_attachment(s)`/`delete_attachment(s)`), reads
through opened sheets, validation, and schema contracts (enforcement,
identity, and consumer verification — above).

Known gaps, tracked in
[#240](https://github.com/JarvusInnovations/gitsheets/issues/240) and stated
plainly rather than papered over:

- **No freshness model** — no `refresh`/auto-refresh after commit; reads see
  the tree a transaction opened, not later commits.
- **No streaming blob reads** — attachments surface as blob hashes; there is
  no streaming read API yet.
- **No push daemon** — syncing the repo to remotes is yours to arrange.

These reach parity with the Node binding as #240 lands.

## Versioning and releases

Releases ship from the
[`py-v*` tag track](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/behaviors/distribution.md):
the released version is committed in `rust/gitsheets-py/Cargo.toml`, the tag
must match it, and every release is built from a commit whose cross-binding
byte-parity suite is green. Pre-1.0 semver: breaking surface changes bump the
minor version.

## Development

Build a local wheel and run the smoke + cross-binding parity suite:

```bash
uv venv && uv pip install maturin pytest pydantic
uv run maturin develop
uv run pytest tests/
```
