//! `gitsheets-napi` — the Node.js binding for [`gitsheets-core`].
//!
//! This crate owns exactly one thing: **marshalling** between JS host values
//! and the core's TOML-faithful [`Value`](gitsheets_core::Value), with the
//! type-fidelity rules locked in [`specs/rust-core.md`](../../../specs/rust-core.md)
//! ("Type-fidelity rules"):
//!
//! - **Integers** — the core stores `i64`; the binding marshals OUT to a JS
//!   `number` when the value fits in ±(2^53−1) and to `BigInt` above that, and
//!   accepts BOTH `number` and `bigint` IN.
//! - **Floats** — `f64`, kept distinct from integers (`1` and `1.0` differ).
//! - **Datetimes** — all four TOML kinds live in the core; the binding surfaces
//!   them as JS `Date` (matching `@iarna` v1.x), with the precise kind retained
//!   core-side. A `Date` round-trips to a `Date`.
//! - **Tables ↔ plain objects, arrays ↔ arrays, strings/bools** — obvious.
//! - **Nulls** — a `null`/`undefined`-valued key is dropped (recursively; the
//!   1.x `@iarna` semantics), a `null`/`undefined` array element or value
//!   itself is rejected. See `specs/behaviors/normalization.md`
//!   ("Null / undefined handling").
//!
//! Errors cross as **structured, matchable** JS errors (a `code`/`status`/class
//! discriminant, plus `issues`/`conflictingPaths` payloads), never an opaque
//! string — directly answering `notes/holo-tree-findings.md` §4. The typed
//! `GitsheetsError` subclasses themselves are constructed in the thin JS wrapper
//! (`binding.cjs`), which maps each structured error onto its class.
//!
//! Every entry point is **batch-first**: it takes/returns a `Vec`, so bulk
//! paths never bake in per-record FFI crossings.

use chrono::{Datelike, Timelike};
use gitsheets_core::diff::{MergePatch, PatchOp, PatchValue};
use gitsheets_core::aggregate;
use std::collections::HashSet;
use gitsheets_core::engine::Engine;
use gitsheets_core::index::{MultiIndex, UniqueIndex};
use gitsheets_core::path_template::Template;
use gitsheets_core::checks::CompiledChecks;
use gitsheets_core::sheet::SortPlan;
use gitsheets_core::query::{self, Filter, FilterPred, TitleEntry};
use gitsheets_core::title::{self, Title, Titler};
use gitsheets_core::validation::CompiledSchema;
use gitsheets_core::{record, Datetime, Value};
use gitsheets_core::record::{Context, TreeCache};

thread_local! {
    /// The per-thread tree cache behind ref-path reads (holo-tree 0.5: caches
    /// are consumer-owned, never thread-implicit). Leaked once per thread so a
    /// `Context` can borrow it for the duration of a call; transactions own
    /// their own cache (`Transaction::split`).
    static TREE_CACHE: &'static TreeCache = Box::leak(Box::new(TreeCache::new()));
}

fn tree_cache() -> &'static TreeCache {
    TREE_CACHE.with(|c| *c)
}
use napi::bindgen_prelude::*;
use napi::{Env, JsDate, JsFunction, JsObject, JsString, JsUnknown, NapiRaw, Property, PropertyAttributes, ValueType};
use napi_derive::napi;
use toml::value::{Date as TomlDate, Datetime as TomlDatetime, Offset, Time as TomlTime};

/// JS can't exceed this exactly; integers within ±(2^53−1) stay ergonomic
/// `number`s, larger ones become `BigInt`.
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

// ── the value newtype + its marshalling ──────────────────────────────────────

/// Newtype wrapper so we can implement napi's conversion traits on the core
/// [`Value`] (orphan rule). This is the entire FFI boundary for records.
pub struct JsValue(pub Value);

impl TypeName for JsValue {
    fn type_name() -> &'static str {
        "any"
    }
    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

impl ValidateNapiValue for JsValue {
    // Any JS value is a candidate; concrete validation happens in `from_napi_value`.
    unsafe fn validate(
        _env: napi::sys::napi_env,
        _napi_val: napi::sys::napi_value,
    ) -> Result<napi::sys::napi_value> {
        Ok(std::ptr::null_mut())
    }
}

impl FromNapiValue for JsValue {
    unsafe fn from_napi_value(
        env: napi::sys::napi_env,
        napi_val: napi::sys::napi_value,
    ) -> Result<Self> {
        let unknown = JsUnknown::from_napi_value(env, napi_val)?;
        let value = match unknown.get_type()? {
            ValueType::Boolean => Value::Boolean(bool::from_napi_value(env, napi_val)?),
            ValueType::Number => {
                let n = f64::from_napi_value(env, napi_val)?;
                // JS has a single `number`; treat an exact integral within the
                // safe range as a core integer, everything else as a float.
                if n.is_finite() && n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER as f64 {
                    Value::Integer(n as i64)
                } else {
                    Value::Float(n)
                }
            }
            ValueType::BigInt => {
                let big = BigInt::from_napi_value(env, napi_val)?;
                let (v, lossless) = big.get_i64();
                if !lossless {
                    return Err(Error::new(
                        Status::InvalidArg,
                        "integer is outside the i64 range TOML permits",
                    ));
                }
                Value::Integer(v)
            }
            ValueType::String => Value::String(String::from_napi_value(env, napi_val)?),
            ValueType::Object => {
                if unknown.is_array()? {
                    let obj = JsObject::from_napi_value(env, napi_val)?;
                    let len = obj.get_array_length()?;
                    let mut items = Vec::with_capacity(len as usize);
                    for i in 0..len {
                        let el: JsUnknown = obj.get_element(i)?;
                        // A null/undefined *element* is rejected — dropping it
                        // (as @iarna v1.x silently did) would shift the rest of
                        // the array. specs/behaviors/normalization.md, rule 2.
                        if matches!(
                            el.get_type()?,
                            ValueType::Null | ValueType::Undefined
                        ) {
                            return Err(Error::new(
                                Status::InvalidArg,
                                gitsheets_core::null_array_element_msg(
                                    "null/undefined",
                                    i as usize,
                                ),
                            ));
                        }
                        items.push(JsValue::from_napi_value(env, el.raw())?.0);
                    }
                    Value::Array(items)
                } else if unknown.is_date()? {
                    let date = JsDate::from_napi_value(env, napi_val)?;
                    let ms = date.value_of()?;
                    Value::Datetime(unix_millis_to_datetime(ms)?)
                } else {
                    let obj = JsObject::from_napi_value(env, napi_val)?;
                    let names = obj.get_property_names()?;
                    let len = names.get_array_length()?;
                    let mut map = indexmap::IndexMap::new();
                    for i in 0..len {
                        let key_js: JsString = names.get_element(i)?;
                        let key = key_js.into_utf8()?.as_str()?.to_owned();
                        let child: JsUnknown = obj.get_named_property(&key)?;
                        // A null/undefined-valued *key* is dropped, recursively
                        // — TOML has no null, so a cleared optional field IS an
                        // absent key (the 1.x @iarna drop semantics).
                        // specs/behaviors/normalization.md, rule 1.
                        if matches!(
                            child.get_type()?,
                            ValueType::Null | ValueType::Undefined
                        ) {
                            continue;
                        }
                        let child = JsValue::from_napi_value(env, child.raw())?;
                        map.insert(key, child.0);
                    }
                    Value::Table(map)
                }
            }
            other => {
                // A null/undefined *value itself* (a whole record, a scalar
                // position) — specs/behaviors/normalization.md, rule 3.
                if matches!(other, ValueType::Null | ValueType::Undefined) {
                    return Err(Error::new(
                        Status::InvalidArg,
                        gitsheets_core::null_value_msg("null/undefined"),
                    ));
                }
                return Err(Error::new(
                    Status::InvalidArg,
                    format!("cannot marshal JS value of type {other:?} to a TOML value"),
                ));
            }
        };
        Ok(JsValue(value))
    }
}

impl ToNapiValue for JsValue {
    unsafe fn to_napi_value(env: napi::sys::napi_env, val: Self) -> Result<napi::sys::napi_value> {
        match val.0 {
            Value::String(s) => String::to_napi_value(env, s),
            Value::Boolean(b) => bool::to_napi_value(env, b),
            Value::Float(f) => f64::to_napi_value(env, f),
            Value::Integer(i) => {
                // Adaptive: ergonomic `number` within the safe range, exact
                // `BigInt` beyond it.
                if (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&i) {
                    f64::to_napi_value(env, i as f64)
                } else {
                    BigInt::to_napi_value(env, BigInt::from(i))
                }
            }
            Value::Datetime(dt) => {
                let ms = datetime_to_unix_millis(&dt)?;
                let env_wrap = Env::from_raw(env);
                let date = env_wrap.create_date(ms as f64)?;
                JsDate::to_napi_value(env, date)
            }
            Value::Array(items) => {
                let wrapped: Vec<JsValue> = items.into_iter().map(JsValue).collect();
                Vec::<JsValue>::to_napi_value(env, wrapped)
            }
            Value::Table(map) => {
                let env_wrap = Env::from_raw(env);
                let mut obj = env_wrap.create_object()?;
                for (k, v) in map {
                    let child_raw = JsValue::to_napi_value(env, JsValue(v))?;
                    let child = JsUnknown::from_napi_value(env, child_raw)?;
                    if k == "__proto__" {
                        // `[[Set]]` of `__proto__` would hit Object.prototype's
                        // accessor (repointing the prototype, or silently
                        // dropping a primitive) — define an own data property.
                        obj.define_properties(&[Property::new(&k)?
                            .with_value(&child)
                            .with_property_attributes(
                                PropertyAttributes::Writable
                                    | PropertyAttributes::Enumerable
                                    | PropertyAttributes::Configurable,
                            )])?;
                    } else {
                        obj.set_named_property(&k, child)?;
                    }
                }
                JsObject::to_napi_value(env, obj)
            }
        }
    }
}

// ── datetime <-> JS Date bridge (a host-surface concern, hence in the binding) ─

/// Build an offset-datetime (UTC `Z`) core datetime from JS-`Date` epoch
/// milliseconds. A JS `Date` is an absolute instant, which is exactly an
/// offset-datetime at UTC — matching `@iarna`'s treatment of JS Dates.
fn unix_millis_to_datetime(ms: f64) -> Result<Datetime> {
    let dt = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms as i64)
        .ok_or_else(|| Error::new(Status::InvalidArg, format!("date {ms} ms is out of range")))?;
    let toml_dt = TomlDatetime {
        date: Some(TomlDate {
            year: dt.year() as u16,
            month: dt.month() as u8,
            day: dt.day() as u8,
        }),
        time: Some(TomlTime {
            hour: dt.hour() as u8,
            minute: dt.minute() as u8,
            second: dt.second() as u8,
            nanosecond: dt.nanosecond(),
        }),
        offset: Some(Offset::Z),
    };
    Ok(Datetime(toml_dt))
}

/// Compute the JS-`Date` epoch milliseconds for any of the four datetime kinds.
/// Local kinds (no offset) are interpreted as UTC for the `Date` surface — the
/// least-lossy idiomatic projection; the core retains the precise kind for
/// byte-faithful re-serialization.
fn datetime_to_unix_millis(dt: &Datetime) -> Result<i64> {
    let TomlDatetime { date, time, offset } = dt.0;
    let date = date.unwrap_or(TomlDate {
        year: 1970,
        month: 1,
        day: 1,
    });
    let time = time.unwrap_or(TomlTime {
        hour: 0,
        minute: 0,
        second: 0,
        nanosecond: 0,
    });
    let naive_date =
        chrono::NaiveDate::from_ymd_opt(date.year as i32, date.month as u32, date.day as u32)
            .ok_or_else(|| Error::new(Status::InvalidArg, "datetime has an invalid date"))?;
    let naive_time = chrono::NaiveTime::from_hms_nano_opt(
        time.hour as u32,
        time.minute as u32,
        time.second as u32,
        time.nanosecond,
    )
    .ok_or_else(|| Error::new(Status::InvalidArg, "datetime has an invalid time"))?;
    let naive = chrono::NaiveDateTime::new(naive_date, naive_time);
    let offset_minutes: i64 = match offset {
        Some(Offset::Z) => 0,
        Some(Offset::Custom { minutes }) => minutes as i64,
        None => 0,
    };
    // Components are wall-clock at `offset`; the instant is components − offset.
    Ok(naive.and_utc().timestamp_millis() - offset_minutes * 60_000)
}

// ── public entry points ──────────────────────────────────────────────────────

/// Round-trip a **batch** of records through the core, preserving full type
/// fidelity. The whole array crosses the FFI once. This is the foundation's
/// stand-in for the real batch engine entry points (`upsertMany`, `queryAll`,
/// …), which keep this same batch-first signature.
#[napi]
pub fn roundtrip(records: Vec<JsValue>) -> Vec<JsValue> {
    let core: Vec<Value> = records.into_iter().map(|j| j.0).collect();
    gitsheets_core::echo_batch(core)
        .into_iter()
        .map(JsValue)
        .collect()
}

/// Parse a **batch** of TOML documents into records, marshalled to JS with full
/// type fidelity. The whole array crosses the FFI once (batch-first). A
/// malformed document surfaces as a structured, typed core error (`config_invalid`).
#[napi]
pub fn parse_records(env: Env, documents: Vec<String>) -> Result<Vec<JsValue>> {
    match gitsheets_core::parse_batch(documents) {
        Ok(values) => Ok(values.into_iter().map(JsValue).collect()),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// Serialize a **batch** of records to their canonical TOML bytes in one call
/// (deep key sort + `toml`-crate default formatting; see `gitsheets_core::canonical`).
/// A value TOML can't represent surfaces as a structured, typed core error.
#[napi]
pub fn serialize_records(env: Env, records: Vec<JsValue>) -> Result<Vec<String>> {
    let values: Vec<Value> = records.into_iter().map(|j| j.0).collect();
    match gitsheets_core::serialize_batch(&values) {
        Ok(bytes) => Ok(bytes),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

// ── definition logic: path templates, validation, embedded engine ────────────

/// One validation failure, marshalled to the `ValidationIssue`
/// shape the host surface uses (`source`/`schemaPath`/`code`, with snake fields
/// rendered camelCase by napi). Returned by [`validate_batch`].
#[napi(object)]
pub struct JsValidationIssue {
    pub path: Vec<String>,
    pub message: String,
    pub source: String,
    pub schema_path: Option<String>,
    pub code: Option<String>,
    /// The contract name, when the failing branch is a declared contract
    /// composed via `allOf`, or the failing check is a contract's
    /// (specs/behaviors/contracts.md).
    pub contract: Option<String>,
    /// The record's sheet-relative path, in a multi-record conformance
    /// report (`ContractError.issues` from consumer-side contract
    /// verification — specs/behaviors/contracts.md "Consumer verification").
    pub record: Option<String>,
    /// The title of `record`, when it has one besides its key
    /// (specs/behaviors/titles.md).
    pub title: Option<String>,
    /// Reference issues (`source: 'reference'`, specs/behaviors/references.md):
    /// the referring sheet, the target sheet, and the unresolved value.
    pub sheet: Option<String>,
    pub target: Option<String>,
    /// The target's source, for a reference into a named source
    /// (specs/behaviors/sources.md).
    pub target_source: Option<String>,
    pub value: Option<String>,
}

/// Marshal a core `ValidationIssue` to its napi wire shape. Shared by
/// [`validate_batch`] and [`verify_sheet_contract`].
fn issue_to_js(issue: gitsheets_core::ValidationIssue) -> JsValidationIssue {
    JsValidationIssue {
        path: issue.path,
        message: issue.message,
        source: issue.source.as_str().to_string(),
        schema_path: issue.schema_path,
        code: issue.code,
        contract: issue.contract,
        record: issue.record,
        title: issue.title,
        sheet: issue.reference.as_ref().map(|r| r.sheet.clone()),
        target: issue.reference.as_ref().map(|r| r.target.clone()),
        target_source: issue.reference.as_ref().and_then(|r| r.target_source.clone()),
        value: issue.reference.map(|r| r.value),
    }
}

/// Render a path template against a **batch** of records, returning one path per
/// record (no file extension; the caller appends `.toml`/`.md`). The template is
/// parsed and its expression components compiled into the embedded engine
/// **once**, then reused across the whole batch — the bulk path crosses the FFI
/// a single time. A render failure surfaces as a structured, typed
/// `PathTemplateError` (`path_render_failed` / `path_invalid_chars`).
#[napi]
pub fn render_paths_batch(env: Env, template: String, records: Vec<JsValue>) -> Result<Vec<String>> {
    let mut engine = match Engine::new() {
        Ok(e) => e,
        Err(err) => return Err(raise_core_error(&env, &err)),
    };
    let compiled = match Template::compile(&template, &mut engine) {
        Ok(t) => t,
        Err(err) => return Err(raise_core_error(&env, &err)),
    };
    let mut out = Vec::with_capacity(records.len());
    for record in records {
        match compiled.render(&record.0, &mut engine) {
            Ok(path) => out.push(path),
            Err(err) => return Err(raise_core_error(&env, &err)),
        }
    }
    Ok(out)
}

/// Validate a **batch** of records against a JSON Schema, returning the issues
/// for each record (an empty inner array ⇒ that record is valid). The schema is
/// compiled **once**, then reused across the batch. Unlike the host's throwing
/// `validateRecord`, this returns issues per record so a parity harness can diff
/// the full pass/fail + path/keyword picture against `ajv`. A schema that won't
/// compile surfaces as a structured, typed `ConfigError` (`config_invalid`).
///
/// `source` says where the schema was read from — the config's tree path in a
/// tree of a repository — so its file `$ref`s resolve
/// (specs/behaviors/validation.md "Schema files"). Without it, a schema holding
/// a file `$ref` is `config_invalid`.
///
/// `checks` is a list in the `[[gitsheet.checks]]` form, run on each record
/// the schema passes (specs/behaviors/checks.md); a malformed one is
/// `config_invalid`.
#[napi]
pub fn validate_batch(
    env: Env,
    schema: JsValue,
    records: Vec<JsValue>,
    source: Option<JsSchemaSource>,
    checks: Option<JsValue>,
) -> Result<Vec<Vec<JsValidationIssue>>> {
    let compiled = match source {
        None => CompiledSchema::compile(&schema.0),
        Some(src) => CompiledSchema::compile_at(
            tree_cache(),
            &src.git_dir,
            &src.tree_ref,
            &src.config_path,
            &schema.0,
        ),
    };
    let compiled = match compiled {
        Ok(c) => c,
        Err(err) => return Err(raise_core_error(&env, &err)),
    };
    let checks = checks
        .map(|list| {
            let mut engine = Engine::new()?;
            Ok((CompiledChecks::from_list(&list.0, &mut engine)?, engine))
        })
        .transpose();
    let mut checks = match checks {
        Ok(c) => c,
        Err(err) => return Err(raise_core_error(&env, &err)),
    };
    let mut out = Vec::with_capacity(records.len());
    for record in records {
        let mut issues = compiled.validate(&record.0);
        if let (true, Some((checks, engine))) = (issues.is_empty(), checks.as_mut()) {
            issues = checks.run(&record.0, engine);
        }
        out.push(issues.into_iter().map(issue_to_js).collect());
    }
    Ok(out)
}

/// Validate a batch of records against one contract document alone — its
/// schema, then its checks — as consumer verification's rung 2 does
/// (specs/behaviors/contracts.md). Issues per record; a document that does
/// not compile is `ConfigError(config_invalid)`.
#[napi]
pub fn validate_contract_batch(
    env: Env,
    document: JsValue,
    records: Vec<JsValue>,
) -> Result<Vec<Vec<JsValidationIssue>>> {
    let mut rules = gitsheets_core::contract::DocumentRules::compile(&document.0)
        .map_err(|err| raise_core_error(&env, &err))?;
    Ok(records
        .iter()
        .map(|r| rules.validate(&r.0).into_iter().map(issue_to_js).collect())
        .collect())
}

/// Validate records against everything the sheet `name` declares at
/// `treeRef` — effective schema (contracts and schema files included), then
/// effective checks — opening it once. Issues per record; nothing is
/// generated or written.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn validate_sheet_records(
    env: Env,
    git_dir: String,
    tree_ref: String,
    name: String,
    config_path: String,
    open_root: String,
    prefix: String,
    records: Vec<JsValue>,
) -> Result<Vec<Vec<JsValidationIssue>>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let mut sheet = open_core_sheet(&env, &ctx, &mut tree, &name, &config_path, &open_root, &prefix)?;
    Ok(records
        .iter()
        .map(|r| sheet.validate_record(&r.0).into_iter().map(issue_to_js).collect())
        .collect())
}

/// The generated ids a create of each record would get at `treeRef`, by
/// field, `{}` for a record left alone — `sheet.generateFields`
/// (specs/behaviors/generated-ids.md). `previousPaths` aligns with `records`.
/// Writes nothing. `idClockMs` / `idEntropy` fix the source, for tests.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn generate_fields(
    env: Env,
    git_dir: String,
    tree_ref: String,
    name: String,
    config_path: String,
    open_root: String,
    prefix: String,
    records: Vec<JsValue>,
    previous_paths: Vec<Option<String>>,
    id_clock_ms: Option<i64>,
    id_entropy: Option<Buffer>,
) -> Result<Vec<JsValue>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let mut sheet = open_core_sheet(&env, &ctx, &mut tree, &name, &config_path, &open_root, &prefix)?;
    sheet.set_id_source(id_source(id_clock_ms, id_entropy));
    fill_fields(&env, &mut sheet, &ctx, &mut tree, records, &previous_paths)
}

fn id_source(clock_ms: Option<i64>, entropy: Option<Buffer>) -> gitsheets_core::IdSource {
    gitsheets_core::IdSource::from_hooks(clock_ms.map(|ms| ms.max(0) as u64), entropy.map(|b| b.to_vec()))
}

/// `(field, value)` pairs as an object.
fn generated_to_js(generated: Vec<(String, String)>) -> JsValue {
    JsValue(Value::Table(generated.into_iter().map(|(f, v)| (f, Value::String(v))).collect()))
}

fn fill_fields(
    env: &Env,
    sheet: &mut gitsheets_core::Sheet,
    ctx: &Context<'_>,
    tree: &mut gitsheets_core::record::MutableTree,
    records: Vec<JsValue>,
    previous_paths: &[Option<String>],
) -> Result<Vec<JsValue>> {
    let records: Vec<Value> = records.into_iter().map(|r| r.0).collect();
    match sheet.generate_fields(ctx, tree, &records, previous_paths) {
        Ok(filled) => Ok(filled.into_iter().map(|f| generated_to_js(f.generated)).collect()),
        Err(err) => Err(raise_core_error(env, &err)),
    }
}

/// Where a schema was read from: `configPath` (the sheet config's tree path)
/// in the tree `treeRef` (a tree, commit, or ref) of the repository at
/// `gitDir`.
#[napi(object)]
pub struct JsSchemaSource {
    pub git_dir: String,
    pub tree_ref: String,
    pub config_path: String,
}

/// The contract identity primitive (specs/behaviors/contracts.md "Canonical
/// form" / "Contract identity"): canonicalize `input` → SHA-256 hex of the
/// canonical TOML bytes. `input` is either already-parsed data (a JS
/// object/array/etc.) or a string, in which case `format` says how to parse
/// it (`"json"` or `"toml"` — required for a string input; a
/// `ConfigError(config_invalid)` names the omission). The minimal JS surface
/// over [`gitsheets_core::contract::canonical_contract_hash`].
#[napi]
pub fn canonical_contract_hash(
    env: Env,
    input: Either<String, JsValue>,
    format: Option<String>,
) -> Result<String> {
    let core_input = match input {
        Either::B(value) => gitsheets_core::ContractHashInput::Data(value.0),
        Either::A(text) => match format.as_deref() {
            Some("json") => gitsheets_core::ContractHashInput::Json(text),
            Some("toml") => gitsheets_core::ContractHashInput::Toml(text),
            Some(other) => {
                return Err(napi::Error::new(
                    Status::InvalidArg,
                    format!("canonicalContractHash: unknown format {other:?} — expected 'json' or 'toml'"),
                ))
            }
            None => {
                return Err(napi::Error::new(
                    Status::InvalidArg,
                    "canonicalContractHash: pass { format: 'json' | 'toml' } when input is a string",
                ))
            }
        },
    };
    gitsheets_core::canonical_contract_hash(core_input).map_err(|err| raise_core_error(&env, &err))
}
// ── contracts-cli surface (specs/api/cli.md "git sheet contracts") ──────────────
//
// The CLI's `adopt`/`verify`/`test` commands compose these four thin wrappers
// over `gitsheets-core::contract` — reusing its name validation, derived-path
// formula, document-requirement walk, and vendored-tree loader rather than
// re-implementing any of them host-side. Effective-schema composition itself
// (`allOf: [<contracts>, <local schema>]`) is the documented, mechanical
// formula from `specs/behaviors/contracts.md` "Composition and enforcement" —
// the CLI assembles that array in TS and validates it through the existing
// `validate_batch`, so no further core/napi surface is needed for it.

/// Validate a contract name (`specs/behaviors/contracts.md` "Contract names
/// and the derived path") — the same check a sheet's `implements` entries run
/// through at sheet-open. `contracts adopt` runs it on the name derived from a
/// candidate document's `$id` before vendoring. Throws
/// `ConfigError(config_invalid)` naming the violated rule.
#[napi]
pub fn validate_contract_name(env: Env, name: String) -> Result<()> {
    gitsheets_core::validate_contract_name(&name).map_err(|err| raise_core_error(&env, &err))
}

/// The derived vendored path for a contract name — mechanical, no manifest:
/// `.gitsheets/contracts/<name>.toml`. The minimal JS surface over
/// [`gitsheets_core::contract_path`].
#[napi]
pub fn contract_path(name: String) -> String {
    gitsheets_core::contract_path(&name)
}

/// Enforce the contract document requirements
/// (`specs/behaviors/contracts.md` "Contract document requirements") against a
/// NOT-yet-vendored candidate document — `contracts adopt`'s pre-vendor gate.
///
/// `input` is either already-parsed data (a JS object) or a string, in which
/// case `format` says how to parse it — mirrors `canonicalContractHash`'s
/// shape exactly, for the same reason: a **JSON-text** input is parsed with
/// `serde_json::from_str` directly (preserving a literal JSON `null`),
/// deliberately NOT via the `JsValue`/core-`Value` marshalling boundary,
/// which silently *drops* null-valued keys per the type-fidelity rules at the
/// top of this file. Requirement 4 (no null-bearing keywords — `default:
/// null`, `const: null`, a null in `enum`) can only ever be violated by a
/// JSON-sourced document (TOML has no null literal at all), so routing
/// through the null-dropping path would make that check silently unreachable
/// for exactly the input shape it exists to catch. A TOML-text or
/// already-parsed-data input has no such hazard (nothing they carry can be a
/// TOML/core `Value` null in the first place), so those still go through the
/// shared `value_to_json` conversion.
/// Throws `ContractError(contract_invalid)` naming the violated rule.
#[napi]
pub fn check_contract_document(
    env: Env,
    name: String,
    input: Either<String, JsValue>,
    format: Option<String>,
) -> Result<()> {
    let json: serde_json::Value = match input {
        Either::B(value) => gitsheets_core::validation::value_to_json(&value.0),
        Either::A(text) => match format.as_deref() {
            Some("json") => serde_json::from_str(&text).map_err(|e| {
                napi::Error::new(
                    Status::InvalidArg,
                    format!("checkContractDocument: JSON parse failed: {e}"),
                )
            })?,
            Some("toml") => {
                let value = gitsheets_core::parse(&text).map_err(|err| raise_core_error(&env, &err))?;
                gitsheets_core::validation::value_to_json(&value)
            }
            Some(other) => {
                return Err(napi::Error::new(
                    Status::InvalidArg,
                    format!("checkContractDocument: unknown format {other:?} — expected 'json' or 'toml'"),
                ))
            }
            None => {
                return Err(napi::Error::new(
                    Status::InvalidArg,
                    "checkContractDocument: pass { format: 'json' | 'toml' } when input is a string",
                ))
            }
        },
    };
    gitsheets_core::contract::check_contract_document(&name, &json)
        .map_err(|err| raise_core_error(&env, &err))
}

/// What stands between a sheet's existing records and adopting a contract
/// document (specs/behaviors/contracts.md "Adoption is gated on existing
/// data"): every record at `treeRef` against the sheet's effective schema and
/// checks with the document implemented too. `document` is JSON or TOML text
/// per `format`. Issues carry `record`; empty when adoption may go ahead.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn contract_adoption_issues(
    env: Env,
    git_dir: String,
    tree_ref: String,
    name: String,
    config_path: String,
    open_root: String,
    prefix: String,
    document: String,
    format: String,
) -> Result<Vec<JsValidationIssue>> {
    let input = match format.as_str() {
        "json" => gitsheets_core::ContractHashInput::Json(document),
        "toml" => gitsheets_core::ContractHashInput::Toml(document),
        other => {
            return Err(napi::Error::new(
                Status::InvalidArg,
                format!("contractAdoptionIssues: unknown format {other:?} — expected 'json' or 'toml'"),
            ))
        }
    };
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let mut sheet = open_core_sheet(&env, &ctx, &mut tree, &name, &config_path, &open_root, &prefix)?;
    gitsheets_core::contract::adoption_issues(&ctx, &mut tree, &open_root, &config_path, &mut sheet, input)
        .map(|issues| issues.into_iter().map(issue_to_js).collect())
        .map_err(|err| raise_core_error(&env, &err))
}

/// Load a vendored contract document `name` from the committed tree at
/// `treeRef` (scoped under `openRoot`), returning it as JSON text on success.
/// The minimal JS surface over [`gitsheets_core::contract::load_contract`] —
/// runs the exact compile-time check (byte-canonical, document requirements,
/// `$id`↔path) `Sheet::open` composition relies on, so `contracts verify` /
/// `contracts adopt --sheet` get the identical guarantee. Throws
/// `ContractError('contract_missing' | 'contract_invalid')` on failure.
#[napi]
pub fn contract_load(
    env: Env,
    git_dir: String,
    tree_ref: String,
    open_root: String,
    name: String,
) -> Result<String> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree =
        record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let json = gitsheets_core::contract::load_contract(&ctx, &mut tree, &open_root, &name)
        .map_err(|err| raise_core_error(&env, &err))?;
    Ok(json.to_string())
}


/// The result of a successful [`verify_sheet_contract`] call — the wire shape
/// for `sheet.contractVerification` minus `tree` (the JS binding attaches that
/// from the read snapshot it already resolved to open the sheet).
#[napi(object)]
pub struct JsConformanceReport {
    pub name: String,
    /// `"declared"` or `"structural"` — which rung passed.
    pub rung: String,
    pub conforming: bool,
    pub issues: Vec<JsValidationIssue>,
}

/// Consumer-side contract verification — the two-rung ladder behind
/// `openSheet(name, { contract })` (specs/behaviors/contracts.md "Consumer
/// verification", specs/api/repository.md `opts.contract`). Opens `sheetName`
/// read-only against `treeRef` (config read + effective-schema compile, same
/// as any other read), then verifies it against `schema` — parsed data, or
/// text with `format` naming which text form (mirrors
/// `canonicalContractHash`'s input handling: no format auto-detection). A
/// verification failure (both rungs missed, or the attempted rung missed in
/// `declared`/`structural` mode) surfaces as `ContractError(contract_unsatisfied)`
/// carrying the conformance report in `issues`.
#[allow(clippy::too_many_arguments)]
#[napi]
pub fn verify_sheet_contract(
    env: Env,
    git_dir: String,
    tree_ref: String,
    sheet_name: String,
    config_path: String,
    open_root: String,
    prefix: String,
    schema: Either<String, JsValue>,
    format: Option<String>,
    mode: Option<String>,
) -> Result<JsConformanceReport> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree =
        record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let sheet = match CoreSheet::open(&ctx, &mut tree, &sheet_name, &config_path, &open_root, &prefix)
    {
        Ok(s) => s,
        Err(err) => return Err(raise_core_error(&env, &err)),
    };

    let core_input = match schema {
        Either::B(value) => gitsheets_core::ContractHashInput::Data(value.0),
        Either::A(text) => match format.as_deref() {
            Some("json") => gitsheets_core::ContractHashInput::Json(text),
            Some("toml") => gitsheets_core::ContractHashInput::Toml(text),
            Some(other) => {
                return Err(napi::Error::new(
                    Status::InvalidArg,
                    format!("verifySheetContract: unknown format {other:?} — expected 'json' or 'toml'"),
                ))
            }
            None => {
                return Err(napi::Error::new(
                    Status::InvalidArg,
                    "verifySheetContract: pass { format: 'json' | 'toml' } when schema is a string",
                ))
            }
        },
    };
    let verify_mode = match mode.as_deref() {
        None | Some("verify") => gitsheets_core::VerifyMode::Verify,
        Some("declared") => gitsheets_core::VerifyMode::Declared,
        Some("structural") => gitsheets_core::VerifyMode::Structural,
        Some(other) => {
            return Err(napi::Error::new(
                Status::InvalidArg,
                format!("verifySheetContract: unknown mode {other:?} — expected 'verify', 'declared', or 'structural'"),
            ))
        }
    };

    match gitsheets_core::verify_sheet_contract(&ctx, &mut tree, &open_root, &sheet, core_input, verify_mode) {
        Ok(report) => Ok(JsConformanceReport {
            name: report.name,
            rung: report.rung.as_str().to_string(),
            conforming: report.conforming,
            issues: report.issues.into_iter().map(issue_to_js).collect(),
        }),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// Compile a raw-JS sort comparator (`rule`, the body of `(a, b) => { … }`) and
/// run it once against `a`/`b`, returning its numeric result — a direct probe
/// of the definition realm a comparator runs in.
#[napi]
pub fn run_comparator(env: Env, rule: String, a: JsValue, b: JsValue) -> Result<f64> {
    let mut engine = match Engine::new() {
        Ok(e) => e,
        Err(err) => return Err(raise_core_error(&env, &err)),
    };
    let wrapped = format!("(a, b) => {{ {rule} }}");
    let handle = match engine.compile(&wrapped) {
        Ok(h) => h,
        Err(err) => return Err(raise_core_error(&env, &err)),
    };
    let result = engine
        .call(handle, &[a.0, b.0])
        .map_err(|e| Error::new(Status::GenericFailure, format!("{e:?}")))?;
    engine
        .to_number(&result)
        .map_err(|err| raise_core_error(&env, &err))
}

/// Native locale array sort — the declarative `sort = true` path. Sorts the
/// strings with the ICU collator that matches V8's `localeCompare(b, undefined,
/// { sensitivity: 'base', ignorePunctuation: true, numeric: true })`. This is the
/// exact function `Sheet::normalize_record` applies for a `sort = true` field, and
/// it does **NOT** route through the boa engine (boa lacks `Intl`, so its
/// `localeCompare` falls back to code-unit order and diverges from `node:vm` on
/// non-ASCII / mixed-case input). Exposed so a `node --test` harness asserts
/// byte-exact parity against `node`'s `localeCompare` — see
/// `test/collator-parity.mjs`.
#[napi]
pub fn collator_sort(strings: Vec<String>) -> Vec<String> {
    let mut items: Vec<Value> = strings.into_iter().map(Value::String).collect();
    gitsheets_core::collator::sort_array(&mut items);
    items
        .into_iter()
        .map(|v| match v {
            Value::String(s) => s,
            _ => unreachable!("collator_sort is constructed from String values only"),
        })
        .collect()
}

/// A compiled sheet definition: the embedded engine plus the definition's
/// path template (and optional raw-JS sort comparator), **compiled once** at
/// construction and reused across every method call. Holds a `!Send` boa
/// context, so it is constructed and used on its owning JS thread — the
/// thread-confinement the spec requires (a JS worker thread builds its own).
/// Backs the Node binding's exported `Template` (`render_path`, the
/// per-component `render_component` behind `queryTree`, and the field-name
/// lists), so no path-template expression runs in the host runtime.
#[napi]
pub struct CompiledDefinition {
    engine: Engine,
    template: Template,
    sort_handle: Option<usize>,
}

#[napi]
impl CompiledDefinition {
    /// Compile a definition once: parse the path template (compiling its
    /// expression snippets into the engine) and, if given, compile a raw-JS sort
    /// comparator. All snippet compilation happens here — never per operation.
    #[napi(constructor)]
    pub fn new(env: Env, path_template: String, sort_rule: Option<String>) -> Result<Self> {
        let mut engine = match Engine::new() {
            Ok(e) => e,
            Err(err) => return Err(raise_core_error(&env, &err)),
        };
        let template = match Template::compile(&path_template, &mut engine) {
            Ok(t) => t,
            Err(err) => return Err(raise_core_error(&env, &err)),
        };
        let sort_handle = match sort_rule {
            Some(rule) => {
                let wrapped = format!("(a, b) => {{ {rule} }}");
                match engine.compile(&wrapped) {
                    Ok(h) => Some(h),
                    Err(err) => return Err(raise_core_error(&env, &err)),
                }
            }
            None => None,
        };
        Ok(CompiledDefinition {
            engine,
            template,
            sort_handle,
        })
    }

    /// Render one record's path using the already-compiled template.
    #[napi]
    pub fn render_path(&mut self, env: Env, record: JsValue) -> Result<String> {
        self.template
            .render(&record.0, &mut self.engine)
            .map_err(|err| raise_core_error(&env, &err))
    }

    /// Run the compiled sort comparator on two values, returning its numeric
    /// result. Errors if the definition was built without a sort rule.
    #[napi]
    pub fn compare(&mut self, a: JsValue, b: JsValue) -> Result<f64> {
        let handle = self
            .sort_handle
            .ok_or_else(|| Error::new(Status::InvalidArg, "definition has no sort rule"))?;
        let result = self
            .engine
            .call(handle, &[a.0, b.0])
            .map_err(|e| Error::new(Status::GenericFailure, format!("{e:?}")))?;
        self.engine
            .to_number(&result)
            .map_err(|e| Error::new(Status::GenericFailure, e.message().to_string()))
    }

    /// How many snippets were compiled into this definition's engine. Constant
    /// across operations — proof that compilation happened once at construction,
    /// not per `render_path` / `compare` call.
    #[napi]
    pub fn snippet_count(&self) -> u32 {
        self.engine.snippet_count() as u32
    }

    /// Number of slash-separated components in the compiled template.
    #[napi]
    pub fn component_count(&self) -> u32 {
        self.template.component_count() as u32
    }

    /// Whether component `index` is the recursive (`field/**`) component.
    #[napi]
    pub fn is_recursive_component(&self, index: u32) -> bool {
        self.template.is_recursive_component(index as usize)
    }

    /// Render component `index` against a (possibly partial) query record in
    /// the core's non-strict query mode (`Template::render_component_partial`):
    /// the rendered segment, or `null` when the component is un-renderable
    /// against the query. An expression that throws (other than an undefined
    /// identifier) is `PathTemplateError(path_render_failed)`. The per-component
    /// step behind the Node `Template.queryTree` walk.
    #[napi]
    pub fn render_component(&mut self, env: Env, index: u32, query: JsValue) -> Result<Option<String>> {
        self.template
            .render_component_partial(index as usize, &query.0, &mut self.engine)
            .map_err(|err| raise_core_error(&env, &err))
    }

    /// The template's field names (`Template::get_field_names`): field and
    /// bucket references plus a best-effort identifier scan of expressions.
    #[napi]
    pub fn field_names(&self) -> Vec<String> {
        self.template.get_field_names()
    }

    /// The template's static field names (`Template::static_field_names`):
    /// plain / recursive references and date-bucket base fields only.
    #[napi]
    pub fn static_field_names(&self) -> Vec<String> {
        self.template.static_field_names()
    }
}

// ── record titles (spec: behaviors/titles.md) ────────────────────────────────

/// A record's title. `source` is `template`, `heading` or `key`.
#[napi(object)]
pub struct JsTitle {
    pub title: String,
    pub source: String,
}

fn title_to_js(title: Title) -> JsTitle {
    JsTitle { title: title.text, source: title.source.as_str().to_string() }
}

/// One record of a title listing. `title` is absent for a blob the caller
/// said it knows.
#[napi(object)]
pub struct JsTitleEntry {
    pub path: String,
    pub blob: String,
    pub title: Option<JsTitle>,
}

fn title_entries_to_js(entries: Vec<TitleEntry>) -> Vec<JsTitleEntry> {
    entries
        .into_iter()
        .map(|e| JsTitleEntry { path: e.path, blob: e.blob, title: e.title.map(title_to_js) })
        .collect()
}

/// A sheet's title rule, compiled once: its `path` and `title` templates and
/// its body field. Holds a `!Send` engine, so it lives on its owning thread.
#[napi]
pub struct CompiledTitle {
    titler: Titler,
}

#[napi]
impl CompiledTitle {
    #[napi(constructor)]
    pub fn new(env: Env, path: String, title: Option<String>, body_field: Option<String>) -> Result<Self> {
        Titler::compile(&path, title.as_deref(), body_field.as_deref())
            .map(|titler| CompiledTitle { titler })
            .map_err(|err| raise_core_error(&env, &err))
    }

    /// The title of `record`, stored at `key`; without a key, one that needs
    /// it renders `path`.
    #[napi]
    pub fn title_of(&mut self, env: Env, record: JsValue, key: Option<String>) -> Result<JsTitle> {
        self.titler
            .title_of(&record.0, key.as_deref())
            .map(title_to_js)
            .map_err(|err| raise_core_error(&env, &err))
    }

    /// The fields the title template names, in template order.
    #[napi]
    pub fn field_names(&self) -> Vec<String> {
        self.titler.field_names()
    }
}

/// The title of every record under `base` in `treeRef`, in one call. Blobs in
/// `known` are listed without being read (`query::record_titles`).
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn record_titles(
    env: Env,
    git_dir: String,
    tree_ref: String,
    base: String,
    template: String,
    title: Option<String>,
    extension: String,
    body_field: Option<String>,
    title_field: Option<String>,
    known: Vec<String>,
) -> Result<Vec<JsTitleEntry>> {
    let run = || -> gitsheets_core::Result<Vec<TitleEntry>> {
        let repo = record::open_repo(&git_dir)?;
        let ctx = Context::new(&repo, tree_cache());
        let mut tree = record::resolve_tree(&repo, &tree_ref)?;
        let mut engine = Engine::new()?;
        let path = Template::compile(&template, &mut engine)?;
        let title = title.as_deref().map(|t| title::compile_title(t, &mut engine)).transpose()?;
        let format = match body_field {
            Some(body) => content_format(&extension, body, title_field),
            None => FormatConfig { kind: FormatKind::Toml, body: None, title: None, normalize: true },
        };
        let known = known.into_iter().collect();
        query::record_titles(&ctx, &mut tree, &base, &path, title.as_ref(), &format, &known, &mut engine)
    };
    run().map(title_entries_to_js).map_err(|err| raise_core_error(&env, &err))
}

/// A sheet definition's array-field sort plan compiled from its config TOML —
/// the core's `SortPlan`, the exact normalization `Sheet::normalize_record`
/// (and so every write) applies: declared array-field sorts (`sort = true` by
/// the pinned ICU collator, directives and raw-JS comparators in the embedded
/// engine), then the deep key sort. Lets the Node `Sheet.normalizeRecord` run
/// the core's normalization without opening a sheet against a tree. Holds a
/// `!Send` engine, so it lives on its owning JS thread.
#[napi]
pub struct CompiledSortPlan {
    engine: Engine,
    plan: SortPlan,
}

#[napi]
impl CompiledSortPlan {
    /// Parse `config_toml` (a `.gitsheets/<name>.toml` document; `config_path`
    /// labels errors) and compile its sort rules once. A malformed config or a
    /// comparator that does not compile is `ConfigError(config_invalid)`.
    #[napi(constructor)]
    pub fn new(env: Env, config_toml: String, config_path: String) -> Result<Self> {
        let compiled = (|| {
            let raw = gitsheets_core::canonical::parse(&config_toml)?;
            let config = gitsheets_core::config::parse_config(&raw, &config_path)?;
            let mut engine = Engine::new()?;
            let plan = SortPlan::compile(&config, &mut engine)?;
            Ok::<_, gitsheets_core::Error>(CompiledSortPlan { engine, plan })
        })();
        compiled.map_err(|err| raise_core_error(&env, &err))
    }

    /// Normalize one record: array-field sorts, then the deep key sort. A
    /// comparator that throws is `ConfigError(config_invalid)` naming the field.
    #[napi]
    pub fn normalize(&mut self, env: Env, record: JsValue) -> Result<JsValue> {
        self.plan
            .apply(&record.0, &mut self.engine)
            .map(JsValue)
            .map_err(|err| raise_core_error(&env, &err))
    }
}

// ── record CRUD + diff/patch over the holo-tree substrate ─────────────────────
//
// These prove the record engine's parity from JS. Each opens a repo at `gitDir`
// and resolves a ref/hash to a tree in the core (the binding never touches a
// `gix::Repository` or a holo-tree node — the seam stays Rust-side). All are
// batch-first: a `Vec` of paths/records crosses the FFI once.

const DEFAULT_EXTENSION: &str = ".toml";

fn extension_of(extension: Option<String>) -> String {
    extension.unwrap_or_else(|| DEFAULT_EXTENSION.to_string())
}

/// Read a batch of records by path. Each result is the record (a plain object
/// with full TOML type fidelity) or `null` when no blob lives at that path.
#[napi]
pub fn record_read(
    env: Env,
    git_dir: String,
    tree_ref: String,
    base: String,
    paths: Vec<String>,
    extension: Option<String>,
) -> Result<Vec<Option<JsValue>>> {
    let ext = extension_of(extension);
    match record::read_records_at_ref(&git_dir, &tree_ref, &base, &paths, &ext) {
        Ok(values) => Ok(values.into_iter().map(|v| v.map(JsValue)).collect()),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// The result of a `record_write`/`record_delete`: the new root tree hash plus
/// per-record output (`blobHashes` for writes, `existed` for deletes).
#[napi(object)]
pub struct JsWriteOutcome {
    pub tree_hash: String,
    pub blob_hashes: Vec<String>,
}

/// The result of a `record_delete`.
#[napi(object)]
pub struct JsDeleteOutcome {
    pub tree_hash: String,
    pub existed: Vec<bool>,
}

/// Write a batch of records (canonical TOML) under `base`, starting from the
/// tree `baseRef`. `paths[i]` is written from `records[i]`. Returns the new root
/// tree hash + each written blob hash. The bytes are produced by the core's
/// bytes-authority, so two bindings writing the same record agree byte-for-byte.
#[napi]
pub fn record_write(
    env: Env,
    git_dir: String,
    base_ref: String,
    base: String,
    paths: Vec<String>,
    records: Vec<JsValue>,
    extension: Option<String>,
) -> Result<JsWriteOutcome> {
    if paths.len() != records.len() {
        return Err(Error::new(
            Status::InvalidArg,
            format!(
                "record_write: paths ({}) and records ({}) length mismatch",
                paths.len(),
                records.len()
            ),
        ));
    }
    let items: Vec<(String, Value)> = paths
        .into_iter()
        .zip(records.into_iter().map(|j| j.0))
        .collect();
    let ext = extension_of(extension);
    match record::write_records_at_ref(&git_dir, &base_ref, &base, &items, &ext) {
        Ok(outcome) => Ok(JsWriteOutcome {
            tree_hash: outcome.tree_hash,
            blob_hashes: outcome.blob_hashes,
        }),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// Delete a batch of records by path under `base`, starting from `baseRef`.
/// `existed[i]` reports whether `paths[i]` was actually present.
#[napi]
pub fn record_delete(
    env: Env,
    git_dir: String,
    base_ref: String,
    base: String,
    paths: Vec<String>,
    extension: Option<String>,
) -> Result<JsDeleteOutcome> {
    let ext = extension_of(extension);
    match record::delete_records_at_ref(&git_dir, &base_ref, &base, &paths, &ext) {
        Ok(outcome) => Ok(JsDeleteOutcome {
            tree_hash: outcome.tree_hash,
            existed: outcome.existed,
        }),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// One record from `record_list`: its path (relative to `base`, no extension)
/// and parsed value.
#[napi(object)]
pub struct JsRecordEntry {
    pub path: String,
    pub record: JsValue,
}

/// List every record under `base` in the tree `treeRef`, in sorted
/// (git-canonical) path order.
#[napi]
pub fn record_list(
    env: Env,
    git_dir: String,
    tree_ref: String,
    base: String,
    extension: Option<String>,
) -> Result<Vec<JsRecordEntry>> {
    let ext = extension_of(extension);
    match record::list_records_at_ref(&git_dir, &tree_ref, &base, &ext) {
        Ok(entries) => Ok(entries
            .into_iter()
            .map(|(path, record)| JsRecordEntry {
                path,
                record: JsValue(record),
            })
            .collect()),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// Hash raw bytes into the object database as a loose blob, returning its git
/// blob hash — the core's blob-write primitive (replaces the JS package's direct
/// `@hologit/holo-tree` `writeBlob`). Used by the CLI/host to hash a binary
/// attachment before staging it into a record's attachment tree with
/// `CoreTransaction.setAttachment(s)`. The hash is a pure function of the bytes,
/// so Node and Python hashing the same content produce the same object.
#[napi]
pub fn write_blob(env: Env, git_dir: String, content: Buffer) -> Result<String> {
    match record::write_blob_at_dir(&git_dir, content.as_ref()) {
        Ok(hash) => Ok(hash),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

// ── substrate read/write counters (bulk benchmark + hologit#464 finding) ──────

/// A snapshot of holo-tree's process-wide tree/blob counters — read-side
/// instrumentation for the bulk benchmark and the hologit#464 perf finding.
#[napi(object)]
pub struct JsSubstrateStats {
    pub trees_read: i64,
    pub trees_written: i64,
    pub trees_skipped_clean: i64,
    pub cache_hits: i64,
    pub cache_misses: i64,
    pub blobs_read: i64,
}

/// Snapshot the substrate (holo-tree) counters.
#[napi]
pub fn substrate_stats() -> JsSubstrateStats {
    let s = record::substrate_stats();
    JsSubstrateStats {
        trees_read: s.trees_read as i64,
        trees_written: s.trees_written as i64,
        trees_skipped_clean: s.trees_skipped_clean as i64,
        cache_hits: s.cache_hits as i64,
        cache_misses: s.cache_misses as i64,
        blobs_read: s.blobs_read as i64,
    }
}

/// Reset the substrate counters + the thread-local tree cache.
#[napi]
pub fn substrate_reset() {
    record::substrate_reset();
    tree_cache().clear();
}

// ── query traversal + filtering ───────────────────────────────────────────────
//
// A query crosses the FFI once: the binding compiles the template + any
// predicate snippets into a single engine, then the core prunes the tree by the
// path template and applies the full filter natively (declarative equality /
// nested predicates) with the embedded engine as the escape hatch.
//
// Filter marshalling convention (the binding's only query-specific shape):
//   - a literal value          → equality predicate (native)
//   - `{ "$pred": "<js src>" }` → engine predicate `(value, record) => ( <src> )`
//   - a plain object           → nested filter (recurse)

/// Parse a JS filter object into a core [`Filter`], compiling any predicate
/// snippets into `engine`.
fn parse_filter(env: &Env, obj: &JsObject, engine: &mut Engine) -> Result<Filter> {
    let names = obj.get_property_names()?;
    let len = names.get_array_length()?;
    let mut filter = Filter::new();
    for i in 0..len {
        let key_js: JsString = names.get_element(i)?;
        let key = key_js.into_utf8()?.as_str()?.to_owned();
        let val: JsUnknown = obj.get_named_property(&key)?;
        filter.push(key, parse_filter_pred(env, val, engine)?);
    }
    Ok(filter)
}

fn parse_filter_pred(env: &Env, val: JsUnknown, engine: &mut Engine) -> Result<FilterPred> {
    if val.get_type()? == ValueType::Object && !val.is_array()? && !val.is_date()? {
        let obj = unsafe { JsObject::from_napi_value(env.raw(), val.raw())? };
        if obj.has_named_property("$pred")? {
            let pred: JsUnknown = obj.get_named_property("$pred")?;
            if pred.get_type()? == ValueType::String {
                let src_js = unsafe { JsString::from_napi_value(env.raw(), pred.raw())? };
                let src = src_js.into_utf8()?.as_str()?.to_owned();
                let wrapped = format!("(value, record) => ( {src} )");
                let handle = engine
                    .compile_query(&wrapped)
                    .map_err(|err| raise_core_error(env, &err))?;
                return Ok(FilterPred::Predicate(handle));
            }
        }
        // A `$`-keyed object is a range (`{ $gte, $lt, … }`); the core
        // validates the vocabulary (an unknown `$` operator or a mix with
        // ordinary keys is an error). Anything else is a nested-table filter.
        let names = obj.get_property_names()?;
        let n = names.get_array_length()?;
        let mut has_operator = false;
        for i in 0..n {
            let key: JsString = names.get_element(i)?;
            if key.into_utf8()?.as_str()?.starts_with('$') {
                has_operator = true;
                break;
            }
        }
        if has_operator {
            let jv = unsafe { JsValue::from_napi_value(env.raw(), val.raw())? };
            let JsValue(Value::Table(map)) = jv else {
                unreachable!("a JS object marshals to a core table");
            };
            let range = query::Range::from_table(&map).map_err(|err| raise_core_error(env, &err))?;
            return Ok(FilterPred::Range(range));
        }
        let nested = parse_filter(env, &obj, engine)?;
        return Ok(FilterPred::Nested(nested));
    }
    // Everything else is an equality literal — marshal through the record value
    // type (preserving int/float + the datetime kind).
    let jv = unsafe { JsValue::from_napi_value(env.raw(), val.raw())? };
    Ok(FilterPred::Equals(jv.0))
}

/// Query records under `base` in the tree `treeRef`, returning each matched
/// `{ path, record }` in sorted path order. The template prunes the walk; the
/// filter (equality / nested / `$pred` snippets / `{ $gt, $gte, $lt, $lte }` ranges)
/// is applied to each candidate; a range on a date-bucket path field prunes
/// the walk to the bounded span of partitions. Batch-first: the whole query
/// crosses the FFI once.
///
/// Format-aware: pass `bodyField` (and optionally `titleField`) for a
/// markdown/mdx sheet (the kind follows `extension`: `.mdx` → mdx, else
/// markdown) and the core decodes each candidate through the frontmatter
/// codec — `withBody: false` is the lazy-body switch (default `true`). Without
/// `bodyField` records are canonical TOML. The binding never fetches record
/// bytes itself (spec: `rust-core.md` "Query traversal + filtering").
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn record_query(
    env: Env,
    git_dir: String,
    tree_ref: String,
    base: String,
    template: String,
    filter: JsObject,
    extension: Option<String>,
    body_field: Option<String>,
    title_field: Option<String>,
    with_body: Option<bool>,
) -> Result<Vec<JsRecordEntry>> {
    let ext = extension_of(extension);
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let mut engine = Engine::new().map_err(|err| raise_core_error(&env, &err))?;
    let compiled = Template::compile(&template, &mut engine).map_err(|err| raise_core_error(&env, &err))?;
    let parsed = parse_filter(&env, &filter, &mut engine)?;
    let rows = match body_field {
        Some(body) => {
            let format = content_format(&ext, body, title_field);
            query::query_records_format(
                &ctx,
                &mut tree,
                &base,
                &compiled,
                &parsed,
                &mut engine,
                &ext,
                &format,
                with_body.unwrap_or(true),
            )
        }
        None => query::query_records(&ctx, &mut tree, &base, &compiled, &parsed, &mut engine, &ext),
    };
    match rows {
        Ok(rows) => Ok(rows
            .into_iter()
            .map(|(path, record)| JsRecordEntry {
                path,
                record: JsValue(record),
            })
            .collect()),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// The content-typed `FormatConfig` for a read: markdown or mdx by extension.
/// `normalize` only matters on serialize; reads never consult it.
fn content_format(extension: &str, body_field: String, title_field: Option<String>) -> FormatConfig {
    FormatConfig {
        kind: if extension == ".mdx" { FormatKind::Mdx } else { FormatKind::Markdown },
        body: Some(body_field),
        title: title_field,
        normalize: true,
    }
}

// ── ad-hoc aggregation (spec: behaviors/aggregation.md) ──────────────────────

/// Throw a JS `TypeError` (a malformed aggregate spec at the call site) and
/// return the sentinel that tells napi the exception is already pending.
fn throw_type_error(env: &Env, message: &str) -> Error {
    match env.throw_type_error(message, None) {
        Ok(()) => Error::new(Status::PendingException, message.to_string()),
        Err(e) => e,
    }
}

/// Marshal the aggregates object and prepare it against `engine`: parse,
/// reject body-field references (the filter's too), compile `reduce` /
/// `finalize`. Every failure is a call-site `TypeError`.
fn prepare_aggregates(
    env: &Env,
    aggregates: JsUnknown,
    body_field: Option<&str>,
    filter: &Filter,
) -> Result<aggregate::Prepared> {
    precheck_aggregates(env, &aggregates)?;
    let spec = unsafe { JsValue::from_napi_value(env.raw(), aggregates.raw()) }
        .map_err(|e| throw_type_error(env, &format!("aggregate spec: {}", e.reason)))?;
    aggregate::prepare(&spec.0, body_field, Some(filter)).map_err(|e| throw_type_error(env, e.message()))
}

/// Host-shape checks the value marshal would otherwise blur: an explicit
/// `initial: null` (the marshal drops null keys, so the core would report it
/// missing) and a function inside `where` (the marshal's generic "cannot
/// marshal" error names no key).
fn precheck_aggregates(env: &Env, aggregates: &JsUnknown) -> Result<()> {
    if aggregates.get_type()? != ValueType::Object || aggregates.is_array()? {
        return Ok(()); // the core reports the shape
    }
    let table = unsafe { JsObject::from_napi_value(env.raw(), aggregates.raw())? };
    let names = table.get_property_names()?;
    for i in 0..names.get_array_length()? {
        let name: JsString = names.get_element(i)?;
        let name = name.into_utf8()?.as_str()?.to_owned();
        let spec: JsUnknown = table.get_named_property(&name)?;
        if spec.get_type()? != ValueType::Object || spec.is_array()? {
            continue;
        }
        let spec = unsafe { JsObject::from_napi_value(env.raw(), spec.raw())? };
        if spec.has_own_property("initial")? {
            let initial: JsUnknown = spec.get_named_property("initial")?;
            if matches!(initial.get_type()?, ValueType::Null | ValueType::Undefined) {
                return Err(throw_type_error(
                    env,
                    &format!("aggregate spec: {name:?}: `initial` must be a TOML value, got null"),
                ));
            }
        }
        if spec.has_own_property("where")? {
            let w: JsUnknown = spec.get_named_property("where")?;
            if w.get_type()? == ValueType::Object && !w.is_array()? && !w.is_date()? {
                let w = unsafe { JsObject::from_napi_value(env.raw(), w.raw())? };
                if let Some(key) = function_key(env, &w, "")? {
                    return Err(throw_type_error(
                        env,
                        &format!(
                            "aggregate spec: {name:?}: `where` key {key:?} is a function — `where` takes values and ranges only"
                        ),
                    ));
                }
            }
        }
    }
    Ok(())
}

/// The (dotted) key of the first function-valued entry in a filter object.
fn function_key(env: &Env, obj: &JsObject, prefix: &str) -> Result<Option<String>> {
    let names = obj.get_property_names()?;
    for i in 0..names.get_array_length()? {
        let key: JsString = names.get_element(i)?;
        let key = key.into_utf8()?.as_str()?.to_owned();
        let path = if prefix.is_empty() { key.clone() } else { format!("{prefix}.{key}") };
        let v: JsUnknown = obj.get_named_property(&key)?;
        match v.get_type()? {
            ValueType::Function => return Ok(Some(path)),
            ValueType::Object if !v.is_array()? && !v.is_date()? => {
                let sub = unsafe { JsObject::from_napi_value(env.raw(), v.raw())? };
                if let Some(found) = function_key(env, &sub, &path)? {
                    return Ok(Some(found));
                }
            }
            _ => {}
        }
    }
    Ok(None)
}

fn admitted_paths(paths: Option<Vec<String>>) -> Option<HashSet<String>> {
    paths.map(|p| p.into_iter().collect())
}

/// Ad-hoc aggregation over the sheet under `base` in `treeRef`: the records
/// matching `filter` (pruned by `template`, read body-less, the filter
/// applied in the core — the same forms `recordQuery` takes) folded in
/// canonical path order by the `aggregates` table (count / sum / avg / min /
/// max / distinct / reduce, each with optional `where` / `groupBy`). Returns
/// one value per aggregate name. `paths`, when given, restricts the
/// contributing set to those record paths (the binding admits records with
/// host-side predicates first). A malformed spec throws `TypeError`; a
/// data-dependent failure throws `AggregationError` (`aggregation_failed`)
/// carrying `sheet` and `aggregate`. Batch-first: one FFI crossing.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn record_aggregate(
    env: Env,
    git_dir: String,
    tree_ref: String,
    sheet: String,
    base: String,
    template: String,
    filter: JsObject,
    aggregates: JsUnknown,
    extension: Option<String>,
    body_field: Option<String>,
    title_field: Option<String>,
    paths: Option<Vec<String>>,
) -> Result<JsValue> {
    let ext = extension_of(extension);
    let mut engine = Engine::new().map_err(|err| raise_core_error(&env, &err))?;
    let parsed = parse_filter(&env, &filter, &mut engine)?;
    let prepared = prepare_aggregates(&env, aggregates, body_field.as_deref(), &parsed)?;
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let compiled = Template::compile(&template, &mut engine).map_err(|err| raise_core_error(&env, &err))?;
    let format = match body_field {
        Some(body) => content_format(&ext, body, title_field),
        None => FormatConfig {
            kind: FormatKind::Toml,
            body: None,
            title: None,
            normalize: true,
        },
    };
    let only = admitted_paths(paths);
    aggregate::aggregate_records(
        &ctx,
        &mut tree,
        &base,
        &compiled,
        &parsed,
        &mut engine,
        &ext,
        &format,
        &sheet,
        &prepared,
        only.as_ref(),
    )
    .map(JsValue)
    .map_err(|err| raise_core_error(&env, &err))
}

/// A blob read by `treeRef:path` — the bytes plus the blob's object id, or
/// `null` when nothing (or a subtree) lives at `path`. Backs sheet-config
/// loading and lazy-body hydration without a `git cat-file` subprocess
/// (spec: `rust-core.md` "Blob reads").
#[napi]
pub fn tree_read_blob(env: Env, git_dir: String, tree_ref: String, path: String) -> Result<Option<JsBlobEntry>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    match record::read_blob_entry(&ctx, &mut tree, &path) {
        Ok(Some((hash, bytes))) => Ok(Some(JsBlobEntry {
            hash,
            content: Buffer::from(bytes),
        })),
        Ok(None) => Ok(None),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// The object id of the blob at `treeRef:path`, or `null` when absent or not
/// a blob. The hash-only lookup (attachment handles, cache keys).
#[napi]
pub fn tree_entry_hash(env: Env, git_dir: String, tree_ref: String, path: String) -> Result<Option<String>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    match record::tree_entry_hash(&ctx, &mut tree, &path) {
        Ok(hash) => Ok(hash.map(|h| h.to_string())),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// A blob's bytes by object id, or `null` when no object has that id. Backs
/// attachment content reads and diff-side record reads.
#[napi]
pub fn blob_read(env: Env, git_dir: String, hash: String) -> Result<Option<Buffer>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    match record::read_blob_by_hash(&repo, &hash) {
        Ok(bytes) => Ok(bytes.map(Buffer::from)),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// An object header: `kind` (`blob` / `tree` / `commit` / `tag`) and `size` in
/// bytes, read without inflating the object.
#[napi(object)]
pub struct JsBlobHeader {
    pub kind: String,
    pub size: f64,
}

/// The object header for `hash`, or `null` when no object has that id. The
/// metadata behind a host `BlobHandle`'s `size` (specs/behaviors/attachments.md
/// "Blob metadata and bounded buffering").
#[napi]
pub fn blob_header(env: Env, git_dir: String, hash: String) -> Result<Option<JsBlobHeader>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    match record::blob_header(&repo, &hash) {
        Ok(h) => Ok(h.map(|(kind, size)| JsBlobHeader { kind, size: size as f64 })),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// One direct entry of a tree (`repo.listTree`).
#[napi(object)]
pub struct JsTreeEntry {
    pub name: String,
    /// `blob` / `tree` / `commit`.
    #[napi(js_name = "type")]
    pub kind: String,
    pub mode: String,
    pub hash: String,
}

/// The direct entries of the tree at `treeRef:path`, sorted by name; `null`
/// when nothing (or a blob) is at `path`.
#[napi]
pub fn tree_list(env: Env, git_dir: String, tree_ref: String, path: String) -> Result<Option<Vec<JsTreeEntry>>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    match record::list_tree(&ctx, &mut tree, &path) {
        Ok(entries) => Ok(entries.map(|es| {
            es.into_iter()
                .map(|e| JsTreeEntry { name: e.name, kind: e.kind.to_string(), mode: e.mode, hash: e.hash })
                .collect()
        })),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// Point the lightweight tag `refs/tags/<name>` at `target`; refuses an
/// existing tag unless `force`. Returns the tagged object id.
#[napi]
pub fn tag_set(env: Env, git_dir: String, name: String, target: String, force: bool) -> Result<String> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    record::set_tag(&repo, &name, &target, force).map_err(|err| raise_core_error(&env, &err))
}

/// A blob read by `treeRef:path`: its object id and bytes.
#[napi(object)]
pub struct JsBlobEntry {
    pub hash: String,
    pub content: Buffer,
}

/// The pruning candidate set alone (no content filter applied) — the direct
/// parity target for the host `Template.queryTree`. `query` is a (partial)
/// record of the path-template input fields; a date-bucket field may carry a
/// `{ $gte, $lt, … }` range object, which bounds the walk. Returns candidate
/// record paths (relative to `base`, no extension) in sorted order.
#[napi]
pub fn record_query_candidates(
    env: Env,
    git_dir: String,
    tree_ref: String,
    base: String,
    template: String,
    query: JsValue,
    extension: Option<String>,
) -> Result<Vec<String>> {
    let ext = extension_of(extension);
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let mut engine = Engine::new().map_err(|err| raise_core_error(&env, &err))?;
    let compiled = Template::compile(&template, &mut engine).map_err(|err| raise_core_error(&env, &err))?;
    query::query_candidate_paths(&ctx, &mut tree, &base, &compiled, &query.0, &mut engine, &ext)
        .map_err(|err| raise_core_error(&env, &err))
}

/// The record fields that contribute to rendering `template` — the query
/// auto-derivation set (`Template.getFieldNames` parity). Insertion-ordered,
/// de-duplicated; expression components contribute a best-effort identifier
/// scan minus JS keywords/globals.
#[napi]
pub fn template_field_names(env: Env, template: String) -> Result<Vec<String>> {
    let mut engine = Engine::new().map_err(|err| raise_core_error(&env, &err))?;
    let compiled = Template::compile(&template, &mut engine).map_err(|err| raise_core_error(&env, &err))?;
    Ok(compiled.get_field_names())
}

// ── secondary indexing ─────────────────────────────────────────────────────────
//
// Lazy, in-memory indices built over the records under `base`. The binding
// lists once, builds the index in the core, and serves the lookups — the
// `Sheet`-level build caching / ref-move invalidation is downstream
// (`sheet-store-core`). `keySnippet` is the full keyFn source, e.g.
// `(r) => r.email.toLowerCase()`.

/// Build a **unique** index over the records under `base` and look up each key.
/// `results[i]` is the record for `keys[i]`, or `null` when no record carries
/// it. A duplicate key throws `IndexError(index_unique_conflict)` naming both
/// paths.
#[napi]
pub fn record_index_unique(
    env: Env,
    git_dir: String,
    tree_ref: String,
    base: String,
    key_snippet: String,
    keys: Vec<String>,
    extension: Option<String>,
) -> Result<Vec<Option<JsValue>>> {
    let ext = extension_of(extension);
    let records = record::list_records_at_ref(&git_dir, &tree_ref, &base, &ext)
        .map_err(|err| raise_core_error(&env, &err))?;
    let mut engine = Engine::new().map_err(|err| raise_core_error(&env, &err))?;
    let handle = engine
        .compile_query(&key_snippet)
        .map_err(|err| raise_core_error(&env, &err))?;
    let index = UniqueIndex::build(&records, handle, &mut engine).map_err(|err| raise_core_error(&env, &err))?;
    Ok(keys
        .iter()
        .map(|k| index.lookup(k).cloned().map(JsValue))
        .collect())
}

/// Build a **non-unique** index over the records under `base` and look up each
/// key. `results[i]` is every record carrying `keys[i]` (an empty array when
/// none).
#[napi]
pub fn record_index_multi(
    env: Env,
    git_dir: String,
    tree_ref: String,
    base: String,
    key_snippet: String,
    keys: Vec<String>,
    extension: Option<String>,
) -> Result<Vec<Vec<JsValue>>> {
    let ext = extension_of(extension);
    let records = record::list_records_at_ref(&git_dir, &tree_ref, &base, &ext)
        .map_err(|err| raise_core_error(&env, &err))?;
    let mut engine = Engine::new().map_err(|err| raise_core_error(&env, &err))?;
    let handle = engine
        .compile_query(&key_snippet)
        .map_err(|err| raise_core_error(&env, &err))?;
    let index = MultiIndex::build(&records, handle, &mut engine).map_err(|err| raise_core_error(&env, &err))?;
    Ok(keys
        .iter()
        .map(|k| {
            index
                .lookup(k)
                .iter()
                .map(|(_, record)| JsValue(record.clone()))
                .collect()
        })
        .collect())
}

/// Build a JS array of RFC 6902 ops, shaping `value` exactly like the `rfc6902`
/// package: a `remove` carries no `value` key, a null-replace carries
/// `value: null`, everything else carries the marshalled value.
fn build_patch_array(env: &Env, ops: &[PatchOp]) -> Result<JsObject> {
    let mut arr = env.create_array_with_length(ops.len())?;
    for (i, op) in ops.iter().enumerate() {
        let mut obj = env.create_object()?;
        obj.set_named_property("op", env.create_string(op.op.as_str())?)?;
        obj.set_named_property("path", env.create_string(&op.path)?)?;
        match &op.value {
            PatchValue::Absent => {}
            PatchValue::Null => {
                obj.set_named_property("value", env.get_null()?)?;
            }
            PatchValue::Value(v) => {
                let raw = unsafe { JsValue::to_napi_value(env.raw(), JsValue(v.clone()))? };
                let val = unsafe { JsUnknown::from_napi_value(env.raw(), raw)? };
                obj.set_named_property("value", val)?;
            }
        }
        arr.set_element(i as u32, obj)?;
    }
    Ok(arr)
}

/// Generate an RFC 6902 JSON Patch transforming `src` into `dst` — the core's
/// `createPatch`, matching the `rfc6902` package op-for-op. `null`/`undefined`
/// on either side is the JSON null `Sheet.diffFrom` passes for an added
/// (`src=null`) or deleted (`dst=null`) record.
#[napi]
pub fn create_patch(env: Env, src: Option<JsValue>, dst: Option<JsValue>) -> Result<JsObject> {
    let src_val = src.map(|j| j.0);
    let dst_val = dst.map(|j| j.0);
    let ops = gitsheets_core::create_patch(src_val.as_ref(), dst_val.as_ref());
    build_patch_array(&env, &ops)
}

/// Apply an RFC 7396 JSON Merge Patch to `target` (`null` ⇒ absent), returning
/// the merged record — the core's `mergePatch` behind `Sheet.patch`. A `null`
/// in the patch deletes that key; an object merges recursively; anything else
/// replaces wholesale. Returns `null` only when the patch deletes the record
/// outright.
#[napi]
pub fn apply_merge_patch(
    target: Option<JsValue>,
    patch: JsMergePatch,
) -> Result<Option<JsValue>> {
    let target_val = target.map(|j| j.0);
    Ok(gitsheets_core::apply_merge_patch(target_val.as_ref(), &patch.0).map(JsValue))
}

/// Diff records between two trees (`srcRef` → `dstRef`) under `base`, returning
/// one entry per change with status, src/dst blob hashes, the parsed src/dst
/// records, and the RFC 6902 patch — the full `Sheet.diffFrom({records,
/// patches})` payload, computed in the core. `srcRef` may be the empty-tree hash
/// for a from-scratch diff.
#[napi]
pub fn diff_records(
    env: Env,
    git_dir: String,
    src_ref: String,
    dst_ref: String,
    base: String,
    extension: Option<String>,
) -> Result<JsObject> {
    let ext = extension_of(extension);
    let diffs = match record::diff_records_at_refs(&git_dir, &src_ref, &dst_ref, &base, &ext) {
        Ok(d) => d,
        Err(err) => return Err(raise_core_error(&env, &err)),
    };
    let mut arr = env.create_array_with_length(diffs.len())?;
    for (i, d) in diffs.into_iter().enumerate() {
        let mut obj = env.create_object()?;
        obj.set_named_property("path", env.create_string(&d.change.path)?)?;
        obj.set_named_property("status", env.create_string(d.change.status.as_str())?)?;
        // `previousPath` is the rename source (old) path — non-null only for a
        // 'renamed' change, matching Sheet.diffFrom's rename semantics.
        match &d.change.previous_path {
            Some(p) => obj.set_named_property("previousPath", env.create_string(p)?)?,
            None => obj.set_named_property("previousPath", env.get_null()?)?,
        }
        match &d.change.src_hash {
            Some(h) => obj.set_named_property("srcHash", env.create_string(h)?)?,
            None => obj.set_named_property("srcHash", env.get_null()?)?,
        }
        match &d.change.dst_hash {
            Some(h) => obj.set_named_property("dstHash", env.create_string(h)?)?,
            None => obj.set_named_property("dstHash", env.get_null()?)?,
        }
        set_optional_record(&env, &mut obj, "src", d.src)?;
        set_optional_record(&env, &mut obj, "dst", d.dst)?;
        let patch = build_patch_array(&env, &d.patch)?;
        obj.set_named_property("patch", patch)?;
        arr.set_element(i as u32, obj)?;
    }
    Ok(arr)
}

/// Set `key` on `obj` to the marshalled record, or `null` when absent.
fn set_optional_record(
    env: &Env,
    obj: &mut JsObject,
    key: &str,
    value: Option<Value>,
) -> Result<()> {
    match value {
        Some(v) => {
            let raw = unsafe { JsValue::to_napi_value(env.raw(), JsValue(v))? };
            let val = unsafe { JsUnknown::from_napi_value(env.raw(), raw)? };
            obj.set_named_property(key, val)?;
        }
        None => obj.set_named_property(key, env.get_null()?)?,
    }
    Ok(())
}

/// An RFC 7396 merge patch crossing the FFI — the structured form of a host
/// partial that *may* carry nulls (which the record `JsValue` rejects). A `null`
/// marshals to [`MergePatch::Delete`], a plain object to a recursive
/// [`MergePatch::Merge`], and everything else (scalar, array, `Date`) to a
/// wholesale [`MergePatch::Replace`].
pub struct JsMergePatch(pub MergePatch);

impl TypeName for JsMergePatch {
    fn type_name() -> &'static str {
        "any"
    }
    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

impl ValidateNapiValue for JsMergePatch {
    unsafe fn validate(
        _env: napi::sys::napi_env,
        _napi_val: napi::sys::napi_value,
    ) -> Result<napi::sys::napi_value> {
        Ok(std::ptr::null_mut())
    }
}

impl FromNapiValue for JsMergePatch {
    unsafe fn from_napi_value(
        env: napi::sys::napi_env,
        napi_val: napi::sys::napi_value,
    ) -> Result<Self> {
        let unknown = JsUnknown::from_napi_value(env, napi_val)?;
        let patch = match unknown.get_type()? {
            // The null delete-sentinel (RFC 7396). `undefined` is treated the
            // same — a missing/cleared key.
            ValueType::Null | ValueType::Undefined => MergePatch::Delete,
            ValueType::Object if !unknown.is_array()? && !unknown.is_date()? => {
                // A plain object merges recursively.
                let obj = JsObject::from_napi_value(env, napi_val)?;
                let names = obj.get_property_names()?;
                let len = names.get_array_length()?;
                let mut map = indexmap::IndexMap::new();
                for i in 0..len {
                    let key_js: JsString = names.get_element(i)?;
                    let key = key_js.into_utf8()?.as_str()?.to_owned();
                    let child: JsUnknown = obj.get_named_property(&key)?;
                    let child = JsMergePatch::from_napi_value(env, child.raw())?;
                    map.insert(key, child.0);
                }
                MergePatch::Merge(map)
            }
            // Scalars, arrays, and Dates replace wholesale — marshal through the
            // record value type (which preserves int/float + the datetime kind).
            _ => {
                let value = JsValue::from_napi_value(env, napi_val)?;
                MergePatch::Replace(value.0)
            }
        };
        Ok(JsMergePatch(patch))
    }
}

/// Set a structured JS exception pending for a core error and return the napi
/// sentinel that tells napi not to overwrite it. Shared by the real entry
/// points so a `gitsheets_core::Error` always crosses as its typed class.
fn raise_core_error(env: &Env, err: &gitsheets_core::Error) -> Error {
    if throw_structured_error(env, err).is_err() {
        return Error::new(Status::GenericFailure, err.message().to_string());
    }
    Error::new(Status::PendingException, err.message().to_string())
}

/// Throw the core error for a given stable `code`, surfaced as a **structured,
/// matchable** JS error (own `code`, `status`, `gitsheetsClass`, and any
/// `issues`/`conflictingPaths`). Boundary-test entry point: it exercises the
/// error-variant → typed-class mapping without standing up real engine paths.
#[napi]
pub fn simulate_core_error(env: Env, code: String) -> Result<()> {
    match gitsheets_core::example_error(&code) {
        Some(err) => {
            throw_structured_error(&env, &err)?;
            // The exception is already pending from `env.throw`; tell napi not
            // to overwrite it.
            Err(Error::new(
                Status::PendingException,
                err.message().to_string(),
            ))
        }
        None => Err(Error::new(
            Status::InvalidArg,
            format!("unknown error code '{code}'"),
        )),
    }
}

/// Construct a real JS `Error` (via the global `Error` constructor) and attach
/// the core error's structured discriminants + payload, then set it pending.
fn throw_structured_error(env: &Env, err: &gitsheets_core::Error) -> Result<()> {
    let global = env.get_global()?;
    let error_ctor: JsFunction = global.get_named_property("Error")?;
    let message = env.create_string(err.message())?;
    let mut obj: JsObject = error_ctor.new_instance(&[message])?;

    obj.set_named_property("code", env.create_string(err.code())?)?;
    obj.set_named_property("status", env.create_uint32(err.status() as u32)?)?;
    obj.set_named_property("gitsheetsClass", env.create_string(err.class().as_str())?)?;

    let issues = err.issues();
    if !issues.is_empty() {
        let mut arr = env.create_array_with_length(issues.len())?;
        for (i, issue) in issues.iter().enumerate() {
            let mut io = env.create_object()?;
            let mut path = env.create_array_with_length(issue.path.len())?;
            for (j, seg) in issue.path.iter().enumerate() {
                path.set_element(j as u32, env.create_string(seg)?)?;
            }
            io.set_named_property("path", path)?;
            io.set_named_property("message", env.create_string(&issue.message)?)?;
            io.set_named_property("source", env.create_string(issue.source.as_str())?)?;
            if let Some(sp) = &issue.schema_path {
                io.set_named_property("schemaPath", env.create_string(sp)?)?;
            }
            if let Some(c) = &issue.code {
                io.set_named_property("code", env.create_string(c)?)?;
            }
            if let Some(c) = &issue.contract {
                io.set_named_property("contract", env.create_string(c)?)?;
            }
            if let Some(r) = &issue.record {
                io.set_named_property("record", env.create_string(r)?)?;
            }
            if let Some(t) = &issue.title {
                io.set_named_property("title", env.create_string(t)?)?;
            }
            if let Some(r) = &issue.reference {
                io.set_named_property("sheet", env.create_string(&r.sheet)?)?;
                io.set_named_property("target", env.create_string(&r.target)?)?;
                if let Some(src) = &r.target_source {
                    io.set_named_property("targetSource", env.create_string(src)?)?;
                }
                io.set_named_property("value", env.create_string(&r.value)?)?;
            }
            arr.set_element(i as u32, io)?;
        }
        obj.set_named_property("issues", arr)?;
    }

    let paths = err.conflicting_paths();
    if !paths.is_empty() {
        let mut arr = env.create_array_with_length(paths.len())?;
        for (i, p) in paths.iter().enumerate() {
            arr.set_element(i as u32, env.create_string(p)?)?;
        }
        obj.set_named_property("conflictingPaths", arr)?;
    }

    if let Some((expected, actual)) = err.tip() {
        obj.set_named_property("expected", env.create_string(expected)?)?;
        match actual {
            Some(a) => obj.set_named_property("actual", env.create_string(a)?)?,
            None => obj.set_named_property("actual", env.get_null()?)?,
        }
    }

    if let Some(contract) = err.contract() {
        obj.set_named_property("contract", env.create_string(contract)?)?;
    }

    if let Some((sheet, aggregate, partition)) = err.aggregation() {
        obj.set_named_property("sheet", env.create_string(sheet)?)?;
        obj.set_named_property("aggregate", env.create_string(aggregate)?)?;
        if let Some(p) = partition {
            obj.set_named_property("partition", env.create_string(p)?)?;
        }
    }

    env.throw(obj)?;
    Ok(())
}

// ── orchestration: Sheet / Transaction / Store (sheet-store-core) ──────────────
//
// A stateful `CoreTransaction` exposes the core's state machine to a `node
// --test` boundary suite. It demonstrates the lifecycle (commit / no-op /
// parent_moved / transaction_in_progress) and the **two-phase consumer-validator
// protocol**: `prepareUpsert` runs phase 1 (shape-validate → normalize → render →
// unique-check → serialize) and hands the candidate back to JS; the host runs its
// validator; `stageUpsert` runs phase 3 (write). No core lock is held across the
// host callback — `prepareUpsert` and `stageUpsert` are separate FFI calls.

use std::collections::HashMap;

use gitsheets_core::sheet::Sheet as CoreSheet;
use gitsheets_core::sheet::{PrepareOptions, UpsertCandidate};
use gitsheets_core::store;
use gitsheets_core::rollup::{RollupStatus, Stale};
use gitsheets_core::transaction::{Author as CoreAuthor, Transaction, TransactionOptions};

/// Commit identity for the JS surface.
#[napi(object)]
pub struct JsAuthor {
    pub name: String,
    pub email: String,
}

/// One ordered commit trailer (`Key: value`).
#[napi(object)]
pub struct JsTrailer {
    pub key: String,
    pub value: String,
}

/// Options for opening a [`CoreTransaction`]. `timeSeconds` / `offsetMinutes`
/// carry the host clock + local-timezone offset (a host concern), exactly as the
/// JS `commitTreeWithRepo` computes them today.
#[napi(object)]
pub struct JsTransactionOptions {
    pub parent: Option<String>,
    /// `transact({ parent: null })`: an orphan root commit — empty starting
    /// tree, no parents, always commits; `branch` is created (and must not
    /// already exist). `parent` is ignored when set.
    pub orphan: Option<bool>,
    pub branch: Option<String>,
    pub author: Option<JsAuthor>,
    pub committer: Option<JsAuthor>,
    pub message: String,
    pub trailers: Option<Vec<JsTrailer>>,
    pub time_seconds: i64,
    pub offset_minutes: i32,
    /// Additional parents after the first (specs/behaviors/transactions.md).
    pub also_parents: Option<Vec<String>>,
    /// Replace mode: the tip the caller expects to replace.
    pub replace: Option<String>,
    /// Commit even when nothing changed.
    pub allow_empty: Option<bool>,
    /// Reconcile these sources, in order (specs/behaviors/sources.md).
    pub reconcile: Option<Vec<JsReconcile>>,
    /// With `reconcile`: land the commit when moving a source loses records that
    /// unwritten working records still reference; the issues come back in
    /// the result's `issues`.
    pub allow_unresolved: Option<bool>,
    /// Test-only: fix the clock (Unix milliseconds) and the randomness (bytes
    /// read in order, repeating) generated ids are made from
    /// (specs/behaviors/generated-ids.md "Time and randomness").
    pub id_clock_ms: Option<i64>,
    pub id_entropy: Option<Buffer>,
}

/// How `CoreTransaction.prepareUpsert` treats generated ids.
#[napi(object)]
pub struct JsPrepareOptions {
    /// Take the record as given: fill nothing (the `willChange` pipeline).
    pub no_generate: Option<bool>,
    /// The record is a create filled earlier: a path that holds a record is
    /// `TransactionError(id_generation_failed)`.
    pub must_create: Option<bool>,
}

/// One source a transaction reconciles: its name and, optionally, the
/// commit-ish to reconcile to (default: its declared ref's commit now; for an
/// undeclared source, the ref to declare it with).
#[napi(object)]
pub struct JsReconcile {
    pub source: String,
    pub commit: Option<String>,
}

/// A source a commit moved, and the commit it now stands at.
#[napi(object)]
pub struct JsReconciled {
    pub source: String,
    pub commit: String,
}

/// The outcome of [`CoreTransaction::finalize`]. A no-op (no mutation, or the
/// resulting tree equals the parent's) returns `commitHash = null`.
#[napi(object)]
pub struct JsTransactionResult {
    pub commit_hash: Option<String>,
    pub tree_hash: Option<String>,
    pub ref_name: Option<String>,
    pub parent_commit_hash: Option<String>,
    pub replaced_commit_hash: Option<String>,
    /// A reconcile with `allowUnresolved`: the reference issues the commit
    /// landed with; empty otherwise.
    pub issues: Vec<JsValidationIssue>,
    /// The sources the commit moved.
    pub reconciled: Vec<JsReconciled>,
}

/// The outcome of [`CoreTransaction::stage_upsert`].
#[napi(object)]
pub struct JsStageOutcome {
    pub blob_hash: String,
    pub path: String,
}

/// One attachment entry from `CoreTransaction.getAttachments`: its filename and
/// blob hash (name → hash).
#[napi(object)]
pub struct JsAttachmentEntry {
    pub name: String,
    pub hash: String,
}

/// One attachment as `CoreTransaction.setAttachments` stored it: the blob
/// placed (the stripped bytes when the sheet's policy stripped them) and its
/// size (specs/behaviors/attachments.md "What a write stores and reports").
#[napi(object)]
pub struct JsStoredAttachment {
    pub name: String,
    pub hash: String,
    pub size: f64,
}

/// A live transaction the JS boundary suite drives. Holds a `!Send`
/// `Transaction` (repo + private tree) and the opened `Sheet`s, so it is
/// constructed and used on its owning JS thread — the thread-confinement the
/// spec requires.
#[napi]
pub struct CoreTransaction {
    inner: Option<Transaction>,
    sheets: HashMap<String, CoreSheet>,
    pending: HashMap<String, UpsertCandidate>,
}

#[napi]
impl CoreTransaction {
    /// Open a transaction against `gitDir`. Resolves the parent/branch, builds
    /// the private tree, and acquires the single-writer slot. A concurrent open
    /// on the same repo throws `TransactionError(transaction_in_progress)`.
    #[napi(factory)]
    pub fn begin(env: Env, git_dir: String, opts: JsTransactionOptions) -> Result<Self> {
        let core_opts = TransactionOptions {
            parent: opts.parent,
            orphan: opts.orphan.unwrap_or(false),
            branch: opts.branch,
            author: opts.author.map(|a| CoreAuthor {
                name: a.name,
                email: a.email,
            }),
            committer: opts.committer.map(|a| CoreAuthor {
                name: a.name,
                email: a.email,
            }),
            message: opts.message,
            trailers: opts
                .trailers
                .unwrap_or_default()
                .into_iter()
                .map(|t| (t.key, t.value))
                .collect(),
            time_seconds: opts.time_seconds,
            offset_minutes: opts.offset_minutes,
            also_parents: opts.also_parents,
            replace: opts.replace,
            allow_empty: opts.allow_empty.unwrap_or(false),
            reconcile: opts
                .reconcile
                .unwrap_or_default()
                .into_iter()
                .map(|r| (r.source, r.commit))
                .collect(),
            allow_unresolved: opts.allow_unresolved.unwrap_or(false),
            id_source: id_source(opts.id_clock_ms, opts.id_entropy),
        };
        match Transaction::begin(&git_dir, core_opts) {
            Ok(tx) => Ok(CoreTransaction {
                inner: Some(tx),
                sheets: HashMap::new(),
                pending: HashMap::new(),
            }),
            Err(err) => Err(raise_core_error(&env, &err)),
        }
    }

    /// Open a sheet against this transaction's tree (config read + template /
    /// schema / sort comparators compiled once).
    #[napi]
    pub fn open_sheet(
        &mut self,
        env: Env,
        name: String,
        config_path: String,
        open_root: String,
        prefix: String,
    ) -> Result<()> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        // Through the transaction, so the commit-time rollup pass runs in
        // this sheet's (open_root, prefix) scope.
        match tx.open_sheet(&name, &config_path, &open_root, &prefix) {
            Ok(sheet) => {
                sheets.insert(name, sheet);
                Ok(())
            }
            Err(err) => Err(raise_core_error(&env, &err)),
        }
    }

    /// Phase 1 of the two-phase protocol *(non-mutating)*. Returns the candidate
    /// (`path`, `nextText`, the normalized `record`, and `generated`, the ids
    /// this call filled) for the host validator; the candidate is stashed for a
    /// subsequent `stageUpsert`. A JSON-Schema or record-check rejection throws `ValidationError` here, before any bytes are written.
    #[napi]
    pub fn prepare_upsert(
        &mut self,
        env: Env,
        name: String,
        record: JsValue,
        previous_path: Option<String>,
        allow_missing_body: Option<bool>,
        opts: Option<JsPrepareOptions>,
    ) -> Result<JsObject> {
        let Self {
            inner,
            sheets,
            pending,
        } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        let prepare = PrepareOptions {
            previous_path,
            allow_missing_body: allow_missing_body.unwrap_or(false),
            no_generate: opts.as_ref().and_then(|o| o.no_generate).unwrap_or(false),
            must_create: opts.as_ref().and_then(|o| o.must_create).unwrap_or(false),
        };
        let candidate = match sheet.prepare_upsert_with(&ctx, tree, &record.0, prepare) {
            Ok(c) => c,
            Err(err) => return Err(raise_core_error(&env, &err)),
        };

        let mut obj = env.create_object()?;
        obj.set_named_property("path", env.create_string(&candidate.record_path)?)?;
        obj.set_named_property("nextText", env.create_string(&candidate.next_text)?)?;
        let rec_raw =
            unsafe { JsValue::to_napi_value(env.raw(), JsValue(candidate.normalized.clone()))? };
        let rec = unsafe { JsUnknown::from_napi_value(env.raw(), rec_raw)? };
        obj.set_named_property("record", rec)?;
        let generated = generated_to_js(candidate.generated.clone());
        let gen_raw = unsafe { JsValue::to_napi_value(env.raw(), generated)? };
        let gen = unsafe { JsUnknown::from_napi_value(env.raw(), gen_raw)? };
        obj.set_named_property("generated", gen)?;

        pending.insert(name, candidate);
        Ok(obj)
    }

    /// Phase 3 *(mutating)*: write the stashed candidate from the last
    /// `prepareUpsert` for `name`. Marks the transaction mutated.
    #[napi]
    pub fn stage_upsert(&mut self, env: Env, name: String) -> Result<JsStageOutcome> {
        let Self {
            inner,
            sheets,
            pending,
        } = self;
        let candidate = pending.remove(&name).ok_or_else(|| {
            Error::new(
                Status::InvalidArg,
                format!("no prepared candidate for sheet {name:?}"),
            )
        })?;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let outcome = {
            let (ctx, tree) = tx.split();
            let sheet = sheets.get_mut(&name).ok_or_else(|| {
                Error::new(Status::InvalidArg, format!("sheet {name:?} not opened"))
            })?;
            match sheet.stage_upsert(&ctx, tree, &candidate) {
                Ok(o) => o,
                Err(err) => return Err(raise_core_error(&env, &err)),
            }
        };
        tx.mark_mutated();
        Ok(JsStageOutcome {
            blob_hash: outcome.blob_hash,
            path: outcome.path,
        })
    }

    /// The persisted layers against the opened sheet: its effective schema
    /// (contracts + `[gitsheet.schema]`, schema files resolved from this
    /// transaction's tree), then its effective checks. The issues, empty when
    /// valid. Non-mutating. The host runs it before a consumer Standard Schema
    /// validator.
    #[napi]
    pub fn validate_record(&mut self, name: String, record: JsValue) -> Result<Vec<JsValidationIssue>> {
        let sheet = self
            .sheets
            .get_mut(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        Ok(sheet.validate_record(&record.0).into_iter().map(issue_to_js).collect())
    }

    /// The generated ids a create of each record would get, by field, `{}` for
    /// a record left alone (specs/behaviors/generated-ids.md). Paths are clear
    /// of this transaction's tree and of each other. Non-mutating.
    #[napi]
    pub fn generate_fields(
        &mut self,
        env: Env,
        name: String,
        records: Vec<JsValue>,
        previous_paths: Vec<Option<String>>,
    ) -> Result<Vec<JsValue>> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        fill_fields(&env, sheet, &ctx, tree, records, &previous_paths)
    }

    /// How many snippets the opened sheet's engine holds — path expressions,
    /// comparators, checks. Set at open; it must not grow with use.
    #[napi]
    pub fn snippet_count(&self, name: String) -> Result<u32> {
        self.sheets
            .get(&name)
            .map(|s| s.snippet_count() as u32)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))
    }

    /// Pre-flight idempotency check (`Sheet.willChange`) — same phase-1 pipeline,
    /// except that no id is generated, then a byte comparison to the existing blob. Non-mutating.
    #[napi]
    pub fn will_change(
        &mut self,
        env: Env,
        name: String,
        record: JsValue,
        previous_path: Option<String>,
        allow_missing_body: Option<bool>,
    ) -> Result<JsObject> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        let wc = match sheet.will_change(
            &ctx,
            tree,
            &record.0,
            previous_path,
            allow_missing_body.unwrap_or(false),
        ) {
            Ok(w) => w,
            Err(err) => return Err(raise_core_error(&env, &err)),
        };
        let mut obj = env.create_object()?;
        obj.set_named_property("changed", env.get_boolean(wc.changed)?)?;
        obj.set_named_property("path", env.create_string(&wc.path)?)?;
        match &wc.current_blob_hash {
            Some(h) => obj.set_named_property("currentBlobHash", env.create_string(h)?)?,
            None => obj.set_named_property("currentBlobHash", env.get_null()?)?,
        }
        obj.set_named_property("nextText", env.create_string(&wc.next_text)?)?;
        Ok(obj)
    }

    /// Delete a record by its sheet-relative path *(mutating)*. Throws
    /// `NotFoundError(record_not_found)` when absent.
    #[napi]
    pub fn delete(&mut self, env: Env, name: String, record_path: String) -> Result<()> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        {
            let (ctx, tree) = tx.split();
            let sheet = sheets.get_mut(&name).ok_or_else(|| {
                Error::new(Status::InvalidArg, format!("sheet {name:?} not opened"))
            })?;
            if let Err(err) = sheet.delete_at_path(&ctx, tree, &record_path) {
                return Err(raise_core_error(&env, &err));
            }
        }
        tx.mark_mutated();
        Ok(())
    }

    /// `Sheet.clear` *(mutating)* — empties the sheet's data subtree.
    #[napi]
    pub fn clear(&mut self, env: Env, name: String) -> Result<()> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        {
            let (ctx, tree) = tx.split();
            let sheet = sheets.get_mut(&name).ok_or_else(|| {
                Error::new(Status::InvalidArg, format!("sheet {name:?} not opened"))
            })?;
            if let Err(err) = sheet.clear(&ctx, tree) {
                return Err(raise_core_error(&env, &err));
            }
        }
        tx.mark_mutated();
        Ok(())
    }

    /// Stage attachments for a record *(mutating)*: place each `name → blobHash`
    /// at `<recordPath>/<name>` in this transaction's live tree, so the record
    /// and its attachments commit atomically. Write the blob first with the
    /// top-level `writeBlob`. Marks the transaction mutated. Returns what was
    /// stored per name — under a policy that strips metadata, the stripped
    /// blob, whose hash differs from the one given.
    #[napi]
    pub fn set_attachments(
        &mut self,
        env: Env,
        name: String,
        record_path: String,
        attachments: HashMap<String, String>,
    ) -> Result<Vec<JsStoredAttachment>> {
        let items: Vec<(String, String)> = attachments.into_iter().collect();
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let stored = {
            let (ctx, tree) = tx.split();
            let sheet = sheets.get_mut(&name).ok_or_else(|| {
                Error::new(Status::InvalidArg, format!("sheet {name:?} not opened"))
            })?;
            match sheet.set_attachments(&ctx, tree, &record_path, &items) {
                Ok(stored) => stored,
                Err(err) => return Err(raise_core_error(&env, &err)),
            }
        };
        tx.mark_mutated();
        Ok(stored
            .into_iter()
            .map(|s| JsStoredAttachment {
                name: s.name,
                hash: s.hash,
                size: s.size as f64,
            })
            .collect())
    }

    /// Stage a single attachment *(mutating)* — sugar over [`Self::set_attachments`].
    /// Returns the stored blob.
    #[napi]
    pub fn set_attachment(
        &mut self,
        env: Env,
        name: String,
        record_path: String,
        attachment_name: String,
        blob_hash: String,
    ) -> Result<JsStoredAttachment> {
        let mut map = HashMap::new();
        map.insert(attachment_name, blob_hash);
        let mut stored = self.set_attachments(env, name, record_path, map)?;
        Ok(stored.remove(0))
    }

    /// Stage a raw file at `path` in this transaction's private tree
    /// *(mutating)* — the public `tx.writeFile` (specs/api/transaction.md
    /// "Raw files"): a sheet config, a contract, a fixture, committed with the
    /// record changes it belongs with. `path` is repo-root-relative; `content`
    /// is UTF-8 text or raw bytes. Returns the written blob hash.
    #[napi]
    pub fn write_file(&mut self, env: Env, path: String, content: Either<String, Buffer>) -> Result<String> {
        let Self { inner, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let bytes: Vec<u8> = match content {
            Either::A(text) => text.into_bytes(),
            Either::B(buf) => buf.to_vec(),
        };
        let hash = {
            let (ctx, tree) = tx.split();
            match tree.write_child_bytes(&ctx, &path, &bytes) {
                Ok(h) => h.to_string(),
                Err(e) => {
                    let core_err = gitsheets_core::Error::CommitFailed {
                        message: format!("write_file {path:?} failed: {e}"),
                    };
                    return Err(raise_core_error(&env, &core_err));
                }
            }
        };
        tx.mark_mutated();
        Ok(hash)
    }
    /// Delete a raw file at `path` (repo-root-relative) in this transaction's
    /// private tree *(mutating)* — `write_file`'s inverse. Returns whether a
    /// blob existed at `path` before the delete. Used by `contracts prune` to
    /// remove undeclared vendored contract documents; deep (slash-separated)
    /// paths are supported directly via `MutableTree::delete_child_deep`.
    #[napi]
    pub fn delete_file(&mut self, env: Env, path: String) -> Result<bool> {
        let Self { inner, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let existed = {
            let (ctx, tree) = tx.split();
            match tree.delete_child_deep(&ctx, &path) {
                Ok(existed) => existed,
                Err(e) => {
                    let core_err = gitsheets_core::Error::CommitFailed {
                        message: format!("delete_file {path:?} failed: {e}"),
                    };
                    return Err(raise_core_error(&env, &core_err));
                }
            }
        };
        if existed {
            tx.mark_mutated();
        }
        Ok(existed)
    }


    /// The blob-hash map of a record's attachments (`name → hash`, sorted by
    /// name), or `null` when the record has no attachment directory. Read-only.
    #[napi]
    pub fn get_attachments(
        &mut self,
        env: Env,
        name: String,
        record_path: String,
    ) -> Result<Option<Vec<JsAttachmentEntry>>> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        match sheet.get_attachments(&ctx, tree, &record_path) {
            Ok(Some(entries)) => Ok(Some(
                entries
                    .into_iter()
                    .map(|(name, hash)| JsAttachmentEntry { name, hash })
                    .collect(),
            )),
            Ok(None) => Ok(None),
            Err(err) => Err(raise_core_error(&env, &err)),
        }
    }

    /// The blob hash of a single named attachment, or `null` if absent. Read-only.
    #[napi]
    pub fn get_attachment(
        &mut self,
        env: Env,
        name: String,
        record_path: String,
        attachment_name: String,
    ) -> Result<Option<String>> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        sheet
            .get_attachment(&ctx, tree, &record_path, &attachment_name)
            .map_err(|err| raise_core_error(&env, &err))
    }

    /// Remove a single named attachment *(mutating)*. Throws
    /// `NotFoundError(record_not_found)` when it doesn't exist. Marks mutated.
    #[napi]
    pub fn delete_attachment(
        &mut self,
        env: Env,
        name: String,
        record_path: String,
        attachment_name: String,
    ) -> Result<()> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        {
            let (ctx, tree) = tx.split();
            let sheet = sheets.get_mut(&name).ok_or_else(|| {
                Error::new(Status::InvalidArg, format!("sheet {name:?} not opened"))
            })?;
            if let Err(err) = sheet.delete_attachment(&ctx, tree, &record_path, &attachment_name) {
                return Err(raise_core_error(&env, &err));
            }
        }
        tx.mark_mutated();
        Ok(())
    }

    /// Remove all attachments for a record *(mutating)*. A no-op when the record
    /// has no attachment directory — in that case the transaction is NOT marked
    /// mutated (so an otherwise-empty transaction still finalizes to no commit).
    /// Returns whether anything was removed.
    #[napi]
    pub fn delete_attachments(
        &mut self,
        env: Env,
        name: String,
        record_path: String,
    ) -> Result<bool> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let removed = {
            let (ctx, tree) = tx.split();
            let sheet = sheets.get_mut(&name).ok_or_else(|| {
                Error::new(Status::InvalidArg, format!("sheet {name:?} not opened"))
            })?;
            match sheet.delete_attachments(&ctx, tree, &record_path) {
                Ok(r) => r,
                Err(err) => return Err(raise_core_error(&env, &err)),
            }
        };
        if removed {
            tx.mark_mutated();
        }
        Ok(removed)
    }

    /// List every record under the sheet's base, decoded through the format
    /// codec, in sorted path order. `withBody` is the lazy-body switch for
    /// markdown sheets (`false` omits the body field); a no-op for TOML sheets.
    /// Read-only — does not mark the transaction mutated.
    #[napi]
    pub fn list(&mut self, env: Env, name: String, with_body: bool) -> Result<Vec<JsRecordEntry>> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        match sheet.list_records(&ctx, tree, with_body) {
            Ok(rows) => Ok(rows
                .into_iter()
                .map(|(path, record)| JsRecordEntry {
                    path,
                    record: JsValue(record),
                })
                .collect()),
            Err(err) => Err(raise_core_error(&env, &err)),
        }
    }

    /// Query the sheet's records in the transaction's private tree — pruned by
    /// the path template exactly like a committed-ref query, decoded through
    /// the format codec, `withBody` the lazy-body switch (spec:
    /// `api/transaction.md` "Read isolation"). The filter takes the same forms
    /// as `recordQuery` (equality / nested / `$pred` / ranges). Read-only —
    /// does not mark the transaction mutated.
    #[napi]
    pub fn query(
        &mut self,
        env: Env,
        name: String,
        filter: JsObject,
        with_body: bool,
        stale: Option<String>,
    ) -> Result<Vec<JsRecordEntry>> {
        let stale = parse_stale(stale.as_deref())?;
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        let parsed = parse_filter(&env, &filter, sheet.engine_mut())?;
        match sheet.query_stale(&ctx, tree, &parsed, with_body, stale) {
            Ok(rows) => Ok(rows
                .into_iter()
                .map(|(path, record)| JsRecordEntry {
                    path,
                    record: JsValue(record),
                })
                .collect()),
            Err(err) => Err(raise_core_error(&env, &err)),
        }
    }

    /// `recordTitles` over the transaction's private tree. Read-only.
    #[napi]
    pub fn titles(&mut self, env: Env, name: String, known: Vec<String>) -> Result<Vec<JsTitleEntry>> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        sheet
            .titles(&ctx, tree, &known.into_iter().collect())
            .map(title_entries_to_js)
            .map_err(|err| raise_core_error(&env, &err))
    }

    /// Ad-hoc aggregation over the sheet's records in the transaction's
    /// private tree — the tx-bound `Sheet.aggregate` (spec:
    /// `behaviors/aggregation.md`). Same filter / aggregates / `paths` forms
    /// and errors as `recordAggregate`; reads body-less. Read-only.
    #[napi]
    pub fn aggregate(
        &mut self,
        env: Env,
        name: String,
        filter: JsObject,
        aggregates: JsUnknown,
        paths: Option<Vec<String>>,
    ) -> Result<JsValue> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        // The fold gets its own engine for `where` matching; reduce snippets
        // run in per-group realms the core creates.
        let mut fold_engine = Engine::new().map_err(|err| raise_core_error(&env, &err))?;
        let parsed = parse_filter(&env, &filter, sheet.engine_mut())?;
        let body = sheet.config().format.body.clone();
        let extension = sheet.config().format.extension();
        let prepared = prepare_aggregates(&env, aggregates, body.as_deref(), &parsed)?;
        let rows = sheet
            .query(&ctx, tree, &parsed, false)
            .map_err(|err| raise_core_error(&env, &err))?;
        let only = admitted_paths(paths);
        aggregate::fold_rows(&name, &rows, extension, only.as_ref(), &prepared, &mut fold_engine)
            .map(JsValue)
            .map_err(|err| raise_core_error(&env, &err))
    }

    /// Read the one record at `recordPath` (relative to the sheet's base, no
    /// extension) in the transaction's private tree, decoded through the format
    /// codec — the tx-bound `Sheet.get`. `null` when absent; `withBody` is the
    /// lazy-body switch. Read-only.
    #[napi]
    pub fn read_record(
        &mut self,
        env: Env,
        name: String,
        record_path: String,
        with_body: bool,
        stale: Option<String>,
    ) -> Result<Option<JsValue>> {
        let stale = parse_stale(stale.as_deref())?;
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        match sheet.read_record(&ctx, tree, &record_path, with_body, stale) {
            Ok(record) => Ok(record.map(JsValue)),
            Err(err) => Err(raise_core_error(&env, &err)),
        }
    }

    /// A raw file at `path` (repo-root-relative) in this transaction's
    /// private tree — staged writes included — as `{ hash, content }`, or
    /// `null` when nothing (or a subtree) is there. Backs tx-bound config
    /// loading (specs/api/transaction.md "Read isolation").
    #[napi]
    pub fn read_file(&mut self, env: Env, path: String) -> Result<Option<JsBlobEntry>> {
        let Self { inner, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let (ctx, tree) = tx.split();
        match record::read_blob_entry(&ctx, tree, &path) {
            Ok(entry) => Ok(entry.map(|(hash, bytes)| JsBlobEntry { hash, content: Buffer::from(bytes) })),
            Err(err) => Err(raise_core_error(&env, &err)),
        }
    }

    /// `rollupSheet.materialize()` into this transaction's private tree
    /// (spec: `behaviors/rollups.md` "Materializing explicitly"): recompute
    /// every stale or missing rollup record and delete orphaned ones. Marks
    /// the transaction mutated only when something changed. `TypeError` on a
    /// non-rollup sheet.
    #[napi]
    pub fn materialize(&mut self, env: Env, name: String) -> Result<JsMaterializeOutcome> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let out = {
            let (ctx, tree) = tx.split();
            let sheet = sheets
                .get_mut(&name)
                .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
            if !sheet.is_rollup() {
                return Err(throw_type_error(&env, &format!("materialize: sheet {name:?} is not a rollup sheet")));
            }
            sheet.materialize(&ctx, tree).map_err(|err| raise_core_error(&env, &err))?
        };
        if !out.is_empty() {
            tx.mark_mutated();
        }
        Ok(JsMaterializeOutcome { recomputed: out.recomputed, deleted: out.deleted })
    }

    /// The non-fresh partitions of a rollup sheet in this transaction's tree
    /// (`stale` / `missing` / `orphaned`), writing nothing. `TypeError` on a
    /// non-rollup sheet.
    #[napi]
    pub fn rollup_status(&mut self, env: Env, name: String) -> Result<Vec<JsRollupEntry>> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        survey_entries(&env, sheet, &ctx, tree, &name)
    }

    /// The whole-sheet check (schema, checks and, unless `references` is
    /// false, references) over this transaction's tree, writing nothing
    /// (specs/behaviors/references.md).
    #[napi]
    pub fn check_records(
        &mut self,
        env: Env,
        name: String,
        open_root: String,
        references: Option<bool>,
    ) -> Result<Vec<JsValidationIssue>> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let mut pins = tx.pins();
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        match gitsheets_core::reference::check_records(&ctx, tree, sheet, &open_root, &mut pins, references.unwrap_or(true)) {
            Ok(issues) => Ok(issues.into_iter().map(issue_to_js).collect()),
            Err(err) => Err(raise_core_error(&env, &err)),
        }
    }

    /// An opened sheet's effective geometry declaration, from this
    /// transaction's tree (`specs/behaviors/geometry.md` "Effective
    /// geometry"); null when none is declared.
    #[napi]
    pub fn geometry(&self, name: String) -> Result<Option<JsValue>> {
        let sheet = self
            .sheets
            .get(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        Ok(sheet.geometry().map(|d| JsValue(d.to_value())))
    }

    /// The parent commit hash captured at open (null on a fresh repo).
    #[napi]
    pub fn parent_commit_hash(&self) -> Option<String> {
        self.inner.as_ref().and_then(|t| t.parent_commit_hash())
    }

    /// Whether a mutating method has run in this transaction — the flag the
    /// core's no-op short-circuit at finalize reads. False once finalized.
    #[napi]
    pub fn is_mutated(&self) -> bool {
        self.inner.as_ref().is_some_and(|t| t.is_mutated())
    }

    /// Finalize: commit-on-success-only with no-op detection + `parent_moved`
    /// re-check + CAS ref movement. Consumes the transaction.
    #[napi]
    pub fn finalize(&mut self, env: Env) -> Result<JsTransactionResult> {
        let tx = self.inner.take().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        match tx.finalize() {
            Ok(r) => Ok(JsTransactionResult {
                commit_hash: r.commit_hash,
                tree_hash: r.tree_hash,
                ref_name: r.ref_name,
                parent_commit_hash: r.parent_commit_hash,
                replaced_commit_hash: r.replaced_commit_hash,
                issues: r.issues.into_iter().map(issue_to_js).collect(),
                reconciled: r
                    .reconciled
                    .into_iter()
                    .map(|(source, commit)| JsReconciled { source, commit })
                    .collect(),
            }),
            Err(err) => Err(raise_core_error(&env, &err)),
        }
    }

    /// Read through the references an opened sheet's record holds in
    /// `field`, against this transaction's tree
    /// (specs/behaviors/references.md "Reading through a reference").
    #[napi]
    pub fn follow_reference(
        &mut self,
        env: Env,
        name: String,
        open_root: String,
        path: String,
        field: String,
    ) -> Result<Vec<JsFollowed>> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let mut pins = tx.pins();
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        match gitsheets_core::reference::follow(&ctx, tree, sheet, &open_root, &path, &field, &mut pins) {
            Ok(list) => Ok(list.into_iter().map(followed_to_js).collect()),
            Err(err) => Err(raise_core_error(&env, &err)),
        }
    }

    /// Rewrite an opened sheet's references that this transaction's config
    /// change left in the previous declaration's form
    /// (specs/behaviors/references.md "Changing a declaration"). Returns the
    /// record paths rewritten.
    #[napi]
    pub fn migrate_references(&mut self, env: Env, name: String, config_path: String) -> Result<Vec<String>> {
        let Self { inner, sheets, .. } = self;
        let tx = inner.as_mut().ok_or_else(|| {
            Error::new(Status::GenericFailure, "transaction is already finalized")
        })?;
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| Error::new(Status::InvalidArg, format!("sheet {name:?} not opened")))?;
        tx.migrate_references(sheet, &config_path).map_err(|err| raise_core_error(&env, &err))
    }

    /// Discard without committing (handler threw). Releases the writer slot.
    #[napi]
    pub fn discard(&mut self) {
        if let Some(tx) = self.inner.take() {
            tx.discard();
        }
    }
}

// ── rollup sheets (specs/behaviors/rollups.md) ─────────────────────────────────

/// `materialize()`'s result: the rollup record paths written and deleted.
#[napi(object)]
pub struct JsMaterializeOutcome {
    pub recomputed: Vec<String>,
    pub deleted: Vec<String>,
}

/// One non-fresh rollup partition: its rollup record path and status
/// (`stale` / `missing` / `orphaned`).
#[napi(object)]
pub struct JsRollupEntry {
    pub path: String,
    pub status: String,
}

/// Parse the wire `stale` read mode (`recompute`, the default, or `serve`).
fn parse_stale(s: Option<&str>) -> Result<Stale> {
    match s {
        None => Ok(Stale::Recompute),
        Some(v) => Stale::parse(v).ok_or_else(|| {
            napi::Error::new(Status::InvalidArg, format!("unknown stale mode {v:?} — expected 'recompute' or 'serve'"))
        }),
    }
}

fn survey_entries(
    env: &Env,
    sheet: &mut CoreSheet,
    ctx: &Context<'_>,
    tree: &mut gitsheets_core::record::MutableTree,
    name: &str,
) -> Result<Vec<JsRollupEntry>> {
    if !sheet.is_rollup() {
        return Err(throw_type_error(env, &format!("sheet {name:?} is not a rollup sheet")));
    }
    let entries = sheet.rollup_survey(ctx, tree).map_err(|err| raise_core_error(env, &err))?;
    Ok(entries
        .into_iter()
        .filter(|e| e.status != RollupStatus::Fresh)
        .map(|e| JsRollupEntry { path: e.path, status: e.status.as_str().to_string() })
        .collect())
}

/// Open the sheet `name` (config at `configPath`) against the tree `treeRef`
/// — the full open-time validation, rollup resolution included.
fn open_core_sheet(
    env: &Env,
    ctx: &Context<'_>,
    tree: &mut gitsheets_core::record::MutableTree,
    name: &str,
    config_path: &str,
    open_root: &str,
    prefix: &str,
) -> Result<CoreSheet> {
    CoreSheet::open(ctx, tree, name, config_path, open_root, prefix).map_err(|err| raise_core_error(env, &err))
}

/// Read a rollup sheet through its source (spec: `behaviors/rollups.md`
/// "Reads"): partitions pruned by `filter` (the `recordQuery` forms), each
/// served from its stored record when its `sourceTree` stamp matches and
/// recomputed transiently otherwise; orphans are not yielded. `stale:
/// 'serve'` returns the stored records as committed. Sorted by path.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn rollup_query(
    env: Env,
    git_dir: String,
    tree_ref: String,
    name: String,
    config_path: String,
    open_root: String,
    prefix: String,
    filter: JsObject,
    stale: Option<String>,
) -> Result<Vec<JsRecordEntry>> {
    let stale = parse_stale(stale.as_deref())?;
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let mut sheet = open_core_sheet(&env, &ctx, &mut tree, &name, &config_path, &open_root, &prefix)?;
    let parsed = parse_filter(&env, &filter, sheet.engine_mut())?;
    sheet
        .query_stale(&ctx, &mut tree, &parsed, true, stale)
        .map(|rows| rows.into_iter().map(|(path, record)| JsRecordEntry { path, record: JsValue(record) }).collect())
        .map_err(|err| raise_core_error(&env, &err))
}

/// One rollup record by path, read through its source (`stale` as on
/// `rollupQuery`). `null` when no partition is there.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn rollup_get(
    env: Env,
    git_dir: String,
    tree_ref: String,
    name: String,
    config_path: String,
    open_root: String,
    prefix: String,
    path: String,
    stale: Option<String>,
) -> Result<Option<JsValue>> {
    let stale = parse_stale(stale.as_deref())?;
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let mut sheet = open_core_sheet(&env, &ctx, &mut tree, &name, &config_path, &open_root, &prefix)?;
    sheet
        .read_record(&ctx, &mut tree, &path, true, stale)
        .map(|r| r.map(JsValue))
        .map_err(|err| raise_core_error(&env, &err))
}

/// Ad-hoc aggregation over a rollup sheet's **read-through** records (spec:
/// `behaviors/rollups.md` "Reads"): the rows `rollupQuery` would yield for
/// `filter`, folded by `aggregates` like `recordAggregate` (same forms,
/// `paths`, and errors). A rollup sheet's stored bytes may be stale, so the
/// stateless `recordAggregate` over its root is not used.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn rollup_aggregate(
    env: Env,
    git_dir: String,
    tree_ref: String,
    name: String,
    config_path: String,
    open_root: String,
    prefix: String,
    filter: JsObject,
    aggregates: JsUnknown,
    paths: Option<Vec<String>>,
) -> Result<JsValue> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let mut sheet = open_core_sheet(&env, &ctx, &mut tree, &name, &config_path, &open_root, &prefix)?;
    let parsed = parse_filter(&env, &filter, sheet.engine_mut())?;
    let prepared = prepare_aggregates(&env, aggregates, None, &parsed)?;
    let rows = sheet
        .query_stale(&ctx, &mut tree, &parsed, false, Stale::Recompute)
        .map_err(|err| raise_core_error(&env, &err))?;
    let mut fold_engine = Engine::new().map_err(|err| raise_core_error(&env, &err))?;
    let only = admitted_paths(paths);
    aggregate::fold_rows(&name, &rows, ".toml", only.as_ref(), &prepared, &mut fold_engine)
        .map(JsValue)
        .map_err(|err| raise_core_error(&env, &err))
}

/// The non-fresh partitions of a rollup sheet at `treeRef` — `git sheet
/// rollup --check`. Writes nothing.
#[napi]
pub fn rollup_status(
    env: Env,
    git_dir: String,
    tree_ref: String,
    name: String,
    config_path: String,
    open_root: String,
    prefix: String,
) -> Result<Vec<JsRollupEntry>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let mut sheet = open_core_sheet(&env, &ctx, &mut tree, &name, &config_path, &open_root, &prefix)?;
    survey_entries(&env, &mut sheet, &ctx, &mut tree, &name)
}

/// The sheet's effective geometry declaration at `treeRef` —
/// `{ latitude, longitude }`, `{ field }`, or null when its schema and
/// contracts declare none (`specs/behaviors/geometry.md` "Effective
/// geometry"). Opening the sheet runs the full open-time checks, so a
/// malformed or conflicting declaration throws here as it does at open.
#[napi]
pub fn sheet_geometry(
    env: Env,
    git_dir: String,
    tree_ref: String,
    name: String,
    config_path: String,
    open_root: String,
    prefix: String,
) -> Result<Option<JsValue>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let sheet = open_core_sheet(&env, &ctx, &mut tree, &name, &config_path, &open_root, &prefix)?;
    Ok(sheet.geometry().map(|d| JsValue(d.to_value())))
}

/// The whole-sheet check (schema, checks and, unless `references` is false,
/// references) at `treeRef` — `git sheet check <sheet>` /
/// `sheet.checkRecords()`. Writes nothing.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn check_records(
    env: Env,
    git_dir: String,
    tree_ref: String,
    name: String,
    config_path: String,
    open_root: String,
    prefix: String,
    history: Option<String>,
    references: Option<bool>,
) -> Result<Vec<JsValidationIssue>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let mut sheet = open_core_sheet(&env, &ctx, &mut tree, &name, &config_path, &open_root, &prefix)?;
    let mut pins = gitsheets_core::source::pins_for_read(&repo, &tree_ref, history.as_deref());
    match gitsheets_core::reference::check_records(&ctx, &mut tree, &mut sheet, &open_root, &mut pins, references.unwrap_or(true)) {
        Ok(issues) => Ok(issues.into_iter().map(issue_to_js).collect()),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

// ── sources and reading through references (specs/behaviors/sources.md) ───────

/// One declared source: its declaration, and the commit it stands at (the
/// nearest reconcile; null when never reconciled).
#[napi(object)]
pub struct JsSource {
    pub name: String,
    pub description: Option<String>,
    #[napi(js_name = "ref")]
    pub ref_name: String,
    pub commit: Option<String>,
}

/// One problem `checkSources` found.
#[napi(object)]
pub struct JsSourceProblem {
    pub source: String,
    pub code: String,
    pub message: String,
}

/// What `checkSources` reports for one commit.
#[napi(object)]
pub struct JsSourceReport {
    pub commit: String,
    pub sources: Vec<JsSource>,
    pub problems: Vec<JsSourceProblem>,
}

/// One reference read through.
#[napi(object)]
pub struct JsFollowed {
    pub path: Vec<String>,
    pub source: Option<String>,
    pub sheet: String,
    pub key: String,
    pub record: Option<JsValue>,
    pub problem: Option<String>,
}

fn followed_to_js(f: gitsheets_core::reference::Followed) -> JsFollowed {
    JsFollowed {
        path: f.path,
        source: f.source,
        sheet: f.sheet,
        key: f.key,
        record: f.record.map(JsValue),
        problem: f.problem,
    }
}

/// One reference that names a target key.
#[napi(object)]
pub struct JsReferenceHolder {
    pub sheet: String,
    pub record: String,
    pub path: Vec<String>,
}

/// One target key and the references that name it.
#[napi(object)]
pub struct JsUsageEntry {
    pub key: String,
    pub by: Vec<JsReferenceHolder>,
}

fn source_to_js(s: gitsheets_core::source::SourceState) -> JsSource {
    JsSource {
        name: s.decl.name,
        description: s.decl.description,
        ref_name: s.decl.ref_name,
        commit: s.commit,
    }
}

/// The sources declared at `treeRef` (`repo.sources`), each with the commit
/// it stands at when `resolve` (which reads history: a shallow clone may not
/// have it).
#[napi]
pub fn list_sources(
    env: Env,
    git_dir: String,
    tree_ref: String,
    open_root: String,
    history: Option<String>,
    resolve: Option<bool>,
) -> Result<Vec<JsSource>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let mut pins = gitsheets_core::source::pins_for_read(&repo, &tree_ref, history.as_deref());
    let pins = resolve.unwrap_or(true).then_some(&mut pins);
    match gitsheets_core::source::list_states(&ctx, &mut tree, &open_root, pins) {
        Ok(list) => Ok(list.into_iter().map(source_to_js).collect()),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// Check one commit's reconcile records (`repo.checkSources`).
#[napi]
pub fn check_sources(env: Env, git_dir: String, rev: String, open_root: String) -> Result<JsSourceReport> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    match gitsheets_core::source::check_commit(&repo, &rev, &open_root) {
        Ok(r) => Ok(JsSourceReport {
            commit: r.commit,
            sources: r.sources.into_iter().map(source_to_js).collect(),
            problems: r
                .problems
                .into_iter()
                .map(|p| JsSourceProblem {
                    source: p.source,
                    code: p.code,
                    message: p.message,
                })
                .collect(),
        }),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// Read through the references a record holds in `field`, at `treeRef`
/// (`sheet.follow`).
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn follow_reference(
    env: Env,
    git_dir: String,
    tree_ref: String,
    name: String,
    config_path: String,
    open_root: String,
    prefix: String,
    path: String,
    field: String,
    history: Option<String>,
) -> Result<Vec<JsFollowed>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let sheet = open_core_sheet(&env, &ctx, &mut tree, &name, &config_path, &open_root, &prefix)?;
    let mut pins = gitsheets_core::source::pins_for_read(&repo, &tree_ref, history.as_deref());
    match gitsheets_core::reference::follow(&ctx, &mut tree, &sheet, &open_root, &path, &field, &mut pins) {
        Ok(list) => Ok(list.into_iter().map(followed_to_js).collect()),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// Resolve one reference `{ source?, sheet, key }` at `treeRef` and read the
/// record it names, or `null` (`repo.readReference`).
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn read_reference(
    env: Env,
    git_dir: String,
    tree_ref: String,
    open_root: String,
    source: Option<String>,
    sheet: String,
    key: String,
    history: Option<String>,
) -> Result<Option<JsValue>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let mut pins = gitsheets_core::source::pins_for_read(&repo, &tree_ref, history.as_deref());
    match gitsheets_core::reference::read_reference(&ctx, &mut tree, &open_root, source.as_deref(), &sheet, &key, &mut pins) {
        Ok(r) => Ok(r.map(JsValue)),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// Every key of a target sheet with the references that name it
/// (`repo.referenceUsage`), sorted by key.
#[napi]
pub fn reference_usage(
    env: Env,
    git_dir: String,
    tree_ref: String,
    open_root: String,
    source: Option<String>,
    sheet: String,
    history: Option<String>,
) -> Result<Vec<JsUsageEntry>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let mut pins = gitsheets_core::source::pins_for_read(&repo, &tree_ref, history.as_deref());
    match gitsheets_core::reference::usage(&ctx, &mut tree, &open_root, source.as_deref(), &sheet, &mut pins) {
        Ok(u) => Ok(u
            .keys
            .into_iter()
            .map(|(key, holders)| JsUsageEntry {
                key,
                by: holders
                    .into_iter()
                    .map(|h| JsReferenceHolder {
                        sheet: h.sheet,
                        record: h.record,
                        path: h.path,
                    })
                    .collect(),
            })
            .collect()),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

// ── repo.sync() — the object-database half (specs/behaviors/push-sync.md) ──────

/// Options for [`sync_branch`].
#[napi(object)]
pub struct JsSyncOptions {
    /// Local branch (bare name or qualified ref).
    pub branch: String,
    /// Remote-tracking ref (or any commit-ish), e.g. `refs/remotes/origin/main`.
    pub remote_ref: String,
    /// `'fail'` (default) or `'preserve-branch'`.
    pub on_conflict: Option<String>,
    /// Prefix for the preserved branch; default `conflicts/`.
    pub conflict_branch_prefix: Option<String>,
    /// Committer for replayed commits; default: the repository's identity.
    pub committer: Option<JsAuthor>,
    pub time_seconds: i64,
    pub offset_minutes: i32,
}

/// The result of [`sync_branch`].
#[napi(object)]
pub struct JsSyncResult {
    pub outcome: String,
    pub old_commit: String,
    pub new_commit: String,
    pub ahead: u32,
    pub behind: u32,
    pub conflict_commit: Option<String>,
    pub conflict_branch: Option<String>,
}

/// Classify the local branch against the remote-tracking tip and move it
/// (fast-forward, replay, or preserve-on-conflict). The host fetches first
/// and holds the write lock. See specs/behaviors/push-sync.md "Sync".
#[napi]
pub fn sync_branch(env: Env, git_dir: String, opts: JsSyncOptions) -> Result<JsSyncResult> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let on_conflict = match opts.on_conflict.as_deref() {
        None | Some("fail") => gitsheets_core::ConflictPolicy::Fail,
        Some("preserve-branch") => gitsheets_core::ConflictPolicy::PreserveBranch {
            prefix: opts.conflict_branch_prefix.unwrap_or_else(|| "conflicts/".to_string()),
        },
        Some(other) => {
            return Err(napi::Error::new(
                Status::InvalidArg,
                format!("syncBranch: unknown onConflict {other:?} — expected 'fail' or 'preserve-branch'"),
            ))
        }
    };
    let core_opts = gitsheets_core::SyncOptions {
        branch: opts.branch,
        remote_ref: opts.remote_ref,
        on_conflict,
        committer: opts.committer.map(|a| CoreAuthor {
            name: a.name,
            email: a.email,
        }),
        time_seconds: opts.time_seconds,
        offset_minutes: opts.offset_minutes,
    };
    match gitsheets_core::sync_branch(&repo, &core_opts) {
        Ok(r) => Ok(JsSyncResult {
            outcome: r.outcome.as_str().to_string(),
            old_commit: r.old_commit,
            new_commit: r.new_commit,
            ahead: r.ahead,
            behind: r.behind,
            conflict_commit: r.conflict_commit,
            conflict_branch: r.conflict_branch,
        }),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// Whether commit `a` is reachable from commit `b` (or equal).
#[napi]
pub fn is_ancestor(env: Env, git_dir: String, a: String, b: String) -> Result<bool> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    gitsheets_core::is_ancestor(&repo, &a, &b).map_err(|err| raise_core_error(&env, &err))
}

#[napi(object)]
pub struct JsCommitSignature {
    pub name: String,
    pub email: String,
    /// ISO 8601 with the commit's own offset.
    pub date: String,
}

/// One commit as data (specs/behaviors/transactions.md "Reading a commit back").
#[napi(object)]
pub struct JsCommitInfo {
    pub hash: String,
    pub tree: String,
    /// Full hashes, first parent first.
    pub parents: Vec<String>,
    pub author: JsCommitSignature,
    pub committer: JsCommitSignature,
    pub subject: String,
    pub body: String,
    pub trailers: Vec<JsTrailer>,
}

/// Read one commit (`rev` is any commit-ish).
#[napi]
pub fn read_commit(env: Env, git_dir: String, rev: String) -> Result<JsCommitInfo> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let info = gitsheets_core::history::commit_info(&repo, &rev).map_err(|err| raise_core_error(&env, &err))?;
    let sig = |s: gitsheets_core::history::Signature| JsCommitSignature {
        name: s.name,
        email: s.email,
        date: s.date,
    };
    Ok(JsCommitInfo {
        hash: info.hash,
        tree: info.tree,
        parents: info.parents,
        author: sig(info.author),
        committer: sig(info.committer),
        subject: info.subject,
        body: info.body,
        trailers: info.trailers.into_iter().map(|(key, value)| JsTrailer { key, value }).collect(),
    })
}

/// Whether commit `a` is `tip` or reachable from it by first parents only
/// (the `repo.push({ to })` check). `RefError` when either does not resolve.
#[napi]
pub fn is_first_parent_ancestor(env: Env, git_dir: String, a: String, tip: String) -> Result<bool> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    gitsheets_core::history::is_first_parent_ancestor_spec(&repo, &a, &tip).map_err(|err| raise_core_error(&env, &err))
}

// ── sheet-aware merge (specs/behaviors/merge.md) ───────────────────────────────

#[napi(object)]
pub struct JsMergeOptions {
    pub ours: String,
    pub theirs: String,
    pub open_root: Option<String>,
    /// `fail` (default) | `ours` | `theirs`.
    pub prefer: Option<String>,
    /// Default true; false writes the tree and moves nothing.
    pub commit: Option<bool>,
    pub message: Option<String>,
    /// Trailers for the merge commit, in order (a key may repeat).
    pub trailers: Option<Vec<JsTrailer>>,
    /// Default true; false writes a merge commit instead of fast-forwarding.
    pub fast_forward: Option<bool>,
    pub author: Option<JsAuthor>,
    pub committer: Option<JsAuthor>,
    pub time_seconds: i64,
    pub offset_minutes: i32,
}

#[napi(object)]
pub struct JsMergeConflict {
    pub path: String,
    /// The record's title, when it has one besides its key.
    pub title: Option<String>,
    pub kind: String,
    pub field: Option<String>,
    pub ours: Option<String>,
    pub theirs: Option<String>,
}

#[napi(object)]
pub struct JsMergeResult {
    pub outcome: String,
    pub ours_commit: String,
    pub theirs_commit: String,
    pub base: Option<String>,
    pub tree: Option<String>,
    pub commit: Option<String>,
    pub merged_records: Vec<String>,
    pub conflicts: Vec<JsMergeConflict>,
    /// Dry run: the reference pass's issues on the tree that would land.
    pub issues: Vec<JsValidationIssue>,
}

fn parse_prefer(s: Option<&str>) -> Result<gitsheets_core::Prefer> {
    gitsheets_core::Prefer::parse(s.unwrap_or("fail")).ok_or_else(|| {
        napi::Error::new(
            Status::InvalidArg,
            format!("unknown prefer {:?} — expected 'fail', 'ours', or 'theirs'", s.unwrap_or("")),
        )
    })
}

/// Sheet-aware merge of `theirs` into `ours` — record files changed on both
/// sides are field-merged and written canonically; conflicts follow `prefer`
/// or are reported. The host holds the write lock.
#[napi]
pub fn merge_sheets(env: Env, git_dir: String, opts: JsMergeOptions) -> Result<JsMergeResult> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let core_opts = gitsheets_core::MergeOptions {
        ours: opts.ours,
        theirs: opts.theirs,
        open_root: opts.open_root.unwrap_or_else(|| ".".to_string()),
        prefer: parse_prefer(opts.prefer.as_deref())?,
        commit: opts.commit.unwrap_or(true),
        message: opts.message,
        trailers: opts
            .trailers
            .unwrap_or_default()
            .into_iter()
            .map(|t| (t.key, t.value))
            .collect(),
        fast_forward: opts.fast_forward.unwrap_or(true),
        author: opts.author.map(|a| CoreAuthor { name: a.name, email: a.email }),
        committer: opts.committer.map(|a| CoreAuthor { name: a.name, email: a.email }),
        time_seconds: opts.time_seconds,
        offset_minutes: opts.offset_minutes,
    };
    match gitsheets_core::merge_sheets(&repo, &core_opts) {
        Ok(r) => Ok(JsMergeResult {
            outcome: r.outcome.as_str().to_string(),
            ours_commit: r.ours_commit,
            theirs_commit: r.theirs_commit,
            base: r.base,
            tree: r.tree,
            commit: r.commit,
            merged_records: r.merged_records,
            conflicts: r
                .conflicts
                .into_iter()
                .map(|c| JsMergeConflict { path: c.path, title: c.title, kind: c.kind, field: c.field, ours: c.ours, theirs: c.theirs })
                .collect(),
            issues: r.issues.into_iter().map(issue_to_js).collect(),
        }),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

#[napi(object)]
pub struct JsRecordMergeOutcome {
    pub text: Option<String>,
    pub conflicts: Vec<String>,
}

/// Field-merge one record's base / ours / theirs texts through the sheet at
/// `treeRef` (the merge-driver primitive): canonical text, or the conflicting
/// field paths.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn merge_record_texts(
    env: Env,
    git_dir: String,
    tree_ref: String,
    sheet_name: String,
    config_path: String,
    open_root: String,
    base: Option<String>,
    ours: String,
    theirs: String,
    prefer: Option<String>,
) -> Result<JsRecordMergeOutcome> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    let mut sheet = CoreSheet::open(&ctx, &mut tree, &sheet_name, &config_path, &open_root, "")
        .map_err(|err| raise_core_error(&env, &err))?;
    let prefer = parse_prefer(prefer.as_deref())?;
    match gitsheets_core::merge_record_texts(&mut sheet, base.as_deref(), &ours, &theirs, prefer) {
        Ok(r) => Ok(JsRecordMergeOutcome { text: r.text, conflicts: r.conflicts }),
        Err(err) => Err(raise_core_error(&env, &err)),
    }
}

/// Discover every sheet declared in `<openRoot>/.gitsheets/*.toml` in the tree
/// `treeRef`. Sorted bare names. The `Store` discovery half (`openStore`).
#[napi]
pub fn core_discover_sheets(
    env: Env,
    git_dir: String,
    tree_ref: String,
    open_root: String,
) -> Result<Vec<String>> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree =
        record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    store::discover_sheets(&ctx, &mut tree, &open_root).map_err(|err| raise_core_error(&env, &err))
}

/// Open the sheet whose config blob lives at `configPath` in the tree `treeRef`
/// and discard it — the full open-time validation the core performs
/// (config parse, contract load/compile, template coherence per
/// specs/behaviors/path-templates.md "Template fields must be
/// schema-required") surfaced to the host as typed errors. The host calls it
/// once per distinct config blob from `repo.openSheet`.
#[napi]
pub fn sheet_config_check(
    env: Env,
    git_dir: String,
    tree_ref: String,
    sheet_name: String,
    config_path: String,
    open_root: String,
) -> Result<()> {
    let repo = record::open_repo(&git_dir).map_err(|err| raise_core_error(&env, &err))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree =
        record::resolve_tree(&repo, &tree_ref).map_err(|err| raise_core_error(&env, &err))?;
    CoreSheet::open(&ctx, &mut tree, &sheet_name, &config_path, &open_root, "")
        .map(|_| ())
        .map_err(|err| raise_core_error(&env, &err))
}

/// The `openStore` `config_missing` check: every validator must name a declared
/// sheet. Throws `ConfigError(config_missing)` otherwise.
#[napi]
pub fn core_check_validators(
    env: Env,
    declared: Vec<String>,
    validator_names: Vec<String>,
) -> Result<()> {
    store::check_validators(&declared, &validator_names).map_err(|err| raise_core_error(&env, &err))
}

// ── markdown / mdx content-type codec (markdown-codec-core) ─────────────────────
//
// The frontmatter+body codec, exposed directly so the boundary suite can assert
// byte-level parity with the core. Body NORMALIZATION is native (the embedded
// `dprint-plugin-markdown` formatter — see gitsheets_core::codec module docs), so
// `markdownSerialize` emits normalized bytes unless `normalize: false` is passed.

use gitsheets_core::codec;
use gitsheets_core::config::{FormatConfig, FormatKind};

/// Build a markdown `FormatConfig` for the direct codec entry points. `normalize`
/// drives native body normalization (only meaningful on serialize); parse paths
/// pass `true` but never look at it.
fn markdown_format(body_field: String, title_field: Option<String>, normalize: bool) -> FormatConfig {
    FormatConfig {
        kind: FormatKind::Markdown,
        body: Some(body_field),
        title: title_field,
        normalize,
    }
}

/// Serialize a record to its on-disk markdown bytes (`+++` frontmatter + body),
/// enforcing the title-from-H1 invariant when `titleField` is set. The body is
/// normalized natively by the embedded `dprint-plugin-markdown` formatter unless
/// `normalize` is `false` (then it is framed verbatim). A non-string body or a
/// title that disagrees with the body's (normalized) H1 throws a typed
/// `ValidationError`.
#[napi]
pub fn markdown_serialize(
    env: Env,
    record: JsValue,
    body_field: String,
    title_field: Option<String>,
    normalize: Option<bool>,
) -> Result<String> {
    let cfg = markdown_format(body_field, title_field, normalize.unwrap_or(true));
    codec::serialize(&record.0, &cfg).map_err(|err| raise_core_error(&env, &err))
}

/// Normalize a markdown body with the native `dprint-plugin-markdown` formatter
/// (the pinned aggressive `textWrap: never` config). Deterministic + idempotent.
/// Exposed so the boundary suite can assert the normalizer directly.
#[napi]
pub fn markdown_normalize_body(body: String) -> String {
    codec::normalize_body(&body)
}

/// Parse on-disk markdown bytes into a full record (frontmatter fields + the
/// body under `bodyField`). Mirrors `markdownFormat.parse`.
#[napi]
pub fn markdown_parse(
    env: Env,
    text: String,
    body_field: String,
    title_field: Option<String>,
) -> Result<JsValue> {
    let cfg = markdown_format(body_field, title_field, true);
    codec::parse(&text, &cfg)
        .map(JsValue)
        .map_err(|err| raise_core_error(&env, &err))
}

/// Parse only the frontmatter — the lazy-body path. The body field is absent in
/// the returned record. Mirrors `markdownFormat.parseHeaderOnly`.
#[napi]
pub fn markdown_parse_header_only(
    env: Env,
    text: String,
    body_field: String,
) -> Result<JsValue> {
    let cfg = markdown_format(body_field, None, true);
    codec::parse_header_only(&text, &cfg)
        .map(JsValue)
        .map_err(|err| raise_core_error(&env, &err))
}

/// Extract the first ATX-style H1 from a markdown body, or `null` if absent.
/// Mirrors `extractFirstH1`.
#[napi]
pub fn markdown_extract_h1(body: String) -> Option<String> {
    codec::extract_first_h1(&body)
}

/// Rewrite (or prepend) the first ATX H1 of a markdown body to `title`. Mirrors
/// `rewriteLeadingH1` — the `Sheet.patch` title-reconciliation helper.
#[napi]
pub fn markdown_rewrite_h1(body: String, title: String) -> String {
    codec::rewrite_leading_h1(&body, &title)
}
