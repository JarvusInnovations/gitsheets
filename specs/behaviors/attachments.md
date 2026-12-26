# Behavior: Attachments

## Rule

A record may have any number of **attachments** — binary blobs colocated with the record in the data tree. Attachments are first-class: they participate in commits, diffs, and merges the same way records do.

## Applies To

- [api/sheet.md](../api/sheet.md) — `getAttachment`, `getAttachments`, `getAttachmentStream`, `setAttachment`, `setAttachments`, `deleteAttachment`, `deleteAttachments`, `attachments` (iterator)
- [api/repository.md](../api/repository.md) — `readBlobStream`
- [behaviors/path-templates.md](path-templates.md) — query traversal skips attachment subtrees
- [`.gitsheets/<sheet>.toml`](../concepts.md#sheet) — the optional `[gitsheet.attachments]` policy table
- [api/errors.md](../api/errors.md) — `attachment_type_refused`, `attachment_too_large`, `attachment_malformed`, `attachment_count_exceeded`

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

Resolves to the `BlobHandle` (`hash`, `size`) of the blob it stored. That is the given blob, except on a sheet whose [attachment policy](#attachment-policy) strips metadata, where it is the [stripped bytes](#what-a-write-stores-and-reports) whenever stripping changed them.

### `sheet.setAttachments(record, map)`

Stage multiple attachments at once. Values accept the same types as `setAttachment` — mixing is fine:

```typescript
await sheet.setAttachments(record, {
  'avatar.jpg': avatarBuffer,        // raw bytes
  'avatar-128.jpg': thumbnailBlob,   // BlobHandle
});
// → { 'avatar.jpg': BlobHandle, 'avatar-128.jpg': BlobHandle } — the stored blobs
```

Resolves to a map of each name to the `BlobHandle` of the blob stored under it, as `setAttachment` does for one.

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
metadata = 'strip'                                # or 'keep'; absent means 'strip'
```

| Key | Type | Meaning |
| --- | --- | --- |
| `maxSize` | positive integer (bytes) | The largest attachment a write may place |
| `types` | non-empty array of MIME types from the [type table](#attachment-types) | The types a write may place |
| `maxCount` | positive integer | The most attachments a write that adds one may leave a record with |
| `metadata` | `'strip'` or `'keep'` (optional, default `'strip'`) | Whether a write removes the attachment's [metadata](#metadata-stripping) before storing it (`'strip'`) or stores the bytes exactly as given (`'keep'`) |

**Absent: no limits**, exactly as before this table existed, and no stripping: bytes are stored exactly as given. **Present: `maxSize`, `types` and `maxCount` are required; `metadata` is optional and defaults to `'strip'`**, so a sheet that declares a policy and says nothing about metadata is private by default. A table that is not a table, a missing required key or an unknown key, a value of the wrong type, a non-positive number, an empty `types`, a type outside the type table, or a `metadata` other than the strings `'strip'` and `'keep'` is `ConfigError` (`config_invalid`) naming the key, raised when the sheet is opened, like any other malformed definition (reads included). These are the same keys, types and rules as the HTTP API's policy table, so one table means the same thing to every writer.

> **Upgrading:** `metadata` arrived after the table itself (gitsheets-core 0.15.0 enforced the table; the release after it adds `metadata`). A sheet that already declares `[gitsheet.attachments]` without `metadata` **starts stripping metadata on upgrade**: every attachment written through the library from then on is stored stripped, and its stored hash differs from the hash of the bytes given. Add `metadata = 'keep'` to keep the earlier behavior. Attachments already in the tree are never rewritten.

### Attachment types

| Type | Extensions | First bytes |
| --- | --- | --- |
| `image/jpeg` | `.jpg`, `.jpeg` | `FF D8 FF` |
| `image/png` | `.png` | `89 50 4E 47 0D 0A 1A 0A` |
| `image/webp` | `.webp` | `52 49 46 46` (`RIFF`), any four bytes, `57 45 42 50` (`WEBP`) |

An attachment's type is the one its name's extension gives (the text after the last `.`, compared case-insensitively), as the [iterator's `mimeType`](#iterator-api) is inferred, and its bytes must begin with that type's signature. The bytes are never sniffed to choose a type: a PNG named `photo.jpg` is refused, not re-typed. Not sniffing the bytes to choose the type, because the served `Content-Type` comes from the extension, so the two must agree. The table is short on purpose: a type joins it when a writer needs it, with its extensions, its signature **and its [metadata rule](#metadata-stripping)**. There is no "pass through" rule: a type without a written strip rule cannot join the table, so under `metadata = 'strip'` no attachment is ever stored unstripped because its type was not understood.

### What is checked

`setAttachment` and `setAttachments`, in every binding and both CLIs (`git sheet upsert --attachment`, `gitsheets-axi attachment set`), inside a transaction or in permissive mode, check each attachment of the call, in the order given, against the policy in the sheet's config as the writer sees it (a transaction's own tree — [api/transaction.md § Read isolation](../api/transaction.md#read-isolation)):

1. **Type.** The name's extension is in the type table and gives a type listed in `types`. Otherwise `attachment_type_refused`.
2. **Size.** The blob is at most `maxSize` bytes, read from the object header. Otherwise `attachment_too_large`.
3. **Signature.** The blob begins with its type's first bytes. Otherwise `attachment_type_refused`.
4. **Structure** (only under `metadata = 'strip'`). The blob's structure can be walked by its type's [strip rule](#metadata-stripping), and the stripped bytes are produced. Otherwise `attachment_malformed`.
5. **Count.** When the call adds at least one name the record does not already have, the record's attachments after the call (the names it has plus the new ones) number at most `maxCount`. Otherwise `attachment_count_exceeded`. A call that only replaces existing names never fails this check.

Steps 1 to 4 run for one attachment before the next attachment's step 1. `maxSize` is checked against the bytes **as given**, before stripping: the limit bounds the work the strip does, and a writer learns it against what it sends. An attachment over `maxSize` whose stripped bytes would fit is still refused.

The first failure refuses the **whole call**: nothing from it is staged, and in permissive mode nothing is committed. The error is `ValidationError` with the code above and one issue:

| Issue field | Holds |
| --- | --- |
| `path` | `[<attachment name>]` |
| `source` | `'attachment'` |
| `code` | The policy key that refused it: `'types'`, `'maxSize'`, `'metadata'` or `'maxCount'` |
| `record` | The record's path under the sheet's root |
| `message` | e.g. `photo.gif: type image/gif is not allowed (allowed: image/jpeg, image/png)`, `photo.jpg: 6291456 bytes is over maxSize 5242880`, `photo.jpg: does not begin with the image/jpeg signature`, `photo.jpg: cannot strip metadata: segment at byte 20 runs past the end of the file`, `record would hold 7 attachments, over maxCount 6` |

The error message is `<sheet>/<record>: <issue message>`. Raw bytes given to `setAttachment` are written to the object store before they are checked, so a refused write can leave an unreferenced blob until git's garbage collection removes it, as a failed transaction can.

**Only writes are checked.** Attachments already in the tree when a policy is declared, or tightened, stay and stay readable; the policy refuses the next write that would break it, never a write that inherits an earlier violation (the stance [references take](references.md#principles)). Nothing else is checked: `deleteAttachment(s)`, the move of an attachment directory on a record rename ([Move on record rename](#move-on-record-rename)), `tx.writeFile`, merges and syncs, and plain git commits place or move attachments without the policy, and **without stripping**: they place the bytes they carry. `checkRecords` does not report policy violations, and nothing reports or rewrites attachments that still carry metadata.

## Metadata stripping

Under a policy whose `metadata` is `'strip'` (the default), every attachment that passes the [checks](#what-is-checked) has its metadata blocks removed before it is stored. Stripping is a **byte-level edit of the container**: whole metadata blocks are cut out, a few header fields that name them are adjusted, and every byte of image data is copied unchanged. Pixels are never decoded or re-encoded, so stripping loses no quality, takes time linear in the file's size, and needs no image codec. Not decoding and re-encoding the image, because that is lossy, needs a codec in the core, is slower and risks a pixel bomb.

"Metadata" here is everything a viewer does not need to draw the image as its author saw it: camera and location data (Exif, GPS), XMP and IPTC/Photoshop blocks, text and comment chunks, timestamps, embedded thumbnails and previews (a thumbnail can hold the uncropped original), extra images (multi-picture and gain-map images, motion-photo video), and any bytes after the end of the image. What **stays** is what changes how the image is drawn: its image data, its colour information (an embedded ICC profile included), transparency, animation, and its orientation.

### Principles

- **Privacy over completeness.** When a block is not known to change how the image is drawn, it goes. A block nobody listed is dropped, never kept "to be safe": an unknown block is exactly where a writer hides what it did not mean to publish.
- **Rendering over privacy, but only for what is drawn.** A block that changes how the image is drawn stays even though it can identify a device (an ICC profile). Turning a photo sideways or shifting its colours is a defect, not a privacy feature.
- **Refuse, never store unstripped.** A file the strip rule cannot walk is refused (`attachment_malformed`); there is no fallback that stores the bytes as given.

### Orientation

A photo's orientation lives in its Exif block, which is removed. To keep the photo upright, when the removed block (the first Exif block of the file) holds an IFD0 `Orientation` tag (`0x0112`, type SHORT, count 1) whose value is 2 to 8, a **minimal Exif block** holding only that tag is written in its place. A value of 1 (upright), an absent tag, a tag of another type or count, an out-of-range value, or an Exif block whose header or IFD0 cannot be read writes no block: the image is stored as upright. Both byte orders (`II`, little-endian, and `MM`, big-endian) are read; the block written is always big-endian.

The minimal Exif data is these 26 bytes, where `0v` is the orientation value (2 to 8):

```text
4D 4D 00 2A 00 00 00 08      TIFF header: "MM", 42, IFD0 at offset 8
00 01                        IFD0: one entry
01 12 00 03 00 00 00 01      tag 0x0112 (Orientation), type 3 (SHORT), count 1
00 0v 00 00                  value v, left-justified in the 4-byte field
00 00 00 00                  no next IFD
```

How each format carries it is in its table below. Only Exif orientation is read: XMP's `tiff:Orientation` is not consulted, as browsers do not apply it.

### JPEG

A JPEG is walked marker by marker from `FF D8` (SOI) to `FF D9` (EOI). Each marker segment is kept whole or removed whole; entropy-coded scan data after an SOS header is copied unchanged up to the next marker (a `FF` followed by anything but `00`, `D0`–`D7` or `FF`).

| Segment | Rule | Why |
| --- | --- | --- |
| APP0 `JFIF\0` | **Kept** as its first 14 payload bytes with the thumbnail width and height (payload bytes 12 and 13) set to 0, which drops an embedded thumbnail; a payload shorter than 14 bytes is kept as it is | Colour-space hint; the thumbnail is a second copy of the image |
| APP0, any other (`JFXX\0` thumbnails, `AVI1`, …) | Removed | Thumbnails or application data |
| APP1 (Exif, XMP, extended XMP, any other) | Removed; the first `Exif\0\0` APP1 gives the [orientation](#orientation), written back as an APP1 `Exif\0\0` segment of the minimal Exif data (`FF E1 00 22 45 78 69 66 00 00` + the 26 bytes, 36 bytes in all) in the position of the removed segment | Camera, GPS, dates, the Exif thumbnail, XMP edit history |
| APP2 `ICC_PROFILE\0` (every chunk of it) | **Kept** | Colour rendering |
| APP2, any other (`MPF\0` multi-picture, `FPXR` FlashPix) | Removed | Index of extra images; Exif extension data |
| APP13 (Photoshop IRB, IPTC) | Removed | Captions, names, places, a Photoshop thumbnail |
| APP14 `Adobe` | **Kept** | The colour transform some JPEGs need to decode correctly |
| APP3–APP12, APP15, APP14 not `Adobe` | Removed | Application data (Ducky, Picture Info, HDR and gain-map extensions, …) |
| COM (`FF FE`) | Removed | Free-text comments |
| SOFn, DHT, DQT, DRI, DAC, DNL, SOS and its scan data, RSTn, `JPGn`, TEM, and every other marker | **Kept**, byte for byte | Image data and decoding tables |
| Fill bytes (extra `FF` before a marker) | Removed | Padding; carries nothing |
| Everything after EOI | Removed | Appended images, motion-photo video, hidden payloads |

A file that does not reach EOI is malformed.

### PNG

A PNG is walked chunk by chunk from its 8-byte signature to `IEND`. A chunk kept is copied byte for byte, its CRC included; CRCs are **not verified** (a decoder decides what a bad CRC means, and a kept chunk is unchanged). The one chunk gitsheets writes, the minimal `eXIf`, gets a CRC computed for it.

| Chunk | Rule | Why |
| --- | --- | --- |
| `IHDR`, `PLTE`, `IDAT`, `IEND` | **Kept** | Critical: the image |
| `tRNS`, `gAMA`, `cHRM`, `sRGB`, `iCCP`, `sBIT`, `cICP`, `mDCV`, `cLLI`, `bKGD`, `pHYs` | **Kept** | Transparency, colour and HDR rendering, background, pixel aspect |
| `acTL`, `fcTL`, `fdAT` | **Kept** | APNG animation |
| `eXIf` | Removed; the first one gives the [orientation](#orientation), written back as an `eXIf` chunk of the minimal Exif data (length 26) in the position of the removed chunk | Camera, GPS, dates |
| `tEXt`, `zTXt`, `iTXt` | Removed | Text, XMP, authoring software, comments |
| `tIME` | Removed | Last-modification time |
| Any other ancillary chunk (first letter lowercase: `hIST`, `sPLT`, `oFFs`, `pCAL`, `sCAL`, `sTER`, `dSIG`, `caBX`, private chunks, …), whether or not it is safe-to-copy | Removed | A decoder must already ignore an ancillary chunk it does not know, so removing it never changes how the image is drawn; "safe-to-copy" says whether a chunk depends on the pixels, not whether it is private |
| Any other critical chunk (first letter uppercase) | The file is **malformed** | A decoder must refuse an unknown critical chunk, and it cannot be judged safe to keep or to drop |
| Everything after `IEND` | Removed | Appended payloads |

The first chunk must be `IHDR`, and every chunk type must be four ASCII letters. A file that does not reach `IEND` is malformed.

### WebP

A WebP is a RIFF container: `RIFF`, a little-endian 32-bit size, `WEBP`, then chunks (a four-character code, a little-endian 32-bit size, the payload, and one pad byte when the size is odd). The file ends where the RIFF size says; every byte after it is removed. A stripped file's RIFF size is recomputed.

| Chunk | Rule | Why |
| --- | --- | --- |
| Simple file (first chunk `VP8 ` or `VP8L`) | The first chunk is **kept**; any chunk after it is removed | A simple file holds no metadata; a chunk appended to one is not part of the format |
| `VP8X` (extended file header) | **Kept**, with the XMP flag (`0x04` of its first byte) cleared and the EXIF flag (`0x08`) set exactly when a minimal `EXIF` chunk is written; its other bytes unchanged | The flags must name only the chunks present |
| `ICCP`, `ANIM`, `ALPH`, `VP8 `, `VP8L` | **Kept** | Colour, animation, alpha, image data |
| `ANMF` | **Kept**: its 16-byte frame header unchanged, and within its frame data `ALPH`, `VP8 ` and `VP8L` kept and any other chunk removed (the `ANMF` size recomputed when one is) | Animation frames |
| `EXIF` | Removed; the first one gives the [orientation](#orientation) (its payload read as Exif data, with or without a leading `Exif\0\0`), written back as an `EXIF` chunk of the minimal Exif data (size 26) in the position of the removed chunk | Camera, GPS, dates |
| `XMP ` | Removed | Edit history, names, places |
| Any other chunk | Removed | Readers ignore unknown chunks, so removing one never changes how the image is drawn |

A first chunk other than `VP8 `, `VP8L` or `VP8X` is malformed.

### Malformed files

A file whose structure the strip rule cannot walk is refused with `ValidationError` `attachment_malformed` (issue `code: 'metadata'`), and nothing from the call is stored. Malformed means: a segment or chunk whose length is below its minimum or runs past the end of the file (or past the RIFF size, or past its `ANMF`), a JPEG marker where none can be (`FF` followed by `00` outside scan data, a second SOI), a missing JPEG EOI or PNG `IEND`, a PNG whose first chunk is not `IHDR` or with a chunk type that is not four letters, an unknown PNG critical chunk, a WebP RIFF size below 4 or past the end of the file, a WebP whose first chunk is not an image or `VP8X` chunk, or a `VP8X` payload shorter than 10 bytes. The message names the byte offset where the walk stopped.

The walk never allocates from a length field (a length is checked against the bytes that remain before anything is read through it), the output is never larger than the input plus the 36-byte minimal Exif segment, and the work is linear in the input's size: no input makes it panic, loop or allocate without bound.

### What a write stores and reports

- **The stored blob is the stripped bytes.** When stripping changes the bytes, the core writes the stripped bytes as a new blob and places that blob, so the stored hash differs from the hash of the bytes the caller gave (or of the `BlobHandle` it passed). The given blob stays in the object store, unreferenced, until git's garbage collection removes it.
- **The write reports what it stored.** `setAttachments` resolves to a map of each name to the `BlobHandle` of the stored blob (`hash`, `size`), and `setAttachment` to that one handle; Python's `set_attachments` returns `{name: hash}` and `set_attachment` the hash. Without stripping (no policy, `metadata = 'keep'`, or bytes with nothing to strip) the reported hash is the given one. A caller that needs to know whether bytes were changed compares the reported hash with its own.
- **Stripping is idempotent.** Stripping stripped bytes gives the same bytes, so writing an already-stripped attachment, or writing the same original twice, stores the same blob, and a transaction that changes nothing else makes no commit.
- **Transactions.** Stripping happens when `setAttachment(s)` runs, inside a transaction or in permissive mode alike, against the policy the writer sees (the transaction's own tree).

### Not stripped

- Attachments of a sheet with no `[gitsheet.attachments]` table, or with `metadata = 'keep'`: the bytes are stored exactly as given.
- Anything placed by `tx.writeFile`, a rename's directory move, a merge, a sync or a plain git commit.
- Attachments already in the tree: declaring `metadata = 'strip'`, or upgrading to a release that defaults to it, rewrites nothing. A writer that wants them stripped writes them again.
- Types other than the three in the type table, PDFs and documents included: out of scope until a type joins the table with its rule.

## Size limits

Without an [attachment policy](#attachment-policy), gitsheets imposes no size limit. Practical limits come from git itself:

- Single blob: git happily stores multi-GB blobs but performance degrades
- Repo total: git LFS is the conventional answer for large binary repos
- For attachments larger than ~10 MB, consider whether the data belongs in the gitsheets repo at all or in object storage referenced by URL from the record

The library does not invoke git LFS automatically. Consumers wanting LFS configure it via `.gitattributes` in the data repo themselves.

These are the library's rules, for every writer. `gitsheets-api` writes through the [attachment policy](#attachment-policy) above and adds its own steps for writes made through it: it takes files only on a sheet that declares a policy, and checks each part's declared `Content-Type` against its name ([api/http.md § Attachments through the API](../api/http.md#attachments-through-the-api)). It strips no metadata itself: the [stripping](#metadata-stripping) above is what it relies on.

## Coordinates with

- [api/sheet.md](../api/sheet.md)
- [behaviors/path-templates.md](path-templates.md)
- [behaviors/transactions.md](transactions.md)
- [GitHub #140](https://github.com/JarvusInnovations/gitsheets/issues/140) — iterator API (shipped v1.1)
