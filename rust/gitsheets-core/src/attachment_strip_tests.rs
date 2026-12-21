// Tests for attachment metadata stripping (specs/behaviors/attachments.md
// "Metadata stripping"). Every fixture is built here, byte by byte, with
// invented metadata: a description and a JPEG thumbnail that say "secret
// place", and a GPS IFD at latitude 0,0 whose datum is "FAKE-GPS-0-0".

use super::*;
use crate::config::AttachmentType::{Jpeg, Png, Webp};

const SECRET: &[u8] = b"secret place";
const GPS: &[u8] = b"FAKE-GPS-0-0";
const ICC: &[u8] = b"FAKE-ICC-DATA";

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// No invented metadata survives anywhere in `out`.
fn assert_private(out: &[u8]) {
    assert!(!contains(out, SECRET), "\"secret place\" survived");
    assert!(!contains(out, GPS), "the GPS datum survived");
    assert!(!contains(out, b"http://ns.adobe.com/xap"), "XMP survived");
}

// ── Exif (TIFF) builder ─────────────────────────────────────────────────────

struct Tiff {
    le: bool,
    b: Vec<u8>,
}

impl Tiff {
    fn u16(&mut self, v: u16) {
        let bytes = if self.le {
            v.to_le_bytes()
        } else {
            v.to_be_bytes()
        };
        self.b.extend_from_slice(&bytes);
    }
    fn u32(&mut self, v: u32) {
        let bytes = if self.le {
            v.to_le_bytes()
        } else {
            v.to_be_bytes()
        };
        self.b.extend_from_slice(&bytes);
    }
    /// An IFD entry whose value is an offset or a LONG.
    fn entry(&mut self, tag: u16, typ: u16, count: u32, value: u32) {
        self.u16(tag);
        self.u16(typ);
        self.u32(count);
        self.u32(value);
    }
    /// A SHORT entry, value left-justified.
    fn short(&mut self, tag: u16, value: u16) {
        self.u16(tag);
        self.u16(3);
        self.u32(1);
        self.u16(value);
        self.u16(0);
    }
}

/// Exif (TIFF) data in either byte order: IFD0 with an ImageDescription of
/// "secret place", the Orientation (when given) and a GPS IFD pointer; a GPS
/// IFD at 0,0 with datum "FAKE-GPS-0-0"; IFD1 with a JPEG thumbnail whose
/// comment is "secret place".
fn tiff(le: bool, orientation: Option<u16>) -> Vec<u8> {
    let mut t = Tiff { le, b: Vec::new() };
    t.b.extend_from_slice(if le { b"II" } else { b"MM" });
    t.u16(42);
    t.u32(8);
    let n0: u16 = if orientation.is_some() { 3 } else { 2 };
    let ifd0 = 8u32;
    let desc = ifd0 + 2 + 12 * u32::from(n0) + 4;
    let gps = desc + 14;
    let rat = gps + 2 + 12 * 3 + 4;
    let datum = rat + 24;
    let ifd1 = datum + 14;
    let thumb_at = ifd1 + 2 + 12 * 2 + 4;
    let mut thumb = vec![0xFF, 0xD8, 0xFF, 0xFE, 0x00, 0x0E];
    thumb.extend_from_slice(SECRET);
    thumb.extend_from_slice(&[0xFF, 0xD9]);

    t.u16(n0);
    t.entry(0x010E, 2, 13, desc); // ImageDescription
    if let Some(v) = orientation {
        t.short(0x0112, v);
    }
    t.entry(0x8825, 4, 1, gps); // GPSInfo
    t.u32(ifd1);
    t.b.extend_from_slice(SECRET);
    t.b.extend_from_slice(&[0, 0]);
    assert_eq!(t.b.len() as u32, gps);
    t.u16(3);
    t.u16(0x0001); // GPSLatitudeRef 'N'
    t.u16(2);
    t.u32(2);
    t.b.extend_from_slice(b"N\0\0\0");
    t.entry(0x0002, 5, 3, rat); // GPSLatitude 0/1 0/1 0/1
    t.entry(0x0012, 2, 13, datum); // GPSMapDatum
    t.u32(0);
    for v in [0, 1, 0, 1, 0, 1] {
        t.u32(v);
    }
    t.b.extend_from_slice(GPS);
    t.b.extend_from_slice(&[0, 0]);
    assert_eq!(t.b.len() as u32, ifd1);
    t.u16(2);
    t.entry(0x0201, 4, 1, thumb_at); // JPEGInterchangeFormat
    t.entry(0x0202, 4, 1, thumb.len() as u32);
    t.u32(0);
    t.b.extend_from_slice(&thumb);
    t.b
}

// ── JPEG ────────────────────────────────────────────────────────────────────

fn seg(marker: u8, payload: &[u8]) -> Vec<u8> {
    let len = (payload.len() + 2) as u16;
    let mut s = vec![0xFF, marker];
    s.extend_from_slice(&len.to_be_bytes());
    s.extend_from_slice(payload);
    s
}

fn cat(parts: &[&[u8]]) -> Vec<u8> {
    parts.concat()
}

const SCAN1: &[u8] = &[
    0x12, 0x34, 0xFF, 0x00, 0x56, 0xFF, 0xD0, 0x78, 0x9A, 0xFF, 0x00,
];
const SCAN2: &[u8] = &[0xAB, 0xFF, 0xD7, 0xCD, 0xEF];

/// The image-data segments every JPEG fixture shares, in order, and what
/// the stripped file keeps of them (fill bytes before the second SOS go).
fn jpeg_image() -> (Vec<u8>, Vec<u8>) {
    let dqt = seg(0xDB, &cat(&[&[0x00], &(1..=64).collect::<Vec<u8>>()]));
    let sof = seg(0xC0, &[8, 0, 1, 0, 1, 1, 1, 0x11, 0]);
    let dht = seg(0xC4, &cat(&[&[0x00, 1], &[0; 15], &[0]]));
    let dri = seg(0xDD, &[0x00, 0x04]);
    let sos = seg(0xDA, &[1, 1, 0, 0, 0x3F, 0]);
    let input = cat(&[
        &dqt,
        &sof,
        &dht,
        &dri,
        &sos,
        SCAN1,
        &dht,
        &[0xFF, 0xFF],
        &sos,
        SCAN2,
    ]);
    let kept = cat(&[&dqt, &sof, &dht, &dri, &sos, SCAN1, &dht, &sos, SCAN2]);
    (input, kept)
}

fn jfif(thumb: &[u8], w: u8, h: u8) -> Vec<u8> {
    seg(
        0xE0,
        &cat(&[b"JFIF\0", &[1, 2, 0, 0, 1, 0, 1, w, h], thumb]),
    )
}

/// A JPEG carrying every kind of metadata the spec lists, and what it must
/// strip to. `orientation` goes in the first Exif block; a second Exif block
/// (always orientation 8) must be ignored.
fn jpeg(le: bool, orientation: Option<u16>) -> (Vec<u8>, Vec<u8>) {
    let (image, image_kept) = jpeg_image();
    let icc = seg(0xE2, &cat(&[b"ICC_PROFILE\0", &[1, 1], ICC]));
    let adobe = seg(0xEE, &cat(&[b"Adobe", &[0x00, 0x64, 0, 0, 0, 0, 1]]));
    let input = cat(&[
        &[0xFF, 0xD8],
        &jfif(SECRET, 4, 1), // a 4x1 RGB thumbnail: 12 bytes
        &seg(0xE0, &cat(&[b"JFXX\0", &[0x10], SECRET])),
        &seg(0xE1, &cat(&[b"Exif\0\0", &tiff(le, orientation)])),
        &seg(
            0xE1,
            &cat(&[
                b"http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>",
                SECRET,
                b"</x:xmpmeta>",
            ]),
        ),
        &seg(0xE1, &cat(&[b"Exif\0\0", &tiff(!le, Some(8))])),
        &icc,
        &seg(0xE2, &cat(&[b"MPF\0", SECRET])),
        &seg(0xEC, &cat(&[b"Ducky", SECRET])),
        &seg(0xED, &cat(&[b"Photoshop 3.0\0", SECRET])),
        &adobe,
        &seg(0xEE, &cat(&[b"NotAdobe", SECRET])),
        &seg(0xFE, SECRET),
        &image,
        &[0xFF, 0xD9],
        &[0xFF, 0xD8, 0xFF, 0xFE, 0x00, 0x0E],
        SECRET,
        b"motion-photo video",
    ]);
    let exif = match orientation {
        Some(v) if (2..=8).contains(&v) => {
            cat(&[&[0xFF, 0xE1, 0x00, 0x22], b"Exif\0\0", &minimal_exif(v)])
        }
        _ => Vec::new(),
    };
    let expected = cat(&[
        &[0xFF, 0xD8],
        &jfif(&[], 0, 0),
        &exif,
        &icc,
        &adobe,
        &image_kept,
        &[0xFF, 0xD9],
    ]);
    (input, expected)
}

/// Where a JPEG fixture's EOI ends (the bytes after it are trailing data).
fn eoi_end(full: &[u8]) -> usize {
    full.len() - (6 + SECRET.len() + b"motion-photo video".len())
}

#[test]
fn jpeg_strips_every_metadata_segment_and_keeps_the_image() {
    let (input, expected) = jpeg(false, Some(6));
    let out = strip(Jpeg, &input).unwrap();
    assert_eq!(out, expected);
    assert_private(&out);
    assert!(contains(&out, ICC), "ICC kept");
    assert!(
        contains(&out, SCAN1) && contains(&out, SCAN2),
        "scan data unchanged"
    );
    assert!(
        !contains(&out, b"MPF\0") && !contains(&out, b"Ducky") && !contains(&out, b"Photoshop")
    );
    assert!(out.ends_with(&[0xFF, 0xD9]), "nothing after EOI");
}

#[test]
fn jpeg_keeps_a_jfif_without_thumbnail_and_a_short_one_as_they_are() {
    let (image, kept) = jpeg_image();
    let bare = jfif(&[], 0, 0);
    let short = seg(0xE0, b"JFIF\0\x01");
    for app0 in [bare, short] {
        let input = cat(&[&[0xFF, 0xD8], &app0, &image, &[0xFF, 0xD9]]);
        let out = strip(Jpeg, &input).unwrap();
        assert_eq!(out, cat(&[&[0xFF, 0xD8], &app0, &kept, &[0xFF, 0xD9]]));
    }
}

// ── PNG ─────────────────────────────────────────────────────────────────────

fn chunk(ty: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut c = (data.len() as u32).to_be_bytes().to_vec();
    c.extend_from_slice(ty);
    c.extend_from_slice(data);
    let crc = crc32(&c[4..]);
    c.extend_from_slice(&crc.to_be_bytes());
    c
}

const IHDR: &[u8] = &[0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0];
const IDAT1: &[u8] = &[0x78, 0x01, 0x01, 0x02, 0x00];
const IDAT2: &[u8] = &[0xFD, 0xFF, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01];

/// A PNG with text, time, Exif, private and unknown ancillary chunks, and
/// trailing bytes; and what it must strip to.
fn png(le: bool, orientation: Option<u16>) -> (Vec<u8>, Vec<u8>) {
    let iccp = chunk(b"iCCP", &cat(&[b"fake\0\0", ICC]));
    let keep = [
        chunk(b"gAMA", &[0, 0, 0xB1, 0x8F]),
        chunk(b"sRGB", &[0]),
        chunk(b"pHYs", &[0, 0, 0x0B, 0x13, 0, 0, 0x0B, 0x13, 1]),
        chunk(b"bKGD", &[0, 0]),
        chunk(b"tRNS", &[0, 0]),
    ]
    .concat();
    let image = cat(&[
        &chunk(b"IDAT", IDAT1),
        &chunk(b"IDAT", IDAT2),
        &chunk(b"IEND", &[]),
    ]);
    let input = cat(&[
        &PNG_SIGNATURE,
        &chunk(b"IHDR", IHDR),
        &chunk(b"tEXt", &cat(&[b"Comment\0", SECRET])),
        &chunk(b"zTXt", &cat(&[SECRET, b"\0\0", &[0x78, 0x9C, 0x03, 0x00]])),
        &chunk(
            b"iTXt",
            &cat(&[
                b"XML:com.adobe.xmp\0\0\0\0\0http://ns.adobe.com/xap/1.0/ ",
                SECRET,
            ]),
        ),
        &chunk(b"tIME", &[0x07, 0xEA, 12, 20, 12, 0, 0]),
        &chunk(b"eXIf", &tiff(le, orientation)),
        &chunk(b"eXIf", &tiff(!le, Some(8))),
        &iccp,
        &chunk(b"caBX", SECRET),
        &chunk(b"sPLT", &cat(&[SECRET, b"\0\x08"])),
        &chunk(b"prVt", SECRET), // private, safe-to-copy
        &keep,
        &image,
        SECRET,
    ]);
    let exif = match orientation {
        Some(v) if (2..=8).contains(&v) => chunk(b"eXIf", &minimal_exif(v)),
        _ => Vec::new(),
    };
    let expected = cat(&[
        &PNG_SIGNATURE,
        &chunk(b"IHDR", IHDR),
        &exif,
        &iccp,
        &keep,
        &image,
    ]);
    (input, expected)
}

#[test]
fn crc32_matches_the_standard_check_values() {
    assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
    assert_eq!(crc32(b"IEND"), 0xAE42_6082);
}

#[test]
fn png_strips_text_time_exif_and_unknown_ancillary_chunks() {
    let (input, expected) = png(true, Some(3));
    let out = strip(Png, &input).unwrap();
    assert_eq!(out, expected);
    assert_private(&out);
    assert!(contains(&out, ICC), "iCCP kept");
    assert!(
        contains(&out, IDAT1) && contains(&out, IDAT2),
        "IDAT unchanged"
    );
    for gone in [
        &b"tEXt"[..],
        b"zTXt",
        b"iTXt",
        b"tIME",
        b"caBX",
        b"sPLT",
        b"prVt",
    ] {
        assert!(!contains(&out, gone), "{}", String::from_utf8_lossy(gone));
    }
}

#[test]
fn png_keeps_apng_chunks() {
    let actl = chunk(b"acTL", &[0, 0, 0, 1, 0, 0, 0, 0]);
    let fctl = chunk(b"fcTL", &[0; 26]);
    let fdat = chunk(b"fdAT", &[0, 0, 0, 1, 9, 9]);
    let input = cat(&[
        &PNG_SIGNATURE,
        &chunk(b"IHDR", IHDR),
        &actl,
        &fctl,
        &chunk(b"IDAT", IDAT1),
        &fctl,
        &fdat,
        &chunk(b"IEND", &[]),
    ]);
    assert_eq!(strip(Png, &input).unwrap(), input);
}

#[test]
fn png_refuses_an_unknown_critical_chunk() {
    let input = cat(&[
        &PNG_SIGNATURE,
        &chunk(b"IHDR", IHDR),
        &chunk(b"CgBI", &[0; 4]),
        &chunk(b"IEND", &[]),
    ]);
    let err = strip(Png, &input).unwrap_err();
    assert_eq!(err.message, "unknown critical chunk \"CgBI\" at byte 37");
}

// ── WebP ────────────────────────────────────────────────────────────────────

fn riff(fourcc: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    push_chunk(&mut out, fourcc, payload);
    out
}

fn webp_file(body: &[u8]) -> Vec<u8> {
    cat(&[
        b"RIFF",
        &((body.len() + 4) as u32).to_le_bytes(),
        b"WEBP",
        body,
    ])
}

const VP8L: &[u8] = b"VP8L-PIXELS"; // odd: padded
const ALPH: &[u8] = b"ALPHA"; // odd: padded
const VP8: &[u8] = b"VP8-DATA";

/// An animated extended WebP with ICC, Exif, XMP, unknown chunks (one
/// inside a frame), and trailing bytes; and what it must strip to.
fn webp(le: bool, orientation: Option<u16>, exif_prefix: bool) -> (Vec<u8>, Vec<u8>) {
    let vp8x = |flags: u8| riff(b"VP8X", &[flags, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    let iccp = riff(b"ICCP", ICC);
    let anim = riff(b"ANIM", &[0, 0, 0, 0, 0, 0]);
    let frame_head = [0u8; 16];
    let frame1_kept = cat(&[&frame_head, &riff(b"ALPH", ALPH), &riff(b"VP8L", VP8L)]);
    let frame1 = cat(&[&frame1_kept, &riff(b"SECR", SECRET)]);
    let frame2 = riff(b"ANMF", &cat(&[&frame_head, &riff(b"VP8 ", VP8)]));
    let mut exif_payload = if exif_prefix {
        b"Exif\0\0".to_vec()
    } else {
        Vec::new()
    };
    exif_payload.extend_from_slice(&tiff(le, orientation));
    let body = cat(&[
        &vp8x(0x3E),
        &iccp,
        &anim,
        &riff(b"ANMF", &frame1),
        &frame2,
        &riff(b"EXIF", &exif_payload),
        &riff(b"EXIF", &tiff(!le, Some(8))),
        &riff(b"XMP ", &cat(&[b"http://ns.adobe.com/xap/1.0/ ", SECRET])),
        &riff(b"ZZZZ", SECRET),
    ]);
    let input = cat(&[&webp_file(&body), SECRET]);
    let (flags, exif) = match orientation {
        Some(v) if (2..=8).contains(&v) => (0x3A, riff(b"EXIF", &minimal_exif(v))),
        _ => (0x32, Vec::new()),
    };
    let expected = webp_file(&cat(&[
        &vp8x(flags),
        &iccp,
        &anim,
        &riff(b"ANMF", &frame1_kept),
        &frame2,
        &exif,
    ]));
    (input, expected)
}

#[test]
fn webp_strips_exif_xmp_and_unknown_chunks_and_fixes_flags_and_sizes() {
    let (input, expected) = webp(true, Some(5), false);
    let out = strip(Webp, &input).unwrap();
    assert_eq!(out, expected);
    assert_private(&out);
    assert!(
        contains(&out, ICC) && contains(&out, VP8L) && contains(&out, ALPH) && contains(&out, VP8)
    );
    assert_eq!(
        u32::from_le_bytes(out[4..8].try_into().unwrap()) as usize,
        out.len() - 8,
        "RIFF size"
    );
    assert_eq!(out[20], 0x3A, "XMP flag cleared, EXIF flag set");
}

#[test]
fn webp_simple_file_keeps_only_its_image_chunk() {
    let image = riff(b"VP8L", VP8L);
    let input = cat(&[
        &webp_file(&cat(&[&image, &riff(b"EXIF", &tiff(true, Some(6)))])),
        SECRET,
    ]);
    let out = strip(Webp, &input).unwrap();
    assert_eq!(out, webp_file(&image));
    assert_private(&out);
}

// ── every format ────────────────────────────────────────────────────────────

/// Every fixture with what it strips to and where its valid structure ends.
fn fixtures() -> Vec<(AttachmentType, Vec<u8>, Vec<u8>, usize)> {
    let mut all = Vec::new();
    for le in [true, false] {
        for o in [None, Some(1), Some(6)] {
            let (i, e) = jpeg(le, o);
            let end = eoi_end(&i);
            all.push((Jpeg, i, e, end));
            let (i, e) = png(le, o);
            let end = i.len() - SECRET.len();
            all.push((Png, i, e, end));
            let (i, e) = webp(le, o, !le);
            let end = i.len() - SECRET.len();
            all.push((Webp, i, e, end));
        }
    }
    all
}

#[test]
fn orientation_survives_for_every_value_and_byte_order() {
    for le in [true, false] {
        for v in 1..=8u16 {
            for (kind, (input, expected)) in [
                (Jpeg, jpeg(le, Some(v))),
                (Png, png(le, Some(v))),
                (Webp, webp(le, Some(v), false)),
                (Webp, webp(le, Some(v), true)),
            ] {
                let out = strip(kind, &input).unwrap();
                assert_eq!(out, expected, "{kind:?} le={le} v={v}");
                assert_private(&out);
                let minimal = minimal_exif(v);
                assert_eq!(contains(&out, &minimal), v >= 2, "{kind:?} le={le} v={v}");
                assert_eq!(exif_orientation(&minimal), (v >= 2).then_some(v));
                // The only Exif left is the minimal block (asserted by `out ==
                // expected`), so no other tag survives: nor does the little-
                // endian header the fixture sometimes used.
                assert!(!contains(&out, b"II\x2A\0"), "{kind:?} le={le} v={v}");
            }
        }
    }
}

#[test]
fn the_minimal_exif_bytes_are_the_specified_ones() {
    assert_eq!(
        minimal_exif(6),
        [
            0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03,
            0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00
        ]
    );
    // Both byte orders of the fixture read back.
    for le in [true, false] {
        assert_eq!(exif_orientation(&tiff(le, Some(7))), Some(7));
        assert_eq!(exif_orientation(&tiff(le, None)), None);
    }
    // A SHORT of another count, or another type, is not an orientation.
    let mut long = minimal_exif(6);
    long[13] = 4;
    assert_eq!(exif_orientation(&long), None);
    let mut two = minimal_exif(6);
    two[17] = 2;
    assert_eq!(exif_orientation(&two), None);
    let mut nine = minimal_exif(6);
    nine[19] = 9;
    assert_eq!(exif_orientation(&nine), None);
    assert_eq!(exif_orientation(b"MM\0\x2A\xFF\xFF\xFF\xFF"), None);
}

#[test]
fn stripping_is_idempotent() {
    for (kind, input, expected, _) in fixtures() {
        let once = strip(kind, &input).unwrap();
        assert_eq!(once, expected);
        assert_eq!(strip(kind, &once).unwrap(), once, "{kind:?}");
    }
}

#[test]
fn a_truncated_file_is_malformed_at_every_length_and_trailing_bytes_are_cut() {
    for (kind, input, expected, end) in fixtures() {
        for cut in 0..end {
            assert!(
                strip(kind, &input[..cut]).is_err(),
                "{kind:?} truncated to {cut} of {end} was accepted"
            );
        }
        for cut in end..=input.len() {
            assert_eq!(
                strip(kind, &input[..cut]).unwrap(),
                expected,
                "{kind:?} {cut}"
            );
        }
    }
}

#[test]
fn lengths_past_the_end_are_malformed() {
    let soi = [0xFF, 0xD8];
    let cases: Vec<(AttachmentType, Vec<u8>, &str)> = vec![
        (
            Jpeg,
            cat(&[&soi, &[0xFF, 0xE1, 0xFF, 0xFF, 0, 0]]),
            "segment at byte 2 runs past the end of the file",
        ),
        (
            Jpeg,
            cat(&[&soi, &[0xFF, 0xE1, 0x00, 0x01]]),
            "segment length below 2 at byte 2",
        ),
        (
            Jpeg,
            cat(&[&soi, &[0xFF, 0x00]]),
            "FF 00 outside scan data at byte 2",
        ),
        (Jpeg, cat(&[&soi, &soi]), "second SOI at byte 2"),
        (Jpeg, cat(&[&soi, &[0x12]]), "expected a marker at byte 2"),
        (Jpeg, vec![0xFF, 0xD9], "missing SOI at byte 0"),
        (
            Jpeg,
            cat(&[&soi, &seg(0xDA, &[0; 6]), &[1, 2, 3]]),
            "file ends inside scan data before EOI at byte 15",
        ),
        (
            Png,
            cat(&[&PNG_SIGNATURE, &[0x7F, 0xFF, 0xFF, 0xFF], b"IHDR"]),
            "chunk at byte 8 runs past the end of the file",
        ),
        (
            Png,
            cat(&[&PNG_SIGNATURE, &[0xFF, 0xFF, 0xFF, 0xFF], b"IHDR"]),
            "chunk length over 2^31-1 at byte 8",
        ),
        (
            Png,
            cat(&[&PNG_SIGNATURE, &chunk(b"IDAT", IDAT1)]),
            "first chunk is not IHDR at byte 12",
        ),
        (
            Png,
            cat(&[&PNG_SIGNATURE, &chunk(b"IHD1", IHDR)]),
            "chunk type is not four letters at byte 12",
        ),
        (
            Webp,
            cat(&[b"RIFF", &[0xFF, 0xFF, 0xFF, 0xFF], b"WEBP"]),
            "RIFF size runs past the end of the file at byte 4",
        ),
        (
            Webp,
            cat(&[b"RIFF", &[3, 0, 0, 0], b"WEBP"]),
            "RIFF size below 4 at byte 4",
        ),
        (Webp, webp_file(b""), "no image chunk at byte 12"),
        (
            Webp,
            webp_file(
                &riff(b"VP8L", &[])
                    .into_iter()
                    .chain(*b"VP8X\xFF\xFF\xFF\x7F")
                    .collect::<Vec<_>>(),
            ),
            "chunk at byte 20 runs past the end of its container",
        ),
        (
            Webp,
            webp_file(&riff(b"ICCP", ICC)),
            "first chunk is not VP8, VP8L or VP8X at byte 12",
        ),
        (
            Webp,
            webp_file(&riff(b"VP8X", &[0; 9])),
            "VP8X chunk shorter than 10 bytes at byte 12",
        ),
        (
            Webp,
            webp_file(&cat(&[
                &riff(b"VP8X", &[2, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
                &riff(b"ANMF", &[0; 15]),
            ])),
            "ANMF chunk shorter than 16 bytes at byte 30",
        ),
        (
            Webp,
            webp_file(&cat(&[
                &riff(b"VP8X", &[2, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
                &riff(b"ANMF", &cat(&[&[0; 16], b"VP8L\xFF\x00\x00\x00"])),
            ])),
            "chunk at byte 54 runs past the end of its container",
        ),
    ];
    for (kind, input, want) in cases {
        let err = strip(kind, &input).unwrap_err();
        assert_eq!(err.message, want, "{kind:?}");
    }
}

/// xorshift64*: a fixed-seed generator, so the fuzz loop is deterministic.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

#[test]
fn random_truncations_and_bit_flips_never_panic_and_stay_bounded() {
    let started = std::time::Instant::now();
    let mut rng = Rng(0x5EED_CAFE_F00D_D00D);
    let mut accepted = 0;
    for (kind, input, _, _) in fixtures() {
        for _ in 0..1500 {
            let mut bytes = input.clone();
            for _ in 0..=rng.below(4) {
                let i = rng.below(bytes.len());
                bytes[i] ^= 1 << rng.below(8);
            }
            if rng.below(3) == 0 {
                bytes.truncate(rng.below(bytes.len() + 1));
            }
            if let Ok(out) = strip(kind, &bytes) {
                accepted += 1;
                assert!(out.len() <= bytes.len() + MAX_GROWTH);
                assert_eq!(
                    strip(kind, &out).unwrap(),
                    out,
                    "idempotent on accepted input"
                );
            }
        }
    }
    assert!(accepted > 0, "some mutations still walk");
    assert!(started.elapsed().as_secs() < 30, "bounded time");
}

#[test]
fn work_is_linear_on_large_inputs() {
    // 8 MiB of scan data full of stuffed FF 00 pairs, then 1 MiB of empty
    // COM segments: both walked in one pass.
    let (image, _) = jpeg_image();
    let scan: Vec<u8> = [0xFF, 0x00].repeat(4 << 20);
    let coms: Vec<u8> = [0xFF, 0xFE, 0x00, 0x02].repeat(1 << 18);
    let input = cat(&[&[0xFF, 0xD8], &coms, &image, &scan, &[0xFF, 0xD9]]);
    let started = std::time::Instant::now();
    let out = strip(Jpeg, &input).unwrap();
    assert_eq!(out.len(), input.len() - coms.len() - 2);
    // PNG: 1 MiB of empty unknown ancillary chunks.
    let junk = chunk(b"zzZz", &[]).repeat(1 << 16);
    let input = cat(&[
        &PNG_SIGNATURE,
        &chunk(b"IHDR", IHDR),
        &junk,
        &chunk(b"IEND", &[]),
    ]);
    assert_eq!(strip(Png, &input).unwrap().len(), 8 + 25 + 12);
    assert!(started.elapsed().as_secs() < 10, "linear time");
}
