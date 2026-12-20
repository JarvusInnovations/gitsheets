# Behavior: Attachments

## Rule

A record may have any number of **attachments** — binary blobs colocated with the record in the data tree. Attachments are first-class: they participate in commits, diffs, and merges the same way records do.

## Applies To

- [api/sheet.md](../api/sheet.md) — `getAttachment`, `getAttachments`, `getAttachmentStream`, `setAttachment`, `setAttachments`, `deleteAttachment`, `deleteAttachments`, `attachments` (iterator)
- [api/repository.md](../api/repository.md) — `readBlobStream`
- [behaviors/path-templates.md](path-templates.md) — query traversal skips attachment subtrees
- [`.gitsheets/<sheet>.toml`](../concepts.md#sheet) — the optional `[gitsheet.attachments]` policy table
- [api/errors.md](../api/errors.md) — `attachment_type_refused`, `attachment_too_large`, `attachment_count_exceeded`

## Storage layout

For a record at `<sheetRoot>/<recordPath>.toml`, attachments live in a sibling directory at `<sheetRoot>/<recordPath>/`:

```text
users/janedoe.toml              # the record
users/janedoe/avatar.jpg        # attachment 1
users/janedoe/avatar-128.jpg    # attachment 2
users/janedoe/cover.png         # attachment 3
```

The record's own file (`<recordPath>.toml`) and the attachment directory (`<recordPath>/`) coexist as siblings in the tree. Git handles this without conflict.

## Naming

Attachment names are simple filenames — no slashes. Nested subdirectories under an attachment directory are reserved for future use; v1.0 attachments are flat per record.

The attachment name typically encodes the type via extension (`.jpg`, `.pdf`, `.zip`). Without an [attachment policy](#attachment-policy) the library does not enforce extension correctness or content-type validation — that's the consumer's responsibility. A sheet that declares a policy has both checked on every attachment write.

## API

### `sheet.setAttachment(record, name, content)`

Stage a single attachment.

```typescript
// one call from raw bytes — no repo.writeBlob pre-step:
await sheet.setAttachment(record, 'avatar.jpg', uploadedBuffer);

// or from an already-written blob handle:
const blob = await repo.writeBlob(bytes);
await sheet.setAttachment(record, 'avatar.jpg', blob);
```

`content` accepts any of:

| Value type | Interpretation |
| --- | --- |
| `Buffer` / `Uint8Array` | Raw bytes — written to the object store as part of staging ([#234](https://github.com/JarvusInnovations/gitsheets/issues/234)) |
| `string` | UTF-8 text — encoded and written as bytes |
| `BlobHandle` | An already-written object-store blob (from `repo.writeBlob` or a diff) — reused by hash, no re-write |

### `sheet.setAttachments(record, map)`

Stage multiple attachments at once. Values accept the same types as `setAttachment` — mixing is fine:

```typescript
await sheet.setAttachments(record, {
  'avatar.jpg': avatarBuffer,        // raw bytes
  'avatar-128.jpg': thumbnailBlob,   // BlobHandle
});
```

### `sheet.getAttachments(record)`

Returns a blob map keyed by attachment name. Used for browsing.

```typescript
const attachments = await sheet.getAttachments(record);
// → { 'avatar.jpg': AttachmentBlobHandle, 'avatar-128.jpg': AttachmentBlobHandle }
```

Returns `null` if the record has no attachment directory.

### `sheet.getAttachment(record, name)`

Returns the named attachment's blob, or `null` if absent.

```typescript
const blob = await sheet.getAttachment(record, 'avatar.jpg');
if (blob) {
  const buf = await blob.read();   // Buffer
}
```

### `sheet.deleteAttachment(record, name)`

Remove a single named attachment. Sibling attachments are left intact.

```typescript
await sheet.deleteAttachment(record, 'avatar.jpg');
```

Throws `NotFoundError` (`record_not_found`) if the named attachment doesn't exist — single-target deletion is strict so callers can't silently miss bugs.

### `sheet.deleteAttachments(record)`

Remove all attachments for a record (drops the entire attachment directory).

```typescript
await sheet.deleteAttachments(record);
```

**No-op** when the record has no attachment directory — idempotent, mirroring the cascade behavior on `Sheet.delete(record)`. The transaction is not marked mutated in the no-op case (so a transaction that does nothing else still completes without a commit).

## Streaming reads by key/path

Two surfaces stream an attachment's bytes **without materializing its record** — for HTTP handlers serving blobs (avatars, uploads) where "load the record, then get the attachment" is pure overhead:

### `sheet.getAttachmentStream(recordOrPath, name)`

```typescript
const stream = await sheet.getAttachmentStream('janedoe', 'avatar.jpg');
if (stream === null) reply.code(404);
else stream.pipe(reply.raw);
```

Accepts a record object or a rendered record path (like `getAttachment`); returns `Promise<Readable | null>` — `null` when the attachment is absent, mirroring `getAttachment`. Resolves through the sheet's read snapshot ([freshness.md](freshness.md)), so it reflects this repository's commits without re-opening the sheet. It is sugar for `(await sheet.getAttachment(recordOrPath, name))?.stream()`.

### `repo.readBlob(ref, path)` / `repo.readBlobStream(ref, path)`

The repository-level primitives for consumers whose attachment key **is** the tree path (`<sheetRoot>/<recordPath>/<name>`): resolve `<ref>:<path>` at call time — no sheet, no snapshot. `readBlob` returns `Promise<BlobHandle>` (hash, size, `read()`, `stream()`); `readBlobStream` returns `Promise<Readable>` and is `(await repo.readBlob(ref, path)).stream()`. Both throw `RefError` (`ref_not_found`) / `NotFoundError` (`record_not_found`) rather than returning `null`, since the caller named an explicit ref. See [api/repository.md](../api/repository.md#reporeadblobref-path).

### Blob metadata and bounded buffering

Every `BlobHandle` gitsheets hands out — from `getAttachment`, `getAttachments`, `attachments()`, `readBlob`, `upsert`, `diffFrom({ blobs: true })` — carries the blob's **`hash`** and **`size`** (bytes), read from the object header in the core with no subprocess and without inflating the blob. An HTTP handler sets `ETag` from the hash and `Content-Length` from the size, then pipes `stream()`:

```typescript
const avatar = await sheet.getAttachment('janedoe', 'avatar.jpg');
if (!avatar) return reply.code(404);
reply.header('ETag', `"${avatar.hash}"`).header('Content-Length', avatar.size);
return reply.send(avatar.stream());
```

`stream()` buffers a bounded amount: a blob up to **1 MiB** is read in the core and delivered as a single chunk (one native call, no process spawn — the avatar case), and a larger blob is piped from `git cat-file blob <hash>` so it is never fully materialized by gitsheets. `read()` always returns the whole `Buffer`. This was [#306](https://github.com/JarvusInnovations/gitsheets/issues/306): the handle from `getAttachment` had no `size` and no `stream()`, `readBlobStream` spawned `cat-file -t` before the blob read and returned no metadata, and the iterator's "stream" was a single in-memory chunk at any size.

## Iterator API

A higher-level iterator surface — sugar over `getAttachments`:

```typescript
for await (const { name, mimeType, blob } of sheet.attachments(record)) {
  const buf = await blob.read();      // Buffer
  // or stream:
  blob.stream().pipe(someWritable);
}
```

- `name` — the attachment filename (relative to the record's attachment dir)
- `blob` — the same `BlobHandle` `getAttachment` returns (`hash`, `size`, `read()`, `stream()`)
- `mimeType` — inferred from extension; `application/octet-stream` for unknown extensions
- `blob` — handle with `.hash`, `.read()` (Buffer), and `.stream()` (Readable backed by `git cat-file blob <hash>`)

The lower-level `getAttachments` / `getAttachment` methods remain for callers that want the raw blob-hash map.

## Atomicity

Attachment changes are part of the transaction's tree. They stage and commit atomically with record changes:

```typescript
await repo.transact({ message: 'Update avatar' }, async (tx) => {
  await tx.sheet('users').upsert(updatedUser);                // record change
  await tx.sheet('users').setAttachment(updatedUser, 'avatar.jpg', blob);  // attachment change
  // Both land in the same commit
});
```

If the handler throws, both changes are discarded.

## Cascade on record delete

When a record is deleted via `Sheet.delete(record)`, **its attachment directory is also deleted in the same operation.** The pre-v1.0 behavior left attachments orphaned in the tree; v1.0 fixes this.

For "preserve attachments across record deletion" use cases (rare), the consumer can move the attachment subtree to a different location before deleting the record. To *rename* a record and keep its attachments, do not delete-then-upsert — upsert the loaded record with its new key (see [Move on record rename](#move-on-record-rename)).

## Move on record rename

When an `upsert` renames a record — the record carries the `RECORD_PATH_KEY` annotation and its newly rendered path differs — **its attachment directory moves with it in the same operation**: everything under `<sheetRoot>/<oldPath>/` lands under `<sheetRoot>/<newPath>/`, and the old directory is removed. Nested entries move too (the subtree is re-parented as a whole, not re-read blob by blob). If the destination already has an attachment directory, the moved entries are merged into it, overwriting same-named entries and leaving the rest.

The rename idiom is therefore "load, change the key fields, upsert the same object":

```typescript
const person = await people.get('old-slug');
await people.upsert({ ...person, slug: 'new-slug' });   // record moves; people/old-slug/* moves to people/new-slug/*
```

A `delete(old)` followed by `upsert(new)` is **not** a rename: `delete` cascades to the attachment directory (above), so the attachments are gone before the new record is written. Keep the annotation on the object you upsert. A consumer that validates with a library that drops symbol keys (Zod's `.parse` does) re-applies it, or passes the validator through `openSheet({ validator })` so the sheet runs it and carries the annotation across itself:

```typescript
const parsed = PersonSchema.parse(person);
(parsed as Record<symbol, unknown>)[RECORD_PATH_KEY] = (person as Record<symbol, unknown>)[RECORD_PATH_KEY];
await people.upsert(parsed);
```

Object spread copies own enumerable symbol keys, so `{ ...person, slug }` keeps the annotation without ceremony.

`gitsheets-axi rename` uses this idiom, so attachments follow a CLI rename as well. This was [#302](https://github.com/JarvusInnovations/gitsheets/issues/302): a rename-on-upsert orphaned the attachments under the old path, and the delete-plus-upsert workaround dropped them.

## Query interaction

The `query` traversal recognizes that a directory named `<recordName>/` next to a file `<recordName>.toml` is an attachment container, not a nested record. It descends into the directory only for `getAttachments` calls — never for query iteration. See [behaviors/path-templates.md](path-templates.md).

This means a sheet with `path = "${{ slug }}"` and records at `users/janedoe.toml` + attachments at `users/janedoe/avatar.jpg` works correctly — `query({})` yields only `janedoe`, not also the avatar.

## Binary diffs

Git handles binary blob diffs by recording before/after blob hashes. Gitsheets' `Sheet.diffFrom` includes attachment changes when scanning the record's path — but parses them as blob-diff records (no `records: true` payload, since attachments aren't TOML).

For diffing the attachment content itself (image diffs, PDF text extraction), consumers run their own tools against the blob hashes.

## Attachment policy

A sheet may declare limits on the attachments written to its records, in its own config:

```toml
# .gitsheets/resources.toml
[gitsheet.attachments]
maxSize = 5_242_880                               # bytes
types = ['image/jpeg', 'image/png', 'image/webp']
maxCount = 6
```

| Key | Type | Meaning |
| --- | --- | --- |
| `maxSize` | positive integer (bytes) | The largest attachment a write may place |
| `types` | non-empty array of MIME types from the [type table](#attachment-types) | The types a write may place |
| `maxCount` | positive integer | The most attachments a write that adds one may leave a record with |

**Absent: no limits**, exactly as before this table existed. **Present: every key is required.** A table that is not a table, a missing or unknown key, a value of the wrong type, a non-positive number, an empty `types`, or a type outside the type table is `ConfigError` (`config_invalid`) naming the key, raised when the sheet is opened, like any other malformed definition (reads included). These are the same keys, types and rules as the HTTP API's policy table, so one table means the same thing to every writer.

### Attachment types

| Type | Extensions | First bytes |
| --- | --- | --- |
| `image/jpeg` | `.jpg`, `.jpeg` | `FF D8 FF` |
| `image/png` | `.png` | `89 50 4E 47 0D 0A 1A 0A` |
| `image/webp` | `.webp` | `52 49 46 46` (`RIFF`), any four bytes, `57 45 42 50` (`WEBP`) |

An attachment's type is the one its name's extension gives (the text after the last `.`, compared case-insensitively), as the [iterator's `mimeType`](#iterator-api) is inferred, and its bytes must begin with that type's signature. The bytes are never sniffed to choose a type: a PNG named `photo.jpg` is refused, not re-typed. The table is short on purpose: a type joins it when a writer needs it, with its extensions and its signature.

### What is checked

`setAttachment` and `setAttachments`, in every binding and both CLIs (`git sheet upsert --attachment`, `gitsheets-axi attachment set`), inside a transaction or in permissive mode, check each attachment of the call, in the order given, against the policy in the sheet's config as the writer sees it (a transaction's own tree — [api/transaction.md § Read isolation](../api/transaction.md#read-isolation)):

1. **Type.** The name's extension is in the type table and gives a type listed in `types`. Otherwise `attachment_type_refused`.
2. **Size.** The blob is at most `maxSize` bytes, read from the object header. Otherwise `attachment_too_large`.
3. **Signature.** The blob begins with its type's first bytes. Otherwise `attachment_type_refused`.
4. **Count.** When the call adds at least one name the record does not already have, the record's attachments after the call (the names it has plus the new ones) number at most `maxCount`. Otherwise `attachment_count_exceeded`. A call that only replaces existing names never fails this check.

The first failure refuses the **whole call**: nothing from it is staged, and in permissive mode nothing is committed. The error is `ValidationError` with the code above and one issue:

| Issue field | Holds |
| --- | --- |
| `path` | `[<attachment name>]` |
| `source` | `'attachment'` |
| `code` | The policy key that refused it: `'types'`, `'maxSize'` or `'maxCount'` |
| `record` | The record's path under the sheet's root |
| `message` | e.g. `photo.gif: type image/gif is not allowed (allowed: image/jpeg, image/png)`, `photo.jpg: 6291456 bytes is over maxSize 5242880`, `photo.jpg: does not begin with the image/jpeg signature`, `record would hold 7 attachments, over maxCount 6` |

The error message is `<sheet>/<record>: <issue message>`. Raw bytes given to `setAttachment` are written to the object store before they are checked, so a refused write can leave an unreferenced blob until git's garbage collection removes it, as a failed transaction can.

**Only writes are checked.** Attachments already in the tree when a policy is declared, or tightened, stay and stay readable; the policy refuses the next write that would break it, never a write that inherits an earlier violation (the stance [references take](references.md#principles)). Nothing else is checked: `deleteAttachment(s)`, the move of an attachment directory on a record rename ([Move on record rename](#move-on-record-rename)), `tx.writeFile`, merges and syncs, and plain git commits place or move attachments without the policy. `checkRecords` does not report policy violations.

## Size limits

Without an [attachment policy](#attachment-policy), gitsheets imposes no size limit. Practical limits come from git itself:

- Single blob: git happily stores multi-GB blobs but performance degrades
- Repo total: git LFS is the conventional answer for large binary repos
- For attachments larger than ~10 MB, consider whether the data belongs in the gitsheets repo at all or in object storage referenced by URL from the record

The library does not invoke git LFS automatically. Consumers wanting LFS configure it via `.gitattributes` in the data repo themselves.

## Coordinates with

- [api/sheet.md](../api/sheet.md)
- [behaviors/path-templates.md](path-templates.md)
- [behaviors/transactions.md](transactions.md)
- [GitHub #140](https://github.com/JarvusInnovations/gitsheets/issues/140) — iterator API (shipped v1.1)
