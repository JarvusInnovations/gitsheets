//! Attachment metadata stripping — `specs/behaviors/attachments.md`
//! "Metadata stripping".
//!
//! A byte-level edit of the JPEG, PNG or WebP container: whole metadata
//! segments / chunks are cut out, the few header fields that name them are
//! adjusted, and every byte of image data is copied unchanged. Nothing is
//! decoded. The walk never reads through a length field it has not checked
//! against the bytes that remain, never allocates more than the input plus
//! [`MAX_GROWTH`], and visits each input byte a bounded number of times.

use std::fmt;

use crate::config::AttachmentType;

/// A file whose structure the strip rule cannot walk: where the walk stopped
/// and why. The message names the byte offset.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Malformed {
    pub offset: usize,
    pub message: String,
}

impl fmt::Display for Malformed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

/// `<what> at byte <offset>`.
fn malformed<T>(offset: usize, what: &str) -> Result<T, Malformed> {
    Err(Malformed {
        offset,
        message: format!("{what} at byte {offset}"),
    })
}

/// `<kind> at byte <offset> runs past the end of <container>`.
fn overrun<T>(kind: &str, offset: usize, container: &str) -> Result<T, Malformed> {
    Err(Malformed {
        offset,
        message: format!("{kind} at byte {offset} runs past the end of {container}"),
    })
}

/// The most a stripped file can exceed its input by: one minimal Exif
/// segment (the JPEG APP1 form is the largest).
pub const MAX_GROWTH: usize = 36;

/// Strip `bytes` of type `kind`. Exhaustive over [`AttachmentType`]: a type
/// cannot join the table without a rule here (no pass-through).
pub fn strip(kind: AttachmentType, bytes: &[u8]) -> Result<Vec<u8>, Malformed> {
    match kind {
        AttachmentType::Jpeg => strip_jpeg(bytes),
        AttachmentType::Png => strip_png(bytes),
        AttachmentType::Webp => strip_webp(bytes),
    }
}

// ── orientation ─────────────────────────────────────────────────────────────

/// The 26-byte minimal Exif (TIFF) data holding only IFD0 `Orientation`,
/// big-endian — the bytes the spec's "Orientation" section lists.
pub fn minimal_exif(orientation: u16) -> [u8; 26] {
    let v = orientation.to_be_bytes();
    [
        0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08, // "MM", 42, IFD0 at 8
        0x00, 0x01, // one entry
        0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, // Orientation, SHORT, 1
        v[0], v[1], 0x00, 0x00, // value, left-justified
        0x00, 0x00, 0x00, 0x00, // no next IFD
    ]
}

/// The IFD0 `Orientation` of Exif (TIFF) data, when it is a SHORT of count
/// 1 with a value 2–8. Anything unreadable is `None` (stored upright).
pub fn exif_orientation(tiff: &[u8]) -> Option<u16> {
    let le = match tiff.get(0..2)? {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let u16_at = |o: usize| -> Option<u16> {
        let b: [u8; 2] = tiff.get(o..o.checked_add(2)?)?.try_into().ok()?;
        Some(if le {
            u16::from_le_bytes(b)
        } else {
            u16::from_be_bytes(b)
        })
    };
    let u32_at = |o: usize| -> Option<u32> {
        let b: [u8; 4] = tiff.get(o..o.checked_add(4)?)?.try_into().ok()?;
        Some(if le {
            u32::from_le_bytes(b)
        } else {
            u32::from_be_bytes(b)
        })
    };
    if u16_at(2)? != 42 {
        return None;
    }
    let ifd = usize::try_from(u32_at(4)?).ok()?;
    let count = usize::from(u16_at(ifd)?);
    for i in 0..count {
        let entry = ifd.checked_add(2)?.checked_add(i.checked_mul(12)?)?;
        if u16_at(entry)? != 0x0112 {
            continue;
        }
        if u16_at(entry + 2)? != 3 || u32_at(entry + 4)? != 1 {
            return None;
        }
        let v = u16_at(entry + 8)?;
        return (2..=8).contains(&v).then_some(v);
    }
    None
}

// ── JPEG ────────────────────────────────────────────────────────────────────

fn strip_jpeg(b: &[u8]) -> Result<Vec<u8>, Malformed> {
    if !b.starts_with(&[0xFF, 0xD8]) {
        return malformed(0, "missing SOI");
    }
    let mut out = Vec::with_capacity(b.len().saturating_add(MAX_GROWTH));
    out.extend_from_slice(&[0xFF, 0xD8]);
    let mut pos = 2;
    let mut exif_seen = false;
    loop {
        match b.get(pos) {
            None => return malformed(pos, "file ends before EOI"),
            Some(0xFF) => {}
            Some(_) => return malformed(pos, "expected a marker"),
        }
        // Fill bytes: any run of FF before the marker byte.
        let mut p = pos + 1;
        while b.get(p) == Some(&0xFF) {
            p += 1;
        }
        let Some(&m) = b.get(p) else {
            return malformed(p, "file ends before EOI");
        };
        let start = p - 1; // the FF just before the marker byte
        match m {
            0x00 => return malformed(start, "FF 00 outside scan data"),
            0xD8 => return malformed(start, "second SOI"),
            0xD9 => {
                out.extend_from_slice(&[0xFF, 0xD9]);
                return Ok(out);
            }
            0x01 | 0xD0..=0xD7 => {
                out.extend_from_slice(&[0xFF, m]);
                pos = p + 1;
                continue;
            }
            _ => {}
        }
        let Some(len) = b.get(p + 1..p + 3) else {
            return overrun("segment", start, "the file");
        };
        let len = usize::from(u16::from_be_bytes([len[0], len[1]]));
        if len < 2 {
            return malformed(start, "segment length below 2");
        }
        let end = p + 1 + len;
        if end > b.len() {
            return overrun("segment", start, "the file");
        }
        let segment = &b[start..end];
        let payload = &b[p + 3..end];
        match m {
            0xE0 => {
                if payload.starts_with(b"JFIF\0") {
                    if payload.len() >= 14 {
                        out.extend_from_slice(&[0xFF, 0xE0, 0x00, 0x10]);
                        out.extend_from_slice(&payload[..12]);
                        out.extend_from_slice(&[0, 0]);
                    } else {
                        out.extend_from_slice(segment);
                    }
                }
            }
            0xE1 => {
                if !exif_seen && payload.starts_with(b"Exif\0\0") {
                    exif_seen = true;
                    if let Some(v) = exif_orientation(&payload[6..]) {
                        out.extend_from_slice(&[0xFF, 0xE1, 0x00, 0x22]);
                        out.extend_from_slice(b"Exif\0\0");
                        out.extend_from_slice(&minimal_exif(v));
                    }
                }
            }
            0xE2 => {
                if payload.starts_with(b"ICC_PROFILE\0") {
                    out.extend_from_slice(segment);
                }
            }
            0xEE => {
                if payload.starts_with(b"Adobe") {
                    out.extend_from_slice(segment);
                }
            }
            0xE3..=0xED | 0xEF | 0xFE => {}
            0xDA => {
                out.extend_from_slice(segment);
                // Entropy-coded data: up to the first FF that is not stuffing
                // (FF 00) or a restart marker (FF D0–D7).
                let mut q = end;
                let scan_end = loop {
                    let Some(off) = b[q..].iter().position(|&x| x == 0xFF) else {
                        return malformed(b.len(), "file ends inside scan data before EOI");
                    };
                    let f = q + off;
                    match b.get(f + 1) {
                        None => return malformed(f, "file ends inside scan data before EOI"),
                        Some(0x00) | Some(0xD0..=0xD7) => q = f + 2,
                        Some(_) => break f,
                    }
                };
                out.extend_from_slice(&b[end..scan_end]);
                pos = scan_end;
                continue;
            }
            _ => out.extend_from_slice(segment),
        }
        pos = end;
    }
}

// ── PNG ─────────────────────────────────────────────────────────────────────

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Ancillary chunks kept: rendering, colour, transparency, APNG.
const PNG_KEEP: [&[u8; 4]; 14] = [
    b"tRNS", b"gAMA", b"cHRM", b"sRGB", b"iCCP", b"sBIT", b"cICP", b"mDCV", b"cLLI", b"bKGD",
    b"pHYs", b"acTL", b"fcTL", b"fdAT",
];

fn strip_png(b: &[u8]) -> Result<Vec<u8>, Malformed> {
    if !b.starts_with(&PNG_SIGNATURE) {
        return malformed(0, "missing PNG signature");
    }
    let mut out = Vec::with_capacity(b.len());
    out.extend_from_slice(&PNG_SIGNATURE);
    let mut pos = PNG_SIGNATURE.len();
    let mut first = true;
    let mut exif_seen = false;
    loop {
        if pos == b.len() {
            return malformed(pos, "file ends before IEND");
        }
        let Some(head) = b.get(pos..pos + 8) else {
            return overrun("chunk", pos, "the file");
        };
        let n = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
        if n > 0x7FFF_FFFF {
            return malformed(pos, "chunk length over 2^31-1");
        }
        let ty: [u8; 4] = [head[4], head[5], head[6], head[7]];
        if !ty.iter().all(u8::is_ascii_alphabetic) {
            return malformed(pos + 4, "chunk type is not four letters");
        }
        let end = match (pos + 12).checked_add(n as usize) {
            Some(end) if end <= b.len() => end,
            _ => return overrun("chunk", pos, "the file"),
        };
        if first {
            if &ty != b"IHDR" {
                return malformed(pos + 4, "first chunk is not IHDR");
            }
            first = false;
        }
        let chunk = &b[pos..end];
        let data = &b[pos + 8..end - 4];
        match &ty {
            b"IHDR" | b"PLTE" | b"IDAT" => out.extend_from_slice(chunk),
            b"IEND" => {
                out.extend_from_slice(chunk);
                return Ok(out);
            }
            t if PNG_KEEP.contains(&t) => out.extend_from_slice(chunk),
            b"eXIf" => {
                if !exif_seen {
                    exif_seen = true;
                    if let Some(v) = exif_orientation(data) {
                        let exif = minimal_exif(v);
                        out.extend_from_slice(&(exif.len() as u32).to_be_bytes());
                        let crc_from = out.len();
                        out.extend_from_slice(b"eXIf");
                        out.extend_from_slice(&exif);
                        let crc = crc32(&out[crc_from..]);
                        out.extend_from_slice(&crc.to_be_bytes());
                    }
                }
            }
            t if t[0].is_ascii_uppercase() => {
                return malformed(
                    pos + 4,
                    &format!("unknown critical chunk {:?}", String::from_utf8_lossy(t)),
                );
            }
            _ => {}
        }
        pos = end;
    }
}

/// CRC-32 (ISO-HDLC, as PNG uses), bitwise: only the one chunk gitsheets
/// writes is checksummed, so no table is worth keeping.
pub(crate) fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

// ── WebP ────────────────────────────────────────────────────────────────────

/// One RIFF chunk: its four-character code, its payload, and the whole
/// chunk as stored (header, payload, pad byte).
struct RiffChunk<'a> {
    fourcc: [u8; 4],
    payload: &'a [u8],
    whole: &'a [u8],
}

/// Walk the RIFF chunks of `data` (which begins at file offset `base`).
fn riff_chunks(data: &[u8], base: usize) -> Result<Vec<RiffChunk<'_>>, Malformed> {
    let mut chunks = Vec::new();
    let mut pos = 0;
    while pos < data.len() {
        let Some(head) = data.get(pos..pos + 8) else {
            return overrun("chunk", base + pos, "its container");
        };
        let size = u32::from_le_bytes([head[4], head[5], head[6], head[7]]) as usize;
        let ends = (pos + 8)
            .checked_add(size)
            .and_then(|p| Some((p, p.checked_add(size & 1)?)));
        let (payload_end, end) = match ends {
            Some((p, e)) if e <= data.len() => (p, e),
            _ => return overrun("chunk", base + pos, "its container"),
        };
        chunks.push(RiffChunk {
            fourcc: [head[0], head[1], head[2], head[3]],
            payload: &data[pos + 8..payload_end],
            whole: &data[pos..end],
        });
        pos = end;
    }
    Ok(chunks)
}

/// Append a chunk built from `fourcc` and `payload`, padded to even.
fn push_chunk(out: &mut Vec<u8>, fourcc: &[u8; 4], payload: &[u8]) {
    out.extend_from_slice(fourcc);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    if payload.len() & 1 == 1 {
        out.push(0);
    }
}

fn strip_webp(b: &[u8]) -> Result<Vec<u8>, Malformed> {
    if b.len() < 12 || &b[0..4] != b"RIFF" || &b[8..12] != b"WEBP" {
        return malformed(0, "missing RIFF/WEBP header");
    }
    let riff_size = u32::from_le_bytes([b[4], b[5], b[6], b[7]]) as usize;
    if riff_size < 4 {
        return malformed(4, "RIFF size below 4");
    }
    let riff_end = match 8usize.checked_add(riff_size) {
        Some(e) if e <= b.len() => e,
        _ => return malformed(4, "RIFF size runs past the end of the file"),
    };
    let chunks = riff_chunks(&b[12..riff_end], 12)?;
    let Some(first) = chunks.first() else {
        return malformed(12, "no image chunk");
    };
    let mut body = Vec::with_capacity(riff_end);
    match &first.fourcc {
        b"VP8 " | b"VP8L" => body.extend_from_slice(first.whole),
        b"VP8X" => {
            if first.payload.len() < 10 {
                return malformed(12, "VP8X chunk shorter than 10 bytes");
            }
            let flags_at = body.len() + 8;
            body.extend_from_slice(first.whole);
            let mut exif_seen = false;
            let mut exif_written = false;
            let mut offset = 12 + first.whole.len();
            for chunk in &chunks[1..] {
                match &chunk.fourcc {
                    b"ICCP" | b"ANIM" | b"ALPH" | b"VP8 " | b"VP8L" => {
                        body.extend_from_slice(chunk.whole)
                    }
                    b"ANMF" => strip_anmf(chunk, offset, &mut body)?,
                    b"EXIF" => {
                        if !exif_seen {
                            exif_seen = true;
                            let tiff = chunk
                                .payload
                                .strip_prefix(b"Exif\0\0")
                                .unwrap_or(chunk.payload);
                            if let Some(v) = exif_orientation(tiff) {
                                push_chunk(&mut body, b"EXIF", &minimal_exif(v));
                                exif_written = true;
                            }
                        }
                    }
                    _ => {}
                }
                offset += chunk.whole.len();
            }
            let flags = body[flags_at] & !0x0C;
            body[flags_at] = if exif_written { flags | 0x08 } else { flags };
        }
        _ => return malformed(12, "first chunk is not VP8, VP8L or VP8X"),
    }
    let mut out = Vec::with_capacity(body.len() + 12);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((body.len() + 4) as u32).to_le_bytes());
    out.extend_from_slice(b"WEBP");
    out.extend_from_slice(&body);
    Ok(out)
}

/// Keep an `ANMF` frame: its 16-byte header, and within its frame data only
/// `ALPH`, `VP8 ` and `VP8L`. Copied verbatim when nothing is dropped.
fn strip_anmf(chunk: &RiffChunk<'_>, offset: usize, out: &mut Vec<u8>) -> Result<(), Malformed> {
    if chunk.payload.len() < 16 {
        return malformed(offset, "ANMF chunk shorter than 16 bytes");
    }
    let frames = riff_chunks(&chunk.payload[16..], offset + 8 + 16)?;
    let keep = |c: &RiffChunk<'_>| matches!(&c.fourcc, b"ALPH" | b"VP8 " | b"VP8L");
    if frames.iter().all(keep) {
        out.extend_from_slice(chunk.whole);
        return Ok(());
    }
    let mut payload = chunk.payload[..16].to_vec();
    for c in frames.iter().filter(|c| keep(c)) {
        payload.extend_from_slice(c.whole);
    }
    push_chunk(out, b"ANMF", &payload);
    Ok(())
}

#[cfg(test)]
#[path = "attachment_strip_tests.rs"]
mod tests;
