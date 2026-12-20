//! Geometry declared with the schema — `specs/behaviors/geometry.md`.
//!
//! A schema document may carry [`GEOMETRY_KEYWORD`] at its root, naming the
//! record fields that hold its geometry: a point from two number fields, or one
//! field holding a GeoJSON geometry object. This module parses that
//! declaration and checks it against its document (the spec's compile-time
//! rules 2 and 3), and asserts it on a record (the write-time assertion). The
//! strict keyword walk ([`crate::validation::reject_unknown_keywords`]) decides
//! where the keyword may appear (rule 1); composition
//! ([`crate::contract::compile_effective_schema`]) enforces rule 4.

use serde_json::Value as Json;

use crate::validation::GEOMETRY_KEYWORD;
use crate::value::Value;

/// A geometry declaration — the value of [`GEOMETRY_KEYWORD`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Declaration {
    /// Two top-level number fields.
    Point { latitude: String, longitude: String },
    /// One top-level field holding a GeoJSON geometry object.
    Object { field: String },
}

impl Declaration {
    /// The declaration as written, for messages: `latitude = 'a', longitude = 'b'`.
    /// The declaration as the table it was written as — the shape a binding
    /// hands its host (`{ latitude, longitude }` or `{ field }`).
    pub fn to_value(&self) -> Value {
        let mut map = indexmap::IndexMap::new();
        match self {
            Declaration::Point {
                latitude,
                longitude,
            } => {
                map.insert("latitude".to_string(), Value::String(latitude.clone()));
                map.insert("longitude".to_string(), Value::String(longitude.clone()));
            }
            Declaration::Object { field } => {
                map.insert("field".to_string(), Value::String(field.clone()));
            }
        }
        Value::Table(map)
    }

    pub fn describe(&self) -> String {
        match self {
            Declaration::Point {
                latitude,
                longitude,
            } => {
                format!("latitude = '{latitude}', longitude = '{longitude}'")
            }
            Declaration::Object { field } => format!("field = '{field}'"),
        }
    }
}

/// The geometry declaration at the root of `doc`, checked: `Ok(None)` when it
/// declares none; `Err(reason)` naming the broken rule. `root` is the schema
/// object Draft 7 evaluates at the document's root (the document itself, or
/// the target of a root `$ref` chain), whose top-level `properties` must
/// declare the named fields; `None` when that chain could not be followed.
pub fn declaration_of(doc: &Json, root: Option<&Json>) -> Result<Option<Declaration>, String> {
    let Some(raw) = doc.as_object().and_then(|o| o.get(GEOMETRY_KEYWORD)) else {
        return Ok(None);
    };
    let declaration = parse(raw)?;
    check_fields(&declaration, root)?;
    Ok(Some(declaration))
}

/// Rule 2 — one form, known keys, non-empty distinct field names.
fn parse(raw: &Json) -> Result<Declaration, String> {
    let Json::Object(map) = raw else {
        return Err(format!(
            "{GEOMETRY_KEYWORD} must be a table: {{ latitude, longitude }} or {{ field }}"
        ));
    };
    let name = |key: &str| -> Result<String, String> {
        match map.get(key) {
            Some(Json::String(s)) if !s.is_empty() => Ok(s.clone()),
            _ => Err(format!(
                "{GEOMETRY_KEYWORD} {key} must be a non-empty field name"
            )),
        }
    };
    let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
    keys.sort_unstable();
    match keys.as_slice() {
        ["field"] => Ok(Declaration::Object { field: name("field")? }),
        ["latitude", "longitude"] => {
            let latitude = name("latitude")?;
            let longitude = name("longitude")?;
            if latitude == longitude {
                return Err(format!(
                    "{GEOMETRY_KEYWORD} latitude and longitude must name different fields"
                ));
            }
            Ok(Declaration::Point { latitude, longitude })
        }
        _ => Err(format!(
            "{GEOMETRY_KEYWORD} must have exactly latitude and longitude, or exactly field (got {})",
            if keys.is_empty() { "no keys".to_string() } else { keys.join(", ") }
        )),
    }
}

/// Rule 3 — the named fields are top-level `properties` of the document, with
/// a numeric `type` (point) or `type = 'object'` (object form).
fn check_fields(declaration: &Declaration, root: Option<&Json>) -> Result<(), String> {
    let properties = root
        .and_then(|r| r.get("properties"))
        .and_then(Json::as_object);
    let check = |field: &str, allowed: &[&str], want: &str| -> Result<(), String> {
        let Some(property) = properties.and_then(|p| p.get(field)) else {
            return Err(format!(
                "{GEOMETRY_KEYWORD} names field {field:?}, which the schema's top-level properties do not declare"
            ));
        };
        let typed = match property.get("type") {
            Some(Json::String(t)) => allowed.contains(&t.as_str()),
            Some(Json::Array(ts)) => {
                !ts.is_empty()
                    && ts
                        .iter()
                        .all(|t| t.as_str().is_some_and(|t| allowed.contains(&t)))
            }
            _ => false,
        };
        if typed {
            Ok(())
        } else {
            Err(format!(
                "{GEOMETRY_KEYWORD} names field {field:?}, whose type must be {want}"
            ))
        }
    };
    match declaration {
        Declaration::Point {
            latitude,
            longitude,
        } => {
            check(latitude, &["number", "integer"], "'number' (or 'integer')")?;
            check(longitude, &["number", "integer"], "'number' (or 'integer')")
        }
        Declaration::Object { field } => check(field, &["object"], "'object'"),
    }
}

// ── the write-time assertion ───────────────────────────────────────────────────

/// Every problem with `record`'s geometry under `declaration`, as
/// `(issue path, message)` pairs, in the spec's words
/// (`specs/behaviors/geometry.md` "Point form", "Object form"). Empty when the
/// record holds no geometry fields, or holds a valid geometry. A field holding
/// the wrong kind of value is left to the schema's own `type` keyword.
pub fn record_problems(declaration: &Declaration, record: &Value) -> Vec<(Vec<String>, String)> {
    let Value::Table(map) = record else {
        return Vec::new();
    };
    let mut out = Vec::new();
    match declaration {
        Declaration::Point {
            latitude,
            longitude,
        } => {
            let lat = map.get(latitude);
            let lng = map.get(longitude);
            match (lat, lng) {
                (Some(_), None) => out.push((
                    vec![longitude.clone()],
                    format!("{longitude} is required with {latitude} ({GEOMETRY_KEYWORD})"),
                )),
                (None, Some(_)) => out.push((
                    vec![latitude.clone()],
                    format!("{latitude} is required with {longitude} ({GEOMETRY_KEYWORD})"),
                )),
                _ => {}
            }
            if let Some(n) = lat.and_then(number) {
                if !in_range(n, 90.0) {
                    out.push((
                        vec![latitude.clone()],
                        "latitude must be between -90 and 90".into(),
                    ));
                }
            }
            if let Some(n) = lng.and_then(number) {
                if !in_range(n, 180.0) {
                    out.push((
                        vec![longitude.clone()],
                        "longitude must be between -180 and 180".into(),
                    ));
                }
            }
        }
        Declaration::Object { field } => {
            if let Some(value @ Value::Table(_)) = map.get(field) {
                if let Err(problem) = check_geometry_object(value) {
                    out.push((vec![field.clone()], format!("{field}: {problem}")));
                }
            }
        }
    }
    out
}

fn number(v: &Value) -> Option<f64> {
    match v {
        Value::Integer(i) => Some(*i as f64),
        Value::Float(f) => Some(*f),
        _ => None,
    }
}

fn in_range(n: f64, limit: f64) -> bool {
    n.is_finite() && (-limit..=limit).contains(&n)
}

/// Positions are numbered from 1 across the whole geometry, in order, so a
/// message can point at one.
struct Positions {
    seen: usize,
}

impl Positions {
    fn position(&mut self, v: &Value) -> Result<(), String> {
        self.seen += 1;
        let n = self.seen;
        let Value::Array(items) = v else {
            return Err(format!("position {n} must be an array of 2 or 3 numbers"));
        };
        let nums: Vec<f64> = items.iter().filter_map(number).collect();
        if !(items.len() == 2 || items.len() == 3) || nums.len() != items.len() {
            return Err(format!("position {n} must be an array of 2 or 3 numbers"));
        }
        if !in_range(nums[0], 180.0) {
            return Err(format!(
                "position {n} longitude must be between -180 and 180"
            ));
        }
        if !in_range(nums[1], 90.0) {
            return Err(format!("position {n} latitude must be between -90 and 90"));
        }
        if nums.len() == 3 && !nums[2].is_finite() {
            return Err(format!("position {n} altitude must be a finite number"));
        }
        Ok(())
    }

    /// An array of at least `min` positions; `what` names it in messages.
    fn positions<'v>(
        &mut self,
        v: &'v Value,
        min: usize,
        what: &str,
    ) -> Result<&'v [Value], String> {
        let items = array(v, what)?;
        if items.len() < min {
            return Err(format!(
                "{what} needs at least {min} position{}",
                if min == 1 { "" } else { "s" }
            ));
        }
        for p in items {
            self.position(p)?;
        }
        Ok(items)
    }

    fn polygon(&mut self, v: &Value) -> Result<(), String> {
        let rings = array(v, "Polygon")?;
        if rings.is_empty() {
            return Err("Polygon needs at least 1 ring".into());
        }
        for ring in rings {
            let ps = self.positions(ring, 4, "Polygon ring")?;
            if ps.first() != ps.last() {
                return Err("Polygon ring must end where it starts".into());
            }
        }
        Ok(())
    }
}

fn array<'a>(v: &'a Value, what: &str) -> Result<&'a Vec<Value>, String> {
    match v {
        Value::Array(items) => Ok(items),
        _ => Err(format!("{what} coordinates must be an array")),
    }
}

/// A GeoJSON geometry object per `specs/behaviors/geometry.md` "Object form":
/// exactly `type` and `coordinates`, one of the six types, positions of two or
/// three numbers in range, minimum lengths, closed rings. `Err` names the
/// first problem.
fn check_geometry_object(value: &Value) -> Result<(), String> {
    let Value::Table(map) = value else {
        return Err("must be a GeoJSON geometry object".into());
    };
    if map.len() != 2 || !map.contains_key("type") || !map.contains_key("coordinates") {
        return Err("must have exactly the members type and coordinates".into());
    }
    let coordinates = &map["coordinates"];
    let mut p = Positions { seen: 0 };
    match &map["type"] {
        Value::String(t) => match t.as_str() {
            "Point" => p.position(coordinates),
            "MultiPoint" => p.positions(coordinates, 1, "MultiPoint").map(|_| ()),
            "LineString" => p.positions(coordinates, 2, "LineString").map(|_| ()),
            "MultiLineString" => {
                let lines = array(coordinates, "MultiLineString")?;
                if lines.is_empty() {
                    return Err("MultiLineString needs at least 1 LineString".into());
                }
                for line in lines {
                    p.positions(line, 2, "LineString")?;
                }
                Ok(())
            }
            "Polygon" => p.polygon(coordinates),
            "MultiPolygon" => {
                let polygons = array(coordinates, "MultiPolygon")?;
                if polygons.is_empty() {
                    return Err("MultiPolygon needs at least 1 Polygon".into());
                }
                for polygon in polygons {
                    p.polygon(polygon)?;
                }
                Ok(())
            }
            _ => Err(TYPE_RULE.into()),
        },
        _ => Err(TYPE_RULE.into()),
    }
}

const TYPE_RULE: &str =
    "type must be one of Point, MultiPoint, LineString, MultiLineString, Polygon, MultiPolygon";
