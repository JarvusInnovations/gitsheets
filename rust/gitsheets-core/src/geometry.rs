//! Where a record's geometry is — `specs/behaviors/geometry.md`.
//!
//! A schema marks its geometry with annotations on the record's top-level
//! properties: OGC API Features Part 5's `x-ogc-role: primary-geometry` on a
//! property holding a GeoJSON geometry (the field form), or gitsheets'
//! `x-gitsheets-role: latitude` / `longitude` on two number properties (the
//! pair form). Annotations never affect validation (the strict walk accepts
//! every `x-` keyword as one — [`crate::validation`]); this module only reads
//! them, for tooling, and refuses a mark gitsheets could not use (the spec's
//! "Config errors").

use serde_json::Value as Json;

use crate::value::Value;

/// OGC API Features Part 5's role keyword.
pub const OGC_ROLE_KEYWORD: &str = "x-ogc-role";
/// The OGC role value marking the property that holds the primary geometry.
pub const PRIMARY_GEOMETRY: &str = "primary-geometry";
/// gitsheets' role keyword, for the pair form.
pub const GITSHEETS_ROLE_KEYWORD: &str = "x-gitsheets-role";
/// The `x-gitsheets-role` value marking the latitude property.
pub const LATITUDE: &str = "latitude";
/// The `x-gitsheets-role` value marking the longitude property.
pub const LONGITUDE: &str = "longitude";

/// The effective geometry declaration of a schema.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Declaration {
    /// One property holding a GeoJSON geometry object; `format` is the
    /// property's `format` (OGC's `geometry-*` values), informational only.
    Field {
        field: String,
        format: Option<String>,
    },
    /// A point from a latitude property and a longitude property.
    Pair { latitude: String, longitude: String },
}

impl Declaration {
    /// The declaration as a binding hands it to its host:
    /// `{ form = 'field', field, format? }` or
    /// `{ form = 'pair', latitude, longitude }`.
    pub fn to_value(&self) -> Value {
        let mut map = indexmap::IndexMap::new();
        let s = |v: &str| Value::String(v.to_string());
        match self {
            Declaration::Field { field, format } => {
                map.insert("form".to_string(), s("field"));
                map.insert("field".to_string(), s(field));
                if let Some(f) = format {
                    map.insert("format".to_string(), s(f));
                }
            }
            Declaration::Pair {
                latitude,
                longitude,
            } => {
                map.insert("form".to_string(), s("pair"));
                map.insert("latitude".to_string(), s(latitude));
                map.insert("longitude".to_string(), s(longitude));
            }
        }
        Value::Table(map)
    }

    /// For messages.
    pub fn describe(&self) -> String {
        match self {
            Declaration::Field { field, .. } => format!("primary-geometry field '{field}'"),
            Declaration::Pair {
                latitude,
                longitude,
            } => {
                format!("latitude '{latitude}', longitude '{longitude}'")
            }
        }
    }

    /// Whether two declarations name the same geometry. `format` is
    /// informational, so it takes no part.
    pub fn same_geometry(&self, other: &Declaration) -> bool {
        match (self, other) {
            (Declaration::Field { field: a, .. }, Declaration::Field { field: b, .. }) => a == b,
            (
                Declaration::Pair {
                    latitude: a,
                    longitude: b,
                },
                Declaration::Pair {
                    latitude: c,
                    longitude: d,
                },
            ) => a == c && b == d,
            _ => false,
        }
    }
}

/// The geometry declared by `root` — the schema object Draft 7 evaluates at
/// the record's root (the document itself, or the target of a root `$ref`
/// chain; `None` when that chain cannot be followed). Only its top-level
/// `properties` are read; a role anywhere else is a plain annotation.
/// `Ok(None)` when nothing is marked; `Err(reason)` for a mark gitsheets
/// cannot use.
pub fn declaration_of(root: Option<&Json>) -> Result<Option<Declaration>, String> {
    let Some(properties) = root
        .and_then(|r| r.get("properties"))
        .and_then(Json::as_object)
    else {
        return Ok(None);
    };
    let mut fields: Vec<(&str, &Json)> = Vec::new();
    let mut latitudes: Vec<(&str, &Json)> = Vec::new();
    let mut longitudes: Vec<(&str, &Json)> = Vec::new();
    for (name, property) in properties {
        let Some(map) = property.as_object() else {
            continue;
        };
        if map.get(OGC_ROLE_KEYWORD).and_then(Json::as_str) == Some(PRIMARY_GEOMETRY) {
            fields.push((name, property));
        }
        match map.get(GITSHEETS_ROLE_KEYWORD) {
            None => {}
            Some(Json::String(r)) if r == LATITUDE => latitudes.push((name, property)),
            Some(Json::String(r)) if r == LONGITUDE => longitudes.push((name, property)),
            Some(other) => {
                return Err(format!(
                    "property {name:?}: {GITSHEETS_ROLE_KEYWORD} must be '{LATITUDE}' or '{LONGITUDE}' (got {other})"
                ))
            }
        }
    }

    let names = |v: &[(&str, &Json)]| {
        v.iter()
            .map(|(n, _)| format!("{n:?}"))
            .collect::<Vec<_>>()
            .join(", ")
    };
    if fields.len() > 1 {
        return Err(format!(
            "more than one property is marked {OGC_ROLE_KEYWORD} = '{PRIMARY_GEOMETRY}' ({}); a record has one primary geometry",
            names(&fields)
        ));
    }
    for (role, marked) in [(LATITUDE, &latitudes), (LONGITUDE, &longitudes)] {
        if marked.len() > 1 {
            return Err(format!(
                "more than one property is marked {GITSHEETS_ROLE_KEYWORD} = '{role}' ({})",
                names(marked)
            ));
        }
    }
    if !fields.is_empty() && (!latitudes.is_empty() || !longitudes.is_empty()) {
        return Err(format!(
            "both a {OGC_ROLE_KEYWORD} = '{PRIMARY_GEOMETRY}' property and {GITSHEETS_ROLE_KEYWORD} properties are marked; a record has one primary geometry"
        ));
    }
    if latitudes.len() != longitudes.len() {
        let (have, missing) = if latitudes.is_empty() {
            (LONGITUDE, LATITUDE)
        } else {
            (LATITUDE, LONGITUDE)
        };
        return Err(format!(
            "a property is marked {GITSHEETS_ROLE_KEYWORD} = '{have}' but none is marked '{missing}'"
        ));
    }

    if let Some((name, property)) = fields.first() {
        check_type(
            name,
            property,
            &["object"],
            "a GeoJSON geometry object",
            OGC_ROLE_KEYWORD,
        )?;
        let format = property
            .get("format")
            .and_then(Json::as_str)
            .map(str::to_string);
        return Ok(Some(Declaration::Field {
            field: name.to_string(),
            format,
        }));
    }
    if let (Some((lat, lat_p)), Some((lng, lng_p))) = (latitudes.first(), longitudes.first()) {
        check_type(
            lat,
            lat_p,
            &["number", "integer"],
            "a number",
            GITSHEETS_ROLE_KEYWORD,
        )?;
        check_type(
            lng,
            lng_p,
            &["number", "integer"],
            "a number",
            GITSHEETS_ROLE_KEYWORD,
        )?;
        return Ok(Some(Declaration::Pair {
            latitude: lat.to_string(),
            longitude: lng.to_string(),
        }));
    }
    Ok(None)
}

/// A role on a property whose declared `type` cannot hold its value is
/// refused; a property with no `type` is accepted (OGC's logical schemas
/// carry none on a spatial property).
fn check_type(
    name: &str,
    property: &Json,
    allowed: &[&str],
    what: &str,
    keyword: &str,
) -> Result<(), String> {
    let ok = match property.get("type") {
        None => true,
        Some(Json::String(t)) => allowed.contains(&t.as_str()),
        Some(Json::Array(ts)) => ts
            .iter()
            .any(|t| t.as_str().is_some_and(|t| allowed.contains(&t))),
        // A malformed `type` is the validator's to refuse.
        Some(_) => true,
    };
    if ok {
        Ok(())
    } else {
        Err(format!(
            "property {name:?} is marked by {keyword} to hold {what}, but its type {} cannot hold one",
            property.get("type").map(Json::to_string).unwrap_or_default()
        ))
    }
}
