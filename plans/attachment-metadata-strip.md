---
status: done
depends: [attachment-policy-core]
specs:
  - specs/behaviors/attachments.md
  - specs/api/errors.md
  - specs/api/sheet.md
  - specs/api/conventions.md
  - specs/api/cli.md
  - specs/api/axi.md
  - specs/api/python-binding.md
  - specs/concepts.md
  - specs/deferred.md
issues: []
pr: 411
---

# Plan: strip attachment metadata in the core

## Scope

A sheet's `[gitsheet.attachments]` table gains `metadata = "strip" | "keep"`
(absent: `"strip"`). Under `strip`, every attachment written through
`setAttachment(s)` (Node, Python, `git sheet upsert --attachment`,
`gitsheets-axi attachment set`) has its metadata blocks removed in the core
before it is stored, by a byte-level walk of the JPEG, PNG or WebP container:
no pixel decoding, no image crate. Orientation survives as a minimal Exif
block. A file the walk cannot strip is refused with the new
`attachment_malformed` (422).

The author decided this on 2026-12-20: "yeah let's put it in the core and add
the option", noting "I can imagine scenarios where users might want metadata
preserved" (hence `keep`). The HTTP API (#397) then drops its `sharp`
re-encode and relies on the core.

Out: stripping without a policy table and non-image types (both written into
`specs/deferred.md` with why); rewriting attachments already stored; stripping
on `tx.writeFile`, renames, merges, syncs; a sniffing type detector; pixel
bounds (an API concern, see Notes).

## Implements

- `specs/behaviors/attachments.md` § Attachment policy (the `metadata` key,
  the upgrade note), § Attachment types (no type without a strip rule),
  § What is checked (step 4, `maxSize` on given bytes), § Metadata stripping
  (principles, orientation bytes, the JPEG / PNG / WebP tables, malformed
  files, what a write stores and reports, not stripped), § API (return
  values).
- `specs/api/errors.md` (`attachment_malformed`, issue code `'metadata'`).
- `specs/api/sheet.md`, `specs/api/conventions.md` (`AttachmentPolicy.metadata`,
  `setAttachment(s)` results).
- `specs/api/cli.md` (the `+` line and the stderr line when stripped),
  `specs/api/axi.md` (`bytes`/`hash` stored, `metadata: stripped`,
  `given_bytes`, `ATTACHMENT_MALFORMED`, no-op after stripping).
- `specs/api/python-binding.md` (stripping, `set_attachment(s)` return).
- `specs/concepts.md`, `specs/deferred.md`.

## Approach

Where it lives: a new core module `rust/gitsheets-core/src/attachment_strip.rs`
(`strip(kind, bytes) -> Result<Vec<u8>, Malformed>`), called from
`Sheet::set_attachments` / `check_attachment_policy` in `sheet.rs`; config in
`config.rs`; the error in `error.rs`. Bindings only marshal the new return
value.

### Decisions (each with the alternative)

1. **Byte-level container edit, no decoder.** Cut whole segments/chunks,
   adjust only the headers that name them (JFIF thumbnail dims, `VP8X` flags,
   RIFF and `ANMF` sizes), copy image data unchanged. Alternative: decode and
   re-encode (what #397 does with `sharp`). Rejected: lossy, needs a codec in
   the core, slower, and a pixel bomb risk.
1a. **Hand-written walkers, no crate (`img-parts` evaluated and declined).**
   The author asked which crate; `img-parts` 0.4.2 (MIT/Apache-2.0,
   `forbid(unsafe_code)`, MSRV 1.63, deps `bytes` and `crc32fast` (already in
   the tree through gix) plus `miniz_oxide` 0.9 and `adler2` (new)) was read
   and run against this plan's fixtures and fuzz loop in a scratch crate.
   What it does well: no panics in 27 000 mutated inputs, no allocation from
   a length field (every split is checked), parse-then-encode idempotent and
   byte-identical for an unchanged structure, PNG chunks and top-level RIFF
   chunks listed by type, bytes after `IEND` / the RIFF size dropped. Where it
   falls short of this spec:
   - **JPEG**: segments are parsed only up to the first SOS; every later scan,
     any APPn/COM between progressive scans, EOI and the bytes after it are one
     opaque "entropy" blob that is not in the public API. So a COM or APP1
     after the first scan stays invisible, trailing data after EOI cannot be
     cut, and a missing EOI is accepted (51 of 860 truncations of one fixture
     parsed). Non-marker junk between segments is silently skipped, not
     refused. The tail walk, the hard half of the JPEG rule, would still be
     ours.
   - **WebP**: `ANMF` is opaque (frames not walked); an unknown first chunk
     or no chunk at all is accepted.
   - **PNG**: the best fit, but it accepts a file without `IEND` (19 cuts at
     chunk boundaries parsed), a first chunk other than `IHDR`, and an unknown
     critical chunk; and it refuses any CRC mismatch (stricter than decision 7).
   Using it for PNG and top-level RIFF only would replace about 70 of the
   module's ~330 lines while adding two new crates, ~115 KB of release code
   (measured: a scratch binary 461 KB → 578 KB, mostly `miniz_oxide` for its
   iCCP helpers; against a ~29 MB addon that is not the deciding factor), and
   a second malformed-input policy to reconcile with ours. The walk *is* the
   malformed rule, so the module owns it. Orientation: one tag read and one
   fixed 26-byte block are hand-written; `kamadak-exif` (read-only) would add
   a dependency to read one SHORT and still not write the block.
2. **JPEG keep-list, not drop-list, for APPn.** Kept: APP0 `JFIF` (thumbnail
   removed), APP2 `ICC_PROFILE`, APP14 `Adobe`. Every other APPn and COM is
   dropped. Alternative: drop only APP1/APP13/COM. Rejected: APP3–APP12 carry
   vendor data (Ducky, Picture Info, MPF-adjacent HDR data), and an unknown
   block is where a writer hides things.
3. **ICC kept.** It changes colour rendering (a Display P3 photo shifts
   without it); it can fingerprint a device or editing software, but far
   less than the Exif it travels with. Alternative: drop ICC. Rejected:
   visible colour change on every wide-gamut phone photo. The review point:
   if the author prefers maximum privacy, ICC is one line in each table.
4. **APP14 Adobe kept** (decoding depends on its transform flag); **MPF,
   FPXR, JFXX dropped**; JFIF's own thumbnail cut by rewriting the APP0 to its
   14-byte header with thumbnail dims 0.
5. **PNG: drop every ancillary chunk not on the keep-list**, safe-to-copy or
   not. The safe-to-copy bit tells an editor whether a chunk depends on the
   pixels; it says nothing about privacy. Since decoders must ignore unknown
   ancillary chunks, dropping one never changes rendering. Alternative: keep
   unknown safe-to-copy chunks. Rejected: private chunks (e.g. C2PA `caBX`,
   Apple `iDOT`, vendor data) would survive.
6. **PNG: an unknown critical chunk is malformed.** Dropping it changes
   meaning; keeping it may keep data; a standard decoder refuses the file
   anyway. Alternative: pass it through. Rejected under "refuse, never store
   unstripped".
7. **PNG CRCs not verified**; kept chunks are copied with their CRCs; only the
   written `eXIf` gets a fresh CRC (a ~15-line CRC-32 in the module).
   Alternative: verify and refuse bad CRCs. Rejected: adds a refusal browsers
   do not make, and nothing kept is changed.
8. **WebP: drop unknown chunks** (readers ignore them); `ANMF` frame data is
   walked too, keeping `ALPH`/`VP8 `/`VP8L`. A simple (`VP8 `/`VP8L`) file
   keeps only its first chunk.
9. **Orientation: minimal Exif, big-endian, in place.** Read from the first
   Exif block (both byte orders); written only for values 2–8 as the 26 bytes
   in the spec, in the removed block's position (APP1 / `eXIf` / `EXIF`).
   Alternative: preserve the original byte order. Rejected: one canonical
   form makes the output a pure function of (orientation, rest of file),
   which keeps it idempotent and lets Node and Python tests compare bytes.
   A malformed Exif interior yields "no orientation", not a refusal: the
   block is removed whole either way, and a decoder would not rotate it.
10. **Types: no pass-through.** `strip` matches exhaustively on
    `AttachmentType`, so a fourth type cannot be added without a rule (the
    compiler enforces the spec sentence).
11. **Malformed is a refusal (`attachment_malformed`, 422, issue code
    `'metadata'`)**, raised only under `strip`. Under `keep` nothing is
    walked (today's behavior). Name/status follow the other three: a
    `ValidationError`, 422 like `attachment_count_exceeded` (the content is
    unprocessable; 415 would claim the type is wrong). A JPEG without EOI is
    malformed (strict; listed for review).
12. **Order and size.** Per attachment: type, size (on the given bytes, from
    the header), signature, strip; then count. `maxSize` on given bytes bounds
    the work before it is done. Alternative: measure after stripping.
    Rejected: the limit would depend on what the strip finds, and an
    unbounded input would be walked first.
13. **Return the stored blobs.** Core `set_attachments` returns
    `Vec<StoredAttachment { name, hash, size }>`; napi returns it as an array;
    TS `setAttachments` resolves to `Record<string, BlobHandle>` and
    `setAttachment` to `BlobHandle` (was `void`: widening a `Promise<void>` is
    source-compatible); Python returns `{name: hash}` / the hash, matching its
    `get_attachments` shape. Alternative: keep `void` and make callers re-read.
    Rejected: the caller cannot otherwise learn the stored hash before commit
    without a second lookup, and the API needs it for its response.
14. **Write blobs after all checks.** Stripped bytes are held until the whole
    call passes (count included), then written; a refused call writes no
    stripped blob.
15. **CLI says it quietly.** stdout keeps `+ <path>/<name>`; one stderr line
    only when bytes changed. axi adds `metadata: stripped` and `given_bytes`
    only when bytes changed, and reports the stored `bytes`.

### Steps

1. `config.rs`: `AttachmentMetadata { Strip, Keep }`, `AttachmentPolicy.metadata`;
   parse the optional key; unknown-key message names it. Tests.
2. `error.rs` + `lib.rs`: `Error::AttachmentMalformed` (code, class, status,
   message, issues), the code-table test, `simulate_core_error`.
3. `attachment_strip.rs`: the three walkers, orientation read/write, CRC-32,
   unit tests per format (see Validation), deterministic fuzz loop.
4. `sheet.rs`: step 4 in `check_attachment_policy`, the write of stripped
   blobs, the `StoredAttachment` return; update policy tests to valid minimal
   images; add strip/keep/no-table tests.
5. napi (`setAttachments`/`setAttachment` return), regenerate `index.d.ts`,
   `binding.cjs` nothing (errors are generic); napi tests.
6. Python (`set_attachments` return dict, wrapper docstrings/types); tests,
   Node↔Python byte-identity for one stripped JPEG.
7. TS: `errors.ts`/`core.ts` codes, `AttachmentPolicy.metadata`,
   `parseConfigEntry`, `setAttachment(s)` return; tests (permissive and tx).
8. CLI stderr line; axi output and no-op; axi error mapping; tests.
9. Docs (`docs/api.md`, `docs/concepts.md`, `docs/cli.md`, `docs/axi.md`),
   skill references (`skills/gitsheets/references/api.md`, `axi.md`).

## Validation

- [x] Rust, per format: every removed block type is gone and the output still
      walks with the module's own walker; scan / `IDAT` / `VP8`-`VP8L`-`ALPH`
      payloads byte-identical to the input's; ICC kept; JFIF thumbnail cut.
- [x] Orientation: all 8 values in both Exif byte orders for JPEG, and PNG
      and WebP, give exactly the minimal block (none for 1); no other Exif
      tag survives (fake GPS bytes and "secret place" absent everywhere,
      thumbnails and post-EOI/IEND/RIFF-end data included).
- [x] Idempotent: `strip(strip(x)) == strip(x)` for every fixture.
- [x] Malformed refused without panic: truncation at every byte of each
      fixture, lengths past the end, a fixed-seed loop of random truncations
      and bit flips with bounded output size and time.
- [x] `metadata = 'keep'` and no table store bytes verbatim; a malformed file
      is accepted under `keep`.
- [x] Config: `strip`/`keep`/absent parse; any other value, or a non-string,
      is `config_invalid` naming `gitsheet.attachments.metadata`.
- [x] `set_attachments` returns the stored hash/size; `maxSize` measured on
      given bytes; refused calls stage nothing; a re-write of the same
      original in a transaction commits nothing.
- [x] napi, Python, TS (permissive and tx), `git sheet upsert --attachment`
      (stderr line) and `gitsheets-axi attachment set` (`metadata: stripped`,
      no-op on re-set): one round trip each storing and reporting the
      stripped bytes; Node and Python store byte-identical blobs for the same
      input.
- [x] Existing attachment suites pass (with fixtures made valid where a
      policy now strips).
- [x] CI mirror: `cargo test -p gitsheets-core`, `cargo clippy --workspace
      --all-targets -- -D warnings`, napi suite, Python suite, workspace
      `npm run build`, `npm run type-check`, `npm test`, `specops next`,
      `git diff --check`.

## Risks / unknowns

- **Compatibility: sheets that already declare `[gitsheet.attachments]`
  (possible since core 0.15.0, released 2026-12-20) start stripping on
  upgrade.** Stored hashes then differ from given ones; a caller that
  compared the hash it wrote with the tree's sees a difference. Mitigation:
  `metadata = 'keep'`, written into the spec, the docs and the release notes.
  Exposure is one day old.
- **A real-world file the walker refuses.** Truncated JPEGs without EOI and
  PNGs with vendor critical chunks will now fail under `strip`. Mitigation:
  `keep`; the refusal names the byte offset.
- **Orientation in PNG/WebP** is honoured unevenly by viewers; preserving it
  is still right (it is what the file said).
- A core change: `core-napi-v0.16.0` precedes the JS release.

## Notes

- **Release order.** Merge the PR → tag `core-napi-v0.16.0` on `develop`
  (napi manifests un-bumped) → wait for the 7 packages on npm → PR the
  manifest sync (`rust/gitsheets-napi` version and `optionalDependencies`,
  `npm/*/package.json`, `packages/gitsheets`' `@gitsheets/core-napi` range
  `^0.16.0`, lockfile) → merge → the `Release: v*` PR for `gitsheets` and
  `gitsheets-axi`, whose notes carry the compatibility note. Python: bump
  `rust/gitsheets-py/Cargo.toml` on `develop`, then tag `py-v<that>` from a
  rust-core-green commit. Versions are the expected next ones, not decided.
- **For #397 (HTTP API).** Its parser must accept `metadata`; it drops the
  `sharp` re-encode and its "metadata stripped by re-encoding" sentences and
  reports the hash `setAttachment` returns. Without decoding, a pixel-count
  bound has nothing to protect (the core never allocates per pixel); it
  remains only if the API wants a product limit on dimensions, which would
  need a header read, not a decode. The signature gate is the core's already.

- **Checks run** on the branch (Node 22.23.4, Rust 1.99.1, local release
  addon, nothing pushed so CI has not run): `cargo build --workspace
  --all-targets`; `cargo test -p gitsheets-core` (461 passed, 5 ignored, plus
  corpus parity 4); `cargo clippy --workspace --all-targets -- -D warnings`
  (clean); napi `npm test` (168 passed); Python wheel + `pytest tests/` in a
  scratch uv venv (157 passed, the new Node↔Python stripped-blob parity test
  included); workspace `npm run build`, `npm run type-check`, `npm test`
  (gitsheets 782, gitsheets-axi 204, napi 168 passed); `specops next`;
  `git diff --check`. New Rust is rustfmt-clean; no other file reformatted.
- **Manual decode check (not committed):** Pillow in a scratch venv made a
  64×48 JPEG, PNG and lossless WebP, each with an sRGB ICC profile, Exif
  orientation 6, an ImageDescription and GPS IFD ("secret place",
  "FAKE-GPS-0-0"), plus a JPEG comment and trailer, a PNG `tEXt` and trailer,
  and WebP XMP. Written through the Python binding under a stripping policy,
  all three decoded, pixels identical to the originals, Exif held only tag
  274 = 6, ICC identical, and neither string was anywhere in the bytes.
- **Fixture strings** are invented: "secret place", "FAKE-GPS-0-0" at 0,0.

## Follow-ups

(At closeout.)
