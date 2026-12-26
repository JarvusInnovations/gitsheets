---
status: accepted
date: 2026-12-21
supersedes: []
superseded_by:
governs:
  - specs/behaviors/attachments.md
---

# 0002: Strip attachment metadata by editing the container, not by re-encoding

## Question

When a sheet's attachment policy strips metadata from JPEG, PNG and WebP attachments, how are the metadata blocks removed?

## Constraints

- Stripping runs in the Rust core, for every binding and both CLIs, so the core would have to carry whatever it needs.
- The HTTP API's first design re-encoded images with `sharp` before any git write.
- Untrusted uploads reach this code.

## Options

### A: Byte-level container edit, no decoder

- **Buys:** Cut whole segments or chunks, adjust only the headers that name them, copy image data unchanged. Lossless; no codec in the core; no pixel decoding, so no pixel-bomb exposure.
- **Costs:** A hand-written walker per container format, which must itself define what a malformed file is.

### B: Decode and re-encode

- **Buys:** What the API's first design did with `sharp`; the output carries only what the encoder writes.
- **Costs:** Lossy, needs a codec in the core, slower, and a pixel-bomb risk.

## Choice

A. It keeps the image data byte for byte, needs no codec in the core, and never allocates per pixel.

- B lost because it is lossy, needs a codec in the core, is slower and carries a pixel-bomb risk.

Consequences: the HTTP API dropped its `sharp` re-encode and relies on the core. A file the walk cannot strip is refused (`attachment_malformed`) rather than stored unstripped. A `metadata = "keep"` option exists because the project owner could "imagine scenarios where users might want metadata preserved". Within option A, the `img-parts` crate was evaluated and declined in favor of hand-written walkers, because it falls short of the spec's malformed-file rule for JPEG and WebP.

Decided by the project owner. This record was written after the fact, on 2026-12-25, from `plans/attachment-metadata-strip.md` (Scope and Decisions 1 and 1a) and pull request #411.

## Revisit if

- The core gains an image codec for another reason, removing the cost of carrying one for this.
- The walker refuses enough real-world files (the risk the plan named) that `keep` becomes the common setting.
