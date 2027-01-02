# Concepts

The vocabulary every consumer needs. Read this before the API reference or recipes.

## Repository

A git repository that contains gitsheets-managed data. Opened with `openRepo({ gitDir? })`. The library reads and writes git objects through its Rust core (gitoxide), shelling out to `git` only for push, fetch, and a few porcelain operations.

A repository can contain ordinary code, docs, or anything else — gitsheets only cares about paths under `.gitsheets/` (sheet configs) and the data paths each sheet declares.

```typescript
import { openRepo } from 'gitsheets';

const repo = await openRepo();                            // discovered from cwd
const repo = await openRepo({ gitDir: '/path/to/.git' }); // explicit
```

Fresh repositories (no commits yet) are supported.

Every repository is bound to a **default branch** — the branch its sheets read, its transactions commit to, and `sync` / the push daemon / `merge` target. By default that is `HEAD`'s branch. Two bindings keep records **off the branch you check out**, so no working tree of records can drift from the ref:

```typescript
const repo = await openRepo({ branch: 'data' });      // an orphan data branch, or a bare data clone's branch
const repo = await openRepo({ submodule: 'data' });   // a data submodule: its HEAD is the superproject's managed pointer
```

Both resolve like any git setting — option, then `GITSHEETS_BRANCH` / `GITSHEETS_SUBMODULE`, then `gitsheets.branch` / `gitsheets.submodule` in git config — and the CLIs take `--branch` / `--submodule`. See the [headless data recipe](recipes/headless-data.md).

## Sheet

A typed collection of records, declared by a TOML file at `.gitsheets/<name>.toml`. Each sheet has:

- A **name** — the basename of its config file
- A **root path** — directory under which the sheet's records live (default: `.`)
- A **path template** — how a record maps to a file path
- An optional **JSON Schema** — the persisted shape contract
- Optional **[record checks](checks.md)** — expressions over one record that must hold
- Optional **[generated ids](generated-ids.md)** — fields filled when a record is created
- Optional **canonical normalization rules** for array-field sorting

A repository may declare many sheets. They share the repo but are otherwise independent.

```toml
# .gitsheets/users.toml
[gitsheet]
root = 'users'
path = '${{ slug }}'

[gitsheet.schema]
type = 'object'
required = ['slug', 'email']

[gitsheet.schema.properties.slug]
type = 'string'
pattern = '^[a-z0-9-]+$'

[gitsheet.schema.properties.email]
type = 'string'
format = 'email'
```

A sheet opened with `{ ref }` (`repo.openSheet('users', { ref: 'staging' })`, or a whole `openStore(repo, { ref })`) is **pinned**: it reads the tree that ref resolved to at open, is left alone by auto-refresh and `repo.refresh()`, re-resolves its ref only on its own `refresh()`, and rejects writes. Operator tooling reads another branch's records this way without moving `HEAD`.

## Record

A single TOML document stored under the sheet's root, at the path rendered from the sheet's path template against the record's fields.

Records are validated on every write — first against the persisted JSON Schema and [record checks](checks.md), then against any consumer-supplied Standard Schema validator.

Records carry implicit annotations gitsheets attaches at read time (sheet name, source path) — accessed via well-known Symbols (`RECORD_SHEET_KEY`, `RECORD_PATH_KEY`) so they don't collide with the record's own fields.

## Path Template

A small DSL for "where does this record live in the tree, and how do queries prune the search."

```text
${{ field }}                # bare field reference
${{ expression }}           # JS expression evaluated against the record
${{ field/** }}             # recursive field — value may contain `/`
literal-text-${{ field }}   # literal text attached to an expression
${{ a }}/${{ b }}           # path segments separated by `/`
```

Path templates serve two roles:

1. **Where to write** — gitsheets renders the template against a record to determine its file path.
2. **How to query efficiently** — when a query includes the path template's fields, gitsheets walks only matching subtrees instead of every record.

See [path templates](path-templates.md) for full syntax and the query pruning algorithm.

## Transaction

A scope that bundles one or more sheet mutations into a single commit. Opens against a parent ref, runs a handler that performs mutations, commits on success (no commit on throw).

A transaction carries an **author**, **committer**, **commit message**, and **trailers** (git-style key/value metadata). Trailers are a record, one value per key, or an ordered array of `{ key, value }` pairs that may repeat a key, so one commit can name each record it changes; either is written in its own order and `repo.readCommit()` returns them the same way.

```typescript
const result = await repo.transact(
  {
    parent: 'main',                    // ref name or commit hash; default: HEAD; null = orphan root commit
    author: { name, email },           // default: git config
    message: 'janedoe: POST /api/users',
    trailers: { Action: 'user.create', 'Subject-Slug': 'janedoe' },
  },
  async (tx) => {
    await tx.sheet('users').upsert({ slug: 'janedoe', email: 'jane@x.org' });
    await tx.sheet('audits').upsert({ action: 'user.create', subject: 'janedoe' });
    tx.writeFile('.gitsheets/audits.toml', updatedConfigToml); // non-record files ride in the same commit
    return { ok: true };
  },
);
// result: { value, commitHash, treeHash, ref, parentCommitHash }
```

`tx.writeFile(path, content)` / `tx.deleteFile(path)` stage raw files (a sheet config, a vendored contract, a fixture) beside record changes, unvalidated and unnormalized. `parent: null` opens an **orphan** root commit — empty starting tree, no parents — for snapshots and scrubbed exports; `branch` may name a branch that does not exist yet and it is created. An existing `branch` moves only to a commit that descends from its tip; anything else is `TransactionError` (`parent_moved`), so a stale `parent` hash never drops commits.

**Mutations outside a transaction** (permissive mode, the default) implicitly open and commit a single-mutation transaction with an auto-generated message. The transaction model is the same either way; only the explicit-vs-implicit framing differs.

**Strict mode** (`repo.requireExplicitTransactions()`) flips the default: standalone `Sheet.upsert` / `delete` / `patch` throws `TransactionError('transaction_required')`. Useful when you want every write to carry intentional metadata.

## Store

A top-level typed wrapper that auto-discovers sheets and binds them to consumer-supplied [Standard Schema](https://standardschema.dev) validators (Zod, Valibot, ArkType, Effect Schema, ...).

```typescript
import { openRepo, openStore } from 'gitsheets';
import { z } from 'zod';

const UserSchema = z.object({
  slug: z.string(),
  email: z.string().email(),
  fullName: z.string().optional(),
});

const repo = await openRepo();
const store = await openStore(repo, {
  validators: { users: UserSchema },
});

// fully typed against z.infer<typeof UserSchema>
const jane = await store.users.queryFirst({ slug: 'janedoe' });
// jane is User | undefined

await store.transact({ message: '...' }, async (tx) => {
  await tx.users.upsert({ slug: 'jane', email: 'jane@x.org' });
});
```

`Store` is sugar around `Repository.openSheets()` + `Repository.transact()` with TypeScript-level sheet-name + record-shape inference. Sheets not in the `validators` map are accessible via `repo.openSheet(name)` — they fall outside the typed `Store` surface.

## Index

An in-memory secondary index on a sheet, keyed by a function the consumer supplies. Lazy by default (built on first lookup), with an eager opt-in.

```typescript
sheet.defineIndex('byEmail', { unique: true }, (record) => record.email.toLowerCase());

const jane = await sheet.findByIndex('byEmail', 'jane@example.com');
```

Indices are **not persisted** — they live in process memory, invalidate on `upsert` / `delete` (same instance) or on out-of-band ref movement, and rebuild on demand.

Use indices for "find by email" / "find all memberships for this person" — access paths the path template can't serve in the dominant direction.

## Rollup sheet

A **derived, read-only** sheet declared with `[gitsheet.rollup]`: one record per partition of a source sheet (a year, a month, a domain, or the whole sheet) holding aggregates — counts, sums, extremes, distinct values, or a deterministic `reduce`. gitsheets commits them in the same commit as the record changes that move them and stamps each with the source partition's git tree id, so a stale one is a single hash comparison away and reads recompute it on the fly. Unlike an [index](#index), a rollup is persisted. See the [rollups recipe](recipes/rollups.md).

## Push Daemon

An optional, library-side background task that pushes new commits to a configured git remote with retry and exponential backoff. **Push-only — never pulls.**

```typescript
const daemon = await repo.startPushDaemon({
  remote: 'origin',
  backoff: 'exponential',
  maxRetries: Infinity,
});

daemon.on('push',  ({ commit, durationMs }) => log.info({ commit, durationMs }));
daemon.on('error', ({ commit, err, attempt, reason }) => log.warn({ err, attempt, reason }));
daemon.on('retry', ({ commit, attempt, nextDelayMs, reason }) => log.info({ attempt, nextDelayMs, reason }));

// ... later, at shutdown:
await daemon.stop({ timeoutMs: 30_000 });
```

A consumer process that writes to gitsheets is the **single writer**. A daemon that pulled on its own schedule would move the branch under open transactions; that's why the daemon is push-only. Incorporating changes from elsewhere is the explicit, consumer-invoked **`repo.sync()`**: fetch, then fast-forward / replay local commits onto the remote tip / preserve local history on a `conflicts/<timestamp>` branch — all under the write lock, with live sheets rebound afterwards. Call it at boot, from a webhook, or on a timer.

**Non-fast-forward rejections are terminal.** When the remote has work the local doesn't (someone else pushed a divergent commit), the daemon emits one `error` event with `reason: 'non-fast-forward'` and stops retrying that batch — `daemon.status().lastError.reason` carries the same value. A force-push would resolve the symptom but is never the right move; consumer intervention is required (stop, reconcile, restart). Subsequent commits still trigger fresh push attempts and produce their own classified errors.

**Startup-backlog check.** When a daemon starts, it fetches the configured remote and runs `git rev-list --count <remote>/<branch>..<branch>` — any commits the remote doesn't have are queued immediately. This lets a restarted daemon catch up on a backlog that accumulated while it was down, without needing a new `repo.transact` to nudge it.

See the [production push daemon recipe](recipes/production-push-daemon.md) for auth strategies and monitoring patterns.

## Validation

Two stacked layers run on every write, in order:

1. **JSON Schema** (persisted in `.gitsheets/<sheet>.toml`) — the shape contract that travels with the repo.
2. **Standard Schema** (consumer-supplied, optional) — richer validation: branded types, refinements, transforms.

Failure at either layer throws `ValidationError` with a structured `issues` array. The `source` field on each issue identifies which layer raised it.

The Standard Schema layer can **transform** the record (lower-casing, defaulting, parsing) — the transformed value is what gets normalized + written.

See [validation](validation.md) for the full pipeline.

## Contract

A named, versioned, **immutable** JSON Schema document a sheet declares it `implements`. The document is vendored into the repo (canonical TOML under `.gitsheets/contracts/`) and composed into the sheet's write-time validation via `allOf` — so every record the sheet ever commits conforms, by construction. A consumer holding the same document verifies the sheet mechanically: by content identity (fast; guarantees future writes too) or by validating the records themselves (works against any sheet; guarantees the present). The unit of cross-system sheet interoperability.

```toml
[gitsheet]
root = 'meals'
path = '${{ slug }}'
implements = ['gitsheets.io/meals/v1']
```

See the [contracts guide](contracts.md).

## Content-typed sheets (markdown / mdx)

A sheet's `[gitsheet.format]` block can switch its on-disk storage from
`.toml` to `.md` files with TOML frontmatter and a designated body field.
Useful when the records *are* documents — blog posts, knowledge-base
entries, docs — and you want editor affordances (markdown highlighting,
preview, lint) on the body rather than a triple-quoted string inside TOML.

```toml
# .gitsheets/posts.toml
[gitsheet]
root = 'posts'
path = '${{ slug }}'

[gitsheet.format]
type = 'markdown'      # 'mdx' for .mdx files (same parser, different ext)
body = 'body'          # the field that becomes the file body
```

A record like `{slug: 'hello', title: 'Hi', body: '# Hello\n\nWorld'}`
lands on disk as `posts/hello.md`:

```markdown
+++
slug = "hello"
title = "Hi"
+++

# Hello

World
```

Frontmatter is canonical TOML (deep-sorted, byte-stable). The body is
normalized through `markdownlint --fix` on write — the default rules
with line-length and first-line-H1 turned off; consumers can override
via `[gitsheet.format.markdownlint]` or disable entirely with
`markdownlint = false`.

For bulk metadata queries (filtering, indexing, reporting), the body is
lazily loadable — `sheet.query({}, { withBody: false })` skips body bytes
entirely, and `await sheet.loadBody(record)` hydrates one when needed.
Index builds always use body-less reads.

See [content-typed records (spec)](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/behaviors/content-types.md)
and the [Markdown CMS recipe](recipes/markdown-cms.md).

## Canonical normalization

Independent of validation: rules that affect *how the record's bytes are written* so logically-equal records produce byte-identical TOML.

- **Object keys** are alphabetically sorted (deep)
- **Array fields** may declare a `sort` rule to enforce element order before write

Determinism makes git diffs meaningful and enables hash-based caching.

## Attachment

A binary blob colocated with a record. Stored at `<recordPath>/<attachmentName>` — e.g., a record at `users/jane.toml` may have an attachment at `users/jane/avatar.jpg`.

```typescript
await sheet.setAttachment(record, 'avatar.jpg', blob);
const avatarBlob = await sheet.getAttachment(record, 'avatar.jpg');

// Every handle carries the blob's metadata (v2.8+):
avatarBlob.hash;   // for an ETag
avatarBlob.size;   // bytes, from the object header — for Content-Length
avatarBlob.stream().pipe(res);  // Readable: one in-core chunk up to 1 MiB, piped from git above that

// Iterator surface (v1.1):
for await (const { name, mimeType, blob } of sheet.attachments(record)) {
  const buf = await blob.read();   // Buffer
}

// Explicit removal (v1.1):
await sheet.deleteAttachment(record, 'avatar.jpg');  // throws NotFoundError if missing
await sheet.deleteAttachments(record);               // idempotent — removes the whole dir
```

Attachments are first-class: included in tree commits, deleted with their record (cascade-on-record-delete), **moved with their record when an upsert renames it** (load the record, change its key field, upsert the same object — a `delete` followed by an `upsert` is not a rename and loses them), accessible per-record via `sheet.getAttachments(record)` (blob map) or the `sheet.attachments(record)` iterator (`{name, mimeType, blob}` with `.read()` / `.stream()`). The iterator's `mimeType` is inferred from the filename extension, defaulting to `application/octet-stream`. By key path without loading the record: `repo.readBlob(ref, 'users/jane/avatar.jpg')`.

A sheet may set an **attachment policy** in its config, `[gitsheet.attachments]` with `maxSize`, `types`, `maxCount` and optionally `metadata`. Every attachment write is then checked: the type by the name's extension and the file's first bytes, the size, and how many attachments a write leaves the record with. A refused write stages nothing. Unless the policy says `metadata = 'keep'`, each attachment's metadata (Exif and GPS, XMP, comments, thumbnails, trailing data) is also stripped before it is stored, without re-encoding the image and keeping its orientation. Without the table there are no limits and nothing is stripped.

## Merging branches of a data repo

A plain `git merge` of record files merges lines, so each side's serialization survives and a merged repo can carry a mix no single gitsheets version would write. `repo.merge({ theirs })` (and `git sheet merge <branch>`) merges **records**: every record file changed on both sides since the merge base is field-merged from the parsed records and written in canonical form; delete/modify and field conflicts follow `prefer: 'ours' | 'theirs'` or are reported with nothing written. A merge that would leave a [reference](references.md) dangling is refused, as a transaction would be. `fastForward: false` (`--no-ff`) always writes a merge commit, which can carry a message and `trailers` like a transaction's. A git merge driver (`git sheet merge-driver`) gives a plain `git merge` the same record-level behavior. See [`specs/behaviors/merge.md`](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/behaviors/merge.md).

## Commits as audit log

There is no separate audit table. Every mutation produces a commit with author, committer, timestamp, full diff, message, and structured trailers. Queries an audit table would serve are answered by `git log --grep` / `--author` / `-- <path>/`.

```bash
# Every mutation that touched users/jane.toml
git log -- users/jane.toml

# Every commit with Action=user.create trailer
git log --grep='^Action: user.create$'

# Every commit by a specific actor
git log --author=jane@x.org
```

This isn't a feature gitsheets builds — it's the *substrate* gitsheets sits on. But trailer conventions exist so the commit log itself stays queryable.

## See also

- [`specs/concepts.md`](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/concepts.md) — the authoritative version of this page
- [API reference](api.md)
- [CLI reference](cli.md)
- The [recipes](README.md#recipes) for concrete consumer-level examples
- [Headless data](recipes/headless-data.md) — default branch and submodule mode in practice
- [Rollups](recipes/rollups.md) — stored per-partition aggregates
