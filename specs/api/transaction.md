# API: Transaction

A scope bundling one or more sheet mutations into a single commit.

## Summary

A `Transaction` is the unit of atomicity. Inside a transaction, mutations stage to a private tree built from the parent ref; on success the tree commits and the configured branch advances. On throw, the tree is discarded — no commit, no ref movement.

Transactions are created by `Repository.transact(opts, handler)` and (in typed Store usage) by `Store.transact(opts, handler)`. They are not directly constructible by consumers.

## Lifecycle

```text
1. parent ref resolves      → parentCommitHash
2. private tree built       → copy of parent's tree
3. handler runs             → mutations stage to the private tree
4. handler resolves         → finalize: validate, write tree, commit, update ref
   handler throws           → discard tree, no commit, no ref movement
5. transaction closed       → mutex released
```

## Inside the handler

The handler receives a `tx` object. The Sheet handles obtained from `tx.sheet(name)` are scoped to the transaction's tree — their writes do not become visible to other readers until the transaction commits.

```typescript
await repo.transact({ message: '...' }, async (tx) => {
  const users = tx.sheet('users');
  await users.upsert({ slug: 'jane', email: 'jane@x.org' });

  const audit = tx.sheet('audits');
  await audit.upsert({ action: 'user.create', subject: 'jane' });

  return { created: 'jane' };
});
```

`tx.sheet(name, opts?)` returns a `Sheet` with the same API as the outer `Repository.openSheet(name)` — except all writes route through the transaction's private tree. `opts` accepts `validator?: StandardSchema` (used by [`Store.transact`](store.md) to thread per-sheet validators through to tx scope) and `prefix?: string` (sub-prefix under the sheet's configured root — same shape as `Repository.openSheet({ prefix })`; useful when a multi-tenant request handler opens a transaction and needs every sheet within it scoped to one tenant).

### Raw files: `tx.writeFile(path, content)` / `tx.deleteFile(path)`

A transaction can also stage files that are not records — a sheet config, a vendored contract, a fixture, a README beside the data — so they land in the **same commit** as the record changes they belong with:

```typescript
await repo.transact({ message: 'add the events sheet + seed' }, async (tx) => {
  tx.writeFile('.gitsheets/events.toml', eventsConfigToml);        // string → UTF-8
  tx.writeFile('fixtures/banner.png', pngBytes);                   // Buffer / Uint8Array → raw bytes
  await tx.sheet('events').upsert({ slug: 'launch', title: 'Launch' });
  tx.deleteFile('fixtures/old.csv');                               // true if something was there
});
```

- `path` is **repo-root-relative** (`a/b/c.txt`), never absolute and never `..`; intermediate directories are created. It is independent of `openSheet({ root })` and of any sheet's `root`.
- `content` is a `string` (written as UTF-8) or raw bytes (`Buffer` / `Uint8Array`). `writeFile` returns a `BlobHandle` (`hash`, `read()`) for the written blob and marks the transaction mutated.
- `deleteFile` returns whether a blob existed at `path`; a miss is a no-op that does not mark the transaction mutated.
- **Raw means raw.** Nothing is validated, normalized, or rendered: writing into a sheet's data tree bypasses the sheet entirely. Use `tx.sheet(name)` for records; use these for everything else. The CLI's `init` / `infer` / `migrate-config` / `contracts adopt` / `contracts prune` are built on them.

Both are synchronous: they stage into the private tree and return. The Python binding exposes the same pair (`tx.write_file(path, content: str | bytes) -> str` (the blob hash), `tx.delete_file(path) -> bool`).

## Read isolation

Reads through `tx.sheet(name)` see the transaction's in-flight mutations. Reads outside the transaction (e.g., a concurrent `repo.openSheet(name).queryFirst(...)`) see the *committed* state — the pre-transaction tree — until the transaction commits.

That includes the sheet's **config**: `tx.sheet(name)` loads `.gitsheets/<name>.toml` (and any vendored contracts it declares) from the transaction's private tree, so a config staged earlier in the same transaction with `tx.writeFile` governs that sheet's writes — in an orphan `transact({ parent: null })`, which starts from the empty tree, that is the only place a config can come from. Config is read once, when the transaction first uses the sheet; staging a different config for a sheet the transaction has already used does not reload it.

A transaction-bound query is **pruned by the path template exactly like a committed-ref query** ([behaviors/path-templates.md § Query traversal](../behaviors/path-templates.md#query-traversal)): a filter that supplies path fields reads only the matching subtrees of the private tree, and `withBody: false` skips bodies. It never degrades to listing the whole sheet — a bulk loop of `tx.sheet(name).patch(query, …)` costs one pruned lookup per row, not one full-sheet read per row.

## Commit message + trailers

The commit's message is structured:

```text
<subject>

<optional body>

Trailer-Key: trailer-value
Another-Trailer: another-value
```

- **Subject** = the `message` option (first line).
- **Body** = anything after the first line of `message`.
- **Trailers** = appended per `git interpret-trailers` rules. See [behaviors/transactions.md](../behaviors/transactions.md) for the format.

Trailer keys use HTTP-header style: first letter capitalized, multi-word hyphenated, rest lowercase (`Subject-Id`, `User-Agent`, `Action`). A malformed key or value is `TransactionError` (`trailer_invalid`) before any tree work.

`trailers` is a record (`{ Action: 'tag.merge' }`, one value per key) or an ordered array of `{ key, value }` pairs, which may repeat a key. Either is written in its own order, unchanged ([behaviors/transactions.md § Repeated keys and order](../behaviors/transactions.md#repeated-keys-and-order)):

```typescript
await repo.transact(
  {
    message: '2 changes to people, events',
    trailers: [
      { key: 'Action', value: 'record.write' },
      { key: 'Subject-Type', value: 'people' },
      { key: 'Subject-Id', value: 'jane' },
      { key: 'Subject-Type', value: 'events' },
      { key: 'Subject-Id', value: '2026/meetup' },
    ],
  },
  async (tx) => { /* … */ },
);
// (await repo.readCommit()).trailers deep-equals the array above
```

## Commit shape: additional parents, replace, empty

Three options shape the commit itself rather than its tree. Each is off by default, and a transaction that sets none of them behaves exactly as described above. The rules live in [behaviors/transactions.md](../behaviors/transactions.md); this is the surface.

| Option | Type | Effect |
| --- | --- | --- |
| `alsoParents` | `string[]` | Extra parents after the first, each a commit-ish that must resolve to a commit. A caller uses them to record provenance; gitsheets attaches no behaviour to them ([Additional parents](../behaviors/transactions.md#additional-parents)). In replace mode, replaces the replaced tip's extra parents; `[]` drops them |
| `replace` | `string` | Replace the branch's tip instead of committing on top of it. The value is the tip the caller expects; anything else is `tip_mismatch` and nothing changes. A tip that a remote-tracking ref already contains is `tip_published` ([Replacing the tip](../behaviors/transactions.md#replacing-the-tip)) |
| `allowEmpty` | `boolean` | Commit even when the tree equals the first parent's tree ([Empty commits](../behaviors/transactions.md#empty-commits)) |
| `reconcile` | `string[] \| Record<string, string \| null>` | Source names, each moved to the commit its declared ref names now, or name → commit-ish (`null`: the declared ref; a commit the declared ref reaches; for an undeclared source, the full ref that declares it, written to `.gitsheets/sources/<source>.toml` in this commit). Makes this a reconcile commit: each source that moves gets its commit as an additional parent and a `Reconciled: <source>=<commit id>` trailer; one already there is left out ([behaviors/sources.md § Reconciling](../behaviors/sources.md#reconciling)). An invalid or repeated name, no first parent, a commit equal to the first parent, an undeclared source with no declarable ref, or a commit off the declared channel is `reconcile_invalid`; a commit-ish that does not resolve is `parent_not_found`; a history cut before the current reconcile is `source_history_incomplete` |
| `allowUnresolved` | `boolean` | With `reconcile`: reference issues the moved sources cause, in records this transaction did not write, are returned in the result's `issues` instead of refusing the commit ([behaviors/sources.md](../behaviors/sources.md#when-a-reconcile-would-leave-a-reference-dangling)). Ignored without `reconcile` |

In replace mode the transaction starts from the replaced tip's tree, the new commit takes the tip's first parent, and the ref moves from the old tip to the new commit by compare-and-swap. The result's `replacedCommitHash` names the commit that was replaced (`null` outside replace mode, and on a no-op).

The result also carries `issues` (the reference issues a reconcile with `allowUnresolved` landed with; empty otherwise) and `reconciled` (each source the commit moved, as `{ source, commit }`; empty otherwise).

```typescript
// A heartbeat that rewrites its own last entry while it is still local.
const head = await repo.readCommit();
await repo.transact(
  {
    message: 'cycle 42: in progress',
    trailers: { 'Cycle-Id': '42', State: 'running' },
    replace: head!.hash,
    allowEmpty: true,
  },
  async () => {},
);

// Reconcile a mirrored source, fixing a referrer in the same commit.
await repo.transact(
  { message: 'Reconcile crm', reconcile: { crm: 'refs/remotes/origin/mirror/crm' } },
  async (tx) => { await tx.sheet('accounts').delete('acme-old'); },
);

// Record what this state was built on, as an extra parent.
await repo.transact(
  { message: 'cycle 43: start', alsoParents: [snapshotCommit], allowEmpty: true },
  async () => {},
);
```

## Author and committer

- **Author** = `opts.author` or git config `user.name` / `user.email`.
- **Committer** = `opts.committer` or `opts.author`.
- Both can be omitted entirely if git config is set.

## Concurrency

One open transaction per `Repository` at a time, enforced two ways:

- **Nested** `repo.transact(...)` — calling `repo.transact` from *within* an open transaction's handler (same async context, detected via `AsyncLocalStorage`) throws `TransactionError` (`transaction_in_progress`) immediately. Use `tx.sheet(name)` inside the handler instead of re-opening a transaction.
- **Concurrent-but-independent** `repo.transact(...)` — a call from a *separate* async context while another transaction is open does **not** throw; it **queues** on an in-process mutex and runs after the open one commits or releases. (The Rust core exposes a *throwing* per-repo single-writer slot; the host binding wraps it with this fair queue, so well-behaved concurrent callers serialize rather than fail.) See [behaviors/transactions.md](../behaviors/transactions.md#single-writer-model).

Mutations made *outside* any open transaction (permissive mode) implicitly open and commit a single-mutation transaction; they too contend for the mutex.

In **strict mode** (`repo.requireExplicitTransactions()`), mutations outside `repo.transact(...)` throw `TransactionError` (`transaction_required`).

## Parent ref handling

- If `opts.parent` is a branch name (e.g., `main`), the transaction's parent commit is `main`'s tip at transaction open; on commit, `main` advances to the new commit.
- If `opts.parent` is a commit hash, the transaction commits onto that hash; if `opts.branch` is also set, that branch is updated, provided the new commit descends from its tip ([below](#optsbranch-may-name-an-existing-branch)).
- If neither is set, defaults to the repository's default branch ([behaviors/default-branch.md](../behaviors/default-branch.md)).
- If `opts.parent` is **`null`**, the transaction is an **orphan**: it starts from the empty tree, `parentCommitHash` is `null`, and the commit has no parents — a fresh root for a snapshot, a scrubbed export, or a seed branch. An orphan always commits (there is no parent tree to compare against), even when the handler leaves the tree empty. With `opts.branch`, the branch is **created** pointing at the new root; an orphan refuses to land on a branch that already exists (`TransactionError` `commit_failed` at open — delete the ref or pick another name), because there is no parent to make the move safe. Without `opts.branch`, the result is a detached root commit (`ref: null`) the consumer tags or pushes by hash.

### `opts.branch` may name a branch that does not exist yet

`opts.branch` is the ref to advance on success. When it names a branch other than the parent ref, its tip is captured at open; at commit it must still be there (compare-and-swap, else `TransactionError` `parent_moved`) — or **absent**, at open and still at commit, in which case the branch is created. So `transact({ parent: 'main', branch: 'review/batch-7' }, …)` forks a new branch from `main` in one call, with `main` left where it was. A branch that is also the parent ref keeps the `parent_moved` check described below.

### `opts.branch` may name an existing branch

An existing `opts.branch` other than the parent ref moves only if the new commit descends from its tip: the tip is the parent, an ancestor of the parent, or contained in one of the commit's other parents. Otherwise the transaction throws `TransactionError` (`parent_moved`) at open, before the handler runs. `transact({ parent: checkedTip, branch: 'main' }, …)` is therefore a compare-and-swap that can never drop a commit from `main`. See [behaviors/transactions.md § Moving another branch](../behaviors/transactions.md#moving-another-branch).

If the parent ref moves between transaction open and commit (a separate process committed), the transaction throws `TransactionError` (`parent_moved`). The handler's tree changes are discarded.

## No-op detection

`finalize` skips the commit entirely when the resulting tree-hash matches the parent commit's tree-hash:

```text
new_tree_hash := await workspace.root.write()
if parentCommitHash !== null and (parentCommitHash^{tree}) === new_tree_hash:
    return { value, commitHash: null, treeHash: null, ref: null, parentCommitHash }
```

Two conditions must both hold to detect the no-op:

1. **A parent commit exists.** On a fresh repo (`parentCommitHash === null`), an initial commit IS produced even if the tree is empty — there's no parent tree to compare against. This is intentional: an initial commit is a meaningful event the consumer asked for.
2. **The resulting tree hash equals the parent's tree hash.** This is the canonical git-native "did anything actually change?" check, computed in O(tree-depth) by `git rev-parse <commit>^{tree}`.

When both conditions hold, the return shape matches the existing `!anyMutation` short-circuit (`commitHash: null`, `treeHash: null`, `ref: null`). Consumers detect a no-op via `result.commitHash === null`.

In replace mode the parent in this comparison is the **new** first parent (the replaced tip's first parent), and the `anyMutation` short-circuit is not used. With `allowEmpty: true` neither check runs.

**This means the following all produce no commit:**

- `upsert(record)` where the record's canonical bytes match the existing blob
- `clear()` + re-`upsert` from a snapshot whose data is unchanged from the parent's
- `delete(path)` + `upsert` of an identical record at the same path
- An explicit `tx.markMutated()` call that isn't accompanied by an actual tree mutation

The last bullet is a behavior change from v1.3.0, where `markMutated()` alone forced a commit. Real consumers of `markMutated` (internal callers like `upsert`/`delete`/`setAttachments`) always pair it with an actual mutation, so this isn't expected to break anyone. Consumers who genuinely want an empty commit pass `allowEmpty: true` ([Commit shape](#commit-shape-additional-parents-replace-empty)), which skips both no-op checks.

## Rollup pass

When the repository declares rollup sheets, `finalize` runs a **rollup pass** before writing the commit: every partition the transaction touched in a rollup's source sheet has its rollup record regenerated and staged into the same tree, so the records and their aggregates land in one commit. An `AggregationError` in the pass aborts the commit with nothing moved, like a `ValidationError`. A transaction that touches no rollup source (and no `.gitsheets/` config) stages nothing extra. Rollup sheets themselves are read-only inside the handler: `tx.sheet('<rollup>').upsert(…)` (and the other writers) throw `TransactionError` (`sheet_derived`). See [behaviors/transactions.md § Rollup pass](../behaviors/transactions.md#rollup-pass) and [behaviors/rollups.md § Maintenance at commit](../behaviors/rollups.md#maintenance-at-commit).

## Permissive mode

Standalone mutations (mutations called without an enclosing `repo.transact`) auto-open a transaction with a generated message:

```text
<sheet> upsert <path>
```

or `<sheet> delete <path>`, etc. The author defaults to git config. The branch defaults to the repository's default branch ([behaviors/default-branch.md](../behaviors/default-branch.md)).

This makes simple scripts ergonomic. For request-bound workflows, consumers should call `repo.transact` explicitly to control the message/author/trailers.

## Hooks

None in v1.0. Pre-commit and post-commit hook points are deliberately not exposed — the API can grow them later without breaking existing callers.

## Examples

### Single-sheet write

```typescript
const { value, commitHash } = await repo.transact(
  {
    parent: 'main',
    author: { name: 'Jane Doe', email: 'jane@x.org' },
    message: 'janedoe: POST /api/users\n\nCreated by sign-up flow',
    trailers: { Action: 'user.create', 'Subject-Slug': 'janedoe' },
  },
  async (tx) => {
    return tx.sheet('users').upsert({ slug: 'janedoe', email: 'jane@x.org' });
  }
);
```

### Multi-sheet atomic write

```typescript
await repo.transact(
  { message: 'admin: project.delete squadquest' },
  async (tx) => {
    await tx.sheet('projects').delete({ slug: 'squadquest' });
    for await (const m of tx.sheet('memberships').query({ projectSlug: 'squadquest' })) {
      await tx.sheet('memberships').delete(m);
    }
  }
);
```

### Strict mode

```typescript
repo.requireExplicitTransactions();

await sheet.upsert({ ... });          // throws TransactionError: transaction_required

await repo.transact({ message: '...' }, async (tx) => {
  await tx.sheet('users').upsert({ ... });  // ok
});
```

## Errors

| Class | Code | When |
| --- | --- | --- |
| `TransactionError` | `transaction_in_progress` | Nested `repo.transact` inside an open transaction's handler (independent-context calls queue instead — see [Concurrency](#concurrency)) |
| `TransactionError` | `transaction_required` | Mutation outside a transaction in strict mode |
| `TransactionError` | `parent_moved` | Optimistic-concurrency conflict at commit (the parent ref, or an `opts.branch` other than it, moved since open); or, at open, an existing `opts.branch` whose tip the new commit would not descend from |
| `TransactionError` | `commit_failed` | `git commit-tree` / `update-ref` returned non-zero |
| `TransactionError` | `trailer_invalid` | A malformed trailer key/value was rejected at option-normalization time (HTTP-header-style key, string value with no newlines). Was `commit_failed` before this release ([errors.md](errors.md#malformed-trailers-were-commit_failed)) |
| `RefError` | `ref_not_found` | `opts.parent` is a branch name that doesn't exist |
| `RefError` | `parent_not_found` | An `alsoParents` entry does not resolve to a commit in the repository |
| `TransactionError` | `commit_failed` | `opts.parent: null` with an `opts.branch` that already exists (an orphan only creates a branch); or, at open, an invalid combination: `alsoParents` with `parent: null`, an `alsoParents` entry equal to the first parent or repeated, `replace` with `parent: null`, a commit-hash `parent`, or an `opts.branch` other than the parent ref |
| `TransactionError` | `tip_mismatch` | `replace`: the ref's tip is not the expected commit (at open, or a move before the compare-and-swap at commit); also when `replace` does not resolve or the branch is unborn. Carries `expected` and `actual`. Replaces `parent_moved` in replace mode |
| `TransactionError` | `tip_published` | `replace`: the tip is reachable from a remote-tracking ref (`refs/remotes/**`), checked at open and at commit |
| `TransactionError` | `lock_held` | `repo.transact` (or a permissive-mode write) from inside a `repo.withLock` callback, or a nested `withLock` / `sync` / `merge` from inside a handler — the write lock is not reentrant |
| `TransactionError` | `transaction_closed` | `tx.sheet(…)`, `tx.writeFile`, or `tx.deleteFile` on a `Transaction` captured past its handler (already finalized or discarded) |
| `TransactionError` | `sheet_derived` | A write (`upsert`, `delete`, `patch`, `clear`, attachment writers) to a rollup sheet through `tx.sheet(name)` |
| `TransactionError` | `pointer_stage_failed` | Submodule mode with `stagePointer: true`: the commit **landed** (`err.commitHash`) but the superproject's index could not be updated — do not retry ([behaviors/default-branch.md](../behaviors/default-branch.md#submodule-mode)) |
| `AggregationError` | `aggregation_failed` | The [rollup pass](#rollup-pass) could not compute an aggregate for a touched partition; the commit is aborted and no ref moves |
| (any) | (any) | Errors thrown by the handler propagate out after tree discard |

## Coordinates with

- [api/repository.md](repository.md)
- [api/sheet.md](sheet.md)
- [api/store.md](store.md)
- [api/errors.md](errors.md)
- [behaviors/transactions.md](../behaviors/transactions.md)
