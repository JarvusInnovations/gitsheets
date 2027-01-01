//! Record titles in WebAssembly.
//!
//! The `gitsheets/title` entry of the npm package loads this module, so an
//! editor in a browser titles a record with the evaluator a commit uses
//! (`specs/behaviors/titles.md` "In a browser"). It is `gitsheets-core`
//! without its `repo` feature behind three functions, and imports nothing.
//!
//! One module instance holds one sheet's title rule. Every call takes and
//! returns UTF-8 JSON. The caller writes its input into a buffer from
//! [`gs_alloc`], which the call frees; the reply stays readable until the
//! next call. A reply is `{"ok": …}` or `{"error": {"class", "code", "message"}}`.

use std::cell::RefCell;

use gitsheets_core::{Datetime, Error, Titler, Value};
use serde_json::{json, Value as Json};

/// The core needs a random source to link, for a clock-free, entropy-free
/// realm that never calls it.
#[cfg(target_arch = "wasm32")]
#[no_mangle]
unsafe extern "Rust" fn __getrandom_v03_custom(_dest: *mut u8, _len: usize) -> Result<(), getrandom::Error> {
    Err(getrandom::Error::UNSUPPORTED)
}

thread_local! {
    static TITLER: RefCell<Option<Titler>> = const { RefCell::new(None) };
    static REPLY: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// A buffer of `len` bytes for the next call's input.
#[no_mangle]
pub extern "C" fn gs_alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()) as *mut u8
}

/// Compile a title rule, `{"path", "title"?, "body"?}`; `ok` is the list of
/// fields the title template names. Returns the reply's length, to read at
/// [`gs_reply`].
///
/// # Safety
/// `ptr` is from [`gs_alloc`] with this `len`, and not used again.
#[no_mangle]
pub unsafe extern "C" fn gs_compile(ptr: *mut u8, len: usize) -> usize {
    let input = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    reply(compile(&input))
}

/// Title a record, `{"record": <encoded>, "key"?}`; `ok` is
/// `{"title", "source"}`. See [`decode`] for the record's encoding.
///
/// # Safety
/// `ptr` is from [`gs_alloc`] with this `len`, and not used again.
#[no_mangle]
pub unsafe extern "C" fn gs_title(ptr: *mut u8, len: usize) -> usize {
    let input = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    reply(title(&input))
}

/// Where the last reply is.
#[no_mangle]
pub extern "C" fn gs_reply() -> *const u8 {
    REPLY.with_borrow(|r| r.as_ptr())
}

fn reply(result: Result<Json, Error>) -> usize {
    let body = match result {
        Ok(ok) => json!({ "ok": ok }),
        Err(e) => json!({ "error": { "class": e.class().as_str(), "code": e.code(), "message": e.message() } }),
    };
    REPLY.with_borrow_mut(|r| {
        *r = body.to_string().into_bytes();
        r.len()
    })
}

fn unrenderable(message: impl Into<String>) -> Error {
    Error::PathRenderFailed { message: message.into() }
}

fn parse(input: &[u8]) -> Result<Json, Error> {
    serde_json::from_slice(input).map_err(|e| unrenderable(format!("cannot read the input: {e}")))
}

fn compile(input: &[u8]) -> Result<Json, Error> {
    let config = parse(input)?;
    let text = |key: &str| config.get(key).and_then(Json::as_str);
    let titler = Titler::compile(text("path").unwrap_or_default(), text("title"), text("body"))?;
    let fields = titler.field_names();
    TITLER.set(Some(titler));
    Ok(json!(fields))
}

fn title(input: &[u8]) -> Result<Json, Error> {
    let call = parse(input)?;
    let record = decode(call.get("record").unwrap_or(&Json::Null))?;
    TITLER.with_borrow_mut(|titler| {
        let titler = titler.as_mut().ok_or_else(|| unrenderable("no title rule is compiled"))?;
        let title = titler.title_of(&record, call.get("key").and_then(Json::as_str))?;
        Ok(json!({ "title": title.text, "source": title.source.as_str() }))
    })
}

/// A record value from its JSON encoding. A string, a boolean and an object
/// are themselves. What JSON cannot say is an array led by its kind:
/// `["a", …]` an array, `["i", "42"]` an integer, `["f", "1.5"]` a float
/// (`NaN` and the infinities by name), `["d", "<RFC 3339>"]` a datetime.
fn decode(json: &Json) -> Result<Value, Error> {
    Ok(match json {
        Json::String(s) => Value::String(s.clone()),
        Json::Bool(b) => Value::Boolean(*b),
        Json::Object(fields) => Value::Table(
            fields
                .iter()
                .map(|(k, v)| Ok((k.clone(), decode(v)?)))
                .collect::<Result<indexmap::IndexMap<_, _>, Error>>()?,
        ),
        Json::Array(items) => match items.as_slice() {
            [Json::String(kind), rest @ ..] if kind == "a" => {
                Value::Array(rest.iter().map(decode).collect::<Result<_, _>>()?)
            }
            [Json::String(kind), Json::String(text)] => {
                let bad = || unrenderable(format!("cannot read {text:?} as a record value"));
                match kind.as_str() {
                    "i" => Value::Integer(
                        text.parse()
                            .map_err(|_| unrenderable("integer is outside the i64 range TOML permits"))?,
                    ),
                    // Rust reads JavaScript's spelling of every number.
                    "f" => Value::Float(text.parse().map_err(|_| bad())?),
                    "d" => Value::Datetime(text.parse::<Datetime>().map_err(|_| bad())?),
                    _ => return Err(bad()),
                }
            }
            _ => return Err(unrenderable("malformed record encoding")),
        },
        Json::Number(_) | Json::Null => return Err(unrenderable("malformed record encoding")),
    })
}
