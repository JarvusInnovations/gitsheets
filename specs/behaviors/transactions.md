# Behavior: Transactions

## Rule

A **transaction** scopes a set of mutations to one commit. The mutations stage into a private tree built from a parent ref. On success the tree is finalized into a commit and the configured branch advances. On failure (handler throws) the tree is discarded — no commit, no ref movement.

## Applies To

- [api/transaction.md](../api/transaction.md) — the `Transaction` class itself
- [api/repository.md](../api/repository.md) — `repo.transact(opts, handler)`
- [api/store.md](../api/store.md) — `store.transact(opts, handler)`
- [api/sheet.md](../api/sheet.md) — `Sheet.upsert` / `delete` / `patch` (in permissive mode, auto-opens a transaction)

## Single-writer model

One open transaction per `Repository` at a time, serialized by an in-process mutex. (The Rust core exposes a *throwing* per-repo single-writer slot; the host binding wraps it with the fair queue below — queueing is a host concern.)

| Scenario | Behavior |
| --- | --- |
| Two concurrent `repo.transact` calls from independent async contexts | Second waits on the mutex; runs after the first commits or releases. |
| **Nested** `repo.transact` — opening one inside another's handler (same async context) | Throws `TransactionError` (`transaction_in_progress`) immediately; it does not queue. Use `tx.sheet(name)` inside the handler instead. |
| Concurrent `repo.transact` *and* a permissive-mode `Sheet.upsert` outside a transaction | The permissive `upsert` opens its own transaction, contends for the same mutex. |
| Same-process concurrent reads | Reads don't take the mutex. They see the *committed* state (pre-transaction tree). After a successful commit, standing sheets rebind to the new tree — see [freshness.md](freshness.md). |
| `repo.withLock(fn)` from an independent async context | Contends FIFO for the same mutex as transactions; `fn` runs alone. See [api/repository.md](../api/repository.md#repowithlockfn). |
| `repo.withLock` inside a transaction handler, `repo.transact` (or a permissive-mode mutation) inside a `withLock` callback, or `withLock` inside `withLock` | Throws `TransactionError` (`lock_held`) immediately — the lock is not reentrant, and queueing would self-deadlock. |

**The write lock is exposed.** `repo.withLock(fn)` runs consumer code under the same mutex, so out-of-band git operations (external fetch + ref reset, hot-reload re-opens, raw plumbing) serialize against transactions without a parallel consumer-maintained lock ([#236](https://github.com/JarvusInnovations/gitsheets/issues/236)).

Multi-process / multi-host writers are explicitly out of scope. If another process commits to the same ref while a transaction is open, the transaction throws `TransactionError` (`parent_moved`) when it tries to commit. Detection is via comparing the parent ref's commit hash at transaction open vs. at commit.

## Commit-on-success-only

```text
handler resolves successfully + resulting tree differs from parent's tree
  → finalize: write tree, commit, update ref
  → resolve { value, commitHash, treeHash, ref, parentCommitHash }

handler resolves successfully but resulting tree matches parent's tree
  → no commit produced (tree-hash equality check)
  → resolve { value, commitHash: null, treeHash: null, ref: null, parentCommitHash }

handler resolves successfully but no mutating methods were called
  → no commit produced (anyMutation flag short-circuit)
  → resolve { value, commitHash: null, treeHash: null, ref: null, parentCommitHash }

handler resolves successfully, nothing changed, but `allowEmpty: true`
  → finalize anyway: an empty commit carrying the message, trailers, and parents
  → resolve { value, commitHash, treeHash, ref, parentCommitHash }

handler throws
  → tree discarded, no commit, no ref movement
  → throw propagates out of `repo.transact`
  → mutex released
```

This differs from the [pre-v1.0 PR #38 prototype](https://github.com/JarvusInnovations/gitsheets/pull/38), which committed unconditionally when `save()` was called. The commit-on-success-only rule is a hard requirement for production use — a half-applied mutation in the log is worse than no log entry.

**Two short-circuit paths, same return shape.** The library tracks an `anyMutation` flag as a cheap heuristic (set by `upsert`/`delete`/`clear`/etc.), but that flag is an over-approximation. The authoritative no-op signal is tree-hash equality with the parent: after `workspace.root.write()` produces the resulting tree hash, it's compared to `parentCommitHash^{tree}`. A match means semantically nothing changed, and the same `{ commitHash: null, ... }` return path fires. See [api/transaction.md#no-op-detection](../api/transaction.md#no-op-detection) for examples (re-upsert of byte-identical record; `clear()` + re-upsert of unchanged snapshot data; etc.). On a fresh repo (no parent), no tree-hash comparison is possible — an initial commit IS produced even when the tree is empty.

Both short-circuits are skipped when the caller opts in with `allowEmpty: true` ([Empty commits](#empty-commits)). In [replace mode](#replacing-the-tip) the `anyMutation` short-circuit is skipped as well, because its premise (the starting tree is the parent's tree) does not hold there.

### Generated ids

A record created in a transaction has its [generated ids](generated-ids.md) filled when it is staged, not at commit, and their paths are compared with the transaction's own tree. So two records created in one transaction never share a path, and a handler can use the id (`(await tx.sheet('notes').upsert(note)).record.id`) in the records it writes next.

### Rollup pass

Before a transaction's tree is committed, gitsheets regenerates the rollup records ([rollups.md](rollups.md)) of every partition the transaction changed in any rollup's source sheet, staging them into the same tree. The records and their aggregates land in one commit; a `AggregationError` aborts it like a `ValidationError` would. A transaction that touches no rollup source stages nothing extra.

"Changed" is always measured against the new commit's **first parent**. [Additional parents](#additional-parents) never feed the pass. In [replace mode](#replacing-the-tip) the pass also regenerates every partition the replaced commit changed relative to that same first parent, so a replacement that reverts part of the replaced commit's work does not inherit a rollup computed from records that are no longer there.

### Reference pass

After the rollup pass, and before the tree is written, gitsheets checks the [references](references.md) the transaction could have broken: every reference held by a record it wrote must resolve in the resulting tree, and every target it removed or re-identified must no longer be referenced. A failure is `ValidationError` (`reference_unresolved`) and aborts the commit like any other: no commit, no ref movement. A tree in which no sheet declares a reference costs one scan of the sheet configs. As with the rollup pass, "removed" and "written" are measured against the new commit's **first parent**; in [replace mode](#replacing-the-tip) that is the replaced tip's first parent, so the replaced commit's own changes are checked again.

### Reconciled trailers

A `Reconciled` trailer is written only by `reconcile` (below): caller trailers with that key are refused with `TransactionError` (`reconcile_invalid`), so every such trailer names an actual additional parent. A source file is otherwise an ordinary file: changing its declared ref is an ordinary edit ([sources.md § Changing the declaration](sources.md#changing-the-declaration)).

## Commit message format

```text
<subject line>

<optional body, separated by blank line>

<trailers, separated by blank line>
```

- **Subject** = first line of the `message` option. ≤ 72 chars is convention but not enforced.
- **Body** = anything after the first blank line of `message`, up to the trailers.
- **Trailers** = key/value lines appended per `git interpret-trailers`. Format and conventions below.

## Trailer convention

Trailers are appended at the end of the commit message, parseable by `git interpret-trailers --parse`.

### Format

```text
Subject-Type: project
Subject-Id: 01ab-...
Subject-Slug: squadquest
Action: project.soft-delete
Actor-Slug: chris
Reason: spam policy violation
```

### Naming

HTTP-header style:

- First letter capitalized
- Multi-word keys hyphenated
- Rest lowercase

Examples: `Subject-Type`, `User-Agent`, `Response-Code`. Single-word keys: `Action`, `Reason`, `Host`.

A trailer whose key isn't HTTP-header style, or whose value isn't a single-line string, is rejected up front (at option-normalization time, before any tree work) with `TransactionError` (`trailer_invalid`). See [api/transaction.md#errors](../api/transaction.md#errors).

### Repeated keys and order

A commit may carry the same trailer key more than once, as git's own trailers may: a commit that changes several records names each one, for example a `Subject-Type` / `Subject-Id` pair per record.

The `trailers` option takes either of two shapes:

| Shape | Example | Written |
| --- | --- | --- |
| A record, one value per key | `{ Action: 'person.create', 'Actor-Slug': 'jane' }` | One line per key, in the record's own key order (JavaScript insertion order). A key cannot repeat. This is the shape trailers have always had, and it writes the same bytes it always has |
| An array of `{ key, value }` pairs | `[{ key: 'Subject-Type', value: 'people' }, { key: 'Subject-Id', value: 'jane' }, { key: 'Subject-Type', value: 'events' }, { key: 'Subject-Id', value: '2026/meetup' }]` | One line per pair, in array order. A key may repeat |

The trailer paragraph is written **in exactly the given order**: nothing is sorted, grouped by key, merged or deduplicated, and an empty array writes no trailers (the same as omitting the option). Order matters to a consumer that pairs keys by position (the n-th `Subject-Type` with the n-th `Subject-Id`), and gitsheets keeps it from the option, through the commit, to [`readCommit`](#reading-a-commit-back), which returns the same array. `git interpret-trailers --parse` reads the same lines in the same order. The array is the same shape `readCommit` returns, so a caller can copy a commit's trailers into a new commit unchanged.

Every pair is checked by the rules above, whichever shape it came in: an HTTP-header-style key and a string value with no carriage return or newline. An array entry that is not an object with a string `key` and a string `value`, or a `trailers` value that is neither a record nor an array, is also `trailer_invalid`. Checking happens before any tree work, and the first bad pair fails the whole option.

The same option, with the same shapes and rules, is taken by [`repo.merge`](../api/repository.md#repomergeopts) for the merge commit it writes ([merge.md § Merge commits](merge.md#merge-commits)). The Python binding takes trailers as a list of `(key, value)` tuples, which is already ordered and may repeat a key ([api/python-binding.md](../api/python-binding.md)); a Node array and a Python list with the same pairs write byte-identical commits.

Until this release a malformed trailer was `commit_failed`. It moves to its own code because `commit_failed` tells a caller "nothing landed, a retry may work", and a retry of a malformed trailer never works ([api/errors.md](../api/errors.md#malformed-trailers-were-commit_failed)).

### Trailers from the command line

Both CLIs take trailers as a repeatable `--trailer` flag on every committing command ([api/cli.md](../api/cli.md), [api/axi.md](../api/axi.md)). The flag value is `Key: value` or `Key=value`, split at the first `:` or `=` (a valid key contains neither, so the split is unambiguous); in the `:` form, whitespace after the colon is dropped, as `git interpret-trailers` does. The same key and value rules apply as for the library option. Every flag is written, in command-line order, as the array form above: a key given twice writes two lines (`--trailer 'Subject-Id: a' --trailer 'Subject-Id: b'`). Until this release the human CLI kept only the last value of a repeated key and `gitsheets-axi` refused a repeated key; both now write what they are given, because a repeated key is a fact the commit can carry. Trailers are a per-call option ([principles.md](../principles.md#behave-like-a-first-party-git-extension)): a command flag only, with no `GITSHEETS_*` variable and no git config.

### Semantic vs. request trailers

Trailers serve two purposes — the API doesn't distinguish, but consumers typically use both:

**Semantic** (describes the action):

- `Action` — dotted action name (`project.soft-delete`, `tag.merge`, `account-level.change`)
- `Subject-Type` — entity type affected
- `Subject-Id` — UUID
- `Subject-Slug` — slug
- `Actor-Slug` — actor's slug
- `Actor-Account-Level` — actor's role
- `Reason` — free-form rationale

**Request context** (describes the HTTP request that triggered the commit):

- `Host`
- `Content-Type`
- `User-Agent`
- `User-Ip`
- `Response-Code`

Consumers building request-bound commit lifecycles (one commit per HTTP request) populate both sets. Programmatic / batch consumers typically populate only semantic trailers.

## Author and committer

```typescript
{
  author?: { name: string, email: string },
  committer?: { name: string, email: string }
}
```

Resolution:

1. `opts.author` if provided
2. `opts.committer` falls back to `opts.author` if not provided separately
3. If `opts.author` is omitted, falls back to git config (`user.name`, `user.email`)
4. If git config is also missing, falls back to `Anonymous <anonymous@gitsheets.local>` and logs a warning

## Parent ref handling

- `opts.parent`: ref name, short hash, full commit hash, or **`null`** for an orphan root commit (empty starting tree, no parents, always commits). Default: the repository's default branch ([default-branch.md](default-branch.md); `HEAD`'s branch unless bound otherwise).
- `opts.branch`: ref to update on commit. Default:
  - If `opts.parent` is a branch (e.g., `main`): that same branch
  - If `opts.parent` is a commit hash or `null`: `null` (no ref updated — the commit is "detached")
  - A `branch` that does not exist yet is **created** at commit. An orphan refuses an existing `branch` (`commit_failed` at open).
  - An existing `branch` other than the parent ref must keep its commits: see [Moving another branch](#moving-another-branch).

To "commit onto a feature branch": `opts.parent: 'feature-x'`. To "commit onto a specific commit but not advance any branch": `opts.parent: '01ab2c...'`. To "fork a new branch from main in one commit": `opts.parent: 'main', opts.branch: 'new-branch'`. To "start a fresh history": `opts.parent: null, opts.branch: 'snapshot'`. See [api/transaction.md](../api/transaction.md#parent-ref-handling).

### Moving another branch

When `opts.branch` names an existing branch that is not the parent ref (so always when `opts.parent` is a commit hash), the new commit must **descend from that branch's current tip**. A transaction never takes a commit off a branch.

| The branch's tip | Result |
| --- | --- |
| is the resolved parent | Commits; the branch advances by one commit |
| is an ancestor of the resolved parent | Commits; the branch fast-forwards through the parent to the new commit |
| is contained in an [additional parent](#additional-parents) or a [reconcile](#reconciling-a-source) parent | Commits; the branch's history is kept through that parent |
| anything else: a descendant of the parent, a diverged commit, an unrelated history, or an ancestry that cannot be shown (a shallow clone) | `TransactionError` (`parent_moved`) at open, naming both hashes. The handler does not run and nothing moves |

So `transact({ parent: <commit>, branch })` is safe as a compare-and-swap: a caller that read the tip, ran checks against it, and passes it as `parent` is refused if the branch has moved on since, whether it moved before the transaction opened or while it was open ([Optimistic concurrency](#optimistic-concurrency)). The recovery is the one `parent_moved` always asks for: read the tip again, redo the checks, and write on top of it. Passing the same stale commit again fails again. A caller that needs the tip to be *exactly* its parent, and would not accept a branch that is behind it, compares the two itself before writing.

There is no option to override this. To replace the tip, use [`replace`](#replacing-the-tip); to point a branch somewhere else entirely, use git (`git branch -f`), which says what it does.

## Optimistic concurrency

At transaction open: capture `parentCommitHash = resolveRef(opts.parent)`.

At commit time: re-resolve `opts.parent`. If it has moved:

- The transaction is closed
- `TransactionError` (`parent_moved`) is thrown with both hashes (`expected`, `actual`)
- Tree is discarded
- Consumer can retry by re-opening a transaction (it'll pick up the new parent)

An `opts.branch` other than the parent ref is checked the same way, against its own tip at open: if it has moved, or was absent and now exists, that is also `parent_moved`. (An orphan only ever creates its branch, so a branch that appeared meanwhile is `commit_failed`, as it is at open.) Every ref update is itself a compare-and-swap, creation included, so a writer that lands between this check and the update is refused rather than overwritten.

This catches concurrent commits from outside the API instance — direct git commits, separate gitsheets processes, etc. — at minimal cost.

In [replace mode](#replacing-the-tip) `parent_moved` is never thrown. The branch is checked against the commit the caller said it expected to replace, and any difference, at open or at commit, is `tip_mismatch`. The two codes ask for different recoveries: after `parent_moved` a caller re-opens and writes on top of whatever is there now; after `tip_mismatch` it must not, because it would be replacing a commit it has not seen.

## Additional parents

A transaction may give its commit **additional parents** after the first with `alsoParents: string[]`. Each entry is a commit-ish (hash or ref) that must resolve to a commit already in the repository; the commit is written with parents `[first parent, ...alsoParents]` in that order, recorded as full hashes.

**What a caller means by one.** An additional parent records provenance: "this truth was built on top of the world of that truth". A log commit names the data snapshot it was computed from; a resumed run names the run it resumed. gitsheets itself attaches **no behaviour** to an additional parent: the commit's tree is the first parent's tree plus the transaction's changes, nothing from an additional parent's tree is merged in, and the no-op check, the rollup pass, and `parent_moved` all concern the first parent only. A transaction that changes nothing still commits nothing unless `allowEmpty` is set: an additional parent rides on a commit, it does not cause one.

**Validation at open.** An entry that does not resolve, or resolves to something other than a commit, is `RefError` (`parent_not_found`). An entry equal to the first parent, or given twice, is `TransactionError` (`commit_failed`). With no first parent (an orphan, `parent: null`, or an unborn branch) `alsoParents` is `commit_failed`: there is nothing to add parents after.

**Where they belong.** `repo.sync` and `repo.merge` give a commit's parents git's own meaning (every parent is history to merge, replay, or count), so they are not for a branch on which a writer records additional parents. Such a branch is single-writer and append-only, and is published with [`push`](push-sync.md#pushing-part-of-a-branch). Pushing transfers every object reachable from the branch, additional parents' histories included: a parent from a private history is published with it.

## Reconciling a source

`reconcile: ['<source>', …]` or `{ <source>: <commit-ish> | null, … }` makes the commit a **reconcile commit** ([sources.md](sources.md#reconciling)): each source moves to its declared ref's commit (or the given one, which that ref must reach; for an undeclared source, the full ref that declares it, written in this commit). Each source that moves gets its commit as an additional parent after any `alsoParents` and a `Reconciled: <source>=<commit id>` trailer after the caller's trailers, in the one commit the transaction makes, together with whatever the handler changed; one already at its commit is left out. A reconcile that moves a source commits even with an unchanged tree. `allowUnresolved: true` lets a reconcile land when moving a source loses records that unwritten working records still reference; those issues come back in `TransactionResult.issues` ([sources.md § When a reconcile would leave a reference dangling](sources.md#when-a-reconcile-would-leave-a-reference-dangling)). Unlike a plain additional parent, a reconcile parent has behaviour: the [nearest reconcile](sources.md#the-reconciled-commit) on the first-parent chain is how every later commit resolves the source.

## Replacing the tip

A transaction may **replace** its branch's current tip instead of committing on top of it, with `replace: '<expected tip>'`: the commit-ish the caller believes is the tip right now. This is `git commit --amend` with a compare-and-swap guard.

- **The ref.** Replace mode moves the parent ref: the default branch, or `opts.parent` when that names a branch. `replace` with `parent: null`, with `parent` set to a commit hash, or with an `opts.branch` other than the parent ref is `commit_failed` at open. In submodule mode on a detached `HEAD` ([default-branch.md](default-branch.md#submodule-mode)), the ref is `HEAD`.
- **The guard.** At open, `replace` is resolved and compared with the ref's current tip. If they differ, or the value does not resolve, or the branch is unborn, the transaction fails with `TransactionError` (`tip_mismatch`, carrying `expected` and `actual`) before the handler runs, and nothing changes. At commit the ref is moved by compare-and-swap from the expected tip; if it moved in between, that too is `tip_mismatch` and the tree is discarded.
- **Already pushed is refused.** If the tip is reachable from any remote-tracking ref (`refs/remotes/**`), the transaction fails with `TransactionError` (`tip_published`) at open, and the check repeats at commit. Replacing a commit a remote already has makes the branch non-fast-forward there, and gitsheets never force-pushes ([push-sync.md](push-sync.md#push-command)). Refusing up front is the safer of the two options: a failure at push time would arrive after the replacement had landed locally, in the push daemon, possibly after further commits were built on it. There is no override. A caller that really means to rewrite published history uses git directly.
- **The starting tree** is the replaced tip's tree. The handler's mutations apply on top of it, so a replacement that changes nothing about the records keeps the tip's data.
- **The parents.** The first parent is the replaced tip's first parent. The tip's other parents are kept, in order, unless `alsoParents` is given, in which case `alsoParents` replaces them. `alsoParents: []` drops them. Replacing a root commit (no parents) produces a root commit.
- **The message and trailers** are the caller's. Nothing is inherited from the replaced commit but its parents.
- **No-op.** The resulting tree is compared with the **new first parent's** tree, not the replaced tip's. If they are equal and `allowEmpty` is not set, nothing is committed and the ref stays on the old tip (`commitHash: null`). A replacement that rewrites only the message of a tip that changed records therefore commits, because the tip's tree differs from its parent's. The `anyMutation` short-circuit does not apply in this mode.
- **Rollups and derived data.** The rollup pass covers the partitions changed between the new first parent and the result, plus those the replaced commit changed relative to the same parent ([Rollup pass](#rollup-pass)). Rollup records are stamped with partition tree hashes, not commit hashes, so nothing else in a gitsheets tree refers to the replaced commit. Live sheets rebind after the ref moves, as after any commit ([freshness.md](freshness.md)); index caches follow the rebind.
- **The replaced commit** is not deleted. It stays in the object database, unreferenced, until git's garbage collection removes it, and the result names it (`replacedCommitHash`).
- **Pushing.** The `tip_published` check is as fresh as the remote-tracking refs, and gitsheets' own successful pushes (`repo.push`, both CLIs' `push`, the daemon) update them, so a single writer that pushes only through gitsheets is covered. A writer that keeps an open tip publishes the commits below it with `push --to <commit>` ([push-sync.md](push-sync.md#pushing-part-of-a-branch)). A `replace` while this repository's push daemon is running is refused with `replace_daemon_running`: the daemon would publish the open tip after every replacement ([push-sync.md](push-sync.md#the-push-daemon-and-an-open-tip)). If another tool pushed the tip without updating the tracking ref, the next push is rejected as non-fast-forward and never forced.

## Empty commits

`allowEmpty: true` makes a transaction commit even when the resulting tree equals its first parent's tree: the commit carries only its message, trailers, and parents. It applies on top of the tip and in replace mode. The default stays `false`, and without it every no-op rule above stands.

- Both short-circuits are skipped: no `anyMutation` check, no tree-equality check.
- The rollup pass runs as usual and, with nothing changed, stages nothing.
- An orphan already always commits; `allowEmpty` changes nothing there.
- The CLIs expose this through a `commit` command, because an empty commit has no record to write ([api/cli.md](../api/cli.md), [api/axi.md](../api/axi.md)).

## Reading a commit back

`repo.readCommit(rev?)` returns one commit as data, so a caller can resume from what it wrote ([api/repository.md](../api/repository.md#reporeadcommitrev)): its hash, tree, parents as an ordered list of hashes (first parent first), author and committer with dates, subject, body, and trailers as an ordered list of `{ key, value }` pairs (repeated keys kept). With no `rev` it reads the default branch's tip and returns `null` when the branch is unborn.

Trailers are read back from the **last paragraph** of the message (the text after the last blank line) when every line of that paragraph has the form `Key: value` with a key of letters, digits, and hyphens. Otherwise the commit has no trailers and the whole message after the subject is the body. That is exactly the shape gitsheets writes, so a round trip is lossless: the subject and body come back as given (trailing whitespace trimmed), and the trailers come back in order, repeated keys included ([Repeated keys and order](#repeated-keys-and-order)).

## Permissive mode (default)

A standalone `Sheet` mutation called outside any explicit `repo.transact` opens an auto-transaction, stages the write, and commits with an auto-generated message.

Auto-message format by method:

| Method | Auto-message |
| --- | --- |
| `Sheet.upsert(record)` | `<sheet> upsert` |
| `Sheet.delete(target)` | `<sheet> delete <path>` |
| `Sheet.patch(query, partial)` | `<sheet> patch <path>` |
| `Sheet.clear()` | `<sheet> clear` |
| `Sheet.setAttachment(s)(...)` | `<sheet> attachments` |

The exact rendered path is included where it's available *before* the transaction opens (`delete` and `patch` both resolve the target path first). For `upsert` the rendered path is only known *after* validation + normalization + template rendering inside the staged tree, so the auto-message omits it — the rendered path is recoverable from the commit's tree diff. Consumers who want the path in the subject line should pass an explicit `repo.transact({ message })`.

This makes simple scripts ergonomic. For production request-bound flows, consumers should call `repo.transact` explicitly to control author/message/trailers — see [architecture.md](../architecture.md) recommendations.

## Strict mode

After `repo.requireExplicitTransactions()`:

- Standalone `Sheet.upsert` / `delete` / `patch` throws `TransactionError` (`transaction_required`)
- All writes must be inside an explicit `repo.transact` block

Strict mode is per-`Repository` and one-way (no `releaseStrictMode`) — set once at boot.

## Hooks

None in v1.0. Pre-commit and post-commit hook points are deliberately not exposed. The internal commit pipeline is structured so hooks can be added in a future minor release without breaking existing callers — but the *contract* doesn't include them.

If a consumer needs hook-like behavior in v1.0:

- Pre-commit equivalent: run any side-effects in the handler before the last `tx.sheet(...)` call
- Post-commit equivalent: chain `await repo.transact(...).then(...)` — the resolved `TransactionResult` includes the commit hash for downstream effects

## Historical note: PR #38

The transaction concept has existed in design form since 2020 — see [PR #38 (Feature/transactions)](https://github.com/JarvusInnovations/gitsheets/pull/38), a draft prototype that added `gitSheets.createTransaction(parentRef)` to the legacy `GitSheets` class. The prototype:

- Returned `{ upsert(data), save(branch?) }`
- Staged writes into an in-memory `TreeObject`
- Committed unconditionally on `save()`
- Had no message/author/trailers/mutex/commit-on-success

The v1.0 design (this spec + [#129](https://github.com/JarvusInnovations/gitsheets/issues/129)) preserves the kernel idea (tree-builder + commit) and adds the production-grade pieces. PR #38 should be closed as superseded.

## Principles

**Inherited:**

- [Behave like a first-party git extension](../principles.md#behave-like-a-first-party-git-extension) —
  trailers, additional parents, `replace`, and `allowEmpty` shape one commit, so they are
  per-call options: library options and command flags, never an environment variable or
  git config. A `GITSHEETS_REPLACE` that silently amended every write in a shell would be
  the two-tools-two-answers trap that principle exists to prevent.

**Local:**

- **A ref move that could lose work needs the caller's proof.** Advancing a branch on
  top of its tip loses nothing, so the parent check is optimistic and retryable
  (`parent_moved`). Moving a branch to a commit that does not contain its tip is not
  advancing it, and is refused the same way. Replacing the tip discards a commit, so the caller must name the
  commit it is discarding, a mismatch is never retried for it (`tip_mismatch`), and a
  commit a remote already has is never discarded at all (`tip_published`). When a new
  ref-moving option is added, it sits on the side of this line its worst case puts it.

## Coordinates with

- [api/transaction.md](../api/transaction.md)
- [api/repository.md](../api/repository.md)
- [api/store.md](../api/store.md)
- [api/errors.md](../api/errors.md)
- [api/cli.md](../api/cli.md), [api/axi.md](../api/axi.md) — `--trailer`, `--also-parent`, `--replace`, `commit`, `head`
- [push-sync.md](push-sync.md) — `push --to`, and why `sync` / `merge` are not for a branch with additional parents
- [rollups.md](rollups.md) — the rollup pass in replace mode
- [references.md](references.md) — the reference pass
- [GitHub #129](https://github.com/JarvusInnovations/gitsheets/issues/129) — implementation issue
- [GitHub PR #38](https://github.com/JarvusInnovations/gitsheets/pull/38) — historical prototype
