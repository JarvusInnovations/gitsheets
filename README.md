# gitsheets

A git-backed document store for low-volume, high-touch, human-scale data.

Records are TOML (or markdown-with-frontmatter) files in a git repository, laid
out by a per-sheet path template. Every write is validated against your schema,
serialized to a canonical form (the same data always produces the same bytes),
and lands as a commit. The log is your audit trail, the diff is your review
tool, and a `git clone` is a complete copy of everything. The engine is a
shared Rust core with thin per-language bindings: the `gitsheets` npm package
and a Python binding both produce byte-identical commits.

## The whole idea in one terminal

```console
$ cat .gitsheets/contacts.toml
[gitsheet]
root = 'contacts'
path = '${{ handle }}'

[gitsheet.schema]
type = 'object'
required = ['handle', 'name']

$ npx -y gitsheets upsert contacts '{"handle": "ada", "name": "Ada Lovelace"}'

$ git show HEAD --stat --oneline
f3a91c2 contacts upsert ada
 contacts/ada.toml | 2 ++
```

A sheet can also say what to call a record when a person is looking, in the same
template syntax: `title = '${{ name }}'`. `--title` then shows `Ada Lovelace`
beside `ada` in listings, diffs and reports, and an editor can title a draft in
the browser with the same engine ([record titles](https://jarvusinnovations.github.io/gitsheets/titles/)).

A record is a file. A change is a commit. Everything git can do with commits
(blame, revert, branch, push, diff, sign) now applies to your data — and
gitsheets knows the files are records: two branches of a data repo merge
field by field with canonical output, and a service can take in commits that
other writers pushed without stopping.

The records do not have to live on the branch you check out: bind a project
to a data branch (`--branch data`) or to a data submodule whose pointer each
code commit pins, and no working tree of records ever drifts from the ref.
Partitioned sheets (`${{ postedAt: YYYY/MM }}`) can carry committed
**rollups** — per-partition aggregates regenerated in the same commit as the
records that changed them, stamped with the partition's tree id so a stale one
is one hash compare away.

## What people run on it

- **An application datastore.** [codeforphilly.org's rebuild](https://github.com/CodeForPhilly/codeforphilly-ng)
  uses gitsheets as its only public datastore: about 32,000 person records,
  where every mutating HTTP request becomes one commit authored as the acting
  user. The audit system is `git log`.
- **Operational databanks.** Inventories and worklists that used to rot in
  spreadsheets, tracked as schema-validated records where every decision is a
  reviewable commit.
- **AI evaluation corpora.** Agents and models write verdicts as records
  (keyed by subject and evaluator), one commit per pass, and nothing acts on a
  verdict until a human has read the diff. The schema rejects malformed model
  output at write time.
- **Mirrors of external systems.** Extract an API into records on an import
  branch, fix and review in git where diffs are free, merge it record-by-record
  (`git sheet merge import`), then load only the deltas back.

## Getting started

### The library

```console
npm install gitsheets        # Node >= 22; prebuilt engine, no Rust toolchain
```

```typescript
import { openRepo } from 'gitsheets';

const repo = await openRepo({ gitDir: 'data/.git' });

await repo.transact(
  { message: 'contacts upsert ada', author: { name: 'Ada', email: 'ada@example.org' } },
  async (tx) => {
    await tx.sheet('contacts').upsert({ handle: 'ada', name: 'Ada Lovelace' });
  },
);
```

One handler, one commit, committed only on success. `openStore` layers typed
sheets on top with Standard Schema validators (Zod, Valibot, ArkType), and a
successful transaction auto-refreshes reads. See
[the docs](https://jarvusinnovations.github.io/gitsheets/) for the API guide.
Published as [`gitsheets`](https://www.npmjs.com/package/gitsheets) on npm; the
agent-facing [`gitsheets-axi`](https://www.npmjs.com/package/gitsheets-axi)
ships separately.

### The CLI

Works in any repo with a `.gitsheets/` config, no install required:

```console
npx -y gitsheets query contacts --filter name='Ada Lovelace'
npx -y gitsheets read contacts ada
npx -y gitsheets normalize contacts
npx -y gitsheets aggregate contacts --agg n=count --group-by name
npx -y gitsheets --branch data query contacts     # records on a branch you never check out
npx -y gitsheets rollup ledger-monthly --check    # are the committed rollups fresh?
```

Installed globally it also mounts as a git subcommand: `git sheet query …`.

### For AI agents: gitsheets-axi

`gitsheets-axi` is the same store behind a CLI designed for agents: compact
token-efficient output, schemas surfaced with every listing, and bulk
operations (upsert, patch, delete) that land as single reviewable commits.

```console
npx -y gitsheets-axi sheets            # what's here, with schemas
npx -y gitsheets-axi query contacts --group-by name
jq -c '.[]' import.json | npx -y gitsheets-axi upsert contacts   # one commit
```

An agent working in a gitsheets repo can be given real write access: the
schema gates every write and the history makes every action reversible.

### The agent skill

For Claude Code and compatible harnesses, an installable skill teaches the
agent the config grammar, the API, and the axi tool, with session hooks that
surface your sheets at startup:

```console
npx skills add JarvusInnovations/gitsheets -y --skill gitsheets
```

### Python

```console
pip install gitsheets        # CPython >= 3.9; prebuilt abi3 wheels
```

The [PyPI package](https://pypi.org/project/gitsheets/) runs on the same Rust
core — a write from Python and a write from Node produce byte-identical
commits, proven by cross-binding tests in CI. Surface and scope:
[`rust/gitsheets-py`](rust/gitsheets-py/README.md).

## Sheets as checked interfaces

A sheet can declare that it `implements` named, versioned schema contracts —
JSON Schema documents vendored into the repo in canonical form and composed
into validation on every write, so conformance is enforced by construction. A
system consuming someone else's sheet verifies it mechanically at wiring time:
by content identity (fast, and guaranteed for all future writes) or by
validating the records themselves (works against any sheet ever written).
Cross-system data sharing becomes a checked interface instead of a hopeful
convention. See the
[contracts guide](https://jarvusinnovations.github.io/gitsheets/contracts/).

## What it is not

Every write is a commit, so sustained high write rates are the wrong fit. One
process writes to a repo at a time. Queries are index-assisted scans with
filters, grouping, and counts, not SQL joins. Large media belongs in object
storage, not records. If a conventional database is serving you well, keep it.

## Spec-driven

[`specs/`](specs/) is the source of truth for behavior; start at
[`specs/README.md`](specs/README.md), and read
[`specs/principles.md`](specs/principles.md) for the rules that decide the
cases the specs do not enumerate. The library and CLI live in
[`packages/gitsheets`](packages/gitsheets); the Rust core and bindings live
under [`rust/`](rust/).

## License

[Apache-2.0](LICENSE).
