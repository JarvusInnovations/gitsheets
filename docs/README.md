# gitsheets

A git-backed document store for low-volume, high-touch, human-scale data.

Records are TOML files in a git repo, organized by a per-sheet path template. Every mutation is a commit — the commit log is the audit log. Schemas live alongside the data; validation runs on every write. Branches give you propose-review workflows for free.

```bash
npm install gitsheets
```

Targets Node.js ≥ 22 and Bun ≥ 1. ESM-only. CLI installs as `gitsheets` and `git-sheet`.

## Get started

- **[Quick start](quick-start.md)** — `npm install gitsheets`, declare a sheet, write a record, read it back. ≤ 5 minutes.
- **[Concepts](concepts.md)** — Repository (and its default branch or data submodule), Sheet, Path Template, Transaction, Store, Index, Rollup sheet, Push Daemon. The vocabulary every consumer needs.

## Reference

- **[CLI reference](cli.md)** — `git sheet <command>`, global flags, exit codes.
- **[API reference](api.md)** — public exports + pointers into the per-symbol spec.
- **[`gitsheets-axi`](axi.md)** — the agent-facing companion CLI (TOON output, idempotent mutations, session hooks).
- **[Path templates](path-templates.md)** — syntax, recursive fields, query pruning, invalid-char handling.
- **[Record titles](titles.md)** — what to call a record when showing it to a person, and titling one in a browser.
- **[Validation](validation.md)** — JSON Schema in `.gitsheets/<sheet>.toml`, optional Standard Schema layering.
- **[Record checks](checks.md)** — rules over the fields of one record that a JSON Schema cannot express.
- **[Generated ids](generated-ids.md)** — a `ulid` or a short `microid` filled when a record is created.
- **Sync and merge** — [`repo.sync()`](recipes/production-push-daemon.md#taking-in-other-writers-commits-reposync) takes in other writers' commits under the write lock; [`repo.merge()` / `git sheet merge`](cli.md#gitsheets-merge-theirs) merges two branches record-by-record with canonical output, and `git sheet merge --install-driver` makes plain `git merge` do the same.
- **Headless data** — [records off the checked-out branch](recipes/headless-data.md): `openRepo({ branch })` / `--branch` / `GITSHEETS_BRANCH` / `gitsheets.branch`, or `openRepo({ submodule })` with `git sheet submodule init` for a data submodule whose pointer each code commit pins.
- **Aggregation and rollups** — [`sheet.aggregate()` / `git sheet aggregate`](api.md#aggregation) for ad-hoc counts, sums and folds; [rollup sheets](recipes/rollups.md) for committed per-partition aggregates kept fresh by every gitsheets commit (`git sheet rollup --check`).

## Recipes

- **[Typed sheet with Zod](recipes/typed-sheet-with-zod.md)** — Standard Schema validator threading, type-safe upsert/query.
- **[Request-bound transactions in Fastify](recipes/request-bound-transactions.md)** — one commit per HTTP request, with structured trailers.
- **[Secondary indices](recipes/secondary-indices.md)** — in-memory `findByEmail` / `findByForeignKey` patterns.
- **[Rollups (stored aggregates)](recipes/rollups.md)** — a ledger partitioned by month with committed monthly totals; stamps, `materialize`, `--check` in CI.
- **[Mirroring an outside system, and writing back to it](recipes/mirrors-and-backloading.md)**: a raw mirror branch partitioned by date, reconciled into your own records, with approved changes applied back to the system.
- **[Headless data](recipes/headless-data.md)** — the four layouts for keeping records off the branch you check out, and the git-config / env / flag layering that selects them.
- **[Production push daemon](recipes/production-push-daemon.md)** — backoff config, auth strategies, monitoring.
- **[Markdown CMS pattern](recipes/markdown-cms.md)** — content-typed sheets: records as `.md` with TOML frontmatter; lazy body loading.
- **[Migrating a `[gitsheet.fields]` config](recipes/migrating-config.md)** — pre-v1.0 → v1.0 schema migration.

## Migrating

The [migration guide](migration-guide.md) covers every version step with a behavior change: pre-v1.0 → v1.0, v1.x → v2.0 (the Rust core), and v2.7 → v2.9 (template fields must be schema-required; `injectedFields` removed).

## Where the contracts live

[`specs/`](https://github.com/JarvusInnovations/gitsheets/tree/develop/specs) is the source of truth. The docs you're reading are the consumer-facing tour; the specs are the authoritative API + behavior contract. When in doubt, the spec wins. The decisive rules behind the unspecified cases — the project's principles — are in [`specs/principles.md`](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/principles.md).

## License

Apache-2.0. See [LICENSE](https://github.com/JarvusInnovations/gitsheets/blob/develop/LICENSE).
