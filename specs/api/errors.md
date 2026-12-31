# API: Errors

Typed exception classes with stable codes. Consumers switch on `instanceof` or `err.code` — never on `err.message`.

## Hierarchy

```typescript
export class GitsheetsError extends Error {
  readonly code: string;
  readonly status: number;        // HTTP-style hint for consumers building APIs
  readonly cause?: unknown;
}

export class ConfigError extends GitsheetsError {}
export class ValidationError extends GitsheetsError {
  readonly issues: ValidationIssue[];
}
export class TransactionError extends GitsheetsError {
  readonly commitHash?: string;     // pointer_stage_failed: the data commit that landed
  readonly expected?: string;       // tip_mismatch: the tip the caller passed as `replace`
  readonly actual?: string | null;  // tip_mismatch: the tip found (null when the branch is unborn)
}
export class IndexError extends GitsheetsError {
  readonly conflictingPaths?: string[];
}
export class RefError extends GitsheetsError {}
export class PathTemplateError extends GitsheetsError {}
export class NotFoundError extends GitsheetsError {}
export class ContractError extends GitsheetsError {
  readonly contract?: string;          // contract name, when one is in scope
  readonly issues?: ValidationIssue[]; // conformance report on contract_unsatisfied
}
export class AggregationError extends GitsheetsError {
  readonly sheet: string;              // the sheet aggregated
  readonly aggregate: string;          // the aggregate name
  readonly partition?: string;         // the partition, when the aggregate is a persisted rollup
}
```

Every gitsheets exception extends `GitsheetsError`. Consumer catch blocks can typically use:

```typescript
try {
  await sheet.upsert(record);
} catch (err) {
  if (err instanceof ValidationError) {
    // err.issues
  } else if (err instanceof GitsheetsError) {
    // err.code
    // err.status
  } else {
    throw err;
  }
}
```

## Code table

| Class | Code | `status` | Meaning |
| --- | --- | ---: | --- |
| `ConfigError` | `config_missing` | 500 | `.gitsheets/<name>.toml` not found |
| `ConfigError` | `config_invalid` | 500 | Sheet config TOML malformed or schema unparseable, a [check](../behaviors/checks.md#config-errors) [`generate`](../behaviors/generated-ids.md#config-errors) or [`unique`](../behaviors/unique-fields.md#declaration) declaration malformed, or a raw-JS sort comparator threw while normalizing (including a call the [deterministic realm](../rust-core.md#determinism-rule-for-definition-snippets) forbids) |
| `ConfigError` | `geometry_undeclared` | 400 | GeoJSON was asked of a sheet whose effective schema declares no geometry ([behaviors/geometry.md](../behaviors/geometry.md#geojson)); raised before any record is read |
| `ValidationError` | `validation_failed` | 422 | Record failed JSON Schema validation, a [record check](../behaviors/checks.md), or Standard Schema validation |
| `ValidationError` | `reference_unresolved` | 422 | At commit: a written record holds a reference that names no record of the target sheet, or the transaction removed a target a record still references; also `repo.merge`, when the tree it would land does either relative to `ours`. `issues` lists each, with `source: 'reference'` ([behaviors/references.md](../behaviors/references.md)) |
| `ValidationError` | `attachment_type_refused` | 415 | An attachment write on a sheet with an [attachment policy](../behaviors/attachments.md#attachment-policy): the name's extension gives no type in the policy's `types`, or the bytes do not begin with that type's signature; one issue, `source: 'attachment'`, `code: 'types'` |
| `ValidationError` | `attachment_too_large` | 413 | An attachment write over the policy's `maxSize`; one issue, `source: 'attachment'`, `code: 'maxSize'` |
| `ValidationError` | `attachment_malformed` | 422 | An attachment write on a sheet whose policy [strips metadata](../behaviors/attachments.md#metadata-stripping): the bytes' structure cannot be walked by their type's strip rule (a length past the end, a missing end marker, an unknown PNG critical chunk, …), so they cannot be stripped and are not stored; one issue, `source: 'attachment'`, `code: 'metadata'` |
| `ValidationError` | `attachment_count_exceeded` | 422 | An attachment write that adds a name and would leave the record with more than the policy's `maxCount` attachments; one issue, `source: 'attachment'`, `code: 'maxCount'` |
| `TransactionError` | `transaction_in_progress` | 409 | Concurrent `repo.transact` attempt |
| `TransactionError` | `transaction_required` | 409 | Mutation outside a transaction in strict mode, or a permissive-mode write on a ref-pinned (read-only) sheet |
| `TransactionError` | `parent_moved` | 409 | Optimistic-concurrency conflict at commit |
| `TransactionError` | `commit_failed` | 500 | `git commit-tree` / `update-ref` non-zero, or an invalid combination of transaction options at open |
| `TransactionError` | `trailer_invalid` | 422 | A trailer key not in HTTP-header style, or a value that is not a single-line string; rejected before any tree work ([behaviors/transactions.md](../behaviors/transactions.md#trailer-convention)) |
| `TransactionError` | `tip_mismatch` | 409 | Replace mode: the branch tip is not the commit the caller expected to replace — at open, or moved before the compare-and-swap at commit; carries `expected` and `actual`. Do not retry blindly: re-read the tip first ([behaviors/transactions.md](../behaviors/transactions.md#replacing-the-tip)) |
| `TransactionError` | `tip_published` | 409 | Replace mode: the tip is reachable from a remote-tracking ref, so replacing it would make the branch non-fast-forward on that remote; nothing changed ([behaviors/transactions.md](../behaviors/transactions.md#replacing-the-tip)) |
| `TransactionError` | `pointer_stage_failed` | 500 | Submodule mode with `stagePointer`: the data commit **landed** but the superproject's index could not be updated; carries `commitHash`. Stage by hand (`git add <path>`); do not retry the write. A distinct code because callers treat `commit_failed` as "nothing landed" and retry, and a retry here would write a second commit ([behaviors/default-branch.md](../behaviors/default-branch.md#submodule-mode)) |
| `TransactionError` | `push_daemon_running` | 409 | `repo.startPushDaemon` while one is already active |
| `TransactionError` | `transaction_closed` | 409 | `tx.sheet(...)` / `tx.writeFile` / `tx.deleteFile` after the transaction has been finalized or discarded |
| `TransactionError` | `lock_held` | 409 | `repo.withLock` / `repo.transact` attempted while the caller's own async context already holds the write lock — the lock is not reentrant |
| `TransactionError` | `reconcile_invalid` | 422 | A `reconcile` option that names an invalid or repeated source, reconciles with no first parent or to the first parent itself, names an undeclared source without a declarable ref, a declared ref that resolves to nothing, or a commit the declared ref does not reach; or a transaction or merge whose caller trailers include `Reconciled` ([behaviors/sources.md § Reconciling](../behaviors/sources.md#reconciling)) |
| `TransactionError` | `id_generation_failed` | 409 | A create on a sheet with [generated ids](../behaviors/generated-ids.md#clashes) found no free path in 128 draws (a `microid` minute nearly used up), a filled record's path was taken before it was written, or the clock or randomness was unusable. Nothing is staged. For the first two, the same write succeeds later |
| `TransactionError` | `sheet_derived` | 409 | A write to a rollup sheet — rollup records are regenerated from the source, never written by consumers ([behaviors/rollups.md](../behaviors/rollups.md)) |
| `IndexError` | `index_unique_conflict` | 409 | A write would violate a built unique index, or a build found a key twice ([behaviors/indexing.md](../behaviors/indexing.md#unique-conflicts)); carries `conflictingPaths` |
| `IndexError` | `index_not_defined` | 500 | `findByIndex` for an undeclared index |
| `RefError` | `ref_not_found` | 404 | Resolution of a ref / commit-hash failed |
| `RefError` | `not_an_ancestor` | 409 | Merge-like operation where src is not an ancestor of dst |
| `TransactionError` | `replace_daemon_running` | 409 | A `replace` transaction on a `Repository` whose push daemon is running: the daemon would publish the open tip ([behaviors/push-sync.md](../behaviors/push-sync.md#the-push-daemon-and-an-open-tip)) |
| `RefError` | `source_history_incomplete` | 409 | A [source](../behaviors/sources.md) had to be resolved and the first-parent history ends (a shallow boundary, a missing commit, or a read with a tree and no commit) before its nearest reconcile; the message names the source and says to deepen ([behaviors/sources.md § Shallow clones](../behaviors/sources.md#shallow-clones)) |
| `RefError` | `source_objects_missing` | 409 | A source's nearest reconcile names a commit whose objects are not in the repository; the message names the source and the commit to fetch |
| `RefError` | `parent_not_found` | 404 | An additional parent (`alsoParents` entry) does not resolve to a commit in the repository ([behaviors/transactions.md](../behaviors/transactions.md#additional-parents)) |
| `PathTemplateError` | `path_render_failed` | 422 | Template can't render against the record (missing fields, etc.), or an expression component threw (including a call the [deterministic realm](../rust-core.md#determinism-rule-for-definition-snippets) forbids) |
| `PathTemplateError` | `path_invalid_chars` | 422 | Rendered path contains characters disallowed by the filesystem (Windows, etc.) |
| `NotFoundError` | `record_not_found` | 404 | `delete` / `patch` / etc. against a path that doesn't exist |
| `ContractError` | `contract_missing` | 500 | `implements` names a contract with no vendored document at its derived path |
| `ContractError` | `contract_invalid` | 500 | Contract document violates [document requirements](../behaviors/contracts.md#contract-document-requirements) (compile, `$id`/path, canonical form, openness, self-containment, TOML data model, checks) |
| `ContractError` | `contract_unsatisfied` | 422 | Consumer verification failed both rungs (carries the conformance report in `issues`) |
| `AggregationError` | `aggregation_failed` | 422 | An aggregate could not be computed (mixed value kinds under `min`/`max`/`distinct`, an integer `sum`/`avg` total outside the signed 64-bit range, a `reduce`/`finalize` that threw, exceeded the engine's runtime limits, or returned a non-TOML value); carries sheet and aggregate name, plus the partition for a persisted rollup ([behaviors/aggregation.md](../behaviors/aggregation.md), [behaviors/rollups.md](../behaviors/rollups.md)) |

The `code` strings are stable. New scenarios get new codes; existing codes never change meaning.

### Malformed trailers were `commit_failed`

Before this release a malformed trailer threw `TransactionError` with code `commit_failed`. It now throws `trailer_invalid`. This is the one place a scenario moved from an existing code to a new one, and it is deliberate: `commit_failed` means "nothing landed, a retry may work" (see `pointer_stage_failed` above for why that reading matters), while a malformed trailer fails identically on every retry. The class is unchanged, so `instanceof TransactionError` still catches it; only a caller that switched on `code === 'commit_failed'` for this case sees a difference.

## ValidationIssue

```typescript
interface ValidationIssue {
  path: string[];          // e.g., ['email']
  message: string;         // human-readable
  source: 'json-schema' | 'check' | 'standard-schema' | 'reference' | 'attachment' | 'unique';
  schemaPath?: string;     // JSON Schema pointer when source === 'json-schema'
  code?: string;           // schema-keyword name (e.g., 'required', 'pattern'); the check's name for a check issue; 'reference' for a reference issue; 'unique' for a unique-field issue; the policy key ('types', 'maxSize', 'metadata', 'maxCount') for an attachment issue
  contract?: string;       // contract name, when the failing schema branch, or check, is a declared contract's (behaviors/contracts.md)
  record?: string;         // record path, in multi-record reports (ContractError.issues, reference issues, attachment issues, sheet.checkRecords)
  sheet?: string;          // reference issues: the referring sheet
  target?: string;         // reference issues: the target sheet
  targetSource?: string;   // reference issues: the target's source (behaviors/sources.md), for a source-qualified reference
  value?: string;          // reference issues: the unresolved value, as a string; a duplicate: the shared value
  records?: string[];      // a duplicate in a unique field: the paths of every record that holds `value` (behaviors/unique-fields.md)
}
```

The `source` field identifies which layer raised the issue: one of the three per-write validation layers, the commit-time reference pass ([behaviors/references.md](../behaviors/references.md#integrity-at-commit)), or a sheet's attachment policy ([behaviors/attachments.md](../behaviors/attachments.md#attachment-policy)), or a field declared [unique](../behaviors/unique-fields.md#the-check), which only the whole-sheet check reports. An attachment issue's `path` is `[<attachment name>]`. A check issue's `path` is `[]`: it is about the whole record ([behaviors/checks.md § Issues](../behaviors/checks.md#issues)).

## Why typed errors

The pre-v1.0 `errors.js` defined a few classes but consumer code (and even `backend/server.js`) routinely string-matched error messages (`err.message.startsWith('invalid tree ref')`). That couples consumers to error text and breaks on phrasing changes. v1.0 eliminates string-matching: every throwsite uses a typed class with a stable `code`.

## Migrating from pre-v1.0 names

| Pre-v1.0 | v1.0 |
| --- | --- |
| `SerializationError` | `ValidationError` (`validation_failed`) for record-validation cases; `ConfigError` (`config_invalid`) for sheet-config parse cases |
| `ConfigError` | `ConfigError` (with stable `code`) |
| `InvalidRefError` | `RefError` (`ref_not_found`) |
| `MergeError` | `RefError` (`not_an_ancestor`) |

The pre-v1.0 `errors.js` module is removed during the [#128 purge](https://github.com/JarvusInnovations/gitsheets/issues/128).

## Coordinates with

- All API specs throw from this taxonomy.
- [GitHub #136](https://github.com/JarvusInnovations/gitsheets/issues/136) tracks the implementation.
