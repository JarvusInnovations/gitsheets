//! `gitsheets-py` — the Python (pyo3) binding for [`gitsheets_core`].
//!
//! This crate is the **second** binding over the same Rust core, and its whole
//! reason to exist is to prove the thin-binding model: everything that
//! determines on-disk bytes lives in `gitsheets-core`, so a record written from
//! Python and the same record written from Node produce **byte-identical**
//! trees, blobs, and commits. The binding owns exactly one thing — **marshalling**
//! between Python host objects and the core's TOML-faithful
//! [`Value`](gitsheets_core::Value), with the type-fidelity rules from
//! [`specs/rust-core.md`](../../../specs/rust-core.md):
//!
//! - **Integers** — the core stores `i64`; Python's `int` is arbitrary-precision,
//!   so it maps directly (no 2^53 dance like JS). An inbound `int` outside the
//!   `i64` range TOML permits raises `OverflowError`.
//! - **Floats** — `f64`, kept distinct from integers (`1` and `1.0` differ).
//! - **Datetimes** — all four TOML kinds live in the core; the binding surfaces
//!   them as an aware UTC `datetime.datetime`, mirroring the Node `Date` mapping
//!   (an absolute instant at UTC), with the precise kind retained core-side.
//! - **Tables ↔ `dict`, arrays ↔ `list`, strings/bools** — obvious.
//! - **`None`** — a `None`-valued key is dropped (recursively; the 1.x
//!   `@iarna` semantics), a `None` array element or value itself is rejected.
//!   See `specs/behaviors/normalization.md` ("Null / undefined handling").
//!
//! Errors cross as typed Python exceptions (a `GitsheetsError` hierarchy mirroring
//! the Node `binding.cjs` classes), each carrying `code`/`status`/
//! `gitsheets_class` plus `issues`/`conflicting_paths` payloads.
//!
//! GIL / thread model: pyo3 holds the GIL across each call. The stateful classes
//! ([`CompiledDefinition`], [`CoreTransaction`]) hold a `!Send` boa engine and a
//! `gix::Repository`, so they are declared `unsendable` — pyo3 pins them to their
//! creating thread, which is exactly the thread-confinement the embedded engine
//! and holo-tree's thread-local cache require. The two-phase consumer-validator
//! protocol (`prepare_upsert` → host validates → `stage_upsert`) holds no core
//! borrow across the Python callback: they are separate FFI calls.

use std::collections::HashMap;

use chrono::{Datelike, Timelike};
use gitsheets_core::checks::CompiledChecks;
use gitsheets_core::diff::{MergePatch, PatchOp, PatchValue};
use gitsheets_core::engine::Engine;
use gitsheets_core::index::{MultiIndex, UniqueIndex};
use gitsheets_core::path_template::Template;
use gitsheets_core::query::{self, Filter, FilterPred};
use gitsheets_core::record;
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
use gitsheets_core::sheet::{PrepareOptions, Sheet as CoreSheet, UpsertCandidate};
use gitsheets_core::store;
use gitsheets_core::rollup::{RollupStatus, Stale};
use gitsheets_core::transaction::{Author as CoreAuthor, Transaction, TransactionOptions};
use gitsheets_core::validation::CompiledSchema;
use gitsheets_core::{Datetime, Value};
use indexmap::IndexMap;
use pyo3::create_exception;
use pyo3::exceptions::{PyException, PyOverflowError, PyRuntimeError, PyTypeError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::{PyBool, PyBytes, PyDict, PyFloat, PyInt, PyList, PyString, PyTuple};
use toml::value::{Date as TomlDate, Datetime as TomlDatetime, Offset, Time as TomlTime};

const DEFAULT_EXTENSION: &str = ".toml";

fn extension_of(extension: Option<String>) -> String {
    extension.unwrap_or_else(|| DEFAULT_EXTENSION.to_string())
}

// ── typed exception hierarchy (mirrors binding.cjs) ───────────────────────────

create_exception!(_gitsheets, GitsheetsError, PyException);
create_exception!(_gitsheets, ConfigError, GitsheetsError);
create_exception!(_gitsheets, ValidationError, GitsheetsError);
create_exception!(_gitsheets, TransactionError, GitsheetsError);
create_exception!(_gitsheets, IndexError, GitsheetsError);
create_exception!(_gitsheets, RefError, GitsheetsError);
create_exception!(_gitsheets, PathTemplateError, GitsheetsError);
create_exception!(_gitsheets, NotFoundError, GitsheetsError);
create_exception!(_gitsheets, ContractError, GitsheetsError);
create_exception!(_gitsheets, AggregationError, GitsheetsError);

/// Map a structured core error onto its typed Python exception, attaching the
/// `code`/`status`/`gitsheets_class` discriminants and any `issues` /
/// `conflicting_paths` payloads — the Python analogue of `binding.cjs`'s
/// `mapCoreError` + the napi `throw_structured_error`.
fn raise_core_error(py: Python<'_>, err: &gitsheets_core::Error) -> PyErr {
    let class = err.class().as_str();
    let message = err.message().to_string();
    let pyerr = match class {
        "ConfigError" => ConfigError::new_err(message),
        "ValidationError" => ValidationError::new_err(message),
        "TransactionError" => TransactionError::new_err(message),
        "IndexError" => IndexError::new_err(message),
        "RefError" => RefError::new_err(message),
        "PathTemplateError" => PathTemplateError::new_err(message),
        "NotFoundError" => NotFoundError::new_err(message),
        "ContractError" => ContractError::new_err(message),
        "AggregationError" => AggregationError::new_err(message),
        _ => GitsheetsError::new_err(message),
    };
    let value = pyerr.value(py);
    let _ = value.setattr("code", err.code());
    let _ = value.setattr("status", err.status());
    let _ = value.setattr("gitsheets_class", class);

    let issues = err.issues();
    if !issues.is_empty() {
        let list = PyList::empty(py);
        for issue in issues {
            let d = PyDict::new(py);
            let _ = d.set_item("path", issue.path.clone());
            let _ = d.set_item("message", issue.message.clone());
            let _ = d.set_item("source", issue.source.as_str());
            let _ = d.set_item("schema_path", issue.schema_path.clone());
            let _ = d.set_item("code", issue.code.clone());
            let _ = d.set_item("contract", issue.contract.clone());
            let _ = d.set_item("record", issue.record.clone());
            if let Some(t) = &issue.title {
                let _ = d.set_item("title", t);
            }
            if let Some(r) = &issue.reference {
                let _ = d.set_item("sheet", r.sheet.clone());
                let _ = d.set_item("target", r.target.clone());
                if let Some(src) = &r.target_source {
                    let _ = d.set_item("target_source", src.clone());
                }
                let _ = d.set_item("value", r.value.clone());
            }
            let _ = list.append(d);
        }
        let _ = value.setattr("issues", list);
    }
    let paths = err.conflicting_paths();
    if !paths.is_empty() {
        let _ = value.setattr("conflicting_paths", paths.to_vec());
    }
    if let Some(contract) = err.contract() {
        let _ = value.setattr("contract", contract);
    }
    if let Some((expected, actual)) = err.tip() {
        let _ = value.setattr("expected", expected);
        let _ = value.setattr("actual", actual);
    }
    if let Some((sheet, aggregate, partition)) = err.aggregation() {
        let _ = value.setattr("sheet", sheet);
        let _ = value.setattr("aggregate", aggregate);
        let _ = value.setattr("partition", partition);
    }
    pyerr
}

// ── core Value <-> Python marshalling ─────────────────────────────────────────

/// Is this object a `datetime.datetime`? Detected by `isinstance` against the
/// runtime `datetime` class (abi3-safe — no datetime C-API needed).
fn is_py_datetime(obj: &Bound<'_, PyAny>) -> PyResult<bool> {
    let cls = obj.py().import("datetime")?.getattr("datetime")?;
    obj.is_instance(&cls)
}

/// Whether `record` states `None` for a content-typed sheet's body field: "no
/// body", which needs no opt-in (specs/behaviors/content-types.md "Upsert with
/// a body-less record"). The marshal drops the key, so it is read here.
fn has_null_body(sheet: &CoreSheet, record: &Bound<'_, PyAny>) -> PyResult<bool> {
    let (Some(field), Ok(dict)) = (&sheet.config().format.body, record.cast::<PyDict>()) else {
        return Ok(false);
    };
    Ok(dict.get_item(field)?.is_some_and(|v| v.is_none()))
}

/// Marshal a Python object into a core [`Value`] with full type fidelity. The
/// type order matters: `bool` is a subclass of `int` in Python, so it is checked
/// first.
fn py_to_value(obj: &Bound<'_, PyAny>) -> PyResult<Value> {
    if let Ok(b) = obj.cast::<PyBool>() {
        return Ok(Value::Boolean(b.is_true()));
    }
    if obj.cast::<PyInt>().is_ok() {
        let v: i64 = obj.extract().map_err(|_| {
            PyOverflowError::new_err("integer is outside the i64 range TOML permits")
        })?;
        return Ok(Value::Integer(v));
    }
    if let Ok(f) = obj.cast::<PyFloat>() {
        return Ok(Value::Float(f.value()));
    }
    if let Ok(s) = obj.cast::<PyString>() {
        return Ok(Value::String(s.extract::<String>()?));
    }
    if is_py_datetime(obj)? {
        return Ok(Value::Datetime(py_datetime_to_core(obj)?));
    }
    if let Ok(d) = obj.cast::<PyDict>() {
        let mut map = IndexMap::new();
        for (k, v) in d.iter() {
            // A None-valued *key* is dropped, recursively — TOML has no null,
            // so a cleared optional field IS an absent key (the 1.x @iarna
            // drop semantics). specs/behaviors/normalization.md, rule 1.
            if v.is_none() {
                continue;
            }
            let key: String = k
                .extract()
                .map_err(|_| PyTypeError::new_err("table (dict) keys must be strings"))?;
            map.insert(key, py_to_value(&v)?);
        }
        return Ok(Value::Table(map));
    }
    if let Ok(l) = obj.cast::<PyList>() {
        let mut items = Vec::with_capacity(l.len());
        for (i, item) in l.iter().enumerate() {
            // A None *element* is rejected — dropping it would shift the rest
            // of the array. specs/behaviors/normalization.md, rule 2.
            if item.is_none() {
                return Err(PyValueError::new_err(
                    gitsheets_core::null_array_element_msg("None", i),
                ));
            }
            items.push(py_to_value(&item)?);
        }
        return Ok(Value::Array(items));
    }
    if let Ok(t) = obj.cast::<PyTuple>() {
        let mut items = Vec::with_capacity(t.len());
        for (i, item) in t.iter().enumerate() {
            if item.is_none() {
                return Err(PyValueError::new_err(
                    gitsheets_core::null_array_element_msg("None", i),
                ));
            }
            items.push(py_to_value(&item)?);
        }
        return Ok(Value::Array(items));
    }
    // A None *value itself* (a whole record, a scalar position) —
    // specs/behaviors/normalization.md, rule 3.
    if obj.is_none() {
        return Err(PyValueError::new_err(gitsheets_core::null_value_msg(
            "None",
        )));
    }
    let type_name = obj.get_type().name()?.to_string();
    Err(PyTypeError::new_err(format!(
        "cannot marshal Python value of type {type_name} to a TOML value"
    )))
}

/// Marshal a core [`Value`] back to a Python object.
fn value_to_py<'py>(py: Python<'py>, value: Value) -> PyResult<Bound<'py, PyAny>> {
    Ok(match value {
        Value::String(s) => s.into_pyobject(py)?.into_any(),
        Value::Boolean(b) => b.into_pyobject(py)?.to_owned().into_any(),
        Value::Integer(i) => i.into_pyobject(py)?.into_any(),
        Value::Float(f) => f.into_pyobject(py)?.into_any(),
        Value::Datetime(dt) => core_datetime_to_py(py, &dt)?,
        Value::Array(items) => {
            let list = PyList::empty(py);
            for item in items {
                list.append(value_to_py(py, item)?)?;
            }
            list.into_any()
        }
        Value::Table(map) => {
            let dict = PyDict::new(py);
            for (k, v) in map {
                dict.set_item(k, value_to_py(py, v)?)?;
            }
            dict.into_any()
        }
    })
}

fn opt_value_to_py<'py>(py: Python<'py>, value: Option<Value>) -> PyResult<Bound<'py, PyAny>> {
    match value {
        Some(v) => value_to_py(py, v),
        None => Ok(py.None().into_bound(py)),
    }
}

/// Marshal an iterable of Python records into a `Vec<Value>` (one FFI crossing
/// for the whole batch).
fn py_records_to_values(obj: &Bound<'_, PyAny>) -> PyResult<Vec<Value>> {
    let mut out = Vec::new();
    for item in obj.try_iter()? {
        out.push(py_to_value(&item?)?);
    }
    Ok(out)
}

// ── datetime <-> Python datetime bridge (host-surface concern) ────────────────

/// Build an offset-datetime (UTC `Z`) core datetime from epoch milliseconds —
/// byte-identical to the napi `unix_millis_to_datetime`, so a Python `datetime`
/// and a JS `Date` at the same instant produce the same core value.
fn unix_millis_to_datetime(ms: i64) -> PyResult<Datetime> {
    let dt = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .ok_or_else(|| PyValueError::new_err(format!("datetime {ms} ms is out of range")))?;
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

/// Epoch milliseconds for any of the four datetime kinds — byte-identical to the
/// napi `datetime_to_unix_millis` (local kinds projected to UTC for the surface;
/// the core retains the precise kind for re-serialization).
fn datetime_to_unix_millis(dt: &Datetime) -> PyResult<i64> {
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
            .ok_or_else(|| PyValueError::new_err("datetime has an invalid date"))?;
    let naive_time = chrono::NaiveTime::from_hms_nano_opt(
        time.hour as u32,
        time.minute as u32,
        time.second as u32,
        time.nanosecond,
    )
    .ok_or_else(|| PyValueError::new_err("datetime has an invalid time"))?;
    let naive = chrono::NaiveDateTime::new(naive_date, naive_time);
    let offset_minutes: i64 = match offset {
        Some(Offset::Z) => 0,
        Some(Offset::Custom { minutes }) => minutes as i64,
        None => 0,
    };
    Ok(naive.and_utc().timestamp_millis() - offset_minutes * 60_000)
}

/// Convert a Python `datetime.datetime` to a core datetime. Aware datetimes are
/// converted to UTC; naive ones are interpreted as UTC (matching the Node
/// `Date`-as-instant projection). The instant funnels through the same
/// epoch-millis bridge as napi, so the resulting core value is byte-identical.
fn py_datetime_to_core(obj: &Bound<'_, PyAny>) -> PyResult<Datetime> {
    let py = obj.py();
    let utc = py.import("datetime")?.getattr("timezone")?.getattr("utc")?;
    let tzinfo = obj.getattr("tzinfo")?;
    let norm = if tzinfo.is_none() {
        obj.clone()
    } else {
        obj.call_method1("astimezone", (utc,))?
    };
    let year: i32 = norm.getattr("year")?.extract()?;
    let month: u32 = norm.getattr("month")?.extract()?;
    let day: u32 = norm.getattr("day")?.extract()?;
    let hour: u32 = norm.getattr("hour")?.extract()?;
    let minute: u32 = norm.getattr("minute")?.extract()?;
    let second: u32 = norm.getattr("second")?.extract()?;
    let micro: u32 = norm.getattr("microsecond")?.extract()?;
    let date = chrono::NaiveDate::from_ymd_opt(year, month, day)
        .ok_or_else(|| PyValueError::new_err("datetime has an invalid date"))?;
    let time = chrono::NaiveTime::from_hms_micro_opt(hour, minute, second, micro)
        .ok_or_else(|| PyValueError::new_err("datetime has an invalid time"))?;
    let ms = chrono::NaiveDateTime::new(date, time).and_utc().timestamp_millis();
    unix_millis_to_datetime(ms)
}

/// Build an aware UTC Python `datetime.datetime` from a core datetime, mirroring
/// the napi `Date` projection (the absolute instant at UTC).
fn core_datetime_to_py<'py>(py: Python<'py>, dt: &Datetime) -> PyResult<Bound<'py, PyAny>> {
    let ms = datetime_to_unix_millis(dt)?;
    let cdt = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .ok_or_else(|| PyValueError::new_err("datetime is out of range"))?;
    let dt_mod = py.import("datetime")?;
    let utc = dt_mod.getattr("timezone")?.getattr("utc")?;
    let cls = dt_mod.getattr("datetime")?;
    let micro = cdt.nanosecond() / 1000;
    let args = (
        cdt.year(),
        cdt.month(),
        cdt.day(),
        cdt.hour(),
        cdt.minute(),
        cdt.second(),
        micro,
        utc,
    );
    cls.call1(args)
}

// ── marshalling round-trip + canonical bytes-authority (batch-first) ──────────

/// Round-trip a batch of records through the core, preserving full type
/// fidelity. The whole list crosses the FFI once.
#[pyfunction]
fn roundtrip<'py>(py: Python<'py>, records: &Bound<'py, PyAny>) -> PyResult<Bound<'py, PyList>> {
    let core = py_records_to_values(records)?;
    let out = PyList::empty(py);
    for v in gitsheets_core::echo_batch(core) {
        out.append(value_to_py(py, v)?)?;
    }
    Ok(out)
}

/// Parse a batch of TOML documents into records with full type fidelity.
#[pyfunction]
fn parse_records<'py>(py: Python<'py>, documents: Vec<String>) -> PyResult<Bound<'py, PyList>> {
    match gitsheets_core::parse_batch(documents) {
        Ok(values) => {
            let out = PyList::empty(py);
            for v in values {
                out.append(value_to_py(py, v)?)?;
            }
            Ok(out)
        }
        Err(err) => Err(raise_core_error(py, &err)),
    }
}

/// Serialize a batch of records to their canonical TOML bytes in one call.
#[pyfunction]
fn serialize_records(py: Python<'_>, records: &Bound<'_, PyAny>) -> PyResult<Vec<String>> {
    let values = py_records_to_values(records)?;
    gitsheets_core::serialize_batch(&values).map_err(|err| raise_core_error(py, &err))
}

// ── definition logic: path templates, validation, embedded engine ────────────

/// Render a path template against a batch of records (the template + its embedded
/// snippets compiled once, reused across the batch).
#[pyfunction]
fn render_paths_batch(
    py: Python<'_>,
    template: String,
    records: &Bound<'_, PyAny>,
) -> PyResult<Vec<String>> {
    let values = py_records_to_values(records)?;
    let mut engine = Engine::new().map_err(|err| raise_core_error(py, &err))?;
    let compiled = Template::compile(&template, &mut engine).map_err(|e| raise_core_error(py, &e))?;
    let mut out = Vec::with_capacity(values.len());
    for record in &values {
        out.push(
            compiled
                .render(record, &mut engine)
                .map_err(|e| raise_core_error(py, &e))?,
        );
    }
    Ok(out)
}

/// Validate a batch of records against a JSON Schema (compiled once). Returns the
/// issues per record (an empty inner list ⇒ valid).
///
/// `git_dir`, `tree_ref` and `config_path` say where the schema was read from,
/// so its file `$ref`s resolve (specs/behaviors/validation.md "Schema files");
/// pass all three or none.
///
/// `checks` is a list of `{name, expr, message?}` dicts, the
/// `[[gitsheet.checks]]` form, run on each record the schema passes
/// (specs/behaviors/checks.md).
#[pyfunction]
#[pyo3(signature = (schema, records, *, git_dir=None, tree_ref=None, config_path=None, checks=None))]
fn validate_batch<'py>(
    py: Python<'py>,
    schema: &Bound<'py, PyAny>,
    records: &Bound<'py, PyAny>,
    git_dir: Option<String>,
    tree_ref: Option<String>,
    config_path: Option<String>,
    checks: Option<Bound<'py, PyAny>>,
) -> PyResult<Bound<'py, PyList>> {
    let schema_val = py_to_value(schema)?;
    let values = py_records_to_values(records)?;
    let compiled = match (git_dir, tree_ref, config_path) {
        (None, None, None) => CompiledSchema::compile(&schema_val),
        (Some(g), Some(t), Some(c)) => CompiledSchema::compile_at(tree_cache(), &g, &t, &c, &schema_val),
        _ => {
            return Err(PyTypeError::new_err(
                "validate_batch: pass git_dir, tree_ref and config_path together, or none of them",
            ))
        }
    }
    .map_err(|e| raise_core_error(py, &e))?;
    let mut checks = match checks {
        None => None,
        Some(list) => {
            let mut engine = Engine::new().map_err(|e| raise_core_error(py, &e))?;
            let compiled = CompiledChecks::from_list(&py_to_value(&list)?, &mut engine)
                .map_err(|e| raise_core_error(py, &e))?;
            Some((compiled, engine))
        }
    };
    let out = PyList::empty(py);
    for record in &values {
        let mut found = compiled.validate(record);
        if let (true, Some((checks, engine))) = (found.is_empty(), checks.as_mut()) {
            found = checks.run(record, engine);
        }
        let issues = PyList::empty(py);
        for issue in found {
            let d = PyDict::new(py);
            d.set_item("path", issue.path)?;
            d.set_item("message", issue.message)?;
            d.set_item("source", issue.source.as_str())?;
            d.set_item("schema_path", issue.schema_path)?;
            d.set_item("code", issue.code)?;
            d.set_item("contract", issue.contract)?;
            issues.append(d)?;
        }
        out.append(issues)?;
    }
    Ok(out)
}

/// The contract identity primitive (specs/behaviors/contracts.md "Canonical
/// form" / "Contract identity"): canonicalize `input` → SHA-256 hex of the
/// canonical TOML bytes. `input` is either already-parsed data (a Python
/// object) or a `str`, in which case `format` says how to parse it (`"json"`
/// or `"toml"` — required for a string input). The minimal Python surface
/// over `gitsheets_core::contract::canonical_contract_hash`.
#[pyfunction]
#[pyo3(signature = (input, *, format=None))]
fn canonical_contract_hash(
    py: Python<'_>,
    input: &Bound<'_, PyAny>,
    format: Option<&str>,
) -> PyResult<String> {
    let core_input = if let Ok(text) = input.extract::<String>() {
        match format {
            Some("json") => gitsheets_core::ContractHashInput::Json(text),
            Some("toml") => gitsheets_core::ContractHashInput::Toml(text),
            Some(other) => {
                return Err(PyValueError::new_err(format!(
                    "canonical_contract_hash: unknown format {other:?} — expected 'json' or 'toml'"
                )))
            }
            None => {
                return Err(PyValueError::new_err(
                    "canonical_contract_hash: pass format='json'|'toml' when input is a str",
                ))
            }
        }
    } else {
        gitsheets_core::ContractHashInput::Data(py_to_value(input)?)
    };
    gitsheets_core::canonical_contract_hash(core_input).map_err(|err| raise_core_error(py, &err))
}

/// Consumer-side contract verification — the two-rung ladder behind Node's
/// `openSheet(name, { contract })`, in this binding's batch-first shape
/// (specs/behaviors/contracts.md "Consumer verification",
/// specs/api/python-binding.md "Contracts"). Opens `sheet` read-only against
/// `tree_ref` (config read + effective-schema compile, same as any other
/// read) — defaulting `config_path` to `<root>/.gitsheets/<sheet>.toml` when
/// omitted, mirroring `Repository.openSheet`'s default — then verifies it
/// against `document`: parsed data (a `dict`), or text with an explicit
/// `format` (`'json'` | `'toml'`, no auto-detection — matching
/// `canonical_contract_hash`). Returns the conformance report as a dict
/// (`name`, `rung`, `conforming`, `issues`, `tree`). Modes: `'verify'` (rung
/// 1, fall back to rung 2 — the default), `'declared'` (rung 1 only, never
/// reads records), `'structural'` (rung 2 only — pure duck typing, ignores
/// `implements`). A verification failure (both rungs missed, or the
/// attempted rung missed in `declared`/`structural` mode) raises
/// `ContractError('contract_unsatisfied')` with the per-record issues
/// attached (`record`/`contract` keys alongside the usual
/// `path`/`message`/`source` — the same shape `ValidationError.issues`
/// carries).
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, sheet, document, format=None, mode="verify", config_path=None, root=".", prefix=""))]
#[allow(clippy::too_many_arguments)]
fn verify_sheet_contract<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    sheet: String,
    document: &Bound<'py, PyAny>,
    format: Option<&str>,
    mode: &str,
    config_path: Option<String>,
    root: &str,
    prefix: &str,
) -> PyResult<Bound<'py, PyDict>> {
    let core_input = if let Ok(text) = document.extract::<String>() {
        match format {
            Some("json") => gitsheets_core::ContractHashInput::Json(text),
            Some("toml") => gitsheets_core::ContractHashInput::Toml(text),
            Some(other) => {
                return Err(PyValueError::new_err(format!(
                    "verify_sheet_contract: unknown format {other:?} — expected 'json' or 'toml'"
                )))
            }
            None => {
                return Err(PyValueError::new_err(
                    "verify_sheet_contract: pass format='json'|'toml' when document is a str",
                ))
            }
        }
    } else {
        gitsheets_core::ContractHashInput::Data(py_to_value(document)?)
    };

    let verify_mode = match mode {
        "verify" => gitsheets_core::VerifyMode::Verify,
        "declared" => gitsheets_core::VerifyMode::Declared,
        "structural" => gitsheets_core::VerifyMode::Structural,
        other => {
            return Err(PyValueError::new_err(format!(
                "verify_sheet_contract: unknown mode {other:?} — expected 'verify', 'declared', or 'structural'"
            )))
        }
    };

    // Default config_path mirrors `Repository.openSheet`'s
    // `joinTreePath(root, '.gitsheets', \`${name}.toml\`)`.
    let resolved_config_path = config_path.unwrap_or_else(|| {
        gitsheets_core::sheet::join_path(&[root, ".gitsheets", &format!("{sheet}.toml")])
    });

    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    let core_sheet = CoreSheet::open(&ctx, &mut tree, &sheet, &resolved_config_path, root, prefix)
        .map_err(|e| raise_core_error(py, &e))?;

    match gitsheets_core::verify_sheet_contract(
        &ctx,
        &mut tree,
        root,
        &core_sheet,
        core_input,
        verify_mode,
    ) {
        Ok(report) => {
            let d = PyDict::new(py);
            d.set_item("name", report.name)?;
            d.set_item("rung", report.rung.as_str())?;
            d.set_item("conforming", report.conforming)?;
            let issues = PyList::empty(py);
            for issue in report.issues {
                let id = PyDict::new(py);
                id.set_item("path", issue.path)?;
                id.set_item("message", issue.message)?;
                id.set_item("source", issue.source.as_str())?;
                id.set_item("schema_path", issue.schema_path)?;
                id.set_item("code", issue.code)?;
                id.set_item("contract", issue.contract)?;
                id.set_item("record", issue.record)?;
                if let Some(t) = issue.title {
                    id.set_item("title", t)?;
                }
                issues.append(id)?;
            }
            d.set_item("issues", issues)?;
            d.set_item("tree", tree_ref)?;
            Ok(d)
        }
        Err(err) => Err(raise_core_error(py, &err)),
    }
}

/// Compile a raw-JS sort comparator (`rule`, the body of `(a, b) => { … }`) and
/// run it once against `a`/`b` in the **core's** boa engine — so Python's result
/// matches Node's for the identical snippet.
#[pyfunction]
fn run_comparator(
    py: Python<'_>,
    rule: String,
    a: &Bound<'_, PyAny>,
    b: &Bound<'_, PyAny>,
) -> PyResult<f64> {
    let a_val = py_to_value(a)?;
    let b_val = py_to_value(b)?;
    let mut engine = Engine::new().map_err(|err| raise_core_error(py, &err))?;
    let wrapped = format!("(a, b) => {{ {rule} }}");
    let handle = engine.compile(&wrapped).map_err(|e| raise_core_error(py, &e))?;
    let result = engine
        .call(handle, &[a_val, b_val])
        .map_err(|e| PyRuntimeError::new_err(format!("{e:?}")))?;
    engine.to_number(&result).map_err(|e| raise_core_error(py, &e))
}

/// A compiled sheet definition: the embedded engine plus the path template (and
/// optional raw-JS sort comparator), compiled once and reused. Holds a `!Send`
/// boa context → `unsendable` (pinned to its creating thread).
#[pyclass(unsendable)]
struct CompiledDefinition {
    engine: Engine,
    template: Template,
    sort_handle: Option<usize>,
}

#[pymethods]
impl CompiledDefinition {
    #[new]
    #[pyo3(signature = (path_template, sort_rule=None))]
    fn new(py: Python<'_>, path_template: String, sort_rule: Option<String>) -> PyResult<Self> {
        let mut engine = Engine::new().map_err(|err| raise_core_error(py, &err))?;
        let template =
            Template::compile(&path_template, &mut engine).map_err(|e| raise_core_error(py, &e))?;
        let sort_handle = match sort_rule {
            Some(rule) => {
                let wrapped = format!("(a, b) => {{ {rule} }}");
                Some(engine.compile(&wrapped).map_err(|e| raise_core_error(py, &e))?)
            }
            None => None,
        };
        Ok(CompiledDefinition {
            engine,
            template,
            sort_handle,
        })
    }

    fn render_path(&mut self, py: Python<'_>, record: &Bound<'_, PyAny>) -> PyResult<String> {
        let value = py_to_value(record)?;
        self.template
            .render(&value, &mut self.engine)
            .map_err(|e| raise_core_error(py, &e))
    }

    fn compare(&mut self, a: &Bound<'_, PyAny>, b: &Bound<'_, PyAny>) -> PyResult<f64> {
        let handle = self
            .sort_handle
            .ok_or_else(|| PyValueError::new_err("definition has no sort rule"))?;
        let a_val = py_to_value(a)?;
        let b_val = py_to_value(b)?;
        let result = self
            .engine
            .call(handle, &[a_val, b_val])
            .map_err(|e| PyRuntimeError::new_err(format!("{e:?}")))?;
        self.engine
            .to_number(&result)
            .map_err(|e| PyRuntimeError::new_err(e.message().to_string()))
    }

    fn snippet_count(&self) -> u32 {
        self.engine.snippet_count() as u32
    }
}

// ── record CRUD + diff/patch over the holo-tree substrate (batch-first) ───────

/// Read a batch of records by path. Each result is the record (a `dict` with full
/// TOML type fidelity) or `None` when no blob lives at that path.
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, base, paths, extension=None))]
fn record_read<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    base: String,
    paths: Vec<String>,
    extension: Option<String>,
) -> PyResult<Bound<'py, PyList>> {
    let ext = extension_of(extension);
    match record::read_records_at_ref(&git_dir, &tree_ref, &base, &paths, &ext) {
        Ok(values) => {
            let out = PyList::empty(py);
            for v in values {
                out.append(opt_value_to_py(py, v)?)?;
            }
            Ok(out)
        }
        Err(err) => Err(raise_core_error(py, &err)),
    }
}

/// A blob read by `tree_ref:path` as `{"hash", "content"}` (bytes), or `None`
/// when nothing — or a subtree — lives at `path`. Backs sheet-config loading
/// and lazy-body hydration without a `git cat-file` subprocess (spec:
/// `rust-core.md` "Blob reads").
#[pyfunction]
fn tree_read_blob<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    path: String,
) -> PyResult<Option<Bound<'py, PyDict>>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    match record::read_blob_entry(&ctx, &mut tree, &path) {
        Ok(Some((hash, bytes))) => {
            let d = PyDict::new(py);
            d.set_item("hash", hash)?;
            d.set_item("content", PyBytes::new(py, &bytes))?;
            Ok(Some(d))
        }
        Ok(None) => Ok(None),
        Err(err) => Err(raise_core_error(py, &err)),
    }
}

/// The object id of the blob at `tree_ref:path`, or `None` when absent or not
/// a blob — the hash-only lookup.
#[pyfunction]
fn tree_entry_hash(py: Python<'_>, git_dir: String, tree_ref: String, path: String) -> PyResult<Option<String>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    match record::tree_entry_hash(&ctx, &mut tree, &path) {
        Ok(hash) => Ok(hash.map(|h| h.to_string())),
        Err(err) => Err(raise_core_error(py, &err)),
    }
}

/// A blob's bytes by object id, or `None` when no object has that id.
#[pyfunction]
fn blob_read<'py>(py: Python<'py>, git_dir: String, hash: String) -> PyResult<Option<Bound<'py, PyBytes>>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    match record::read_blob_by_hash(&repo, &hash) {
        Ok(bytes) => Ok(bytes.map(|b| PyBytes::new(py, &b))),
        Err(err) => Err(raise_core_error(py, &err)),
    }
}

/// The object header for `hash` as `{"kind", "size"}`, or `None` when no object
/// has that id — read without inflating the object.
#[pyfunction]
fn blob_header<'py>(py: Python<'py>, git_dir: String, hash: String) -> PyResult<Option<Bound<'py, PyDict>>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    match record::blob_header(&repo, &hash) {
        Ok(Some((kind, size))) => {
            let d = PyDict::new(py);
            d.set_item("kind", kind)?;
            d.set_item("size", size)?;
            Ok(Some(d))
        }
        Ok(None) => Ok(None),
        Err(err) => Err(raise_core_error(py, &err)),
    }
}

/// The object-database half of `repo.sync()` (specs/behaviors/push-sync.md
/// "Sync"): classify `branch` against `remote_ref` and move it. Returns a dict
/// `{outcome, old_commit, new_commit, ahead, behind, conflict_commit, conflict_branch}`.
#[pyfunction]
#[pyo3(signature = (git_dir, branch, remote_ref, time_seconds, offset_minutes=0, on_conflict="fail", conflict_branch_prefix=None, committer=None))]
#[allow(clippy::too_many_arguments)]
fn sync_branch<'py>(
    py: Python<'py>,
    git_dir: String,
    branch: String,
    remote_ref: String,
    time_seconds: i64,
    offset_minutes: i32,
    on_conflict: &str,
    conflict_branch_prefix: Option<String>,
    committer: Option<(String, String)>,
) -> PyResult<Bound<'py, PyDict>> {
    let policy = match on_conflict {
        "fail" => gitsheets_core::ConflictPolicy::Fail,
        "preserve-branch" => gitsheets_core::ConflictPolicy::PreserveBranch {
            prefix: conflict_branch_prefix.unwrap_or_else(|| "conflicts/".to_string()),
        },
        other => {
            return Err(PyValueError::new_err(format!(
                "sync_branch: unknown on_conflict {other:?} — expected 'fail' or 'preserve-branch'"
            )))
        }
    };
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let opts = gitsheets_core::SyncOptions {
        branch,
        remote_ref,
        on_conflict: policy,
        committer: committer.map(|(name, email)| CoreAuthor { name, email }),
        time_seconds,
        offset_minutes,
    };
    let r = gitsheets_core::sync_branch(&repo, &opts).map_err(|e| raise_core_error(py, &e))?;
    let d = PyDict::new(py);
    d.set_item("outcome", r.outcome.as_str())?;
    d.set_item("old_commit", r.old_commit)?;
    d.set_item("new_commit", r.new_commit)?;
    d.set_item("ahead", r.ahead)?;
    d.set_item("behind", r.behind)?;
    d.set_item("conflict_commit", r.conflict_commit)?;
    d.set_item("conflict_branch", r.conflict_branch)?;
    Ok(d)
}

/// A core `ValidationIssue` as the dict shape `ValidationError.issues` uses.
fn issue_to_py<'py>(
    py: Python<'py>,
    issue: gitsheets_core::ValidationIssue,
) -> PyResult<Bound<'py, PyDict>> {
    let d = PyDict::new(py);
    d.set_item("path", issue.path)?;
    d.set_item("message", issue.message)?;
    d.set_item("source", issue.source.as_str())?;
    d.set_item("schema_path", issue.schema_path)?;
    d.set_item("code", issue.code)?;
    d.set_item("contract", issue.contract)?;
    d.set_item("record", issue.record)?;
    if let Some(t) = issue.title {
        d.set_item("title", t)?;
    }
    if let Some(r) = issue.reference {
        d.set_item("sheet", r.sheet)?;
        d.set_item("target", r.target)?;
        if let Some(src) = r.target_source {
            d.set_item("target_source", src)?;
        }
        d.set_item("value", r.value)?;
    }
    Ok(d)
}

/// Sheet-aware merge of `theirs` into `ours` (specs/behaviors/merge.md). Returns
/// `{outcome, ours_commit, theirs_commit, base, tree, commit, merged_records,
/// conflicts, issues}`. `trailers` (a list of `(key, value)`) and
/// `fast_forward=False` shape the merge commit ("Merge commits"); a merge that
/// would dangle a reference raises `ValidationError` (`reference_unresolved`),
/// and a dry run returns those issues instead.
#[pyfunction]
#[pyo3(signature = (git_dir, ours, theirs, time_seconds, offset_minutes=0, open_root=".", prefer="fail", commit=true, message=None, author=None, committer=None, trailers=None, fast_forward=true))]
#[allow(clippy::too_many_arguments)]
fn merge_sheets<'py>(
    py: Python<'py>,
    git_dir: String,
    ours: String,
    theirs: String,
    time_seconds: i64,
    offset_minutes: i32,
    open_root: &str,
    prefer: &str,
    commit: bool,
    message: Option<String>,
    author: Option<(String, String)>,
    committer: Option<(String, String)>,
    trailers: Option<Vec<(String, String)>>,
    fast_forward: bool,
) -> PyResult<Bound<'py, PyDict>> {
    let prefer = gitsheets_core::Prefer::parse(prefer)
        .ok_or_else(|| PyValueError::new_err(format!("merge_sheets: unknown prefer {prefer:?} — expected 'fail', 'ours', or 'theirs'")))?;
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let opts = gitsheets_core::MergeOptions {
        ours,
        theirs,
        open_root: open_root.to_string(),
        prefer,
        commit,
        message,
        trailers: trailers.unwrap_or_default(),
        fast_forward,
        author: author.map(|(name, email)| CoreAuthor { name, email }),
        committer: committer.map(|(name, email)| CoreAuthor { name, email }),
        time_seconds,
        offset_minutes,
    };
    let r = gitsheets_core::merge_sheets(&repo, &opts).map_err(|e| raise_core_error(py, &e))?;
    let d = PyDict::new(py);
    d.set_item("outcome", r.outcome.as_str())?;
    d.set_item("ours_commit", r.ours_commit)?;
    d.set_item("theirs_commit", r.theirs_commit)?;
    d.set_item("base", r.base)?;
    d.set_item("tree", r.tree)?;
    d.set_item("commit", r.commit)?;
    d.set_item("merged_records", r.merged_records)?;
    let conflicts = PyList::empty(py);
    for c in r.conflicts {
        let cd = PyDict::new(py);
        cd.set_item("path", c.path)?;
        if let Some(t) = c.title {
            cd.set_item("title", t)?;
        }
        cd.set_item("kind", c.kind)?;
        cd.set_item("field", c.field)?;
        cd.set_item("ours", c.ours)?;
        cd.set_item("theirs", c.theirs)?;
        conflicts.append(cd)?;
    }
    d.set_item("conflicts", conflicts)?;
    let issues = PyList::empty(py);
    for issue in r.issues {
        issues.append(issue_to_py(py, issue)?)?;
    }
    d.set_item("issues", issues)?;
    Ok(d)
}

/// Field-merge one record's base / ours / theirs texts through the sheet at
/// `tree_ref` (the merge-driver primitive). Returns `{"text", "conflicts"}`.
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, sheet_name, config_path, open_root, base, ours, theirs, prefer="fail"))]
#[allow(clippy::too_many_arguments)]
fn merge_record_texts<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    sheet_name: String,
    config_path: String,
    open_root: String,
    base: Option<String>,
    ours: String,
    theirs: String,
    prefer: &str,
) -> PyResult<Bound<'py, PyDict>> {
    let prefer = gitsheets_core::Prefer::parse(prefer)
        .ok_or_else(|| PyValueError::new_err(format!("merge_record_texts: unknown prefer {prefer:?}")))?;
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let cache = TreeCache::new();
    let ctx = Context::new(&repo, &cache);
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    let mut sheet = CoreSheet::open(&ctx, &mut tree, &sheet_name, &config_path, &open_root, "")
        .map_err(|e| raise_core_error(py, &e))?;
    let r = gitsheets_core::merge_record_texts(&mut sheet, base.as_deref(), &ours, &theirs, prefer)
        .map_err(|e| raise_core_error(py, &e))?;
    let d = PyDict::new(py);
    d.set_item("text", r.text)?;
    d.set_item("conflicts", r.conflicts)?;
    Ok(d)
}

/// The direct entries of the tree at `tree_ref:path` as
/// `[{"name", "type", "mode", "hash"}]`, or `None` when nothing (or a blob)
/// is at `path`.
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, path="."))]
fn tree_list<'py>(py: Python<'py>, git_dir: String, tree_ref: String, path: &str) -> PyResult<Option<Bound<'py, PyList>>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let cache = TreeCache::new();
    let ctx = Context::new(&repo, &cache);
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    let Some(entries) = record::list_tree(&ctx, &mut tree, path).map_err(|e| raise_core_error(py, &e))? else {
        return Ok(None);
    };
    let out = PyList::empty(py);
    for e in entries {
        let d = PyDict::new(py);
        d.set_item("name", e.name)?;
        d.set_item("type", e.kind)?;
        d.set_item("mode", e.mode)?;
        d.set_item("hash", e.hash)?;
        out.append(d)?;
    }
    Ok(Some(out))
}

/// Point the lightweight tag `refs/tags/<name>` at `target` (default `HEAD`);
/// refuses an existing tag unless `force`. Returns the tagged object id.
#[pyfunction]
#[pyo3(signature = (git_dir, name, target="HEAD", force=false))]
fn tag_set(py: Python<'_>, git_dir: String, name: String, target: &str, force: bool) -> PyResult<String> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    record::set_tag(&repo, &name, target, force).map_err(|e| raise_core_error(py, &e))
}

/// One commit as a dict (specs/behaviors/transactions.md "Reading a commit
/// back"): `hash`, `tree`, `parents` as a list of hashes, `author` /
/// `committer` as `{name, email, date}`, `subject`, `body`, `trailers` as
/// `[{key, value}]`.
#[pyfunction]
fn commit_read<'py>(py: Python<'py>, git_dir: String, rev: String) -> PyResult<Bound<'py, PyDict>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let info = gitsheets_core::history::commit_info(&repo, &rev).map_err(|e| raise_core_error(py, &e))?;
    let d = PyDict::new(py);
    d.set_item("hash", info.hash)?;
    d.set_item("tree", info.tree)?;
    d.set_item("parents", info.parents)?;
    for (key, sig) in [("author", info.author), ("committer", info.committer)] {
        let s = PyDict::new(py);
        s.set_item("name", sig.name)?;
        s.set_item("email", sig.email)?;
        s.set_item("date", sig.date)?;
        d.set_item(key, s)?;
    }
    d.set_item("subject", info.subject)?;
    d.set_item("body", info.body)?;
    let trailers = PyList::empty(py);
    for (key, value) in info.trailers {
        let t = PyDict::new(py);
        t.set_item("key", key)?;
        t.set_item("value", value)?;
        trailers.append(t)?;
    }
    d.set_item("trailers", trailers)?;
    Ok(d)
}

/// Whether commit `a` is reachable from commit `b` (or equal).
#[pyfunction]
fn is_ancestor(py: Python<'_>, git_dir: String, a: String, b: String) -> PyResult<bool> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    gitsheets_core::is_ancestor(&repo, &a, &b).map_err(|e| raise_core_error(py, &e))
}

/// Write a batch of records (canonical TOML) under `base` starting from the tree
/// `base_ref`. Returns `{ "tree_hash", "blob_hashes" }`. The bytes come from the
/// core's bytes-authority, so two bindings writing the same record agree
/// byte-for-byte.
#[pyfunction]
#[pyo3(signature = (git_dir, base_ref, base, paths, records, extension=None))]
fn record_write<'py>(
    py: Python<'py>,
    git_dir: String,
    base_ref: String,
    base: String,
    paths: Vec<String>,
    records: &Bound<'py, PyAny>,
    extension: Option<String>,
) -> PyResult<Bound<'py, PyDict>> {
    let values = py_records_to_values(records)?;
    if paths.len() != values.len() {
        return Err(PyValueError::new_err(format!(
            "record_write: paths ({}) and records ({}) length mismatch",
            paths.len(),
            values.len()
        )));
    }
    let items: Vec<(String, Value)> = paths.into_iter().zip(values).collect();
    let ext = extension_of(extension);
    match record::write_records_at_ref(&git_dir, &base_ref, &base, &items, &ext) {
        Ok(outcome) => {
            let d = PyDict::new(py);
            d.set_item("tree_hash", outcome.tree_hash)?;
            d.set_item("blob_hashes", outcome.blob_hashes)?;
            Ok(d)
        }
        Err(err) => Err(raise_core_error(py, &err)),
    }
}

/// Delete a batch of records by path under `base`. Returns
/// `{ "tree_hash", "existed" }`.
#[pyfunction]
#[pyo3(signature = (git_dir, base_ref, base, paths, extension=None))]
fn record_delete<'py>(
    py: Python<'py>,
    git_dir: String,
    base_ref: String,
    base: String,
    paths: Vec<String>,
    extension: Option<String>,
) -> PyResult<Bound<'py, PyDict>> {
    let ext = extension_of(extension);
    match record::delete_records_at_ref(&git_dir, &base_ref, &base, &paths, &ext) {
        Ok(outcome) => {
            let d = PyDict::new(py);
            d.set_item("tree_hash", outcome.tree_hash)?;
            d.set_item("existed", outcome.existed)?;
            Ok(d)
        }
        Err(err) => Err(raise_core_error(py, &err)),
    }
}

/// List every record under `base` in sorted (git-canonical) path order. Each
/// entry is `{ "path", "record" }`.
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, base, extension=None))]
fn record_list<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    base: String,
    extension: Option<String>,
) -> PyResult<Bound<'py, PyList>> {
    let ext = extension_of(extension);
    match record::list_records_at_ref(&git_dir, &tree_ref, &base, &ext) {
        Ok(entries) => {
            let out = PyList::empty(py);
            for (path, rec) in entries {
                let d = PyDict::new(py);
                d.set_item("path", path)?;
                d.set_item("record", value_to_py(py, rec)?)?;
                out.append(d)?;
            }
            Ok(out)
        }
        Err(err) => Err(raise_core_error(py, &err)),
    }
}

/// Hash raw bytes (`content`) into the object database as a loose blob, returning
/// its git blob hash — the core's blob-write primitive. Used to hash a binary
/// attachment before staging it with `CoreTransaction.set_attachment(s)`. The
/// hash is a pure function of the bytes, so Python and Node hashing the same
/// content produce the same object.
#[pyfunction]
fn write_blob(py: Python<'_>, git_dir: String, content: Vec<u8>) -> PyResult<String> {
    record::write_blob_at_dir(&git_dir, &content).map_err(|e| raise_core_error(py, &e))
}

/// A snapshot of holo-tree's process-wide tree/blob counters.
#[pyfunction]
fn substrate_stats(py: Python<'_>) -> PyResult<Bound<'_, PyDict>> {
    let s = record::substrate_stats();
    let d = PyDict::new(py);
    d.set_item("trees_read", s.trees_read as i64)?;
    d.set_item("trees_written", s.trees_written as i64)?;
    d.set_item("trees_skipped_clean", s.trees_skipped_clean as i64)?;
    d.set_item("cache_hits", s.cache_hits as i64)?;
    d.set_item("cache_misses", s.cache_misses as i64)?;
    d.set_item("blobs_read", s.blobs_read as i64)?;
    Ok(d)
}

/// Reset the substrate counters + the thread-local tree cache.
#[pyfunction]
fn substrate_reset() {
    record::substrate_reset();
    tree_cache().clear();
}

// ── diff / patch primitives (RFC 6902 / RFC 7396) ─────────────────────────────

/// Build a Python list of RFC 6902 ops shaped like the `rfc6902` package: a
/// `remove` carries no `value` key, a null-replace carries `value: None`,
/// everything else carries the marshalled value.
fn build_patch_list<'py>(py: Python<'py>, ops: &[PatchOp]) -> PyResult<Bound<'py, PyList>> {
    let list = PyList::empty(py);
    for op in ops {
        let d = PyDict::new(py);
        d.set_item("op", op.op.as_str())?;
        d.set_item("path", op.path.clone())?;
        match &op.value {
            PatchValue::Absent => {}
            PatchValue::Null => d.set_item("value", py.None())?,
            PatchValue::Value(v) => d.set_item("value", value_to_py(py, v.clone())?)?,
        }
        list.append(d)?;
    }
    Ok(list)
}

/// Generate an RFC 6902 JSON Patch transforming `src` into `dst`. `None` on
/// either side is the JSON null `Sheet.diffFrom` passes for an added/deleted
/// record.
#[pyfunction]
#[pyo3(signature = (src=None, dst=None))]
fn create_patch<'py>(
    py: Python<'py>,
    src: Option<&Bound<'py, PyAny>>,
    dst: Option<&Bound<'py, PyAny>>,
) -> PyResult<Bound<'py, PyList>> {
    let src_val = match src {
        Some(o) if !o.is_none() => Some(py_to_value(o)?),
        _ => None,
    };
    let dst_val = match dst {
        Some(o) if !o.is_none() => Some(py_to_value(o)?),
        _ => None,
    };
    let ops = gitsheets_core::create_patch(src_val.as_ref(), dst_val.as_ref());
    build_patch_list(py, &ops)
}

/// Parse a Python object into an RFC 7396 merge patch: `None` ⇒ delete, a `dict`
/// ⇒ recursive merge, anything else ⇒ wholesale replace.
fn py_to_merge_patch(obj: &Bound<'_, PyAny>) -> PyResult<MergePatch> {
    if obj.is_none() {
        return Ok(MergePatch::Delete);
    }
    if let Ok(d) = obj.cast::<PyDict>() {
        // A datetime is a dict? No — only plain dicts merge; datetimes are caught
        // by py_to_value below. (PyDict downcast only matches real dicts.)
        let mut map = IndexMap::new();
        for (k, v) in d.iter() {
            let key: String = k
                .extract()
                .map_err(|_| PyTypeError::new_err("merge-patch keys must be strings"))?;
            map.insert(key, py_to_merge_patch(&v)?);
        }
        return Ok(MergePatch::Merge(map));
    }
    Ok(MergePatch::Replace(py_to_value(obj)?))
}

/// Apply an RFC 7396 JSON Merge Patch to `target` (`None` ⇒ absent). Returns the
/// merged record, or `None` only when the patch deletes the record outright.
#[pyfunction]
#[pyo3(signature = (target, patch))]
fn apply_merge_patch<'py>(
    py: Python<'py>,
    target: Option<&Bound<'py, PyAny>>,
    patch: &Bound<'py, PyAny>,
) -> PyResult<Bound<'py, PyAny>> {
    let target_val = match target {
        Some(o) if !o.is_none() => Some(py_to_value(o)?),
        _ => None,
    };
    let merge = py_to_merge_patch(patch)?;
    let merged = gitsheets_core::apply_merge_patch(target_val.as_ref(), &merge);
    opt_value_to_py(py, merged)
}

/// Diff records between two trees (`src_ref` → `dst_ref`) under `base`, returning
/// one entry per change with `status`, `src_hash`/`dst_hash`, the parsed
/// `src`/`dst` records, and the RFC 6902 `patch`.
#[pyfunction]
#[pyo3(signature = (git_dir, src_ref, dst_ref, base, extension=None))]
fn diff_records<'py>(
    py: Python<'py>,
    git_dir: String,
    src_ref: String,
    dst_ref: String,
    base: String,
    extension: Option<String>,
) -> PyResult<Bound<'py, PyList>> {
    let ext = extension_of(extension);
    let diffs = record::diff_records_at_refs(&git_dir, &src_ref, &dst_ref, &base, &ext)
        .map_err(|e| raise_core_error(py, &e))?;
    let out = PyList::empty(py);
    for d in diffs {
        let obj = PyDict::new(py);
        obj.set_item("path", d.change.path)?;
        obj.set_item("status", d.change.status.as_str())?;
        // `previous_path` is the rename source (old) path — `None` unless renamed.
        obj.set_item("previous_path", d.change.previous_path)?;
        obj.set_item("src_hash", d.change.src_hash)?;
        obj.set_item("dst_hash", d.change.dst_hash)?;
        obj.set_item("src", opt_value_to_py(py, d.src)?)?;
        obj.set_item("dst", opt_value_to_py(py, d.dst)?)?;
        obj.set_item("patch", build_patch_list(py, &d.patch)?)?;
        out.append(obj)?;
    }
    Ok(out)
}

// ── query traversal + filtering ───────────────────────────────────────────────

fn parse_filter(obj: &Bound<'_, PyDict>, engine: &mut Engine) -> PyResult<Filter> {
    let mut filter = Filter::new();
    for (k, v) in obj.iter() {
        let key: String = k
            .extract()
            .map_err(|_| PyTypeError::new_err("filter keys must be strings"))?;
        filter.push(key, parse_filter_pred(&v, engine)?);
    }
    Ok(filter)
}

fn parse_filter_pred(val: &Bound<'_, PyAny>, engine: &mut Engine) -> PyResult<FilterPred> {
    if let Ok(d) = val.cast::<PyDict>() {
        if let Some(pred) = d.get_item("$pred")? {
            if let Ok(s) = pred.cast::<PyString>() {
                let src = s.extract::<String>()?;
                let wrapped = format!("(value, record) => ( {src} )");
                let handle = engine
                    .compile_query(&wrapped)
                    .map_err(|e| raise_core_error(val.py(), &e))?;
                return Ok(FilterPred::Predicate(handle));
            }
        }
        // A `$`-keyed dict is a range (`{"$gte": a, "$lt": b}`); the core
        // validates the vocabulary. Anything else is a nested-table filter.
        let has_operator = d
            .iter()
            .any(|(k, _)| k.extract::<String>().map(|s| s.starts_with('$')).unwrap_or(false));
        if has_operator {
            let Value::Table(map) = py_to_value(val)? else {
                unreachable!("a dict marshals to a core table");
            };
            let range = query::Range::from_table(&map).map_err(|e| raise_core_error(val.py(), &e))?;
            return Ok(FilterPred::Range(range));
        }
        let nested = parse_filter(d, engine)?;
        return Ok(FilterPred::Nested(nested));
    }
    Ok(FilterPred::Equals(py_to_value(val)?))
}

/// Query records under `base` in the tree `tree_ref`, returning each matched
/// `{ "path", "record" }` in sorted path order. The template prunes the walk; the
/// filter (equality / nested / `{"$pred": "<js>"}` snippets / `{"$gte": a, "$lt": b}`
/// ranges) runs in the core; a range on a date-bucket path field bounds the walk.
///
/// Format-aware: pass `body_field` (and optionally `title_field`) for a
/// markdown/mdx sheet (kind by `extension`: `.mdx` → mdx, else markdown) and the
/// core decodes each candidate through the frontmatter codec; `with_body=False`
/// is the lazy-body switch. Without `body_field` records are canonical TOML.
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, base, template, filter, extension=None, body_field=None, title_field=None, with_body=true, *, sheet=None, open_root=".".to_string(), prefix=String::new(), stale=None))]
#[allow(clippy::too_many_arguments)]
fn record_query<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    base: String,
    template: String,
    filter: &Bound<'py, PyDict>,
    extension: Option<String>,
    body_field: Option<String>,
    title_field: Option<String>,
    with_body: bool,
    sheet: Option<String>,
    open_root: String,
    prefix: String,
    stale: Option<String>,
) -> PyResult<Bound<'py, PyList>> {
    let ext = extension_of(extension);
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    // `sheet=` opens that sheet from the tree (every open-time check,
    // rollup resolution included); a rollup sheet then reads through its
    // source with the `stale=` mode (spec: behaviors/rollups.md "Reads").
    if let Some(name) = &sheet {
        let stale = parse_stale(stale.as_deref())?;
        let config_path = gitsheets_core::sheet::join_path(&[&open_root, ".gitsheets", &format!("{name}.toml")]);
        let mut s = CoreSheet::open(&ctx, &mut tree, name, &config_path, &open_root, &prefix)
            .map_err(|e| raise_core_error(py, &e))?;
        if s.is_rollup() {
            let parsed = parse_filter(filter, s.engine_mut())?;
            let rows = s
                .query_stale(&ctx, &mut tree, &parsed, true, stale)
                .map_err(|e| raise_core_error(py, &e))?;
            return rows_to_py(py, rows);
        }
    } else if stale.is_some() {
        return Err(PyTypeError::new_err(
            "record_query: stale= applies to a rollup sheet read — pass sheet=<name> too",
        ));
    }
    let mut engine = Engine::new().map_err(|e| raise_core_error(py, &e))?;
    let compiled = Template::compile(&template, &mut engine).map_err(|e| raise_core_error(py, &e))?;
    let parsed = parse_filter(filter, &mut engine)?;
    let rows = match body_field {
        Some(body) => {
            let format = gitsheets_core::config::FormatConfig {
                kind: if ext == ".mdx" {
                    gitsheets_core::config::FormatKind::Mdx
                } else {
                    gitsheets_core::config::FormatKind::Markdown
                },
                body: Some(body),
                title: title_field,
                normalize: true,
            };
            query::query_records_format(
                &ctx, &mut tree, &base, &compiled, &parsed, &mut engine, &ext, &format, with_body,
            )
        }
        None => query::query_records(&ctx, &mut tree, &base, &compiled, &parsed, &mut engine, &ext),
    };
    match rows {
        Ok(rows) => rows_to_py(py, rows),
        Err(err) => Err(raise_core_error(py, &err)),
    }
}

/// `[{"path", "record"}]` rows as a Python list.
fn rows_to_py<'py>(py: Python<'py>, rows: Vec<(String, Value)>) -> PyResult<Bound<'py, PyList>> {
    let out = PyList::empty(py);
    for (path, rec) in rows {
        let d = PyDict::new(py);
        d.set_item("path", path)?;
        d.set_item("record", value_to_py(py, rec)?)?;
        out.append(d)?;
    }
    Ok(out)
}

/// Parse the `stale=` read mode (`"recompute"`, the default, or `"serve"`).
fn parse_stale(s: Option<&str>) -> PyResult<Stale> {
    match s {
        None => Ok(Stale::Recompute),
        Some(v) => Stale::parse(v).ok_or_else(|| {
            PyValueError::new_err(format!("unknown stale mode {v:?} — expected 'recompute' or 'serve'"))
        }),
    }
}

/// The non-fresh partitions of the rollup sheet `sheet` at `tree_ref` —
/// `[{"path", "status"}]` with status `stale` / `missing` / `orphaned` (spec:
/// `behaviors/rollups.md` "Materializing explicitly"). Writes nothing; the
/// `git sheet rollup --check` primitive. `TypeError` on a non-rollup sheet.
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, sheet, open_root=".".to_string(), prefix=String::new()))]
fn rollup_status<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    sheet: String,
    open_root: String,
    prefix: String,
) -> PyResult<Bound<'py, PyList>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    let config_path = gitsheets_core::sheet::join_path(&[&open_root, ".gitsheets", &format!("{sheet}.toml")]);
    let mut s = CoreSheet::open(&ctx, &mut tree, &sheet, &config_path, &open_root, &prefix)
        .map_err(|e| raise_core_error(py, &e))?;
    if !s.is_rollup() {
        return Err(PyTypeError::new_err(format!("rollup_status: sheet {sheet:?} is not a rollup sheet")));
    }
    let entries = s.rollup_survey(&ctx, &mut tree).map_err(|e| raise_core_error(py, &e))?;
    let out = PyList::empty(py);
    for e in entries.into_iter().filter(|e| e.status != RollupStatus::Fresh) {
        let d = PyDict::new(py);
        d.set_item("path", e.path)?;
        d.set_item("status", e.status.as_str())?;
        out.append(d)?;
    }
    Ok(out)
}

/// The sheet's effective geometry declaration at ``tree_ref`` — a dict
/// ``{"latitude", "longitude"}`` or ``{"field"}``, or ``None`` when its schema
/// and contracts declare none (specs/behaviors/geometry.md "Effective
/// geometry"). Opening the sheet runs the open-time checks, so a malformed or
/// conflicting declaration raises as it does at open.
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, sheet, open_root = ".".to_string(), prefix = String::new()))]
fn sheet_geometry<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    sheet: String,
    open_root: String,
    prefix: String,
) -> PyResult<Bound<'py, PyAny>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    let config_path = gitsheets_core::sheet::join_path(&[&open_root, ".gitsheets", &format!("{sheet}.toml")]);
    let s = CoreSheet::open(&ctx, &mut tree, &sheet, &config_path, &open_root, &prefix)
        .map_err(|e| raise_core_error(py, &e))?;
    match s.geometry() {
        Some(d) => value_to_py(py, d.to_value()),
        None => Ok(py.None().into_bound(py)),
    }
}

/// The title of every record of `sheet` at `tree_ref`, by key, as
/// ``{key: {"title", "source"}}`` with `source` ``"template"``,
/// ``"heading"`` or ``"key"`` (specs/behaviors/titles.md).
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, sheet, open_root = ".".to_string(), prefix = String::new()))]
fn sheet_titles<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    sheet: String,
    open_root: String,
    prefix: String,
) -> PyResult<Bound<'py, PyDict>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    let config_path = gitsheets_core::sheet::join_path(&[&open_root, ".gitsheets", &format!("{sheet}.toml")]);
    let mut s = CoreSheet::open(&ctx, &mut tree, &sheet, &config_path, &open_root, &prefix)
        .map_err(|e| raise_core_error(py, &e))?;
    let out = PyDict::new(py);
    for entry in s.titles(&ctx, &mut tree, &Default::default()).map_err(|e| raise_core_error(py, &e))? {
        let Some(title) = entry.title else { continue };
        let d = PyDict::new(py);
        d.set_item("title", title.text)?;
        d.set_item("source", title.source.as_str())?;
        out.set_item(entry.path, d)?;
    }
    Ok(out)
}

/// The whole-sheet check (spec: `behaviors/references.md` "Whole-sheet
/// check"): every record of `sheet` at `tree_ref` against the sheet's
/// effective JSON Schema and checks and (unless `references=False`) every
/// reference against the same tree. Returns
/// the issue dicts (`path`, `message`, `source`, `schema_path`, `code`,
/// `contract`, `record`, plus `sheet` / `target` / `value` on a reference
/// issue). Writes nothing; raises only for a bad definition.
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, sheet, open_root=".".to_string(), prefix=String::new(), history=None, references=true))]
#[allow(clippy::too_many_arguments)]
fn check_records<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    sheet: String,
    open_root: String,
    prefix: String,
    history: Option<String>,
    references: bool,
) -> PyResult<Bound<'py, PyList>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    let config_path = gitsheets_core::sheet::join_path(&[&open_root, ".gitsheets", &format!("{sheet}.toml")]);
    let mut s = CoreSheet::open(&ctx, &mut tree, &sheet, &config_path, &open_root, &prefix)
        .map_err(|e| raise_core_error(py, &e))?;
    let mut pins = gitsheets_core::source::pins_for_read(&repo, &tree_ref, history.as_deref());
    let issues = gitsheets_core::reference::check_records(&ctx, &mut tree, &mut s, &open_root, &mut pins, references)
        .map_err(|e| raise_core_error(py, &e))?;
    let out = PyList::empty(py);
    for issue in issues {
        out.append(issue_to_py(py, issue)?)?;
    }
    Ok(out)
}

// ── sources and reading through references (specs/behaviors/sources.md) ───────

fn source_to_py<'py>(py: Python<'py>, s: gitsheets_core::source::SourceState) -> PyResult<Bound<'py, PyDict>> {
    let out = PyDict::new(py);
    out.set_item("name", s.decl.name)?;
    out.set_item("description", s.decl.description)?;
    out.set_item("ref", s.decl.ref_name)?;
    out.set_item("commit", s.commit)?;
    Ok(out)
}

/// The sources declared at `tree_ref` as `[{name, description, ref,
/// commit}]`; Node's `repo.sources`. `commit` is the nearest reconcile's
/// (`None` when never reconciled, or when `resolve` is false).
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, open_root=".".to_string(), history=None, resolve=true))]
fn sources<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    open_root: String,
    history: Option<String>,
    resolve: bool,
) -> PyResult<Bound<'py, PyList>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    let mut pins = gitsheets_core::source::pins_for_read(&repo, &tree_ref, history.as_deref());
    let list = gitsheets_core::source::list_states(&ctx, &mut tree, &open_root, resolve.then_some(&mut pins))
        .map_err(|e| raise_core_error(py, &e))?;
    let out = PyList::empty(py);
    for d in list {
        out.append(source_to_py(py, d)?)?;
    }
    Ok(out)
}

/// Check one commit's reconcile records; Node's `repo.checkSources`. Returns
/// `{commit, sources, problems}`.
#[pyfunction]
#[pyo3(signature = (git_dir, rev, open_root=".".to_string()))]
fn core_check_sources<'py>(py: Python<'py>, git_dir: String, rev: String, open_root: String) -> PyResult<Bound<'py, PyDict>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let r = gitsheets_core::source::check_commit(&repo, &rev, &open_root).map_err(|e| raise_core_error(py, &e))?;
    let out = PyDict::new(py);
    out.set_item("commit", r.commit)?;
    let sources = PyList::empty(py);
    for d in r.sources {
        sources.append(source_to_py(py, d)?)?;
    }
    out.set_item("sources", sources)?;
    let problems = PyList::empty(py);
    for p in r.problems {
        let d = PyDict::new(py);
        d.set_item("source", p.source)?;
        d.set_item("code", p.code)?;
        d.set_item("message", p.message)?;
        problems.append(d)?;
    }
    out.set_item("problems", problems)?;
    Ok(out)
}

/// Read through every reference the record at `path` holds in `field`;
/// Node's `sheet.follow`. Returns `[{path, target, record, problem?}]`.
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, sheet, path, field, open_root=".".to_string(), prefix=String::new(), history=None))]
#[allow(clippy::too_many_arguments)]
fn follow<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    sheet: String,
    path: String,
    field: String,
    open_root: String,
    prefix: String,
    history: Option<String>,
) -> PyResult<Bound<'py, PyList>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    let config_path = gitsheets_core::sheet::join_path(&[&open_root, ".gitsheets", &format!("{sheet}.toml")]);
    let s = CoreSheet::open(&ctx, &mut tree, &sheet, &config_path, &open_root, &prefix)
        .map_err(|e| raise_core_error(py, &e))?;
    let mut pins = gitsheets_core::source::pins_for_read(&repo, &tree_ref, history.as_deref());
    let list = gitsheets_core::reference::follow(&ctx, &mut tree, &s, &open_root, &path, &field, &mut pins)
        .map_err(|e| raise_core_error(py, &e))?;
    let out = PyList::empty(py);
    for f in list {
        let d = PyDict::new(py);
        d.set_item("path", f.path)?;
        let target = PyDict::new(py);
        target.set_item("source", f.source)?;
        target.set_item("sheet", f.sheet)?;
        target.set_item("key", f.key)?;
        d.set_item("target", target)?;
        match f.record {
            Some(v) => d.set_item("record", value_to_py(py, v)?)?,
            None => d.set_item("record", py.None())?,
        }
        if let Some(p) = f.problem {
            d.set_item("problem", p)?;
        }
        out.append(d)?;
    }
    Ok(out)
}

/// Resolve one reference and read the record it names, or `None`; Node's
/// `repo.readReference`. Returns `{source, sheet, key, record}`.
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, sheet, key, source=None, open_root=".".to_string(), history=None))]
#[allow(clippy::too_many_arguments)]
fn read_reference<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    sheet: String,
    key: String,
    source: Option<String>,
    open_root: String,
    history: Option<String>,
) -> PyResult<Option<Bound<'py, PyDict>>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    let mut pins = gitsheets_core::source::pins_for_read(&repo, &tree_ref, history.as_deref());
    let r = gitsheets_core::reference::read_reference(&ctx, &mut tree, &open_root, source.as_deref(), &sheet, &key, &mut pins)
        .map_err(|e| raise_core_error(py, &e))?;
    match r {
        None => Ok(None),
        Some(v) => {
            let d = PyDict::new(py);
            d.set_item("source", source)?;
            d.set_item("sheet", sheet)?;
            d.set_item("key", key)?;
            d.set_item("record", value_to_py(py, v)?)?;
            Ok(Some(d))
        }
    }
}

/// Which records of a target sheet the working records reference; Node's
/// `repo.referenceUsage`. Returns `{target, total, unreferenced, once,
/// multiple}`.
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, sheet, source=None, open_root=".".to_string(), history=None))]
fn reference_usage<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    sheet: String,
    source: Option<String>,
    open_root: String,
    history: Option<String>,
) -> PyResult<Bound<'py, PyDict>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    let mut pins = gitsheets_core::source::pins_for_read(&repo, &tree_ref, history.as_deref());
    let u = gitsheets_core::reference::usage(&ctx, &mut tree, &open_root, source.as_deref(), &sheet, &mut pins)
        .map_err(|e| raise_core_error(py, &e))?;
    let out = PyDict::new(py);
    let target = PyDict::new(py);
    target.set_item("source", source)?;
    target.set_item("sheet", sheet)?;
    out.set_item("target", target)?;
    out.set_item("total", u.keys.len())?;
    let unreferenced = PyList::empty(py);
    let once = PyList::empty(py);
    let multiple = PyList::empty(py);
    for (key, holders) in u.keys {
        let by = PyList::empty(py);
        for h in &holders {
            let hd = PyDict::new(py);
            hd.set_item("sheet", h.sheet.clone())?;
            hd.set_item("record", h.record.clone())?;
            hd.set_item("path", h.path.clone())?;
            by.append(hd)?;
        }
        match holders.len() {
            0 => unreferenced.append(key)?,
            1 => {
                let e = PyDict::new(py);
                e.set_item("key", key)?;
                e.set_item("by", by.get_item(0)?)?;
                once.append(e)?;
            }
            _ => {
                let e = PyDict::new(py);
                e.set_item("key", key)?;
                e.set_item("by", by)?;
                multiple.append(e)?;
            }
        }
    }
    out.set_item("unreferenced", unreferenced)?;
    out.set_item("once", once)?;
    out.set_item("multiple", multiple)?;
    Ok(out)
}

/// Ad-hoc aggregation (spec: `behaviors/aggregation.md`): the records under
/// `base` matching `filter` (pruned by `template`, read body-less, the filter
/// applied in the core — the forms `record_query` takes) folded in canonical
/// path order by `aggregates`, a dict in the shared grammar (`{"n": {"count":
/// True}, "total": {"sum": "amountCents", "groupBy": "status"}, ...}`,
/// including `reduce` / `initial` / `finalize`, which run in the core's
/// embedded engine). Returns the result dict. `sheet` names the sheet in an
/// `AggregationError`. A malformed spec (or a body-field reference on a
/// content-typed sheet) raises `TypeError`; a data-dependent failure raises
/// `AggregationError` (code `aggregation_failed`, with `sheet` /
/// `aggregate` / `partition`). `paths`, when given, restricts the contributing
/// set to those record paths.
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, sheet, base, template, filter, aggregates, extension=None, body_field=None, title_field=None, paths=None))]
#[allow(clippy::too_many_arguments)]
fn record_aggregate<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    sheet: String,
    base: String,
    template: String,
    filter: &Bound<'py, PyDict>,
    aggregates: &Bound<'py, PyAny>,
    extension: Option<String>,
    body_field: Option<String>,
    title_field: Option<String>,
    paths: Option<Vec<String>>,
) -> PyResult<Bound<'py, PyAny>> {
    let ext = extension_of(extension);
    let mut engine = Engine::new().map_err(|e| raise_core_error(py, &e))?;
    let parsed = parse_filter(filter, &mut engine)?;
    if let Ok(table) = aggregates.cast::<PyDict>() {
        for (name, spec) in table.iter() {
            if let Ok(spec) = spec.cast::<PyDict>() {
                if let Some(initial) = spec.get_item("initial")? {
                    if initial.is_none() {
                        return Err(PyTypeError::new_err(format!(
                            "aggregate spec: {:?}: `initial` must be a TOML value, got None",
                            name.str()?.to_string()
                        )));
                    }
                }
            }
        }
    }
    let spec = py_to_value(aggregates)
        .map_err(|e| PyTypeError::new_err(format!("aggregate spec: {e}")))?;
    let prepared = gitsheets_core::aggregate::prepare(&spec, body_field.as_deref(), Some(&parsed))
        .map_err(|e| PyTypeError::new_err(e.message().to_string()))?;
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    let compiled = Template::compile(&template, &mut engine).map_err(|e| raise_core_error(py, &e))?;
    let format = gitsheets_core::config::FormatConfig {
        kind: match (&body_field, ext.as_str()) {
            (None, _) => gitsheets_core::config::FormatKind::Toml,
            (Some(_), ".mdx") => gitsheets_core::config::FormatKind::Mdx,
            (Some(_), _) => gitsheets_core::config::FormatKind::Markdown,
        },
        body: body_field,
        title: title_field,
        normalize: true,
    };
    let only: Option<std::collections::HashSet<String>> = paths.map(|p| p.into_iter().collect());
    let result = gitsheets_core::aggregate::aggregate_records(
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
    .map_err(|e| raise_core_error(py, &e))?;
    value_to_py(py, result)
}

/// The pruning candidate set alone (no content filter) — the `Template.queryTree`
/// parity target. `query` is a partial record of the path-template input fields.
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, base, template, query, extension=None))]
fn record_query_candidates(
    py: Python<'_>,
    git_dir: String,
    tree_ref: String,
    base: String,
    template: String,
    query: &Bound<'_, PyAny>,
    extension: Option<String>,
) -> PyResult<Vec<String>> {
    let ext = extension_of(extension);
    let query_val = py_to_value(query)?;
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    let mut engine = Engine::new().map_err(|e| raise_core_error(py, &e))?;
    let compiled = Template::compile(&template, &mut engine).map_err(|e| raise_core_error(py, &e))?;
    query::query_candidate_paths(&ctx, &mut tree, &base, &compiled, &query_val, &mut engine, &ext)
        .map_err(|e| raise_core_error(py, &e))
}

/// The record fields that contribute to rendering `template` (the query
/// auto-derivation set).
#[pyfunction]
fn template_field_names(py: Python<'_>, template: String) -> PyResult<Vec<String>> {
    let mut engine = Engine::new().map_err(|e| raise_core_error(py, &e))?;
    let compiled = Template::compile(&template, &mut engine).map_err(|e| raise_core_error(py, &e))?;
    Ok(compiled.get_field_names())
}

// ── secondary indexing ─────────────────────────────────────────────────────────

/// Build a unique index over the records under `base` and look up each key.
/// `results[i]` is the record for `keys[i]`, or `None`.
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, base, key_snippet, keys, extension=None))]
fn record_index_unique<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    base: String,
    key_snippet: String,
    keys: Vec<String>,
    extension: Option<String>,
) -> PyResult<Bound<'py, PyList>> {
    let ext = extension_of(extension);
    let records = record::list_records_at_ref(&git_dir, &tree_ref, &base, &ext)
        .map_err(|e| raise_core_error(py, &e))?;
    let mut engine = Engine::new().map_err(|e| raise_core_error(py, &e))?;
    let handle = engine.compile_query(&key_snippet).map_err(|e| raise_core_error(py, &e))?;
    let index =
        UniqueIndex::build(&records, handle, &mut engine).map_err(|e| raise_core_error(py, &e))?;
    let out = PyList::empty(py);
    for k in &keys {
        out.append(opt_value_to_py(py, index.lookup(k).cloned())?)?;
    }
    Ok(out)
}

/// Build a non-unique index over the records under `base` and look up each key.
/// `results[i]` is every record carrying `keys[i]` (an empty list when none).
#[pyfunction]
#[pyo3(signature = (git_dir, tree_ref, base, key_snippet, keys, extension=None))]
fn record_index_multi<'py>(
    py: Python<'py>,
    git_dir: String,
    tree_ref: String,
    base: String,
    key_snippet: String,
    keys: Vec<String>,
    extension: Option<String>,
) -> PyResult<Bound<'py, PyList>> {
    let ext = extension_of(extension);
    let records = record::list_records_at_ref(&git_dir, &tree_ref, &base, &ext)
        .map_err(|e| raise_core_error(py, &e))?;
    let mut engine = Engine::new().map_err(|e| raise_core_error(py, &e))?;
    let handle = engine.compile_query(&key_snippet).map_err(|e| raise_core_error(py, &e))?;
    let index =
        MultiIndex::build(&records, handle, &mut engine).map_err(|e| raise_core_error(py, &e))?;
    let out = PyList::empty(py);
    for k in &keys {
        let inner = PyList::empty(py);
        for (_, rec) in index.lookup(k) {
            inner.append(value_to_py(py, rec.clone())?)?;
        }
        out.append(inner)?;
    }
    Ok(out)
}

// ── orchestration: Sheet / Transaction / Store ────────────────────────────────

/// A live transaction driving the core's state machine, exposing the two-phase
/// consumer-validator protocol. Holds a `!Send` `Transaction` (repo + private
/// tree) → `unsendable` (pinned to its creating thread).
#[pyclass(unsendable)]
struct CoreTransaction {
    inner: Option<Transaction>,
    sheets: HashMap<String, CoreSheet>,
    pending: HashMap<String, UpsertCandidate>,
}

#[pymethods]
impl CoreTransaction {
    /// Open a transaction against `git_dir`. `author`/`committer` are
    /// `(name, email)` tuples; `trailers` a list of `(key, value)` tuples. A
    /// concurrent open on the same repo raises `TransactionError`.
    /// `id_clock_ms` / `id_entropy` are test-only: they fix what generated ids
    /// are made from (specs/behaviors/generated-ids.md "Time and randomness").
    #[staticmethod]
    #[pyo3(signature = (git_dir, message, time_seconds, offset_minutes=0, parent=None, branch=None, author=None, committer=None, trailers=None, orphan=false, also_parents=None, replace=None, allow_empty=false, reconcile=None, allow_unresolved=false, id_clock_ms=None, id_entropy=None))]
    #[allow(clippy::too_many_arguments)]
    fn begin(
        py: Python<'_>,
        git_dir: String,
        message: String,
        time_seconds: i64,
        offset_minutes: i32,
        parent: Option<String>,
        branch: Option<String>,
        author: Option<(String, String)>,
        committer: Option<(String, String)>,
        trailers: Option<Vec<(String, String)>>,
        orphan: bool,
        also_parents: Option<Vec<String>>,
        replace: Option<String>,
        allow_empty: bool,
        reconcile: Option<Vec<(String, Option<String>)>>,
        allow_unresolved: bool,
        id_clock_ms: Option<u64>,
        id_entropy: Option<Vec<u8>>,
    ) -> PyResult<Self> {
        let core_opts = TransactionOptions {
            parent,
            orphan,
            branch,
            author: author.map(|(name, email)| CoreAuthor { name, email }),
            committer: committer.map(|(name, email)| CoreAuthor { name, email }),
            message,
            trailers: trailers.unwrap_or_default(),
            time_seconds,
            offset_minutes,
            also_parents,
            replace,
            allow_empty,
            reconcile: reconcile.unwrap_or_default(),
            allow_unresolved,
            id_source: gitsheets_core::IdSource::from_hooks(id_clock_ms, id_entropy),
        };
        match Transaction::begin(&git_dir, core_opts) {
            Ok(tx) => Ok(CoreTransaction {
                inner: Some(tx),
                sheets: HashMap::new(),
                pending: HashMap::new(),
            }),
            Err(err) => Err(raise_core_error(py, &err)),
        }
    }

    /// Open a sheet against this transaction's tree (config read + template /
    /// schema / sort comparators compiled once).
    fn open_sheet(
        &mut self,
        py: Python<'_>,
        name: String,
        config_path: String,
        open_root: String,
        prefix: String,
    ) -> PyResult<()> {
        let Self { inner, sheets, .. } = self;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        // Through the transaction, so the commit-time rollup pass runs in
        // this sheet's (open_root, prefix) scope.
        match tx.open_sheet(&name, &config_path, &open_root, &prefix) {
            Ok(sheet) => {
                sheets.insert(name, sheet);
                Ok(())
            }
            Err(err) => Err(raise_core_error(py, &err)),
        }
    }

    /// Phase 1 (non-mutating): returns `{ "path", "next_text", "record",
    /// "generated" }` for the host validator (`generated` holds the ids this
    /// call filled, by field) and stashes the candidate for `stage_upsert`. A
    /// JSON-Schema or record-check rejection raises `ValidationError` here,
    /// before any bytes are written. `must_create` refuses a path that already
    /// holds a record — for preparing a filled record again after changing it.
    #[pyo3(signature = (name, record, previous_path=None, must_create=false))]
    fn prepare_upsert<'py>(
        &mut self,
        py: Python<'py>,
        name: String,
        record: &Bound<'py, PyAny>,
        previous_path: Option<String>,
        must_create: bool,
    ) -> PyResult<Bound<'py, PyDict>> {
        let record_val = py_to_value(record)?;
        let Self {
            inner,
            sheets,
            pending,
        } = self;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| PyValueError::new_err(format!("sheet {name:?} not opened")))?;
        let allow_missing_body = has_null_body(sheet, record)?;
        let candidate = sheet
            .prepare_upsert_with(
                &ctx,
                tree,
                &record_val,
                PrepareOptions { previous_path, allow_missing_body, must_create, ..Default::default() },
            )
            .map_err(|e| raise_core_error(py, &e))?;

        let d = PyDict::new(py);
        d.set_item("path", candidate.record_path.clone())?;
        d.set_item("next_text", candidate.next_text.clone())?;
        d.set_item("record", value_to_py(py, candidate.normalized.clone())?)?;
        let generated = PyDict::new(py);
        for (field, value) in &candidate.generated {
            generated.set_item(field, value)?;
        }
        d.set_item("generated", generated)?;
        pending.insert(name, candidate);
        Ok(d)
    }

    /// Phase 3 (mutating): write the stashed candidate from the last
    /// `prepare_upsert` for `name`. Returns `{ "blob_hash", "path", "record" }`,
    /// `record` being the full record as written.
    fn stage_upsert<'py>(&mut self, py: Python<'py>, name: String) -> PyResult<Bound<'py, PyDict>> {
        let Self {
            inner,
            sheets,
            pending,
        } = self;
        let candidate = pending
            .remove(&name)
            .ok_or_else(|| PyValueError::new_err(format!("no prepared candidate for sheet {name:?}")))?;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        let outcome = {
            let (ctx, tree) = tx.split();
            let sheet = sheets
                .get_mut(&name)
                .ok_or_else(|| PyValueError::new_err(format!("sheet {name:?} not opened")))?;
            sheet
                .stage_upsert(&ctx, tree, &candidate)
                .map_err(|e| raise_core_error(py, &e))?
        };
        tx.mark_mutated();
        let d = PyDict::new(py);
        d.set_item("blob_hash", outcome.blob_hash)?;
        d.set_item("path", outcome.path)?;
        d.set_item("record", value_to_py(py, candidate.normalized)?)?;
        Ok(d)
    }

    /// How many snippets the opened sheet's engine holds — path expressions,
    /// comparators, checks. Set at open; it must not grow with use.
    fn snippet_count(&self, name: String) -> PyResult<usize> {
        self.sheets
            .get(&name)
            .map(|s| s.snippet_count())
            .ok_or_else(|| PyValueError::new_err(format!("sheet {name:?} not opened")))
    }

    /// Pre-flight idempotency check (`Sheet.willChange`). Non-mutating, and
    /// fills no generated id. Returns
    /// `{ "changed", "path", "current_blob_hash", "next_text" }`.
    #[pyo3(signature = (name, record, previous_path=None))]
    fn will_change<'py>(
        &mut self,
        py: Python<'py>,
        name: String,
        record: &Bound<'py, PyAny>,
        previous_path: Option<String>,
    ) -> PyResult<Bound<'py, PyDict>> {
        let record_val = py_to_value(record)?;
        let Self { inner, sheets, .. } = self;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| PyValueError::new_err(format!("sheet {name:?} not opened")))?;
        let allow_missing_body = has_null_body(sheet, record)?;
        let wc = sheet
            .will_change(&ctx, tree, &record_val, previous_path, allow_missing_body)
            .map_err(|e| raise_core_error(py, &e))?;
        let d = PyDict::new(py);
        d.set_item("changed", wc.changed)?;
        d.set_item("path", wc.path)?;
        d.set_item("current_blob_hash", wc.current_blob_hash)?;
        d.set_item("next_text", wc.next_text)?;
        Ok(d)
    }

    /// Delete a record by its sheet-relative path (mutating). Raises
    /// `NotFoundError` when absent.
    /// Rewrite an opened sheet's references that this transaction's config
    /// change left in the previous declaration's form
    /// (`behaviors/references.md` "Changing a declaration"). Returns the
    /// record paths rewritten.
    fn migrate_references(&mut self, py: Python<'_>, name: String, config_path: String) -> PyResult<Vec<String>> {
        let Self { inner, sheets, .. } = self;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        let sheet = sheets
            .get_mut(&name)
            .ok_or_else(|| PyValueError::new_err(format!("sheet {name:?} not opened")))?;
        tx.migrate_references(sheet, &config_path).map_err(|e| raise_core_error(py, &e))
    }

    fn delete(&mut self, py: Python<'_>, name: String, record_path: String) -> PyResult<()> {
        let Self { inner, sheets, .. } = self;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        {
            let (ctx, tree) = tx.split();
            let sheet = sheets
                .get_mut(&name)
                .ok_or_else(|| PyValueError::new_err(format!("sheet {name:?} not opened")))?;
            sheet
                .delete_at_path(&ctx, tree, &record_path)
                .map_err(|e| raise_core_error(py, &e))?;
        }
        tx.mark_mutated();
        Ok(())
    }

    /// `Sheet.clear` (mutating) — empties the sheet's data subtree.
    fn clear(&mut self, py: Python<'_>, name: String) -> PyResult<()> {
        let Self { inner, sheets, .. } = self;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        {
            let (ctx, tree) = tx.split();
            let sheet = sheets
                .get_mut(&name)
                .ok_or_else(|| PyValueError::new_err(format!("sheet {name:?} not opened")))?;
            sheet.clear(&ctx, tree).map_err(|e| raise_core_error(py, &e))?;
        }
        tx.mark_mutated();
        Ok(())
    }

    /// Stage attachments for a record *(mutating)*: place each `name → blob_hash`
    /// (a dict) at `<record_path>/<name>` in this transaction's live tree, so the
    /// record and its attachments commit atomically. Write the blob first with
    /// the module-level `write_blob`. Marks the transaction mutated. Returns the
    /// stored `{name: hash}` — under a policy that strips metadata, the
    /// stripped blob's hash.
    fn set_attachments(
        &mut self,
        py: Python<'_>,
        name: String,
        record_path: String,
        attachments: std::collections::HashMap<String, String>,
    ) -> PyResult<std::collections::HashMap<String, String>> {
        let items: Vec<(String, String)> = attachments.into_iter().collect();
        let Self { inner, sheets, .. } = self;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        let stored = {
            let (ctx, tree) = tx.split();
            let sheet = sheets
                .get_mut(&name)
                .ok_or_else(|| PyValueError::new_err(format!("sheet {name:?} not opened")))?;
            sheet
                .set_attachments(&ctx, tree, &record_path, &items)
                .map_err(|e| raise_core_error(py, &e))?
        };
        tx.mark_mutated();
        Ok(stored.into_iter().map(|s| (s.name, s.hash)).collect())
    }

    /// Stage a single attachment *(mutating)* — sugar over `set_attachments`.
    /// Returns the stored blob's hash.
    fn set_attachment(
        &mut self,
        py: Python<'_>,
        name: String,
        record_path: String,
        attachment_name: String,
        blob_hash: String,
    ) -> PyResult<String> {
        let mut map = std::collections::HashMap::new();
        map.insert(attachment_name.clone(), blob_hash);
        let mut stored = self.set_attachments(py, name, record_path, map)?;
        Ok(stored.remove(&attachment_name).unwrap_or_default())
    }

    /// The blob-hash map of a record's attachments (`{name: hash}`), or `None`
    /// when the record has no attachment directory. Read-only.
    fn get_attachments<'py>(
        &mut self,
        py: Python<'py>,
        name: String,
        record_path: String,
    ) -> PyResult<Option<Bound<'py, PyDict>>> {
        let Self { inner, sheets, .. } = self;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get(&name)
            .ok_or_else(|| PyValueError::new_err(format!("sheet {name:?} not opened")))?;
        match sheet
            .get_attachments(&ctx, tree, &record_path)
            .map_err(|e| raise_core_error(py, &e))?
        {
            Some(entries) => {
                let d = PyDict::new(py);
                for (attachment_name, hash) in entries {
                    d.set_item(attachment_name, hash)?;
                }
                Ok(Some(d))
            }
            None => Ok(None),
        }
    }

    /// The blob hash of a single named attachment, or `None` if absent. Read-only.
    fn get_attachment(
        &mut self,
        py: Python<'_>,
        name: String,
        record_path: String,
        attachment_name: String,
    ) -> PyResult<Option<String>> {
        let Self { inner, sheets, .. } = self;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        let (ctx, tree) = tx.split();
        let sheet = sheets
            .get(&name)
            .ok_or_else(|| PyValueError::new_err(format!("sheet {name:?} not opened")))?;
        sheet
            .get_attachment(&ctx, tree, &record_path, &attachment_name)
            .map_err(|e| raise_core_error(py, &e))
    }

    /// Remove a single named attachment *(mutating)*. Raises
    /// `NotFoundError` (`record_not_found`) when it doesn't exist. Marks mutated.
    fn delete_attachment(
        &mut self,
        py: Python<'_>,
        name: String,
        record_path: String,
        attachment_name: String,
    ) -> PyResult<()> {
        let Self { inner, sheets, .. } = self;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        {
            let (ctx, tree) = tx.split();
            let sheet = sheets
                .get_mut(&name)
                .ok_or_else(|| PyValueError::new_err(format!("sheet {name:?} not opened")))?;
            sheet
                .delete_attachment(&ctx, tree, &record_path, &attachment_name)
                .map_err(|e| raise_core_error(py, &e))?;
        }
        tx.mark_mutated();
        Ok(())
    }

    /// Stage a raw file at `path` (repo-root-relative) in this transaction's
    /// private tree — the public `tx.write_file` (specs/api/transaction.md
    /// "Raw files"). `content` is `str` (UTF-8) or `bytes`. Returns the blob
    /// hash and marks the transaction mutated.
    fn write_file(&mut self, py: Python<'_>, path: String, content: Bound<'_, PyAny>) -> PyResult<String> {
        let bytes: Vec<u8> = if let Ok(b) = content.cast::<PyBytes>() {
            b.as_bytes().to_vec()
        } else if content.cast::<PyString>().is_ok() {
            content.extract::<String>()?.into_bytes()
        } else {
            return Err(PyTypeError::new_err("write_file: content must be str or bytes"));
        };
        let Self { inner, .. } = self;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        let hash = {
            let (ctx, tree) = tx.split();
            tree.write_child_bytes(&ctx, &path, &bytes).map_err(|e| {
                raise_core_error(
                    py,
                    &gitsheets_core::Error::CommitFailed {
                        message: format!("write_file {path:?} failed: {e}"),
                    },
                )
            })?
        };
        tx.mark_mutated();
        Ok(hash.to_string())
    }

    /// Delete a raw file at `path` (repo-root-relative) — `write_file`'s
    /// inverse. Returns whether a blob existed there; a miss does not mark
    /// the transaction mutated.
    fn delete_file(&mut self, py: Python<'_>, path: String) -> PyResult<bool> {
        let Self { inner, .. } = self;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        let existed = {
            let (ctx, tree) = tx.split();
            tree.delete_child_deep(&ctx, &path).map_err(|e| {
                raise_core_error(
                    py,
                    &gitsheets_core::Error::CommitFailed {
                        message: format!("delete_file {path:?} failed: {e}"),
                    },
                )
            })?
        };
        if existed {
            tx.mark_mutated();
        }
        Ok(existed)
    }

    /// Remove all attachments for a record *(mutating)*. A no-op when the record
    /// has no attachment directory — in that case the transaction is NOT marked
    /// mutated. Returns whether anything was removed.
    fn delete_attachments(
        &mut self,
        py: Python<'_>,
        name: String,
        record_path: String,
    ) -> PyResult<bool> {
        let Self { inner, sheets, .. } = self;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        let removed = {
            let (ctx, tree) = tx.split();
            let sheet = sheets
                .get_mut(&name)
                .ok_or_else(|| PyValueError::new_err(format!("sheet {name:?} not opened")))?;
            sheet
                .delete_attachments(&ctx, tree, &record_path)
                .map_err(|e| raise_core_error(py, &e))?
        };
        if removed {
            tx.mark_mutated();
        }
        Ok(removed)
    }

    /// Materialize the rollup sheet `sheet` (opened first) into this
    /// transaction's tree (spec: `behaviors/rollups.md` "Materializing
    /// explicitly"): recompute every stale or missing rollup record and
    /// delete orphaned ones. Returns `{"recomputed": [...], "deleted": [...]}`
    /// of partition paths; the transaction stays unmutated (no commit) when
    /// nothing was stale. `TypeError` on a non-rollup sheet.
    fn materialize_rollups<'py>(&mut self, py: Python<'py>, sheet: String) -> PyResult<Bound<'py, PyDict>> {
        let Self { inner, sheets, .. } = self;
        let tx = inner
            .as_mut()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        let out = {
            let (ctx, tree) = tx.split();
            let s = sheets
                .get_mut(&sheet)
                .ok_or_else(|| PyValueError::new_err(format!("sheet {sheet:?} not opened")))?;
            if !s.is_rollup() {
                return Err(PyTypeError::new_err(format!("materialize_rollups: sheet {sheet:?} is not a rollup sheet")));
            }
            s.materialize(&ctx, tree).map_err(|e| raise_core_error(py, &e))?
        };
        if !out.is_empty() {
            tx.mark_mutated();
        }
        let d = PyDict::new(py);
        d.set_item("recomputed", out.recomputed)?;
        d.set_item("deleted", out.deleted)?;
        Ok(d)
    }

    /// Whether a mutating call has run in this transaction — lets the host
    /// discard an unborn-branch bootstrap that staged nothing (Node's
    /// `isMutated`; specs/behaviors/default-branch.md "Python binding").
    fn is_mutated(&self) -> bool {
        self.inner.as_ref().is_some_and(|t| t.is_mutated())
    }

    /// The parent commit hash captured at open (`None` on a fresh repo).
    fn parent_commit_hash(&self) -> Option<String> {
        self.inner.as_ref().and_then(|t| t.parent_commit_hash())
    }

    /// Finalize: commit-on-success-only with no-op detection + `parent_moved`
    /// re-check + CAS ref movement. Returns `{ "commit_hash", "tree_hash",
    /// "ref_name", "parent_commit_hash" }` (a no-op leaves `commit_hash = None`).
    fn finalize<'py>(&mut self, py: Python<'py>) -> PyResult<Bound<'py, PyDict>> {
        let tx = self
            .inner
            .take()
            .ok_or_else(|| PyRuntimeError::new_err("transaction is already finalized"))?;
        match tx.finalize() {
            Ok(r) => {
                let d = PyDict::new(py);
                d.set_item("commit_hash", r.commit_hash)?;
                d.set_item("tree_hash", r.tree_hash)?;
                d.set_item("ref_name", r.ref_name)?;
                d.set_item("parent_commit_hash", r.parent_commit_hash)?;
                d.set_item("replaced_commit_hash", r.replaced_commit_hash)?;
                let issues = PyList::empty(py);
                for i in r.issues {
                    issues.append(issue_to_py(py, i)?)?;
                }
                d.set_item("issues", issues)?;
                let reconciled = PyList::empty(py);
                for (source, commit) in r.reconciled {
                    let e = PyDict::new(py);
                    e.set_item("source", source)?;
                    e.set_item("commit", commit)?;
                    reconciled.append(e)?;
                }
                d.set_item("reconciled", reconciled)?;
                Ok(d)
            }
            Err(err) => Err(raise_core_error(py, &err)),
        }
    }

    /// Discard without committing (handler raised). Releases the writer slot.
    fn discard(&mut self) {
        if let Some(tx) = self.inner.take() {
            tx.discard();
        }
    }
}

/// Discover every sheet declared in `<open_root>/.gitsheets/*.toml` in the tree
/// `tree_ref`. Sorted bare names.
#[pyfunction]
fn core_discover_sheets(
    py: Python<'_>,
    git_dir: String,
    tree_ref: String,
    open_root: String,
) -> PyResult<Vec<String>> {
    let repo = record::open_repo(&git_dir).map_err(|e| raise_core_error(py, &e))?;
    let ctx = Context::new(&repo, tree_cache());
    let mut tree = record::resolve_tree(&repo, &tree_ref).map_err(|e| raise_core_error(py, &e))?;
    store::discover_sheets(&ctx, &mut tree, &open_root).map_err(|e| raise_core_error(py, &e))
}

/// The `open_store` `config_missing` check: every validator must name a declared
/// sheet. Raises `ConfigError` otherwise.
#[pyfunction]
fn core_check_validators(
    py: Python<'_>,
    declared: Vec<String>,
    validator_names: Vec<String>,
) -> PyResult<()> {
    store::check_validators(&declared, &validator_names).map_err(|e| raise_core_error(py, &e))
}

/// Raise the typed exception for a given stable error `code` — the boundary-test
/// entry point exercising the error-variant → typed-class mapping.
#[pyfunction]
fn simulate_core_error(py: Python<'_>, code: String) -> PyResult<()> {
    match gitsheets_core::example_error(&code) {
        Some(err) => Err(raise_core_error(py, &err)),
        None => Err(PyValueError::new_err(format!("unknown error code '{code}'"))),
    }
}

// ── module ────────────────────────────────────────────────────────────────────

#[pymodule]
fn _gitsheets(m: &Bound<'_, PyModule>) -> PyResult<()> {
    let py = m.py();

    // Typed exceptions.
    m.add("GitsheetsError", py.get_type::<GitsheetsError>())?;
    m.add("ConfigError", py.get_type::<ConfigError>())?;
    m.add("ValidationError", py.get_type::<ValidationError>())?;
    m.add("TransactionError", py.get_type::<TransactionError>())?;
    m.add("IndexError", py.get_type::<IndexError>())?;
    m.add("RefError", py.get_type::<RefError>())?;
    m.add("PathTemplateError", py.get_type::<PathTemplateError>())?;
    m.add("NotFoundError", py.get_type::<NotFoundError>())?;
    m.add("ContractError", py.get_type::<ContractError>())?;
    m.add("AggregationError", py.get_type::<AggregationError>())?;

    // Stateful classes.
    m.add_class::<CompiledDefinition>()?;
    m.add_class::<CoreTransaction>()?;

    // Functions.
    m.add_function(wrap_pyfunction!(roundtrip, m)?)?;
    m.add_function(wrap_pyfunction!(blob_header, m)?)?;
    m.add_function(wrap_pyfunction!(sync_branch, m)?)?;
    m.add_function(wrap_pyfunction!(is_ancestor, m)?)?;
    m.add_function(wrap_pyfunction!(commit_read, m)?)?;
    m.add_function(wrap_pyfunction!(tree_list, m)?)?;
    m.add_function(wrap_pyfunction!(tag_set, m)?)?;
    m.add_function(wrap_pyfunction!(merge_sheets, m)?)?;
    m.add_function(wrap_pyfunction!(merge_record_texts, m)?)?;
    m.add_function(wrap_pyfunction!(parse_records, m)?)?;
    m.add_function(wrap_pyfunction!(serialize_records, m)?)?;
    m.add_function(wrap_pyfunction!(render_paths_batch, m)?)?;
    m.add_function(wrap_pyfunction!(sheet_titles, m)?)?;
    m.add_function(wrap_pyfunction!(validate_batch, m)?)?;
    m.add_function(wrap_pyfunction!(canonical_contract_hash, m)?)?;
    m.add_function(wrap_pyfunction!(verify_sheet_contract, m)?)?;
    m.add_function(wrap_pyfunction!(run_comparator, m)?)?;
    m.add_function(wrap_pyfunction!(record_read, m)?)?;
    m.add_function(wrap_pyfunction!(record_write, m)?)?;
    m.add_function(wrap_pyfunction!(record_delete, m)?)?;
    m.add_function(wrap_pyfunction!(record_list, m)?)?;
    m.add_function(wrap_pyfunction!(write_blob, m)?)?;
    m.add_function(wrap_pyfunction!(substrate_stats, m)?)?;
    m.add_function(wrap_pyfunction!(substrate_reset, m)?)?;
    m.add_function(wrap_pyfunction!(create_patch, m)?)?;
    m.add_function(wrap_pyfunction!(apply_merge_patch, m)?)?;
    m.add_function(wrap_pyfunction!(diff_records, m)?)?;
    m.add_function(wrap_pyfunction!(record_query, m)?)?;
    m.add_function(wrap_pyfunction!(record_query_candidates, m)?)?;
    m.add_function(wrap_pyfunction!(record_aggregate, m)?)?;
    m.add_function(wrap_pyfunction!(rollup_status, m)?)?;
    m.add_function(wrap_pyfunction!(check_records, m)?)?;
    m.add_function(wrap_pyfunction!(sources, m)?)?;
    m.add_function(wrap_pyfunction!(core_check_sources, m)?)?;
    m.add_function(wrap_pyfunction!(follow, m)?)?;
    m.add_function(wrap_pyfunction!(read_reference, m)?)?;
    m.add_function(wrap_pyfunction!(reference_usage, m)?)?;
    m.add_function(wrap_pyfunction!(sheet_geometry, m)?)?;
    m.add_function(wrap_pyfunction!(tree_read_blob, m)?)?;
    m.add_function(wrap_pyfunction!(tree_entry_hash, m)?)?;
    m.add_function(wrap_pyfunction!(blob_read, m)?)?;
    m.add_function(wrap_pyfunction!(template_field_names, m)?)?;
    m.add_function(wrap_pyfunction!(record_index_unique, m)?)?;
    m.add_function(wrap_pyfunction!(record_index_multi, m)?)?;
    m.add_function(wrap_pyfunction!(core_discover_sheets, m)?)?;
    m.add_function(wrap_pyfunction!(core_check_validators, m)?)?;
    m.add_function(wrap_pyfunction!(simulate_core_error, m)?)?;

    Ok(())
}
