//! Generated ids — the values the core makes when a record is created
//! ([`specs/behaviors/generated-ids.md`](../../../specs/behaviors/generated-ids.md)).
//!
//! Generation needs a clock and entropy, so it is not a definition snippet and
//! never enters the JS realm: a value is made once here, in the write path,
//! and is data from then on. Both sources come from an [`IdSource`], which a
//! test can fix.

use serde_json::Value as Json;

use crate::config::SheetConfig;
use crate::error::{Error, Result};

/// Crockford base32, lowercase.
const ALPHABET: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";

/// 2020-01-01T00:00:00Z in Unix milliseconds — a `microid`'s first minute.
const MICROID_EPOCH_MS: u64 = 1_577_836_800_000;

/// How many times a create draws before it gives up on a free path.
pub const MAX_DRAWS: usize = 128;

/// A `[gitsheet.fields.<f>] generate` kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GenerateKind {
    /// 26 characters: 48 bits of Unix milliseconds, 80 of randomness.
    Ulid,
    /// 8 characters: 25 bits of minutes since 2020, 15 of randomness.
    Microid,
}

impl GenerateKind {
    pub fn from_name(name: &str) -> Option<GenerateKind> {
        match name {
            "ulid" => Some(GenerateKind::Ulid),
            "microid" => Some(GenerateKind::Microid),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            GenerateKind::Ulid => "ulid",
            GenerateKind::Microid => "microid",
        }
    }

    /// Make one value for the instant `now_ms`, drawing randomness from
    /// `source`.
    pub fn make(self, now_ms: u64, source: &mut IdSource) -> Result<String> {
        match self {
            GenerateKind::Ulid => {
                let mut random = [0u8; 10];
                source.fill(&mut random)?;
                let mut bits = (now_ms as u128 & ((1 << 48) - 1)) << 80;
                for (i, b) in random.iter().enumerate() {
                    bits |= (*b as u128) << (72 - 8 * i);
                }
                Ok(base32(bits, 26))
            }
            GenerateKind::Microid => {
                let minutes = now_ms
                    .checked_sub(MICROID_EPOCH_MS)
                    .map(|ms| ms / 60_000)
                    .filter(|m| *m < 1 << 25)
                    .ok_or_else(|| Error::IdGenerationFailed {
                        message: "the clock is outside the years a microid can encode (2020 to 2083)".into(),
                    })?;
                let mut random = [0u8; 2];
                source.fill(&mut random)?;
                let suffix = u16::from_be_bytes(random) & 0x7fff;
                Ok(base32((minutes as u128) << 15 | suffix as u128, 8))
            }
        }
    }
}

/// The low `len * 5` bits of `bits` as `len` base32 characters, high first.
fn base32(bits: u128, len: usize) -> String {
    (0..len)
        .rev()
        .map(|i| ALPHABET[(bits >> (5 * i)) as usize & 31] as char)
        .collect()
}

/// Where generation reads the time and randomness.
#[derive(Clone, Debug, Default)]
pub enum IdSource {
    /// The system clock and the operating system's randomness.
    #[default]
    System,
    /// A fixed instant and a byte string read in order, over and over — for
    /// tests, and for comparing bindings.
    Fixed {
        now_ms: u64,
        entropy: Vec<u8>,
        pos: usize,
    },
}

impl IdSource {
    pub fn fixed(now_ms: u64, entropy: Vec<u8>) -> Self {
        IdSource::Fixed { now_ms, entropy, pos: 0 }
    }

    /// A binding's test hook: fixed when a clock is given (absent entropy is
    /// a zero byte), the system otherwise.
    pub fn from_hooks(now_ms: Option<u64>, entropy: Option<Vec<u8>>) -> Self {
        match now_ms {
            Some(ms) => IdSource::fixed(ms, entropy.unwrap_or_default()),
            None => IdSource::System,
        }
    }

    pub fn now_ms(&self) -> Result<u64> {
        match self {
            IdSource::Fixed { now_ms, .. } => Ok(*now_ms),
            IdSource::System => std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .map_err(|_| Error::IdGenerationFailed {
                    message: "the system clock is before 1970".into(),
                }),
        }
    }

    fn fill(&mut self, buf: &mut [u8]) -> Result<()> {
        match self {
            IdSource::System => getrandom::fill(buf).map_err(|e| Error::IdGenerationFailed {
                message: format!("the system gave no randomness: {e}"),
            }),
            IdSource::Fixed { entropy, pos, .. } => {
                for b in buf {
                    *b = match entropy.len() {
                        0 => 0,
                        n => entropy[*pos % n],
                    };
                    *pos += 1;
                }
                Ok(())
            }
        }
    }
}

/// Check a config's `generate` declarations against the rest of its sheet
/// (`generated-ids.md` "Config errors"). `documents` are the root documents
/// of the effective schema, each with a label; empty when there is no schema.
pub fn validate_declarations(
    config: &SheetConfig,
    config_path: &str,
    documents: &[(String, Json)],
) -> Result<()> {
    for (field, fcfg) in &config.fields {
        if fcfg.generate.is_none() {
            continue;
        }
        let invalid = |why: &str| Error::ConfigInvalid {
            message: format!("{config_path}: gitsheet.fields.{field}.generate {why}"),
        };
        if config.rollup.is_some() {
            return Err(invalid("is not allowed on a rollup sheet: its records are derived, never written"));
        }
        if fcfg.reference.is_some() {
            return Err(invalid("cannot be combined with `reference`: a new id names no existing record"));
        }
        if config.format.body.as_deref() == Some(field.as_str()) {
            return Err(invalid("names the body field"));
        }
        if documents.is_empty() {
            continue;
        }
        let mut string = false;
        for (label, doc) in documents {
            let Some(property) = doc.get("properties").and_then(|p| p.get(field)) else {
                continue;
            };
            let allows = match property.get("type") {
                Some(Json::String(t)) => t == "string",
                Some(Json::Array(ts)) => ts.iter().any(|t| t == "string"),
                // Typed elsewhere: taken on trust, since the value itself is
                // validated on every create.
                None if property.get("$ref").is_some() => true,
                _ => continue,
            };
            if !allows {
                return Err(invalid(&format!(
                    "needs a string field, but {label} gives {field:?} another type"
                )));
            }
            string = true;
        }
        if !string {
            return Err(invalid(&format!(
                "needs a string field: declare {field:?} with type \"string\" in the sheet's schema"
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_ulid_matches_a_known_vector() {
        // The reference encoding of 1469918176385 ms is "01ARYZ6S41".
        let mut s = IdSource::fixed(1_469_918_176_385, vec![0xff]);
        let id = GenerateKind::Ulid.make(s.now_ms().unwrap(), &mut s).unwrap();
        assert_eq!(id, "01aryz6s41zzzzzzzzzzzzzzzz");
        let mut s = IdSource::fixed(0, (0..10).collect());
        assert_eq!(GenerateKind::Ulid.make(0, &mut s).unwrap(), "0000000000000g40r40m30e209");
    }

    #[test]
    fn a_microid_is_five_characters_of_minutes_and_three_random() {
        let make = |ms: u64, entropy: Vec<u8>| {
            GenerateKind::Microid.make(ms, &mut IdSource::fixed(ms, entropy))
        };
        assert_eq!(make(MICROID_EPOCH_MS, vec![0]).unwrap(), "00000000");
        assert_eq!(make(MICROID_EPOCH_MS + 59_999, vec![0, 1]).unwrap(), "00000001");
        assert_eq!(make(MICROID_EPOCH_MS + 60_000, vec![0]).unwrap(), "00001000");
        assert_eq!(make(MICROID_EPOCH_MS + 60_000 * 32, vec![0xff]).unwrap(), "00010zzz");
        let last = MICROID_EPOCH_MS + ((1 << 25) - 1) * 60_000;
        assert_eq!(make(last, vec![0xff]).unwrap(), "zzzzzzzz");
        for out in [MICROID_EPOCH_MS - 1, last + 60_000] {
            assert_eq!(make(out, vec![0]).unwrap_err().code(), "id_generation_failed");
        }
    }

    #[test]
    fn ids_sort_by_time() {
        for kind in [GenerateKind::Ulid, GenerateKind::Microid] {
            let mut prev = String::new();
            for i in 0..50u64 {
                // Falling entropy, so only the time part can keep the order.
                let ms = MICROID_EPOCH_MS + i * 7_777_777;
                let id = kind.make(ms, &mut IdSource::fixed(ms, vec![255 - i as u8])).unwrap();
                assert!(id > prev, "{id} after {prev}");
                prev = id;
            }
        }
    }

    #[test]
    fn the_system_source_makes_well_formed_distinct_ids() {
        let mut s = IdSource::System;
        let now = s.now_ms().unwrap();
        let a = GenerateKind::Ulid.make(now, &mut s).unwrap();
        let b = GenerateKind::Ulid.make(now, &mut s).unwrap();
        assert_ne!(a, b);
        assert_eq!(GenerateKind::Microid.make(now, &mut s).unwrap().len(), 8);
        assert!(a.len() == 26 && a.bytes().all(|c| ALPHABET.contains(&c)));
    }
}
