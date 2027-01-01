//! References — fields whose values name records of another sheet, of one of
//! several sheets, or of a sheet in a named source
//! (`specs/behaviors/references.md`, `specs/behaviors/sources.md`).
//!
//! Entry points:
//!
//! - [`validate_declarations`] — the open-time config rules, called from
//!   [`Sheet::open`](crate::sheet::Sheet::open).
//! - [`run_pass`] — the commit-time reference pass, called from
//!   [`Transaction::finalize`](crate::transaction::Transaction::finalize)
//!   after the rollup pass: written referrers must resolve, removed targets
//!   must be unreferenced, a changed definition checks its whole referring
//!   sheet, a moved pin is a change to every target in its source.
//! - [`check_records`] — the whole-sheet check behind `sheet.checkRecords()`.
//! - [`follow`], [`read_reference`] — reading through a reference.
//! - [`usage`] — which records of a target sheet are referenced, by whom.
//!
//! The pass reads the trees by id (clean `MutableTree`s), parses only
//! frontmatter, and keeps its per-target state (value sets, each source's
//! pinned tree and sheet configs) for one pass. It does not use the
//! secondary indexes, which are host-defined.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use holo_tree::{Context, MutableTree, ObjectId};
use indexmap::IndexMap;

use crate::canonical;
use crate::codec;
use crate::config::{self, FormatConfig, ReferenceConfig, SheetConfig, TargetPattern};
use crate::error::{Error, IssueSource, ReferenceIssue, Result, ValidationIssue};
use crate::record;
use crate::rollup::subtree_at;
use crate::sheet::{join_path, Sheet};
use crate::source;
use crate::store::discover_sheets;
use crate::title::{record_label, Titler};
use crate::value::Value;

/// Rollup records are always TOML (`rollup.rs`).
const ROLLUP_EXTENSION: &str = ".toml";

// ── open-time rules ──────────────────────────────────────────────────────────

/// Check a sheet's reference declarations against the tree it opens from
/// (`references.md` "Config rules"). `config_blob_path` is the sheet's own
/// config path; local targets are its siblings. Reads only the local targets'
/// configs; source targets are resolved when references are.
pub fn validate_declarations(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    config_blob_path: &str,
    config: &SheetConfig,
) -> Result<()> {
    let dir = config_dir(config_blob_path);
    for (field, fcfg) in &config.fields {
        let Some(reference) = &fcfg.reference else { continue };
        let invalid = |m: String| Error::ConfigInvalid {
            message: format!("{config_blob_path}: gitsheet.fields.{field}.reference {m}"),
        };
        if config.rollup.is_some() {
            return Err(invalid(
                "is not allowed on a rollup sheet: its records are derived, never written".into(),
            ));
        }
        if config.format.body.as_deref() == Some(field.as_str()) {
            return Err(invalid(format!(
                "names the body field {field:?}; references are read from frontmatter"
            )));
        }
        let local_targets: Vec<(&str, Option<&str>)> = match reference {
            ReferenceConfig::One { sheet, field: tf, source: None } => vec![(sheet.as_str(), tf.as_deref())],
            ReferenceConfig::One { .. } => Vec::new(),
            ReferenceConfig::Many { targets } => targets
                .iter()
                .filter(|t| t.source.is_none())
                .filter_map(|t| t.sheet.as_deref().map(|s| (s, None)))
                .collect(),
        };
        for (sheet, tf) in local_targets {
            let target_path = join_path(&[&dir, &format!("{sheet}.toml")]);
            let target = match read_config(ctx, tree, &target_path)? {
                None => {
                    return Err(invalid(format!(
                        "names sheet {sheet:?}, which has no config at {target_path}"
                    )))
                }
                Some(Err(e)) => {
                    return Err(invalid(format!(
                        "names sheet {sheet:?}, whose config does not parse: {}",
                        e.message()
                    )))
                }
                Some(Ok(c)) => c,
            };
            if let Some(tf) = tf {
                if target.format.body.as_deref() == Some(tf) {
                    return Err(invalid(format!(
                        "field {tf:?} is the body field of sheet {sheet:?}; a reference matches frontmatter fields"
                    )));
                }
            }
        }
    }
    Ok(())
}

fn config_dir(config_blob_path: &str) -> String {
    config_blob_path
        .rsplit_once('/')
        .map(|(d, _)| d.to_string())
        .unwrap_or_else(|| ".".to_string())
}

/// `None` when no config blob lives at `path`; `Some(Err)` when it does not
/// parse.
fn read_config(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    path: &str,
) -> Result<Option<Result<SheetConfig>>> {
    let Some((_, bytes)) = record::read_blob_entry(ctx, tree, path)? else {
        return Ok(None);
    };
    let parsed = String::from_utf8(bytes)
        .map_err(|e| Error::ConfigInvalid {
            message: format!("{path}: config is not valid UTF-8: {e}"),
        })
        .and_then(|text| canonical::parse(&text))
        .and_then(|raw| config::parse_config(&raw, path));
    Ok(Some(parsed))
}

// ── targets and declarations ─────────────────────────────────────────────────

/// A concrete target sheet: one of this tree's (`source = None`) or one of a
/// source's, as pinned.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Tgt {
    pub source: Option<String>,
    pub sheet: String,
}

impl Tgt {
    fn label(&self) -> String {
        match &self.source {
            Some(s) => format!("{s}:{}", self.sheet),
            None => self.sheet.clone(),
        }
    }
}

#[derive(Clone, Debug)]
enum DeclKind {
    /// A fixed target: values are keys (or `field` values).
    One { tgt: Tgt, field: Option<String> },
    /// Values are reference tables naming one of these targets.
    Many { targets: Vec<TargetPattern> },
}

/// One declared reference field.
#[derive(Clone, Debug)]
struct Decl {
    field: String,
    kind: DeclKind,
}

impl Decl {
    fn of(field: &str, r: &ReferenceConfig) -> Decl {
        let kind = match r {
            ReferenceConfig::One { sheet, field: tf, source } => DeclKind::One {
                tgt: Tgt {
                    source: source.clone(),
                    sheet: sheet.clone(),
                },
                field: tf.clone(),
            },
            ReferenceConfig::Many { targets } => DeclKind::Many { targets: targets.clone() },
        };
        Decl {
            field: field.to_string(),
            kind,
        }
    }

    /// The identifying field (`None` = key).
    fn target_field(&self) -> Option<&str> {
        match &self.kind {
            DeclKind::One { field, .. } => field.as_deref(),
            DeclKind::Many { .. } => None,
        }
    }

    /// Whether this declaration may name a record of `src` (any sheet).
    fn may_name_source(&self, src: Option<&str>) -> bool {
        match &self.kind {
            DeclKind::One { tgt, .. } => tgt.source.as_deref() == src,
            DeclKind::Many { targets } => targets.iter().any(|t| t.source.as_deref() == src),
        }
    }

    /// Whether this declaration may name a record of `tgt`.
    fn may_name(&self, tgt: &Tgt) -> bool {
        match &self.kind {
            DeclKind::One { tgt: t, .. } => t == tgt,
            DeclKind::Many { targets } => targets.iter().any(|p| p.allows(tgt.source.as_deref(), &tgt.sheet)),
        }
    }

    /// The target an issue names when the value names none.
    fn default_target(&self) -> Tgt {
        match &self.kind {
            DeclKind::One { tgt, .. } => tgt.clone(),
            DeclKind::Many { targets } => Tgt {
                source: targets[0].source.clone(),
                sheet: targets[0].sheet.clone().unwrap_or_else(|| "*".into()),
            },
        }
    }
}

fn decls_of(config: &SheetConfig) -> Vec<Decl> {
    config
        .fields
        .iter()
        .filter_map(|(field, f)| f.reference.as_ref().map(|r| Decl::of(field, r)))
        .collect()
}

/// What the pass needs of one sheet.
#[derive(Clone, Debug)]
struct SheetInfo {
    /// `open_root/root` — no prefix.
    base: String,
    ext: &'static str,
    format: FormatConfig,
    config_path: String,
    refs: Vec<Decl>,
}

fn sheet_info(cfg: &SheetConfig, open_root: &str, config_path: String) -> SheetInfo {
    let ext = if cfg.rollup.is_some() { ROLLUP_EXTENSION } else { cfg.format.extension() };
    SheetInfo {
        base: join_path(&[open_root, &cfg.root]),
        ext,
        format: cfg.format.clone(),
        config_path,
        refs: decls_of(cfg),
    }
}

/// Every sheet config in `tree` (under `open_root/.gitsheets/`), when at
/// least one declares a reference; `None` otherwise (the cheap exit: a
/// config whose text never says `reference` is not parsed). A config that
/// declares references and fails to parse is an error — silently dropping
/// its checks is worse. Other unparseable configs are left out.
fn load_sheets(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    open_root: &str,
) -> Result<Option<BTreeMap<String, SheetInfo>>> {
    let names = discover_sheets(ctx, tree, open_root)?;
    let mut texts: Vec<(String, String, String)> = Vec::new();
    let mut any = false;
    for name in names {
        let path = join_path(&[open_root, ".gitsheets", &format!("{name}.toml")]);
        let Some((_, bytes)) = record::read_blob_entry(ctx, tree, &path)? else { continue };
        let Ok(text) = String::from_utf8(bytes) else { continue };
        any |= text.contains("reference");
        texts.push((name, path, text));
    }
    if !any {
        return Ok(None);
    }
    let mut out = BTreeMap::new();
    for (name, path, text) in texts {
        let parsed = canonical::parse(&text).and_then(|raw| config::parse_config(&raw, &path));
        let cfg = match parsed {
            Ok(c) => c,
            Err(e) if text.contains("reference") => return Err(e),
            Err(_) => continue,
        };
        out.insert(name, sheet_info(&cfg, open_root, path));
    }
    // Every named local target must be a sheet of this tree.
    for (name, info) in &out {
        for d in &info.refs {
            let named: Vec<&str> = match &d.kind {
                DeclKind::One { tgt, .. } if tgt.source.is_none() => vec![tgt.sheet.as_str()],
                DeclKind::One { .. } => Vec::new(),
                DeclKind::Many { targets } => targets
                    .iter()
                    .filter(|t| t.source.is_none())
                    .filter_map(|t| t.sheet.as_deref())
                    .collect(),
            };
            for target in named {
                if !out.contains_key(target) {
                    return Err(Error::ConfigInvalid {
                        message: format!(
                            "{}: gitsheet.fields.{}.reference names sheet {target:?}, which has no parseable config in this tree (referred to from sheet {name:?})",
                            info.config_path, d.field
                        ),
                    });
                }
            }
        }
    }
    Ok(Some(out))
}

// ── values ───────────────────────────────────────────────────────────────────

/// An identifying value: a string or an integer, never equal to each other.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum Key {
    S(String),
    I(i64),
}

impl Key {
    fn of(v: &Value) -> Option<Key> {
        match v {
            Value::String(s) => Some(Key::S(s.clone())),
            Value::Integer(i) => Some(Key::I(*i)),
            _ => None,
        }
    }
    fn render(&self) -> String {
        match self {
            Key::S(s) => s.clone(),
            Key::I(i) => i.to_string(),
        }
    }
}

/// One reference held by a record.
#[derive(Clone, Debug)]
enum Held {
    /// A well-formed reference to `tgt` by `key` (a key, or a `field` value).
    Ok(Tgt, Key),
    /// A value that cannot name a record.
    Bad { tgt: Tgt, value: String, message: String },
}

/// The references `record` holds in the declared field (`references.md`
/// "What a value means"), each with its issue path.
fn held(record: &Value, d: &Decl) -> Vec<(Vec<String>, Held)> {
    let Value::Table(t) = record else { return Vec::new() };
    let Some(v) = t.get(&d.field) else { return Vec::new() };
    let one = |item: &Value| -> Held {
        match &d.kind {
            DeclKind::One { tgt, .. } => match Key::of(item) {
                Some(k) => Held::Ok(tgt.clone(), k),
                None if matches!(item, Value::Table(_)) => Held::Bad {
                    tgt: tgt.clone(),
                    value: "<table>".into(),
                    message: format!(
                        "this field names one fixed target ({}), so a reference is the key alone; this table does not match it",
                        tgt.label()
                    ),
                },
                None => Held::Bad {
                    tgt: tgt.clone(),
                    value: describe(item),
                    message: format!(
                        "{} cannot name a {} record (a reference is a string or an integer)",
                        describe(item),
                        tgt.label()
                    ),
                },
            },
            DeclKind::Many { targets } => reference_table(item, targets, d),
        }
    };
    match v {
        Value::Array(items) => items
            .iter()
            .enumerate()
            .map(|(i, item)| (vec![d.field.clone(), i.to_string()], one(item)))
            .collect(),
        other => vec![(vec![d.field.clone()], one(other))],
    }
}

fn allowed_list(targets: &[TargetPattern]) -> String {
    targets.iter().map(TargetPattern::render).collect::<Vec<_>>().join(", ")
}

/// The single source every target of a several-target declaration shares
/// (`Some(None)`: all in this tree), or `None` when the targets span more
/// than one place.
fn shared_source(targets: &[TargetPattern]) -> Option<Option<String>> {
    let first = targets.first()?.source.clone();
    targets.iter().all(|t| t.source == first).then_some(first)
}

fn place(source: &Option<String>) -> String {
    match source {
        Some(s) => format!("source {s:?}"),
        None => "this tree".to_string(),
    }
}

/// Read one reference table against the allowed targets
/// (`references.md` "One canonical form"): `{ sheet, key }` when every target
/// is in one place, `{ source?, sheet, key }` (no `source`: this tree)
/// otherwise.
fn reference_table(item: &Value, targets: &[TargetPattern], d: &Decl) -> Held {
    let bad = |value: String, message: String| Held::Bad {
        tgt: d.default_target(),
        value,
        message,
    };
    let shared = shared_source(targets);
    let shape = if shared.is_some() { "{ sheet, key }" } else { "{ source, sheet, key } (no source: this tree)" };
    let Value::Table(t) = item else {
        return bad(
            describe(item),
            format!("{} cannot name a record: a reference to one of several targets is a table {shape}", describe(item)),
        );
    };
    if let Some(other) = t.keys().find(|k| !matches!(k.as_str(), "sheet" | "key" | "source")) {
        return bad(
            String::from("<table>"),
            format!("reference table has unknown key {other:?} (expected {shape})"),
        );
    }
    let sheet = match t.get("sheet") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => return bad("<table>".into(), "reference table needs `sheet`, a non-empty string".into()),
    };
    let src = match (t.get("source"), &shared) {
        (None, Some(s)) => s.clone(),
        (None, None) => None,
        (Some(Value::String(given)), Some(s)) => {
            let tgt = Tgt { source: Some(given.clone()), sheet };
            return Held::Bad {
                value: t.get("key").map(|k| Key::of(k).map(|k| k.render()).unwrap_or_else(|| describe(k))).unwrap_or_default(),
                message: format!(
                    "names source {given:?}, but every target of this field is in {}: a reference leaves `source` out",
                    place(s)
                ),
                tgt,
            };
        }
        (Some(Value::String(s)), None) if !s.is_empty() => Some(s.clone()),
        _ => return bad("<table>".into(), "reference table's `source` must be a non-empty string".into()),
    };
    let tgt = Tgt { source: src, sheet };
    let key = match t.get("key").and_then(Key::of) {
        Some(k) => k,
        None => {
            return Held::Bad {
                tgt,
                value: t.get("key").map(describe).unwrap_or_else(|| "<none>".into()),
                message: "reference table needs `key`, a string or an integer".into(),
            }
        }
    };
    if !targets.iter().any(|p| p.allows(tgt.source.as_deref(), &tgt.sheet)) {
        return Held::Bad {
            value: key.render(),
            message: format!(
                "names a {} record, which this field does not allow (allowed: {})",
                tgt.label(),
                allowed_list(targets)
            ),
            tgt,
        };
    }
    Held::Ok(tgt, key)
}

// ── the canonical form ───────────────────────────────────────────────────────

/// Read one stored or given reference value leniently: any form whose fixed
/// parts (those the declaration leaves no choice in) match. Returns the full
/// target and the key value as given; `None` when the value names nothing
/// under `d`.
fn decode_lenient(d: &Decl, item: &Value) -> Option<(Tgt, Value)> {
    let table_parts = |t: &IndexMap<String, Value>| -> Option<(Option<String>, Option<String>, Value)> {
        if t.keys().any(|k| !matches!(k.as_str(), "sheet" | "key" | "source")) {
            return None;
        }
        let key = t.get("key").filter(|k| Key::of(k).is_some())?.clone();
        let sheet = match t.get("sheet") {
            None => None,
            Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
            _ => return None,
        };
        let source = match t.get("source") {
            None => None,
            Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
            _ => return None,
        };
        Some((sheet, source, key))
    };
    match &d.kind {
        DeclKind::One { tgt, .. } => match item {
            Value::Table(t) => {
                let (sheet, source, key) = table_parts(t)?;
                let sheet_ok = sheet.as_ref().is_none_or(|s| *s == tgt.sheet);
                let source_ok = source.is_none() || source == tgt.source;
                (sheet_ok && source_ok).then(|| (tgt.clone(), key))
            }
            v if Key::of(v).is_some() => Some((tgt.clone(), v.clone())),
            _ => None,
        },
        DeclKind::Many { targets } => {
            let Value::Table(t) = item else { return None };
            let (sheet, source, key) = table_parts(t)?;
            let sheet = sheet?;
            let source = match shared_source(targets) {
                Some(shared) => match source {
                    None => shared,
                    Some(s) if Some(&s) == shared.as_ref() => shared,
                    Some(_) => return None,
                },
                None => source,
            };
            Some((Tgt { source, sheet }, key))
        }
    }
}

/// The canonical value of a reference to `tgt` under `d`: the bare key when
/// the declaration fixes source and sheet; `{ sheet, key }` when every
/// target is in one place; `{ source, sheet, key }` (`source` left out for
/// this tree) otherwise.
fn encode(d: &Decl, tgt: &Tgt, key: &Value) -> Value {
    match &d.kind {
        DeclKind::One { .. } => key.clone(),
        DeclKind::Many { targets } => {
            let mut t = IndexMap::new();
            t.insert("key".to_string(), key.clone());
            t.insert("sheet".to_string(), Value::String(tgt.sheet.clone()));
            if shared_source(targets).is_none() {
                if let Some(s) = &tgt.source {
                    t.insert("source".to_string(), Value::String(s.clone()));
                }
            }
            Value::Table(t)
        }
    }
}

/// Map every reference value of `record` through `f` (a value or each array
/// element), keeping anything `f` returns `None` for.
fn map_references(config: &SheetConfig, record: &Value, mut f: impl FnMut(&Decl, &Value) -> Option<Value>) -> Value {
    let Value::Table(t) = record else { return record.clone() };
    let mut out = t.clone();
    for d in decls_of(config) {
        let Some(v) = t.get(&d.field) else { continue };
        let mapped = match v {
            Value::Array(items) => Value::Array(items.iter().map(|i| f(&d, i).unwrap_or_else(|| i.clone())).collect()),
            other => f(&d, other).unwrap_or_else(|| other.clone()),
        };
        out.insert(d.field.clone(), mapped);
    }
    Value::Table(out)
}

/// Bring a record's reference values to their canonical form under
/// `config`: a part the declaration fixes is dropped when it matches, so
/// `{ source = "crm", sheet = "accounts", key = "a1" }` written to a field
/// fixed on `crm:accounts` is stored as `"a1"`. A value whose fixed parts do
/// not match is left as given, for the reference pass to refuse.
pub fn normalize_references(config: &SheetConfig, record: &Value) -> Value {
    map_references(config, record, |d, item| {
        let (tgt, key) = decode_lenient(d, item)?;
        Some(encode(d, &tgt, &key))
    })
}

/// Re-encode a record's references written for `old` (the field's previous
/// declaration) in the canonical form of `new`: each value is read with the
/// old declaration's meaning and written as the new one stores that target.
/// A value the new declaration cannot name is left as it was
/// (`references.md` "Changing a declaration").
pub fn migrate_references(old: &SheetConfig, new: &SheetConfig, record: &Value) -> Value {
    let old_decls: HashMap<String, Decl> = decls_of(old).into_iter().map(|d| (d.field.clone(), d)).collect();
    map_references(new, record, |d, item| {
        let (tgt, key) = match old_decls.get(&d.field) {
            Some(od) => decode_lenient(od, item)?,
            None => decode_lenient(d, item)?,
        };
        d.may_name(&tgt).then(|| encode(d, &tgt, &key))
    })
}

/// Whether `rec`'s value for `d.field` is in the canonical form of the
/// field's previous declaration `od` and is not the canonical form of the
/// same target under `d` (a record a declaration change left behind: it
/// reads differently, not at all, or with a part `d` now fixes).
fn written_for_previous(od: &Decl, d: &Decl, rec: &Value) -> bool {
    let Value::Table(t) = rec else { return false };
    let Some(v) = t.get(&d.field) else { return false };
    let items: Vec<&Value> = match v {
        Value::Array(a) => a.iter().collect(),
        other => vec![other],
    };
    items.iter().any(|item| match decode_lenient(od, item) {
        Some((tgt, key)) if encode(od, &tgt, &key) == **item => match decode_lenient(d, item) {
            Some((now, k)) => now != tgt || encode(d, &now, &k) != **item,
            None => true,
        },
        _ => false,
    })
}

fn describe(v: &Value) -> String {
    match v {
        Value::Float(f) => format!("{f}"),
        Value::Boolean(b) => b.to_string(),
        other => format!("<{}>", other.type_name()),
    }
}

/// A key value is usable as a path under the target root: non-empty
/// segments, none `.` / `..`, no leading or trailing `/`.
fn usable_key_path(s: &str) -> bool {
    !s.is_empty() && s.split('/').all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

// ── resolution ───────────────────────────────────────────────────────────────

/// One source as the resolver's tree pins it.
struct SourceState {
    pin: String,
    tree_id: ObjectId,
    tree: MutableTree,
    /// Sheet name → its info in the pinned tree (`None`: no parseable config).
    sheets: HashMap<String, Option<SheetInfo>>,
}

type Resolved<T> = std::result::Result<T, String>;

/// Resolves references against one working tree, caching each source's
/// pinned tree and sheet configs and each `field` target's value set for the
/// life of the resolver (one pass).
struct Resolver<'a> {
    local: Option<&'a BTreeMap<String, SheetInfo>>,
    /// The commit each source stands at, walked lazily: a source is resolved
    /// only when a reference into it is checked or read.
    pins: &'a mut source::Pins,
    open_root: String,
    tree_id: ObjectId,
    tree: MutableTree,
    /// Key lookups made per target, for the direct-read / cached-tree switch.
    lookups: HashMap<Tgt, u32>,
    /// Source name → its pinned state, or why it cannot be read.
    sources: HashMap<String, Resolved<SourceState>>,
    field_sets: HashMap<(Tgt, String), HashSet<Key>>,
    /// Local sheet configs read on demand (for `'*'` targets and reads of
    /// sheets that declare no references).
    extra_local: HashMap<String, Option<SheetInfo>>,
}

impl<'a> Resolver<'a> {
    fn new(local: Option<&'a BTreeMap<String, SheetInfo>>, pins: &'a mut source::Pins, tree: ObjectId, open_root: &str) -> Self {
        Resolver {
            local,
            pins,
            open_root: open_root.to_string(),
            tree_id: tree,
            tree: MutableTree::new(tree),
            lookups: HashMap::new(),
            sources: HashMap::new(),
            field_sets: HashMap::new(),
            extra_local: HashMap::new(),
        }
    }

    fn source(&mut self, ctx: &Context<'_>, name: &str) -> Result<&mut Resolved<SourceState>> {
        if !self.sources.contains_key(name) {
            let state = match source::read_source(ctx, &mut self.tree, &self.open_root, name)? {
                None => Err(format!(
                    "source {name:?} is not declared in this tree (no {})",
                    source::source_path(&self.open_root, name)
                )),
                Some(_) => match self.pins.get(ctx.repo, name)? {
                    source::Pin::Never => Err(format!(
                        "source {name:?} has not been reconciled at this commit (no Reconciled trailer for it on the first-parent history)"
                    )),
                    source::Pin::At(id) => {
                        let tree_id = source::pinned_tree(ctx.repo, name, id)?;
                        Ok(SourceState {
                            pin: id.to_string(),
                            tree_id,
                            tree: MutableTree::new(tree_id),
                            sheets: HashMap::new(),
                        })
                    }
                },
            };
            self.sources.insert(name.to_string(), state);
        }
        Ok(self.sources.get_mut(name).expect("inserted"))
    }

    /// The target's sheet info, or why it cannot be resolved.
    fn info(&mut self, ctx: &Context<'_>, tgt: &Tgt) -> Result<Resolved<SheetInfo>> {
        match &tgt.source {
            None => {
                if let Some(i) = self.local.and_then(|m| m.get(&tgt.sheet)) {
                    return Ok(Ok(i.clone()));
                }
                if !self.extra_local.contains_key(&tgt.sheet) {
                    let path = join_path(&[&self.open_root, ".gitsheets", &format!("{}.toml", tgt.sheet)]);
                    let info = match read_config(ctx, &mut self.tree, &path)? {
                        Some(Ok(cfg)) => Some(sheet_info(&cfg, &self.open_root, path)),
                        _ => None,
                    };
                    self.extra_local.insert(tgt.sheet.clone(), info);
                }
                Ok(self.extra_local[&tgt.sheet]
                    .clone()
                    .ok_or_else(|| format!("there is no sheet {:?} in this tree", tgt.sheet)))
            }
            Some(src) => {
                let src = src.clone();
                let state = match self.source(ctx, &src)? {
                    Ok(s) => s,
                    Err(why) => return Ok(Err(why.clone())),
                };
                if !state.sheets.contains_key(&tgt.sheet) {
                    let path = join_path(&[".", ".gitsheets", &format!("{}.toml", tgt.sheet)]);
                    let info = match read_config(ctx, &mut state.tree, &path)? {
                        Some(Ok(cfg)) => Some(sheet_info(&cfg, ".", path)),
                        _ => None,
                    };
                    state.sheets.insert(tgt.sheet.clone(), info);
                }
                let pin = short(&state.pin).to_string();
                Ok(state.sheets[&tgt.sheet]
                    .clone()
                    .ok_or_else(|| format!("source {src:?} has no sheet {:?} at the reconciled commit {pin}", tgt.sheet)))
            }
        }
    }

    /// The tree a target lives in (after [`Resolver::info`] resolved it).
    fn tree_for(&mut self, tgt: &Tgt) -> &mut MutableTree {
        match &tgt.source {
            None => &mut self.tree,
            Some(src) => match self.sources.get_mut(src) {
                Some(Ok(s)) => &mut s.tree,
                _ => unreachable!("tree_for is called after info() resolved the source"),
            },
        }
    }

    /// Whether `key` names a record of `tgt` (by key, or by `field`). `Err`
    /// inside: the target itself cannot be resolved, and why.
    fn resolves(&mut self, ctx: &Context<'_>, tgt: &Tgt, field: Option<&str>, key: &Key) -> Result<Resolved<bool>> {
        let info = match self.info(ctx, tgt)? {
            Ok(i) => i,
            Err(why) => return Ok(Err(why)),
        };
        match field {
            None => {
                let rendered = key.render();
                if !usable_key_path(&rendered) {
                    return Ok(Ok(false));
                }
                let path = format!("{}{}", join_path(&[&info.base, &rendered]), info.ext);
                let n = self.lookups.entry(tgt.clone()).or_insert(0);
                *n += 1;
                if *n <= DIRECT_LOOKUPS {
                    let root = match &tgt.source {
                        None => self.tree_id,
                        Some(src) => match self.sources.get(src) {
                            Some(Ok(st)) => st.tree_id,
                            _ => unreachable!("info() resolved the source"),
                        },
                    };
                    let rel = path.trim_start_matches("./");
                    return Ok(Ok(lookup_blob(ctx, root, rel)?.is_some()));
                }
                let tree = self.tree_for(tgt);
                Ok(Ok(record::tree_entry_hash(ctx, tree, &path)?.is_some()))
            }
            Some(tf) => {
                let k = (tgt.clone(), tf.to_string());
                if !self.field_sets.contains_key(&k) {
                    let tree = self.tree_for(tgt);
                    let set = field_values(ctx, tree, &info, tf)?;
                    self.field_sets.insert(k.clone(), set);
                }
                Ok(Ok(self.field_sets[&k].contains(key)))
            }
        }
    }

    /// For messages: where a source target was resolved.
    fn pin_note(&self, tgt: &Tgt) -> String {
        match &tgt.source {
            Some(src) => match self.sources.get(src) {
                Some(Ok(s)) => format!(" at the reconciled commit {}", short(&s.pin)),
                _ => String::new(),
            },
            None => String::new(),
        }
    }

    /// Read the record a reference names: `Ok((key, record))`, or why not.
    fn read(&mut self, ctx: &Context<'_>, tgt: &Tgt, field: Option<&str>, key: &Key) -> Result<Resolved<(String, Value)>> {
        let info = match self.info(ctx, tgt)? {
            Ok(i) => i,
            Err(why) => return Ok(Err(why)),
        };
        let note = self.pin_note(tgt);
        let tree = self.tree_for(tgt);
        match field {
            None => {
                let rendered = key.render();
                if !usable_key_path(&rendered) {
                    return Ok(Err(format!("{rendered:?} is not a usable key")));
                }
                match read_text(ctx, tree, &info, &rendered)? {
                    Some(text) => Ok(Ok((rendered, codec::parse(&text, &info.format)?))),
                    None => Ok(Err(format!("{rendered:?} matches no {} record (by key){note}", tgt.label()))),
                }
            }
            Some(f) => {
                for (rel, text) in record::list_record_texts(ctx, tree, &info.base, info.ext)? {
                    let header = codec::parse_header_only(&text, &info.format)?;
                    let hit = matches!(&header, Value::Table(t) if t.get(f).and_then(Key::of).as_ref() == Some(key));
                    if hit {
                        return Ok(Ok((rel, codec::parse(&text, &info.format)?)));
                    }
                }
                Ok(Err(format!("{:?} matches no {} record (by {f}){note}", key.render(), tgt.label())))
            }
        }
    }
}

fn short(id: &str) -> &str {
    &id[..id.len().min(7)]
}

/// Every string/integer value of `field` across the sheet's records in
/// `tree` (frontmatter only).
fn field_values(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    sheet: &SheetInfo,
    field: &str,
) -> Result<HashSet<Key>> {
    let mut out = HashSet::new();
    for (_, text) in record::list_record_texts(ctx, tree, &sheet.base, sheet.ext)? {
        let rec = codec::parse_header_only(&text, &sheet.format)?;
        if let Value::Table(t) = &rec {
            if let Some(k) = t.get(field).and_then(Key::of) {
                out.insert(k);
            }
        }
    }
    Ok(out)
}

fn how(field: Option<&str>) -> String {
    match field {
        Some(f) => format!("by {f}"),
        None => "by key".to_string(),
    }
}

fn issue(sheet: &str, record: &str, tgt: &Tgt, path: Vec<String>, value: String, message: String) -> ValidationIssue {
    ValidationIssue {
        path,
        message,
        source: IssueSource::Reference,
        schema_path: None,
        code: Some("reference".into()),
        contract: None,
        record: Some(record.to_string()),
        title: None,
        reference: Some(ReferenceIssue {
            sheet: sheet.to_string(),
            target: tgt.sheet.clone(),
            target_source: tgt.source.clone(),
            value,
        }),
    }
}

fn label(path: &[String]) -> String {
    path.join(".")
}

/// An issue, and whether its referring record was written by the
/// transaction (the `allowUnresolved` tolerance never covers one that was).
type Found = (ValidationIssue, bool);

/// Check every reference `record` holds against `resolver`, appending issues.
#[allow(clippy::too_many_arguments)]
fn check_record(
    ctx: &Context<'_>,
    resolver: &mut Resolver<'_>,
    sheet_name: &str,
    decls: &[Decl],
    record_path: &str,
    rec: &Value,
    written: bool,
    issues: &mut Vec<Found>,
) -> Result<()> {
    check_record_skipping(ctx, resolver, sheet_name, decls, record_path, rec, written, issues, None)
}

/// A source reference held, unchanged, by the record's previous version.
type Prior = HashSet<(String, Tgt, Key)>;

/// [`check_record`], leaving out source references in `skip` (held by the
/// record's previous version, into a source this commit does not move: valid
/// at the parent, so nothing new to prove and nothing to resolve).
#[allow(clippy::too_many_arguments)]
fn check_record_skipping(
    ctx: &Context<'_>,
    resolver: &mut Resolver<'_>,
    sheet_name: &str,
    decls: &[Decl],
    record_path: &str,
    rec: &Value,
    written: bool,
    issues: &mut Vec<Found>,
    skip: Option<&Prior>,
) -> Result<()> {
    for d in decls {
        for (path, h) in held(rec, d) {
            match h {
                Held::Ok(tgt, key) => {
                    if tgt.source.is_some() && skip.is_some_and(|p| p.contains(&(d.field.clone(), tgt.clone(), key.clone()))) {
                        continue;
                    }
                    let tf = d.target_field();
                    match resolver.resolves(ctx, &tgt, tf, &key)? {
                        Ok(true) => {}
                        Ok(false) => {
                            let value = key.render();
                            let message = format!(
                                "{value:?} matches no {} record ({}){}",
                                tgt.label(),
                                how(tf),
                                resolver.pin_note(&tgt)
                            );
                            issues.push((issue(sheet_name, record_path, &tgt, path, value, message), written));
                        }
                        Err(why) => {
                            let value = key.render();
                            let message = format!("{value:?} cannot be resolved: {why}");
                            issues.push((issue(sheet_name, record_path, &tgt, path, value, message), written));
                        }
                    }
                }
                Held::Bad { tgt, value, message } => {
                    issues.push((issue(sheet_name, record_path, &tgt, path, value, message), written));
                }
            }
        }
    }
    Ok(())
}

/// Whether `rel` (relative to a sheet base, with extension) is an attachment:
/// some leading run of its directories is itself a record.
fn is_attachment(ctx: &Context<'_>, tree: &mut MutableTree, base: &str, ext: &str, rel: &str) -> Result<bool> {
    let segs: Vec<&str> = rel.split('/').collect();
    for k in 1..segs.len() {
        let candidate = format!("{}{ext}", join_path(&[base, &segs[..k].join("/")]));
        if record::tree_entry_hash(ctx, tree, &candidate)?.is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

fn read_text(ctx: &Context<'_>, tree: &mut MutableTree, info: &SheetInfo, rel_no_ext: &str) -> Result<Option<String>> {
    let path = format!("{}{}", join_path(&[&info.base, rel_no_ext]), info.ext);
    let Some((_, bytes)) = record::read_blob_entry(ctx, tree, &path)? else {
        return Ok(None);
    };
    String::from_utf8(bytes).map(Some).map_err(|e| Error::ConfigInvalid {
        message: format!("record at {path} is not valid UTF-8: {e}"),
    })
}

fn read_header(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    info: &SheetInfo,
    rel_no_ext: &str,
) -> Result<Option<Value>> {
    match read_text(ctx, tree, info, rel_no_ext)? {
        Some(text) => Ok(Some(codec::parse_header_only(&text, &info.format)?)),
        None => Ok(None),
    }
}

/// Blob paths (relative to `base`) changed between the trees `old` and `new`
/// under `base`, each with whether it is present in `new` and in `old`. A
/// streaming gix tree diff: no tree is loaded into a map, so a change to one
/// record of a sheet of 100,000 costs one pass over two tree objects.
fn changed_blobs(ctx: &Context<'_>, old: ObjectId, new: ObjectId, base: &str) -> Result<Vec<(String, bool, bool)>> {
    use gix::object::tree::diff::ChangeDetached;
    let (a, b) = (subtree_at(ctx, old, base)?, subtree_at(ctx, new, base)?);
    if a == b {
        return Ok(Vec::new());
    }
    let load = |id: Option<ObjectId>| -> Result<Option<gix::Tree<'_>>> {
        match id {
            None => Ok(None),
            Some(id) => ctx
                .repo
                .find_tree(id)
                .map(Some)
                .map_err(|e| Error::CommitFailed { message: format!("could not load tree {id}: {e}") }),
        }
    };
    let (ta, tb) = (load(a)?, load(b)?);
    let empty = ctx.repo.empty_tree();
    let opts = gix::diff::Options::default().with_rewrites(None);
    let changes = ctx
        .repo
        .diff_tree_to_tree(Some(ta.as_ref().unwrap_or(&empty)), Some(tb.as_ref().unwrap_or(&empty)), Some(opts))
        .map_err(|e| Error::CommitFailed { message: format!("gix diff_tree_to_tree failed: {e}") })?;
    let mut out = Vec::new();
    for c in changes {
        let (loc, mode, in_new, in_old) = match &c {
            ChangeDetached::Addition { location, entry_mode, .. } => (location, entry_mode, true, false),
            ChangeDetached::Deletion { location, entry_mode, .. } => (location, entry_mode, false, true),
            ChangeDetached::Modification { location, entry_mode, .. } => (location, entry_mode, true, true),
            ChangeDetached::Rewrite { location, entry_mode, .. } => (location, entry_mode, true, false),
        };
        if mode.is_tree() {
            continue;
        }
        out.push((loc.to_string(), in_new, in_old));
    }
    out.sort();
    Ok(out)
}

/// Record paths (relative, no extension) changed between the trees `old` and
/// `new` under `info.base`, present in `side` (true → new, false → old).
fn changed_records(
    ctx: &Context<'_>,
    old: ObjectId,
    new: ObjectId,
    info: &SheetInfo,
    in_new: bool,
) -> Result<Vec<String>> {
    let mut side: Option<MutableTree> = None;
    let mut out = Vec::new();
    for (rel, present_new, present_old) in changed_blobs(ctx, old, new, &info.base)? {
        let Some(stem) = rel.strip_suffix(info.ext) else { continue };
        if !(if in_new { present_new } else { present_old }) {
            continue;
        }
        // Only a nested path can be an attachment under a record's directory.
        if rel.contains('/') {
            let t = side.get_or_insert_with(|| MutableTree::new(if in_new { new } else { old }));
            if is_attachment(ctx, t, &info.base, info.ext, &rel)? {
                continue;
            }
        }
        out.push(stem.to_string());
    }
    Ok(out)
}

/// The blob id at `path` in the tree `root`, read straight from the object
/// database (no tree is loaded into a map): the cheap lookup for the first
/// few references into a large target.
fn lookup_blob(ctx: &Context<'_>, root: ObjectId, path: &str) -> Result<Option<ObjectId>> {
    let tree = ctx
        .repo
        .find_tree(root)
        .map_err(|e| Error::CommitFailed { message: format!("could not load tree {root}: {e}") })?;
    match tree.lookup_entry_by_path(path) {
        Ok(Some(e)) if e.mode().is_blob() => Ok(Some(e.object_id())),
        Ok(_) => Ok(None),
        Err(e) => Err(Error::CommitFailed { message: format!("tree lookup {path} failed: {e}") }),
    }
}

/// Lookups into one target before the resolver switches from direct object
/// reads to its cached tree (`references.md` "Cost").
const DIRECT_LOOKUPS: u32 = 32;

// ── the commit-time pass ─────────────────────────────────────────────────────

/// A concrete target whose records may have gone, compared between two
/// trees: the working trees for a local target, the old and new pinned trees
/// for a source target.
struct Compared {
    tgt: Tgt,
    field: Option<String>,
    old_tree: ObjectId,
    new_tree: ObjectId,
    /// The target as the new tree configures it.
    info: SheetInfo,
}

fn config_blob(ctx: &Context<'_>, tree: ObjectId, path: &str) -> Result<Option<ObjectId>> {
    record::tree_entry_hash(ctx, &mut MutableTree::new(tree), path)
}

/// The source sheets a declaration may name in a source whose pin moved
/// between the trees `a` and `b` (for `'<source>:*'`, every sheet of either).
fn source_sheets_named(
    ctx: &Context<'_>,
    d: &Decl,
    src: &str,
    (a, b): (ObjectId, ObjectId),
    all_sheets: &mut HashMap<String, Vec<String>>,
) -> Result<Vec<String>> {
    match &d.kind {
        DeclKind::One { tgt, .. } => Ok(vec![tgt.sheet.clone()]),
        DeclKind::Many { targets } => {
            let mut named = BTreeSet::new();
            for t in targets.iter().filter(|t| t.source.as_deref() == Some(src)) {
                match &t.sheet {
                    Some(s) => {
                        named.insert(s.clone());
                    }
                    None => {
                        if !all_sheets.contains_key(src) {
                            let mut all = BTreeSet::new();
                            for tree in [a, b] {
                                all.extend(discover_sheets(ctx, &mut MutableTree::new(tree), ".")?);
                            }
                            all_sheets.insert(src.to_string(), all.into_iter().collect());
                        }
                        named.extend(all_sheets[src].iter().cloned());
                    }
                }
            }
            Ok(named.into_iter().collect())
        }
    }
}

/// The reference pass over the tree `new` a transaction would commit,
/// against its first parent's tree `old` (`None` for an orphan or a first
/// commit: everything is checked). `references.md` "Integrity at commit".
///
/// `tolerate` names sources whose issues, in records the transaction did not
/// write, are returned instead of refusing (a reconcile with
/// `allowUnresolved`, `sources.md`). Every other issue refuses.
pub fn run_pass(
    ctx: &Context<'_>,
    old: Option<ObjectId>,
    new: ObjectId,
    open_root: &str,
    tolerate: &[String],
    old_pins: &mut source::Pins,
    new_pins: &mut source::Pins,
) -> Result<Vec<ValidationIssue>> {
    let mut new_tree = MutableTree::new(new);
    let Some(sheets) = load_sheets(ctx, &mut new_tree, open_root)? else {
        return Ok(Vec::new());
    };
    let referrers: Vec<&String> = sheets.iter().filter(|(_, i)| !i.refs.is_empty()).map(|(n, _)| n).collect();
    if referrers.is_empty() {
        return Ok(Vec::new());
    }

    let local_config_changed = |info: &SheetInfo| -> Result<bool> {
        let Some(o) = old else { return Ok(true) };
        Ok(config_blob(ctx, o, &info.config_path)? != config_blob(ctx, new, &info.config_path)?)
    };

    // Sources this commit moves (a reconcile, a merge) and those whose
    // declaration it removes. Only these are resolved up front; everything
    // else is resolved when a reference that needs it is checked.
    let moving: HashSet<String> = new_pins.moved().into_iter().map(|(n, _)| n).collect();
    let mut moved: BTreeMap<String, (ObjectId, ObjectId)> = BTreeMap::new();
    let mut lost: BTreeSet<String> = BTreeSet::new();
    if let Some(o) = old {
        let old_names = source::source_names(ctx, &mut MutableTree::new(o), open_root)?;
        let new_names = source::source_names(ctx, &mut new_tree, open_root)?;
        lost.extend(old_names.iter().filter(|n| !new_names.contains(n)).cloned());
        for (name, b) in new_pins.moved() {
            if !new_names.contains(&name) {
                continue;
            }
            if let source::Pin::At(a) = old_pins.get(ctx.repo, &name)? {
                if a != b {
                    moved.insert(name.clone(), (source::pinned_tree(ctx.repo, &name, a)?, source::pinned_tree(ctx.repo, &name, b)?));
                }
            }
        }
    }

    let mut resolver = Resolver::new(Some(&sheets), new_pins, new, open_root);
    let mut issues: Vec<Found> = Vec::new();
    // Referrer → records this transaction wrote.
    let mut written: HashMap<String, HashSet<String>> = HashMap::new();
    let mut full_checked: HashSet<String> = HashSet::new();
    // Source sheets to compare between pins.
    let mut source_targets: BTreeSet<(Tgt, Option<String>)> = BTreeSet::new();
    let mut all_source_sheets: HashMap<String, Vec<String>> = HashMap::new();

    for name in &referrers {
        let info = &sheets[*name];
        let mut full = local_config_changed(info)?;
        for d in &info.refs {
            match &d.kind {
                DeclKind::One { tgt, .. } if tgt.source.is_none() => {
                    full = full || local_config_changed(&sheets[&tgt.sheet])?;
                }
                DeclKind::One { .. } => {}
                DeclKind::Many { targets } => {
                    for t in targets.iter().filter(|t| t.source.is_none()) {
                        if full {
                            break;
                        }
                        full = match &t.sheet {
                            Some(s) => local_config_changed(&sheets[s])?,
                            None => {
                                let mut any = false;
                                for (other, oi) in &sheets {
                                    if other != *name && local_config_changed(oi)? {
                                        any = true;
                                        break;
                                    }
                                }
                                any
                            }
                        };
                    }
                }
            }
            if lost.iter().any(|src| d.may_name_source(Some(src))) {
                full = true;
            }
            for (src, pair) in &moved {
                if !d.may_name_source(Some(src)) {
                    continue;
                }
                for sheet in source_sheets_named(ctx, d, src, *pair, &mut all_source_sheets)? {
                    let cpath = join_path(&[".", ".gitsheets", &format!("{sheet}.toml")]);
                    let (ca, cb) = (config_blob(ctx, pair.0, &cpath)?, config_blob(ctx, pair.1, &cpath)?);
                    if ca != cb || cb.is_none() {
                        full = true;
                    } else {
                        source_targets.insert((
                            Tgt {
                                source: Some(src.clone()),
                                sheet,
                            },
                            d.target_field().map(str::to_string),
                        ));
                    }
                }
            }
        }
        let done: HashSet<String> = match old {
            Some(o) => changed_records(ctx, o, new, info, true)?.into_iter().collect(),
            None => HashSet::new(),
        };
        // A changed declaration: the previous one, to tell records it left
        // behind (stored in its canonical form) from ones that are wrong.
        let previous: HashMap<String, Decl> = match old {
            Some(o) if local_config_changed(info)? => match read_config(ctx, &mut MutableTree::new(o), &info.config_path)? {
                Some(Ok(cfg)) => decls_of(&cfg).into_iter().map(|d| (d.field.clone(), d)).collect(),
                _ => HashMap::new(),
            },
            _ => HashMap::new(),
        };
        let check_one = |resolver: &mut Resolver<'_>, rel: &str, rec: &Value, w: bool, skip: Option<&Prior>, issues: &mut Vec<Found>| -> Result<()> {
            let mut decls: Vec<Decl> = Vec::new();
            for d in &info.refs {
                // A record this commit wrote is read with the new declaration;
                // one it did not is held in the form the old one gave it.
                match previous.get(&d.field) {
                    Some(od) if !w && written_for_previous(od, d, rec) => {
                        let message = format!(
                            "stored in the form of this field's previous declaration, which the new one reads differently; rewrite the sheet's references with the new declaration in the same commit (git sheet migrate-references {name} <config>, or sheet.migrateReferences)"
                        );
                        let tgt = d.default_target();
                        issues.push((issue(name, rel, &tgt, vec![d.field.clone()], String::from("<previous form>"), message), w));
                    }
                    _ => decls.push(d.clone()),
                }
            }
            check_record_skipping(ctx, resolver, name, &decls, rel, rec, w, issues, skip)
        };
        let partial_against = if full { None } else { old };
        if let Some(o) = partial_against {
            // Source references the previous versions held — of the records
            // written, and of any the commit removed or moved away — need no
            // resolving when their source does not move.
            let mut prior: Prior = HashSet::new();
            let mut old_side = MutableTree::new(o);
            let mut previous_paths: Vec<String> = done.iter().cloned().collect();
            previous_paths.extend(changed_records(ctx, o, new, info, false)?);
            for rel in previous_paths {
                let Some(rec) = read_header(ctx, &mut old_side, info, &rel)? else { continue };
                for d in &info.refs {
                    for (_, h) in held(&rec, d) {
                        if let Held::Ok(tgt, key) = h {
                            if tgt.source.as_ref().is_some_and(|s| !moving.contains(s)) {
                                prior.insert((d.field.clone(), tgt, key));
                            }
                        }
                    }
                }
            }
            let mut sorted: Vec<&String> = done.iter().collect();
            sorted.sort();
            for rel in sorted {
                if let Some(rec) = read_header(ctx, &mut new_tree, info, rel)? {
                    check_one(&mut resolver, rel, &rec, true, Some(&prior), &mut issues)?;
                }
            }
        } else {
            for (rel, text) in record::list_record_texts(ctx, &mut new_tree, &info.base, info.ext)? {
                let rec = codec::parse_header_only(&text, &info.format)?;
                let w = old.is_none() || done.contains(&rel);
                check_one(&mut resolver, &rel, &rec, w, None, &mut issues)?;
            }
            full_checked.insert((*name).clone());
        }
        written.insert((*name).clone(), done);
    }

    // Removed or re-identified targets, local and in moved sources.
    if let Some(old) = old {
        let mut compared: Vec<Compared> = Vec::new();
        let mut local_targets: BTreeSet<(String, Option<String>)> = BTreeSet::new();
        for name in &referrers {
            for d in &sheets[*name].refs {
                match &d.kind {
                    DeclKind::One { tgt, field } if tgt.source.is_none() => {
                        local_targets.insert((tgt.sheet.clone(), field.clone()));
                    }
                    DeclKind::One { .. } => {}
                    DeclKind::Many { targets } => {
                        for t in targets.iter().filter(|t| t.source.is_none()) {
                            match &t.sheet {
                                Some(s) => {
                                    local_targets.insert((s.clone(), None));
                                }
                                None => {
                                    for s in sheets.keys() {
                                        local_targets.insert((s.clone(), None));
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        for (sheet, field) in local_targets {
            let Some(info) = sheets.get(&sheet) else { continue };
            compared.push(Compared {
                tgt: Tgt { source: None, sheet },
                field,
                old_tree: old,
                new_tree: new,
                info: info.clone(),
            });
        }
        for (tgt, field) in source_targets {
            let (a, b) = moved[tgt.source.as_ref().expect("a source target")];
            let cpath = join_path(&[".", ".gitsheets", &format!("{}.toml", tgt.sheet)]);
            let Some(Ok(cfg)) = read_config(ctx, &mut MutableTree::new(b), &cpath)? else { continue };
            compared.push(Compared {
                info: sheet_info(&cfg, ".", cpath),
                tgt,
                field,
                old_tree: a,
                new_tree: b,
            });
        }

        // (target, field) → values that no longer identify anything.
        let mut vanished: BTreeMap<(Tgt, Option<String>), BTreeSet<Key>> = BTreeMap::new();
        let mut changed_by_target: HashMap<Tgt, Vec<String>> = HashMap::new();
        for c in &compared {
            if !changed_by_target.contains_key(&c.tgt) {
                let list = changed_records(ctx, c.old_tree, c.new_tree, &c.info, false)?;
                changed_by_target.insert(c.tgt.clone(), list);
            }
            let mut old_side = MutableTree::new(c.old_tree);
            let mut new_side = MutableTree::new(c.new_tree);
            let mut new_values: Option<HashSet<Key>> = None;
            for rel in &changed_by_target[&c.tgt] {
                let key = match &c.field {
                    None => Some(Key::S(rel.clone())),
                    Some(f) => read_header(ctx, &mut old_side, &c.info, rel)?.and_then(|r| match &r {
                        Value::Table(t) => t.get(f).and_then(Key::of),
                        _ => None,
                    }),
                };
                let Some(key) = key else { continue };
                let still = match &c.field {
                    None => {
                        let path = format!("{}{}", join_path(&[&c.info.base, rel]), c.info.ext);
                        record::tree_entry_hash(ctx, &mut new_side, &path)?.is_some()
                    }
                    Some(f) => {
                        if new_values.is_none() {
                            new_values = Some(field_values(ctx, &mut new_side, &c.info, f)?);
                        }
                        new_values.as_ref().expect("set").contains(&key)
                    }
                };
                if !still {
                    vanished.entry((c.tgt.clone(), c.field.clone())).or_default().insert(key);
                }
            }
        }
        if !vanished.is_empty() {
            for name in &referrers {
                if full_checked.contains(*name) {
                    continue;
                }
                let info = &sheets[*name];
                let done = &written[*name];
                let relevant: Vec<&Decl> = info
                    .refs
                    .iter()
                    .filter(|d| vanished.keys().any(|(t, f)| d.may_name(t) && d.target_field() == f.as_deref()))
                    .collect();
                if relevant.is_empty() {
                    continue;
                }
                for (rel, text) in record::list_record_texts(ctx, &mut new_tree, &info.base, info.ext)? {
                    if done.contains(&rel) {
                        continue;
                    }
                    let rec = codec::parse_header_only(&text, &info.format)?;
                    for d in &relevant {
                        let tf = d.target_field().map(str::to_string);
                        for (path, h) in held(&rec, d) {
                            let Held::Ok(tgt, key) = h else { continue };
                            let Some(gone) = vanished.get(&(tgt.clone(), tf.clone())) else { continue };
                            if !gone.contains(&key) {
                                continue;
                            }
                            let value = key.render();
                            let message = match &tgt.source {
                                None => format!(
                                    "{value:?} is still referenced; the {} record it named ({}) was removed or changed",
                                    tgt.label(),
                                    how(tf.as_deref())
                                ),
                                Some(src) => format!(
                                    "{value:?} is still referenced; the {} record it named ({}) is gone at the commit source {src:?} is reconciled to now",
                                    tgt.label(),
                                    how(tf.as_deref())
                                ),
                            };
                            issues.push((issue(name, &rel, &tgt, path, value, message), false));
                        }
                    }
                }
            }
        }
    }

    let (tolerated, refused): (Vec<Found>, Vec<Found>) = issues.into_iter().partition(|(i, was_written)| {
        !*was_written
            && i.reference
                .as_ref()
                .and_then(|r| r.target_source.as_ref())
                .is_some_and(|s| tolerate.contains(s))
    });
    let titled = |found: Vec<Found>, tree: &mut MutableTree| -> Result<Vec<ValidationIssue>> {
        let mut issues: Vec<ValidationIssue> = found.into_iter().map(|(i, _)| i).collect();
        add_titles(ctx, tree, &sheets, &mut issues)?;
        Ok(issues)
    };
    if refused.is_empty() {
        return titled(tolerated, &mut new_tree);
    }
    Err(unresolved(titled(refused, &mut new_tree)?))
}

/// Give each issue the title of the record it names, as `tree` holds it
/// (`specs/behaviors/titles.md` "In messages").
fn add_titles(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    sheets: &BTreeMap<String, SheetInfo>,
    issues: &mut [ValidationIssue],
) -> Result<()> {
    let mut titlers: HashMap<String, Option<(SheetConfig, Titler)>> = HashMap::new();
    for issue in issues {
        let (Some(rel), Some(r)) = (&issue.record, &issue.reference) else { continue };
        let Some(info) = sheets.get(&r.sheet) else { continue };
        if !titlers.contains_key(&r.sheet) {
            let cfg = read_config(ctx, tree, &info.config_path)?.and_then(|c| c.ok());
            let titler = cfg.and_then(|c| c.titler().ok().map(|t| (c, t)));
            titlers.insert(r.sheet.clone(), titler);
        }
        let Some(Some((cfg, titler))) = titlers.get_mut(&r.sheet) else { continue };
        let path = format!("{}{}", join_path(&[&info.base, rel]), info.ext);
        let Some((_, bytes)) = record::read_blob_entry(ctx, tree, &path)? else { continue };
        let record = String::from_utf8(bytes).ok().and_then(|text| codec::parse(&text, &cfg.format).ok());
        issue.title = record.and_then(|rec| titler.title_beside(&rec, rel));
    }
    Ok(())
}

fn unresolved(issues: Vec<ValidationIssue>) -> Error {
    let first = &issues[0];
    let sheet = first.reference.as_ref().map(|r| r.sheet.as_str()).unwrap_or("");
    let record = record_label(first.record.as_deref().unwrap_or(""), first.title.as_deref());
    let more = if issues.len() > 1 {
        format!(" (and {} more unresolved reference(s))", issues.len() - 1)
    } else {
        String::new()
    };
    Error::ReferenceUnresolved {
        message: format!("{sheet}/{record}: {}: {}{more}", label(&first.path), first.message),
        issues,
    }
}

// ── the whole-sheet check ────────────────────────────────────────────────────

/// Every problem with the records `sheet` holds in `tree`: each record
/// against the sheet's effective JSON Schema and, when that passes, its
/// checks, and (with `references`) every reference against the same tree
/// (`references.md` "Whole-sheet check"). Writes nothing;
/// errors only for a bad definition. Issues carry `record`.
pub fn check_records(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    sheet: &mut Sheet,
    open_root: &str,
    pins: &mut source::Pins,
    references: bool,
) -> Result<Vec<ValidationIssue>> {
    let mut issues = Vec::new();
    let ext = if sheet.rollup.is_some() { ROLLUP_EXTENSION } else { sheet.config.format.extension() };
    let texts = record::list_record_texts(ctx, tree, &sheet.base, ext)?;

    let tree_id = tree.write(ctx).map_err(record::map_ht)?;
    let mut scan = MutableTree::new(tree_id);
    let sheets = if references { load_sheets(ctx, &mut scan, open_root)? } else { None };
    let decls = decls_of(&sheet.config);
    let mut resolver = sheets.as_ref().map(|s| Resolver::new(Some(s), pins, tree_id, open_root));

    let mut found: Vec<Found> = Vec::new();
    for (rel, text) in texts {
        let rec = match codec::parse(&text, &sheet.config.format) {
            Ok(r) => r,
            Err(e) => {
                issues.push(ValidationIssue {
                    path: Vec::new(),
                    message: format!("does not parse: {}", e.message()),
                    source: IssueSource::JsonSchema,
                    schema_path: None,
                    code: Some("parse".into()),
                    contract: None,
                    record: Some(rel.clone()),
                    title: None,
                    reference: None,
                });
                continue;
            }
        };
        let first = issues.len();
        for mut i in sheet.issues_of(&rec) {
            i.record = Some(rel.clone());
            issues.push(i);
        }
        if let Some(resolver) = resolver.as_mut() {
            check_record(ctx, resolver, &sheet.name, &decls, &rel, &rec, false, &mut found)?;
            issues.extend(found.drain(..).map(|(i, _)| i));
        }
        if issues.len() > first {
            let title = sheet.title_beside(&rec, &rel);
            for i in &mut issues[first..] {
                i.title = title.clone();
            }
        }
    }
    Ok(issues)
}

// ── changing a declaration ───────────────────────────────────────────────────

/// Rewrite every record of `sheet` in `tree` whose references were written
/// for `previous` (the sheet's config before a declaration change) into the
/// canonical form of the sheet's current declaration
/// (`references.md` "Changing a declaration"). Returns the paths rewritten,
/// sorted. Writes into `tree` only; the caller commits.
pub fn migrate_sheet_references(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    sheet: &mut Sheet,
    previous: &SheetConfig,
) -> Result<Vec<String>> {
    let ext = sheet.config.format.extension();
    let base = sheet.base.clone();
    let mut out = Vec::new();
    for (rel, text) in record::list_record_texts(ctx, tree, &base, ext)? {
        let rec = codec::parse(&text, &sheet.config.format)?;
        let migrated = migrate_references(previous, &sheet.config, &rec);
        let normalized = sheet.normalize_record(&migrated)?;
        let next = codec::serialize(&normalized, &sheet.config.format)?;
        if next != text {
            tree.write_child(ctx, &format!("{}{ext}", join_path(&[&base, &rel])), &next)
                .map_err(record::map_ht)?;
            out.push(rel);
        }
    }
    Ok(out)
}

/// The sheet config at `config_path` in the tree `tree` (`config_missing`
/// when absent).
pub fn config_at(ctx: &Context<'_>, tree: ObjectId, config_path: &str) -> Result<SheetConfig> {
    match read_config(ctx, &mut MutableTree::new(tree), config_path)? {
        Some(c) => c,
        None => Err(Error::ConfigMissing {
            message: format!("no sheet config at {config_path} in tree {tree}"),
        }),
    }
}

// ── reading through a reference ──────────────────────────────────────────────

/// One reference read through (`references.md` "Reading through a
/// reference").
#[derive(Clone, Debug, PartialEq)]
pub struct Followed {
    /// The reference's place in the referring record.
    pub path: Vec<String>,
    pub source: Option<String>,
    pub sheet: String,
    /// The target's key (for a `field` match, the first matching record's).
    pub key: String,
    /// The target record (body included), or `None` when unresolved.
    pub record: Option<Value>,
    pub problem: Option<String>,
}

/// Read through every reference the record at `rel` (relative to the
/// sheet's base, no extension) holds in `field`.
pub fn follow(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    sheet: &Sheet,
    open_root: &str,
    rel: &str,
    field: &str,
    pins: &mut source::Pins,
) -> Result<Vec<Followed>> {
    let Some(r) = sheet.config.fields.get(field).and_then(|f| f.reference.as_ref()) else {
        return Err(Error::ConfigInvalid {
            message: format!(
                "sheet {:?} does not declare gitsheet.fields.{field}.reference; only a reference field can be followed",
                sheet.name
            ),
        });
    };
    let d = Decl::of(field, r);
    let ext = if sheet.rollup.is_some() { ROLLUP_EXTENSION } else { sheet.config.format.extension() };
    let path = format!("{}{ext}", join_path(&[&sheet.base, rel]));
    let Some((_, bytes)) = record::read_blob_entry(ctx, tree, &path)? else {
        return Err(Error::RecordNotFound {
            message: format!("no {} record at {rel:?}", sheet.name),
        });
    };
    let text = String::from_utf8(bytes).map_err(|e| Error::ConfigInvalid {
        message: format!("record at {path} is not valid UTF-8: {e}"),
    })?;
    let rec = codec::parse_header_only(&text, &sheet.config.format)?;

    let tree_id = tree.write(ctx).map_err(record::map_ht)?;
    let mut resolver = Resolver::new(None, pins, tree_id, open_root);
    let mut out = Vec::new();
    for (path, h) in held(&rec, &d) {
        let followed = match h {
            Held::Ok(tgt, key) => match resolver.read(ctx, &tgt, d.target_field(), &key)? {
                Ok((k, record)) => Followed {
                    path,
                    source: tgt.source,
                    sheet: tgt.sheet,
                    key: k,
                    record: Some(record),
                    problem: None,
                },
                Err(why) => Followed {
                    path,
                    source: tgt.source,
                    sheet: tgt.sheet,
                    key: key.render(),
                    record: None,
                    problem: Some(why),
                },
            },
            Held::Bad { tgt, value, message } => Followed {
                path,
                source: tgt.source,
                sheet: tgt.sheet,
                key: value,
                record: None,
                problem: Some(message),
            },
        };
        out.push(followed);
    }
    Ok(out)
}

/// Resolve one reference `{ source?, sheet, key }` against `tree` and read
/// the record it names: `Ok(None)` when it does not resolve.
pub fn read_reference(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    open_root: &str,
    source: Option<&str>,
    sheet: &str,
    key: &str,
    pins: &mut source::Pins,
) -> Result<Option<Value>> {
    let tree_id = tree.write(ctx).map_err(record::map_ht)?;
    let mut resolver = Resolver::new(None, pins, tree_id, open_root);
    let tgt = Tgt {
        source: source.map(str::to_string),
        sheet: sheet.to_string(),
    };
    Ok(resolver.read(ctx, &tgt, None, &Key::S(key.to_string()))?.ok().map(|(_, r)| r))
}

// ── who refers to a record ───────────────────────────────────────────────────

/// One reference that names a target key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Holder {
    pub sheet: String,
    pub record: String,
    pub path: Vec<String>,
}

/// `references.md` "Who refers to a record": every key of the target sheet,
/// sorted, with the references that name it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Usage {
    pub keys: Vec<(String, Vec<Holder>)>,
}

/// Record keys under `base` with `ext`, from the tree listing alone (no
/// record read), attachments excluded.
fn list_keys(ctx: &Context<'_>, tree: &mut MutableTree, base: &str, ext: &str) -> Result<Vec<String>> {
    let Some(sub) = tree.get_subtree(ctx, &record::base_arg(base)).map_err(record::map_ht)? else {
        return Ok(Vec::new());
    };
    let stems: BTreeSet<String> = sub
        .get_blob_map(ctx)
        .map_err(record::map_ht)?
        .into_keys()
        .filter_map(|p| p.strip_suffix(ext).map(str::to_string))
        .collect();
    Ok(stems
        .iter()
        .filter(|s| {
            let segs: Vec<&str> = s.split('/').collect();
            !(1..segs.len()).any(|k| stems.contains(&segs[..k].join("/")))
        })
        .cloned()
        .collect())
}

/// Which records of the target sheet `(source, sheet)` the working records of
/// `tree` reference. One listing of the target's keys and one frontmatter
/// pass over every working sheet that may name it, joined through a hash map.
pub fn usage(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    open_root: &str,
    source: Option<&str>,
    sheet: &str,
    pins: &mut source::Pins,
) -> Result<Usage> {
    let tree_id = tree.write(ctx).map_err(record::map_ht)?;
    let mut scan = MutableTree::new(tree_id);
    let sheets = load_sheets(ctx, &mut scan, open_root)?;
    let mut resolver = Resolver::new(sheets.as_ref(), pins, tree_id, open_root);
    let tgt = Tgt {
        source: source.map(str::to_string),
        sheet: sheet.to_string(),
    };
    let info = resolver.info(ctx, &tgt)?.map_err(|why| Error::ConfigMissing { message: why })?;
    let keys = list_keys(ctx, resolver.tree_for(&tgt), &info.base, info.ext)?;
    let mut by_key: HashMap<String, Vec<Holder>> = keys.iter().map(|k| (k.clone(), Vec::new())).collect();
    // Field-matching declarations name every target record holding the value.
    let mut by_field_value: HashMap<String, HashMap<Key, Vec<String>>> = HashMap::new();

    if let Some(sheets) = &sheets {
        for (name, ref_info) in sheets {
            let decls: Vec<&Decl> = ref_info.refs.iter().filter(|d| d.may_name(&tgt)).collect();
            if decls.is_empty() {
                continue;
            }
            for f in decls.iter().filter_map(|d| d.target_field()) {
                if by_field_value.contains_key(f) {
                    continue;
                }
                let mut m: HashMap<Key, Vec<String>> = HashMap::new();
                let ttree = resolver.tree_for(&tgt);
                for (rel, text) in record::list_record_texts(ctx, ttree, &info.base, info.ext)? {
                    if let Value::Table(t) = codec::parse_header_only(&text, &info.format)? {
                        if let Some(k) = t.get(f).and_then(Key::of) {
                            m.entry(k).or_default().push(rel);
                        }
                    }
                }
                by_field_value.insert(f.to_string(), m);
            }
            for (rel, text) in record::list_record_texts(ctx, &mut scan, &ref_info.base, ref_info.ext)? {
                let rec = codec::parse_header_only(&text, &ref_info.format)?;
                for d in &decls {
                    for (path, h) in held(&rec, d) {
                        let Held::Ok(t, key) = h else { continue };
                        if t != tgt {
                            continue;
                        }
                        let holder = Holder {
                            sheet: name.clone(),
                            record: rel.clone(),
                            path,
                        };
                        match d.target_field() {
                            None => {
                                if let Some(list) = by_key.get_mut(&key.render()) {
                                    list.push(holder);
                                }
                            }
                            Some(f) => {
                                for k in by_field_value[f].get(&key).into_iter().flatten() {
                                    if let Some(list) = by_key.get_mut(k) {
                                        list.push(holder.clone());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    let mut keys: Vec<(String, Vec<Holder>)> = by_key.into_iter().collect();
    keys.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(Usage { keys })
}

#[cfg(test)]
#[path = "reference_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "source_tests.rs"]
mod source_tests;
