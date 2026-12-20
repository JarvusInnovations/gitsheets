//! Schema files: a `$ref` from a sheet schema to a JSON file in the tree.
//!
//! Per [`specs/behaviors/validation.md` § Schema files](../../../specs/behaviors/validation.md),
//! a `$ref` whose value does not start with `#` names a JSON document in the
//! same git tree the sheet config was read from, resolved against the tree
//! path of the document holding the `$ref`. This module loads every such
//! document up front ([`load_schema_files`]) — refusing URI schemes, absolute
//! paths, paths that climb above the tree root, missing blobs and non-JSON
//! blobs with [`Error::ConfigInvalid`], and strict-checking each file's
//! keywords — and hands them to the `jsonschema` builder through a base URI
//! for the config's tree path plus an in-memory [`Retrieve`] implementation
//! ([`SchemaFiles::configure`]). `$ref` evaluation itself stays the crate's
//! own, so issue paths through a file `$ref` look exactly like paths through
//! an internal one.
//!
//! Nothing here ever reads the working directory or the network.

use std::collections::BTreeMap;
use std::sync::Arc;

use holo_tree::{Context, MutableTree};
use jsonschema::{Retrieve, Uri};
use serde_json::Value as Json;

use crate::error::{Error, Result};
use crate::record;
use crate::validation::{reject_unknown_keywords_in_file, walk_schema};

/// The URI scheme schema documents are addressed by while compiling: a tree
/// path `a/b.json` is `gitsheets-tree:///a/b.json`. Never fetched — the
/// retriever only serves documents already loaded from the tree.
const SCHEME: &str = "gitsheets-tree";

/// How many root-level `$ref` hops [`root_required`] follows before giving up
/// (a cycle of root `$ref`s has no `required` to find).
const MAX_ROOT_HOPS: usize = 32;

/// The schema files a sheet schema references, loaded from one tree, keyed by
/// normalized tree path, plus the tree path of the config the schema came
/// from (the base every top-level `$ref` resolves against).
#[derive(Clone, Debug, Default)]
pub struct SchemaFiles {
    base_path: String,
    docs: BTreeMap<String, Json>,
}

impl SchemaFiles {
    /// No file refs: compile with no base URI and no retriever, exactly as a
    /// schema without file refs always has.
    pub fn is_empty(&self) -> bool {
        self.docs.is_empty()
    }

    /// The loaded document at a normalized tree path, if any.
    pub fn get(&self, path: &str) -> Option<&Json> {
        self.docs.get(path)
    }

    /// Point a `jsonschema` builder at these documents: the config's tree path
    /// as the base URI, and a retriever that serves only the loaded files.
    /// A no-op when there are no file refs.
    pub(crate) fn configure<'a>(
        &self,
        opts: jsonschema::ValidationOptions<'a>,
    ) -> jsonschema::ValidationOptions<'a> {
        if self.is_empty() {
            return opts;
        }
        opts.with_base_uri(path_to_uri(&self.base_path))
            .with_retriever(TreeRetriever {
                docs: Arc::new(self.docs.clone()),
            })
    }
}

/// Serves loaded schema files by URI. Anything else — a document that was not
/// loaded, a `https:` URI reached through a `$id` — is an error: gitsheets
/// never fetches.
struct TreeRetriever {
    docs: Arc<BTreeMap<String, Json>>,
}

impl Retrieve for TreeRetriever {
    fn retrieve(
        &self,
        uri: &Uri<String>,
    ) -> std::result::Result<Json, Box<dyn std::error::Error + Send + Sync>> {
        let text = uri.as_str();
        let prefix = format!("{SCHEME}:///");
        let Some(rest) = text.strip_prefix(&prefix) else {
            return Err(format!(
                "gitsheets does not fetch schemas: {text} (a schema $ref must be a relative path to a JSON file in the repository)"
            )
            .into());
        };
        let path = percent_decode(rest.split('#').next().unwrap_or(""));
        self.docs
            .get(&path)
            .cloned()
            .ok_or_else(|| format!("schema file {path} was not loaded").into())
    }
}

/// Load every JSON file `schema` (read from the config blob at
/// `config_path`) reaches through file `$ref`s, transitively, from `tree`.
///
/// Fast path: a schema with no file refs reads nothing and returns an empty
/// set.
pub fn load_schema_files(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    config_path: &str,
    schema: &Json,
) -> Result<SchemaFiles> {
    let base_path = normalize_tree_path(config_path).unwrap_or_default();
    let mut files = SchemaFiles {
        base_path: base_path.clone(),
        docs: BTreeMap::new(),
    };
    let first = file_refs(schema, &base_path, config_path)?;
    if first.is_empty() {
        return Ok(files);
    }
    let mut pending = first;
    while let Some(path) = pending.pop() {
        if files.docs.contains_key(&path) {
            continue;
        }
        let doc = read_schema_file(ctx, tree, config_path, &path)?;
        pending.extend(file_refs(&doc, &path, config_path)?);
        files.docs.insert(path, doc);
    }
    Ok(files)
}

/// Like [`load_schema_files`], but when `schema` holds a file ref and no
/// location is known — the standalone validate entry points without a
/// `schemaSource` — fail with a `ConfigError` saying so instead of the
/// crate's "No base URI is available".
pub fn require_no_file_refs(schema: &Json) -> Result<()> {
    let mut found: Option<String> = None;
    walk_schema(schema, &mut |key, value| {
        if found.is_none() && key == "$ref" {
            if let Json::String(r) = value {
                if !r.starts_with('#') {
                    found = Some(r.clone());
                }
            }
        }
        Ok(())
    })?;
    match found {
        Some(r) => Err(Error::ConfigInvalid {
            message: format!(
                "schema $ref {r:?} names a schema file, which resolves against where the schema was read from; pass the schema's source (git dir, tree, and config path) to resolve it"
            ),
        }),
        None => Ok(()),
    }
}

/// The top-level `required` list of `schema` as Draft 7 evaluates it: when the
/// root is a `$ref`, its siblings are ignored and the referenced document's
/// root (or the fragment it points at) is what counts — followed through a
/// chain of root-level `$ref`s.
pub(crate) fn root_required(schema: &Json, files: &SchemaFiles) -> Vec<String> {
    root_document(schema, files)
        .and_then(|doc| doc.get("required"))
        .and_then(Json::as_array)
        .map(|items| items.iter().filter_map(Json::as_str).map(str::to_string).collect())
        .unwrap_or_default()
}

/// The schema object Draft 7 evaluates at the root of `schema`: `schema`
/// itself, or — when its root is a `$ref` — the referenced document's root
/// (or the fragment it points at), followed through a chain of root-level
/// `$ref`s. `None` when the chain cannot be followed (a file not loaded, a
/// fragment that resolves to nothing).
pub(crate) fn root_document<'a>(schema: &'a Json, files: &'a SchemaFiles) -> Option<&'a Json> {
    let mut doc: &Json = schema;
    // The document the current `doc` lives in, for resolving `#`-only refs and
    // relative paths: (tree path, whole document).
    let mut holder_path = files.base_path.clone();
    let mut holder_doc: &Json = schema;
    for _ in 0..MAX_ROOT_HOPS {
        let Some(Json::String(r)) = doc.get("$ref") else {
            break;
        };
        let (path_part, fragment) = split_ref(r);
        if !path_part.is_empty() {
            let Ok(path) = resolve_ref_path(&holder_path, path_part) else {
                return None;
            };
            let loaded = files.get(&path)?;
            holder_path = path;
            holder_doc = loaded;
        }
        doc = pointer(holder_doc, fragment)?;
    }
    Some(doc)
}

// ── internals ───────────────────────────────────────────────────────────────

/// Every file `$ref` in `doc` (which lives at `holder_path`), resolved to a
/// normalized tree path. A refused form is `ConfigInvalid`.
fn file_refs(doc: &Json, holder_path: &str, config_path: &str) -> Result<Vec<String>> {
    let mut out = Vec::new();
    walk_schema(doc, &mut |key, value| {
        if key != "$ref" {
            return Ok(());
        }
        let Json::String(r) = value else {
            return Ok(());
        };
        let (path_part, _) = split_ref(r);
        if path_part.is_empty() {
            return Ok(());
        }
        let path = resolve_ref_path(holder_path, path_part).map_err(|why| Error::ConfigInvalid {
            message: format!(
                "{config_path}: schema $ref {r:?}{} {why}",
                in_file(holder_path, config_path)
            ),
        })?;
        out.push(path);
        Ok(())
    })?;
    Ok(out)
}

/// ` in <file>` when the `$ref` sits in a schema file rather than the config.
fn in_file(holder_path: &str, config_path: &str) -> String {
    if normalize_tree_path(config_path).as_deref() == Ok(holder_path) {
        String::new()
    } else {
        format!(" (in {holder_path})")
    }
}

/// Read, parse and strict-check one schema file.
fn read_schema_file(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    config_path: &str,
    path: &str,
) -> Result<Json> {
    let bytes = tree
        .read_blob(ctx, path)
        .map_err(record::map_ht)?
        .ok_or_else(|| Error::ConfigInvalid {
            message: format!(
                "{config_path}: schema file {path} is not in the tree (schema files are read from the commit, not the working directory)"
            ),
        })?;
    let doc: Json = serde_json::from_slice(&bytes).map_err(|e| Error::ConfigInvalid {
        message: format!("{config_path}: schema file {path} is not valid JSON: {e}"),
    })?;
    if !(doc.is_object() || doc.is_boolean()) {
        return Err(Error::ConfigInvalid {
            message: format!(
                "{config_path}: schema file {path} must hold a JSON Schema object (or boolean schema)"
            ),
        });
    }
    reject_unknown_keywords_in_file(&doc).map_err(|e| Error::ConfigInvalid {
        message: format!("{config_path}: schema file {path}: {}", e.message()),
    })?;
    Ok(doc)
}

/// Split a `$ref` into its (path, fragment) parts.
fn split_ref(r: &str) -> (&str, &str) {
    match r.split_once('#') {
        Some((p, f)) => (p, f),
        None => (r, ""),
    }
}

/// Resolve the path part of a `$ref` against the tree path of the document
/// holding it. `Err` carries the reason a form is refused.
fn resolve_ref_path(holder_path: &str, path_part: &str) -> std::result::Result<String, &'static str> {
    if has_scheme(path_part) {
        return Err("has a URI scheme; gitsheets never fetches schemas — use a relative path to a JSON file in the repository");
    }
    if path_part.starts_with('/') {
        return Err("is an absolute path; schema file refs are relative to the file holding the $ref");
    }
    if path_part.contains('?') {
        return Err("has a query string; schema file refs are plain relative paths");
    }
    let mut segs: Vec<String> = holder_path.split('/').filter(|s| !s.is_empty()).map(str::to_string).collect();
    segs.pop(); // the holding file itself
    for seg in percent_decode(path_part).split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if segs.pop().is_none() {
                    return Err("climbs above the repository tree root");
                }
            }
            s => segs.push(s.to_string()),
        }
    }
    if segs.is_empty() {
        return Err("does not name a file");
    }
    Ok(segs.join("/"))
}

/// RFC 3986 scheme check: `ALPHA *( ALPHA / DIGIT / "+" / "-" / "." ) ":"`
/// before any `/`.
fn has_scheme(s: &str) -> bool {
    let Some(colon) = s.find(':') else {
        return false;
    };
    let head = &s[..colon];
    if head.contains('/') {
        return false;
    }
    let mut chars = head.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

/// Normalize a tree path (`./.gitsheets/x.toml`, `a//b`) to `a/b` form.
fn normalize_tree_path(path: &str) -> std::result::Result<String, ()> {
    let mut segs: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                segs.pop().ok_or(())?;
            }
            s => segs.push(s),
        }
    }
    Ok(segs.join("/"))
}

/// A JSON Pointer lookup for a (percent-encoded) URI fragment. An empty
/// fragment is the whole document.
fn pointer<'a>(doc: &'a Json, fragment: &str) -> Option<&'a Json> {
    let frag = percent_decode(fragment);
    if frag.is_empty() {
        return Some(doc);
    }
    if !frag.starts_with('/') {
        // A plain-name fragment (an anchor) — not followed for `required`.
        return None;
    }
    doc.pointer(&frag)
}

/// `gitsheets-tree:///<percent-encoded path>`.
fn path_to_uri(path: &str) -> String {
    let mut out = format!("{SCHEME}:///");
    for b in path.bytes() {
        let c = b as char;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_' | '~' | '/') {
            out.push(c);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = |b: u8| (b as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_relative_forms() {
        let cfg = ".gitsheets/items.toml";
        assert_eq!(resolve_ref_path(cfg, "./schemas/a.json").unwrap(), ".gitsheets/schemas/a.json");
        assert_eq!(resolve_ref_path(cfg, "schemas/a.json").unwrap(), ".gitsheets/schemas/a.json");
        assert_eq!(resolve_ref_path(cfg, "../schemas/a.json").unwrap(), "schemas/a.json");
        assert_eq!(
            resolve_ref_path("sub/.gitsheets/items.toml", "../../x.json").unwrap(),
            "x.json"
        );
        assert_eq!(resolve_ref_path(cfg, "a%20b.json").unwrap(), ".gitsheets/a b.json");
    }

    #[test]
    fn refuses_other_forms() {
        let cfg = ".gitsheets/items.toml";
        assert!(resolve_ref_path(cfg, "https://example.com/a.json").is_err());
        assert!(resolve_ref_path(cfg, "file:./a.json").is_err());
        assert!(resolve_ref_path(cfg, "urn:x:y").is_err());
        assert!(resolve_ref_path(cfg, "/schemas/a.json").is_err());
        assert!(resolve_ref_path(cfg, "//host/a.json").is_err());
        assert!(resolve_ref_path(cfg, "../../a.json").is_err());
        assert!(resolve_ref_path(cfg, "a.json?x=1").is_err());
    }

    #[test]
    fn uri_round_trips_through_percent_encoding() {
        let uri = path_to_uri(".gitsheets/a b/ü.json");
        let rest = uri.strip_prefix("gitsheets-tree:///").unwrap();
        assert_eq!(percent_decode(rest), ".gitsheets/a b/ü.json");
    }

    #[test]
    fn missing_location_is_a_clear_config_error() {
        let schema = serde_json::json!({ "$ref": "./a.json" });
        let err = require_no_file_refs(&schema).unwrap_err();
        assert_eq!(err.code(), "config_invalid");
        assert!(err.message().contains("./a.json"));
        require_no_file_refs(&serde_json::json!({ "$ref": "#/definitions/a" })).unwrap();
    }
}
