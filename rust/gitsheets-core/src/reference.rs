//! References — fields whose values name records of another sheet
//! (`specs/behaviors/references.md`).
//!
//! Three entry points:
//!
//! - [`validate_declarations`] — the open-time config rules, called from
//!   [`Sheet::open`](crate::sheet::Sheet::open).
//! - [`run_pass`] — the commit-time reference pass, called from
//!   [`Transaction::finalize`](crate::transaction::Transaction::finalize)
//!   after the rollup pass: written referrers must resolve, removed targets
//!   must be unreferenced, a changed definition checks its whole referring
//!   sheet.
//! - [`check_records`] — the whole-sheet check behind `sheet.checkRecords()`:
//!   schema plus references over every record, reporting, never throwing for
//!   a bad record.
//!
//! The pass reads the trees by id (clean `MutableTree`s), parses only
//! frontmatter, and keeps its per-target value sets for one pass. It does not
//! use the secondary indexes, which are host-defined.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use holo_tree::{Context, MutableTree, ObjectId};

use crate::canonical;
use crate::codec;
use crate::config::{self, FormatConfig, ReferenceConfig, SheetConfig};
use crate::error::{Error, IssueSource, ReferenceIssue, Result, ValidationIssue};
use crate::record;
use crate::rollup::changed_under;
use crate::sheet::{join_path, Sheet};
use crate::store::discover_sheets;
use crate::value::Value;

/// Rollup records are always TOML (`rollup.rs`).
const ROLLUP_EXTENSION: &str = ".toml";

// ── open-time rules ──────────────────────────────────────────────────────────

/// Check a sheet's reference declarations against the tree it opens from
/// (`references.md` "Config rules"). `config_blob_path` is the sheet's own
/// config path; targets are its siblings. Reads only the targets' configs.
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
        let target_path = join_path(&[&dir, &format!("{}.toml", reference.sheet)]);
        let target = match read_config(ctx, tree, &target_path)? {
            None => {
                return Err(invalid(format!(
                    "names sheet {:?}, which has no config at {target_path}",
                    reference.sheet
                )))
            }
            Some(Err(e)) => {
                return Err(invalid(format!(
                    "names sheet {:?}, whose config does not parse: {}",
                    reference.sheet,
                    e.message()
                )))
            }
            Some(Ok(c)) => c,
        };
        if let Some(tf) = &reference.field {
            if target.format.body.as_deref() == Some(tf.as_str()) {
                return Err(invalid(format!(
                    "field {tf:?} is the body field of sheet {:?}; a reference matches frontmatter fields",
                    reference.sheet
                )));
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

// ── the sheets of a tree ─────────────────────────────────────────────────────

/// One declared reference: `field` of the referring sheet names records of
/// `target` by key (`target_field = None`) or by `target_field`.
#[derive(Clone, Debug)]
struct Decl {
    field: String,
    target: String,
    target_field: Option<String>,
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
        let refs = cfg
            .fields
            .iter()
            .filter_map(|(field, f)| {
                f.reference.as_ref().map(|ReferenceConfig { sheet, field: tf }| Decl {
                    field: field.clone(),
                    target: sheet.clone(),
                    target_field: tf.clone(),
                })
            })
            .collect();
        let ext = if cfg.rollup.is_some() { ROLLUP_EXTENSION } else { cfg.format.extension() };
        out.insert(
            name,
            SheetInfo {
                base: join_path(&[open_root, &cfg.root]),
                ext,
                format: cfg.format.clone(),
                config_path: path,
                refs,
            },
        );
    }
    // Every target must be a sheet of this tree.
    for (name, info) in &out {
        for d in &info.refs {
            if !out.contains_key(&d.target) {
                return Err(Error::ConfigInvalid {
                    message: format!(
                        "{}: gitsheet.fields.{}.reference names sheet {:?}, which has no parseable config in this tree (referred to from sheet {name:?})",
                        info.config_path, d.field, d.target
                    ),
                });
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

/// One reference held by a record: its issue path, and the key, or the
/// unusable value's rendering.
type Held = (Vec<String>, std::result::Result<Key, String>);

/// The references `record` holds in `field` (`references.md` "What a value
/// means"): absent → none; string/integer → one; array → one per element;
/// anything else → unresolved.
fn held(record: &Value, field: &str) -> Vec<Held> {
    let Value::Table(t) = record else { return Vec::new() };
    let Some(v) = t.get(field) else { return Vec::new() };
    match v {
        Value::Array(items) => items
            .iter()
            .enumerate()
            .map(|(i, item)| {
                (
                    vec![field.to_string(), i.to_string()],
                    Key::of(item).ok_or_else(|| describe(item)),
                )
            })
            .collect(),
        other => vec![(vec![field.to_string()], Key::of(other).ok_or_else(|| describe(other)))],
    }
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

/// Resolves references against one tree, caching each `field` target's
/// value set for the life of the resolver.
struct Resolver<'a> {
    sheets: &'a BTreeMap<String, SheetInfo>,
    tree: MutableTree,
    field_sets: HashMap<(String, String), HashSet<Key>>,
}

impl<'a> Resolver<'a> {
    fn new(sheets: &'a BTreeMap<String, SheetInfo>, tree: ObjectId) -> Self {
        Resolver {
            sheets,
            tree: MutableTree::new(tree),
            field_sets: HashMap::new(),
        }
    }

    fn resolves(&mut self, ctx: &Context<'_>, d: &Decl, key: &Key) -> Result<bool> {
        let target = &self.sheets[&d.target];
        match &d.target_field {
            None => {
                let rendered = key.render();
                if !usable_key_path(&rendered) {
                    return Ok(false);
                }
                let path = format!("{}{}", join_path(&[&target.base, &rendered]), target.ext);
                Ok(record::tree_entry_hash(ctx, &mut self.tree, &path)?.is_some())
            }
            Some(tf) => {
                let k = (d.target.clone(), tf.clone());
                if !self.field_sets.contains_key(&k) {
                    let set = field_values(ctx, &mut self.tree, target, tf)?;
                    self.field_sets.insert(k.clone(), set);
                }
                Ok(self.field_sets[&k].contains(key))
            }
        }
    }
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

fn how(d: &Decl) -> String {
    match &d.target_field {
        Some(f) => format!("by {f}"),
        None => "by key".to_string(),
    }
}

fn issue(sheet: &str, record: &str, d: &Decl, path: Vec<String>, value: String, message: String) -> ValidationIssue {
    ValidationIssue {
        path,
        message,
        source: IssueSource::Reference,
        schema_path: None,
        code: Some("reference".into()),
        contract: None,
        record: Some(record.to_string()),
        reference: Some(ReferenceIssue {
            sheet: sheet.to_string(),
            target: d.target.clone(),
            value,
        }),
    }
}

fn label(path: &[String]) -> String {
    path.join(".")
}

/// Check every reference `record` holds against `resolver`, appending issues.
fn check_record(
    ctx: &Context<'_>,
    resolver: &mut Resolver<'_>,
    sheet_name: &str,
    decls: &[Decl],
    record_path: &str,
    rec: &Value,
    issues: &mut Vec<ValidationIssue>,
) -> Result<()> {
    for d in decls {
        for (path, held) in held(rec, &d.field) {
            match held {
                Ok(key) => {
                    if !resolver.resolves(ctx, d, &key)? {
                        let value = key.render();
                        let message = format!("{value:?} matches no {} record ({})", d.target, how(d));
                        issues.push(issue(sheet_name, record_path, d, path, value, message));
                    }
                }
                Err(repr) => {
                    let message = format!(
                        "{repr} cannot name a {} record (a reference is a string or an integer)",
                        d.target
                    );
                    issues.push(issue(sheet_name, record_path, d, path, repr, message));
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

fn read_header(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    info: &SheetInfo,
    rel_no_ext: &str,
) -> Result<Option<Value>> {
    let path = format!("{}{}", join_path(&[&info.base, rel_no_ext]), info.ext);
    let Some((_, bytes)) = record::read_blob_entry(ctx, tree, &path)? else {
        return Ok(None);
    };
    let text = String::from_utf8(bytes).map_err(|e| Error::ConfigInvalid {
        message: format!("record at {path} is not valid UTF-8: {e}"),
    })?;
    Ok(Some(codec::parse_header_only(&text, &info.format)?))
}

/// Record paths (relative, no extension) changed between `old` and `new`
/// under `info.base`, present in `side` (true → new, false → old).
fn changed_records(
    ctx: &Context<'_>,
    old: ObjectId,
    new: ObjectId,
    info: &SheetInfo,
    in_new: bool,
) -> Result<Vec<String>> {
    let mut side = MutableTree::new(if in_new { new } else { old });
    let mut out = Vec::new();
    for rel in changed_under(ctx, old, new, &info.base)? {
        let Some(stem) = rel.strip_suffix(info.ext) else { continue };
        let full = join_path(&[&info.base, &rel]);
        if record::tree_entry_hash(ctx, &mut side, &full)?.is_none() {
            continue;
        }
        if is_attachment(ctx, &mut side, &info.base, info.ext, &rel)? {
            continue;
        }
        out.push(stem.to_string());
    }
    Ok(out)
}

// ── the commit-time pass ─────────────────────────────────────────────────────

/// The reference pass over the tree `new` a transaction would commit,
/// against its first parent's tree `old` (`None` for an orphan or a first
/// commit: everything is checked). `references.md` "Integrity at commit".
pub fn run_pass(ctx: &Context<'_>, old: Option<ObjectId>, new: ObjectId, open_root: &str) -> Result<()> {
    let mut new_tree = MutableTree::new(new);
    let Some(sheets) = load_sheets(ctx, &mut new_tree, open_root)? else {
        return Ok(());
    };
    let referrers: Vec<&String> = sheets.iter().filter(|(_, i)| !i.refs.is_empty()).map(|(n, _)| n).collect();
    if referrers.is_empty() {
        return Ok(());
    }

    // Config blob ids on each side, for the changed-definition rule.
    let mut old_tree = old.map(MutableTree::new);
    let mut config_changed = |info: &SheetInfo, new_tree: &mut MutableTree| -> Result<bool> {
        let Some(ot) = old_tree.as_mut() else { return Ok(true) };
        Ok(record::tree_entry_hash(ctx, ot, &info.config_path)?
            != record::tree_entry_hash(ctx, new_tree, &info.config_path)?)
    };

    let mut resolver = Resolver::new(&sheets, new);
    let mut issues: Vec<ValidationIssue> = Vec::new();
    // Referrer → records already checked (None = all of them).
    let mut checked: HashMap<String, Option<HashSet<String>>> = HashMap::new();

    for name in &referrers {
        let info = &sheets[*name];
        let mut full = config_changed(info, &mut new_tree)?;
        for d in &info.refs {
            if !full && config_changed(&sheets[&d.target], &mut new_tree)? {
                full = true;
            }
        }
        if full {
            for (rel, text) in record::list_record_texts(ctx, &mut new_tree, &info.base, info.ext)? {
                let rec = codec::parse_header_only(&text, &info.format)?;
                check_record(ctx, &mut resolver, name, &info.refs, &rel, &rec, &mut issues)?;
            }
            checked.insert((*name).clone(), None);
        } else {
            let old = old.expect("not full ⇒ a parent");
            let mut done = HashSet::new();
            for rel in changed_records(ctx, old, new, info, true)? {
                if let Some(rec) = read_header(ctx, &mut new_tree, info, &rel)? {
                    check_record(ctx, &mut resolver, name, &info.refs, &rel, &rec, &mut issues)?;
                }
                done.insert(rel);
            }
            checked.insert((*name).clone(), Some(done));
        }
    }

    // Removed or re-identified targets.
    if let Some(old) = old {
        let mut old_side = MutableTree::new(old);
        // (target, target field) → values that no longer identify anything.
        let mut vanished: BTreeMap<(String, Option<String>), BTreeSet<Key>> = BTreeMap::new();
        let mut targets: BTreeSet<(String, Option<String>)> = BTreeSet::new();
        for name in &referrers {
            for d in &sheets[*name].refs {
                targets.insert((d.target.clone(), d.target_field.clone()));
            }
        }
        let mut changed_by_target: HashMap<String, Vec<String>> = HashMap::new();
        for (target, tf) in &targets {
            let info = &sheets[target];
            if !changed_by_target.contains_key(target) {
                let list = changed_records(ctx, old, new, info, false)?;
                changed_by_target.insert(target.clone(), list);
            }
            let probe = Decl {
                field: String::new(),
                target: target.clone(),
                target_field: tf.clone(),
            };
            for rel in &changed_by_target[target] {
                let key = match tf {
                    None => Some(Key::S(rel.clone())),
                    Some(f) => read_header(ctx, &mut old_side, info, rel)?
                        .and_then(|r| match &r {
                            Value::Table(t) => t.get(f).and_then(Key::of),
                            _ => None,
                        }),
                };
                let Some(key) = key else { continue };
                if !resolver.resolves(ctx, &probe, &key)? {
                    vanished.entry((target.clone(), tf.clone())).or_default().insert(key);
                }
            }
        }
        if !vanished.is_empty() {
            for name in &referrers {
                let info = &sheets[*name];
                let Some(Some(done)) = checked.get(*name) else { continue };
                let relevant: Vec<&Decl> = info
                    .refs
                    .iter()
                    .filter(|d| vanished.contains_key(&(d.target.clone(), d.target_field.clone())))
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
                        let gone = &vanished[&(d.target.clone(), d.target_field.clone())];
                        for (path, held) in held(&rec, &d.field) {
                            let Ok(key) = held else { continue };
                            if gone.contains(&key) {
                                let value = key.render();
                                let message = format!(
                                    "{value:?} is still referenced; the {} record it named ({}) was removed or changed",
                                    d.target,
                                    how(d)
                                );
                                issues.push(issue(name, &rel, d, path, value, message));
                            }
                        }
                    }
                }
            }
        }
    }

    if issues.is_empty() {
        return Ok(());
    }
    Err(unresolved(issues))
}

fn unresolved(issues: Vec<ValidationIssue>) -> Error {
    let first = &issues[0];
    let sheet = first.reference.as_ref().map(|r| r.sheet.as_str()).unwrap_or("");
    let record = first.record.as_deref().unwrap_or("");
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
/// against the sheet's effective JSON Schema, and every reference against
/// the same tree (`references.md` "Whole-sheet check"). Writes nothing;
/// errors only for a bad definition. Issues carry `record`.
pub fn check_records(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    sheet: &Sheet,
    open_root: &str,
) -> Result<Vec<ValidationIssue>> {
    let mut issues = Vec::new();
    let ext = if sheet.rollup.is_some() { ROLLUP_EXTENSION } else { sheet.config.format.extension() };
    let texts = record::list_record_texts(ctx, tree, &sheet.base, ext)?;

    let tree_id = tree.write(ctx).map_err(record::map_ht)?;
    let mut scan = MutableTree::new(tree_id);
    let sheets = load_sheets(ctx, &mut scan, open_root)?;
    let decls: Vec<Decl> = sheet
        .config
        .fields
        .iter()
        .filter_map(|(field, f)| {
            f.reference.as_ref().map(|r| Decl {
                field: field.clone(),
                target: r.sheet.clone(),
                target_field: r.field.clone(),
            })
        })
        .collect();
    let mut resolver = sheets.as_ref().map(|s| Resolver::new(s, tree_id));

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
                    reference: None,
                });
                continue;
            }
        };
        if let Some(schema) = &sheet.schema {
            for mut i in schema.validate(&rec) {
                i.record = Some(rel.clone());
                issues.push(i);
            }
        }
        if let Some(resolver) = resolver.as_mut() {
            check_record(ctx, resolver, &sheet.name, &decls, &rel, &rec, &mut issues)?;
        }
    }
    Ok(issues)
}

#[cfg(test)]
#[path = "reference_tests.rs"]
mod tests;
