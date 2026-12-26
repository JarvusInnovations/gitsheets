//! Named sources — branches a working tree refers to through a pinned commit
//! (`specs/behaviors/sources.md`).
//!
//! - The source file `.gitsheets/sources/<name>.toml` (`[source]` with
//!   `commit` and optionally `description`): [`read_source`],
//!   [`list_sources`], [`write_pin`].
//! - The pin rule at commit: [`check_transaction_pins`] (a transaction may
//!   move a pin only by reconciling it) and [`check_merge_pins`] (a merge may
//!   bring in a pin only from `theirs`' history).
//! - The commit check behind `repo.checkSources`: [`check_commit`].

use std::collections::{BTreeMap, BTreeSet};

use holo_tree::{Context, MutableTree, ObjectId};
use indexmap::IndexMap;

use crate::canonical;
use crate::config::valid_source_name;
use crate::error::{Error, Result};
use crate::history;
use crate::record;
use crate::sheet::join_path;
use crate::value::Value;

/// The trailer key a reconcile commit carries, once per source.
pub const RECONCILED_TRAILER: &str = "Reconciled";

/// One declared source.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceDecl {
    pub name: String,
    pub description: Option<String>,
    /// The pin: a full commit id.
    pub commit: String,
}

/// `<open_root>/.gitsheets/sources`.
pub fn sources_dir(open_root: &str) -> String {
    join_path(&[open_root, ".gitsheets", "sources"])
}

/// `<open_root>/.gitsheets/sources/<name>.toml`.
pub fn source_path(open_root: &str, name: &str) -> String {
    join_path(&[open_root, ".gitsheets", "sources", &format!("{name}.toml")])
}

fn is_full_commit_id(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Parse a source file's text. `path` names it for diagnostics.
pub fn parse_source(name: &str, text: &str, path: &str) -> Result<SourceDecl> {
    let invalid = |m: &str| Error::ConfigInvalid {
        message: format!("{path}: {m}"),
    };
    let raw = canonical::parse(text).map_err(|e| invalid(e.message()))?;
    let Value::Table(top) = &raw else { return Err(invalid("is not a table")) };
    if let Some(other) = top.keys().find(|k| k.as_str() != "source") {
        return Err(invalid(&format!("has unknown key {other:?} — a source file holds one [source] table")));
    }
    let Some(Value::Table(t)) = top.get("source") else {
        return Err(invalid("needs a [source] table with `commit`"));
    };
    if let Some(other) = t.keys().find(|k| k.as_str() != "commit" && k.as_str() != "description") {
        return Err(invalid(&format!(
            "[source] has unknown key {other:?} — expected `commit` and optionally `description`"
        )));
    }
    let commit = match t.get("commit") {
        Some(Value::String(c)) if is_full_commit_id(c) => c.clone(),
        _ => return Err(invalid("[source].commit must be a full commit id (40 or 64 lowercase hex digits)")),
    };
    let description = match t.get("description") {
        None => None,
        Some(Value::String(d)) => Some(d.clone()),
        Some(_) => return Err(invalid("[source].description must be a string")),
    };
    Ok(SourceDecl {
        name: name.to_string(),
        description,
        commit,
    })
}

/// The canonical text of a source file.
pub fn render_source(description: Option<&str>, commit: &str) -> Result<String> {
    let mut t = IndexMap::new();
    t.insert("commit".to_string(), Value::String(commit.to_string()));
    if let Some(d) = description {
        t.insert("description".to_string(), Value::String(d.to_string()));
    }
    let mut top = IndexMap::new();
    top.insert("source".to_string(), Value::Table(t));
    canonical::serialize(&Value::Table(top))
}

/// The source `name` declared in `tree`, or `None` when it has no file.
pub fn read_source(ctx: &Context<'_>, tree: &mut MutableTree, open_root: &str, name: &str) -> Result<Option<SourceDecl>> {
    let path = source_path(open_root, name);
    let Some((_, bytes)) = record::read_blob_entry(ctx, tree, &path)? else {
        return Ok(None);
    };
    let text = String::from_utf8(bytes).map_err(|e| Error::ConfigInvalid {
        message: format!("{path}: not valid UTF-8: {e}"),
    })?;
    parse_source(name, &text, &path).map(Some)
}

/// The names of the source files in `tree` (direct `*.toml` children of the
/// sources directory whose stem is a valid source name), sorted.
pub fn source_names(ctx: &Context<'_>, tree: &mut MutableTree, open_root: &str) -> Result<Vec<String>> {
    let dir = sources_dir(open_root);
    let Some(sub) = tree.get_subtree(ctx, &dir).map_err(record::map_ht)? else {
        return Ok(Vec::new());
    };
    let mut names: Vec<String> = sub
        .get_blob_map(ctx)
        .map_err(record::map_ht)?
        .into_keys()
        .filter(|p| !p.contains('/'))
        .filter_map(|p| p.strip_suffix(".toml").map(str::to_string))
        .filter(|n| valid_source_name(n))
        .collect();
    names.sort();
    Ok(names)
}

/// Every source declared in `tree`, sorted by name. A file that does not
/// parse is `config_invalid`.
pub fn list_sources(ctx: &Context<'_>, tree: &mut MutableTree, open_root: &str) -> Result<Vec<SourceDecl>> {
    let mut out = Vec::new();
    for name in source_names(ctx, tree, open_root)? {
        if let Some(d) = read_source(ctx, tree, open_root, &name)? {
            out.push(d);
        }
    }
    Ok(out)
}

/// Write `commit` as the pin of `name` into `tree`, keeping an existing
/// file's description (an existing file that does not parse is
/// `config_invalid`: a reconcile does not paper over a broken declaration).
pub fn write_pin(ctx: &Context<'_>, tree: &mut MutableTree, open_root: &str, name: &str, commit: &str) -> Result<()> {
    let description = read_source(ctx, tree, open_root, name)?.and_then(|d| d.description);
    let text = render_source(description.as_deref(), commit)?;
    tree.write_child(ctx, &source_path(open_root, name), &text).map_err(record::map_ht)?;
    Ok(())
}

/// The tree of commit `id`, or `None` when the repository has no such commit.
pub fn commit_tree(repo: &gix::Repository, id: ObjectId) -> Option<ObjectId> {
    let commit = repo.find_commit(id).ok()?;
    commit.tree_id().ok().map(|t| t.detach())
}

/// Pins (name → commit) in `tree`, ignoring files that do not parse when
/// `lenient` (the checker reports those itself).
fn pins(ctx: &Context<'_>, tree: ObjectId, open_root: &str, lenient: bool) -> Result<BTreeMap<String, String>> {
    let mut t = MutableTree::new(tree);
    let mut out = BTreeMap::new();
    for name in source_names(ctx, &mut t, open_root)? {
        match read_source(ctx, &mut t, open_root, &name) {
            Ok(Some(d)) => {
                out.insert(name, d.commit);
            }
            Ok(None) => {}
            Err(_) if lenient => {}
            Err(e) => return Err(e),
        }
    }
    Ok(out)
}

/// A pin that differs between two trees.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PinChange {
    pub name: String,
    pub old: Option<String>,
    pub new: Option<String>,
}

/// The sources whose pin differs between `old` (none: everything is new) and
/// `new`.
pub fn pin_changes(ctx: &Context<'_>, old: Option<ObjectId>, new: ObjectId, open_root: &str) -> Result<Vec<PinChange>> {
    let new_pins = pins(ctx, new, open_root, false)?;
    let old_pins = match old {
        Some(o) => pins(ctx, o, open_root, true)?,
        None => BTreeMap::new(),
    };
    let names: BTreeSet<&String> = new_pins.keys().chain(old_pins.keys()).collect();
    Ok(names
        .into_iter()
        .filter(|n| new_pins.get(*n) != old_pins.get(*n))
        .map(|n| PinChange {
            name: n.clone(),
            old: old_pins.get(n).cloned(),
            new: new_pins.get(n).cloned(),
        })
        .collect())
}

/// The pin rule for a transaction (`sources.md` "The pin rule at commit"):
/// a pin added or changed against the first parent's tree must be one the
/// transaction reconciles, to exactly that commit. A removal commits.
pub fn check_transaction_pins(
    ctx: &Context<'_>,
    old: Option<ObjectId>,
    new: ObjectId,
    open_root: &str,
    reconciled: &[(String, ObjectId)],
) -> Result<()> {
    for change in pin_changes(ctx, old, new, open_root)? {
        let Some(pin) = &change.new else { continue };
        let ok = reconciled.iter().any(|(n, id)| n == &change.name && &id.to_string() == pin);
        if !ok {
            return Err(Error::ReconcileInvalid {
                message: format!(
                    "{}: the pin of source {:?} moves to {pin} without a reconcile; move a pin only by reconciling the source (reconcile: {{ {}: <commit> }})",
                    source_path(open_root, &change.name),
                    change.name,
                    change.name
                ),
            });
        }
    }
    Ok(())
}

/// The pin rule for a merge (`sources.md` "Pins on merge"): a pin in the
/// landed tree that differs from `ours`' must be reachable from `theirs`.
pub fn check_merge_pins(
    ctx: &Context<'_>,
    ours_tree: ObjectId,
    tree: ObjectId,
    theirs: ObjectId,
    open_root: &str,
) -> Result<()> {
    for change in pin_changes(ctx, Some(ours_tree), tree, open_root)? {
        let Some(pin) = &change.new else { continue };
        let reachable = record::parse_object_id(pin)
            .ok()
            .is_some_and(|id| is_ancestor(ctx.repo, id, theirs));
        if !reachable {
            return Err(Error::ReconcileInvalid {
                message: format!(
                    "the merge would pin source {:?} to {pin}, which is not in the history of the branch merged in",
                    change.name
                ),
            });
        }
    }
    Ok(())
}

/// Whether `a` is `b` or an ancestor of it (any parents).
pub fn is_ancestor(repo: &gix::Repository, a: ObjectId, b: ObjectId) -> bool {
    if a == b {
        return true;
    }
    if repo.find_commit(a).is_err() {
        return false;
    }
    matches!(repo.merge_base(a, b), Ok(base) if base.detach() == a)
}

/// Parse a `Reconciled` trailer value `<name>=<full commit id>`.
pub fn parse_reconciled(value: &str) -> Option<(String, String)> {
    let (name, id) = value.split_once('=')?;
    (valid_source_name(name) && is_full_commit_id(id)).then(|| (name.to_string(), id.to_string()))
}

/// One problem `check_commit` found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceProblem {
    pub source: String,
    /// `invalid` | `not-a-parent` | `pin-mismatch` | `unrecorded` | `unreachable`.
    pub code: String,
    pub message: String,
}

/// What `check_commit` reports.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceReport {
    pub commit: String,
    pub sources: Vec<SourceDecl>,
    pub problems: Vec<SourceProblem>,
}

/// Check one commit's three reconcile records (`sources.md` "Checking a
/// commit"). Never errors for a problem it finds; `ref_not_found` when `rev`
/// does not resolve to a commit.
pub fn check_commit(repo: &gix::Repository, rev: &str, open_root: &str) -> Result<SourceReport> {
    let info = history::commit_info(repo, rev)?;
    let commit_id = record::parse_object_id(&info.hash)?;
    let tree_id = record::parse_object_id(&info.tree)?;
    let parents: Vec<ObjectId> = info
        .parents
        .iter()
        .map(|p| record::parse_object_id(p))
        .collect::<Result<_>>()?;
    let cache = holo_tree::TreeCache::new();
    let ctx = Context::new(repo, &cache);
    let mut tree = MutableTree::new(tree_id);

    let mut problems = Vec::new();
    let mut sources = Vec::new();
    for name in source_names(&ctx, &mut tree, open_root)? {
        match read_source(&ctx, &mut tree, open_root, &name) {
            Ok(Some(d)) => sources.push(d),
            Ok(None) => {}
            Err(e) => problems.push(SourceProblem {
                source: name.clone(),
                code: "invalid".into(),
                message: e.message().to_string(),
            }),
        }
    }
    let pin_of = |name: &str| sources.iter().find(|d| d.name == name).map(|d| d.commit.clone());

    // Trailers: each names a parent, and matches the pin.
    let mut trailed: BTreeMap<String, String> = BTreeMap::new();
    for (key, value) in &info.trailers {
        if key != RECONCILED_TRAILER {
            continue;
        }
        let Some((name, id)) = parse_reconciled(value) else {
            problems.push(SourceProblem {
                source: value.split_once('=').map(|(n, _)| n.to_string()).unwrap_or_default(),
                code: "invalid".into(),
                message: format!("trailer {RECONCILED_TRAILER}: {value:?} is not <source>=<full commit id>"),
            });
            continue;
        };
        let is_parent = parents.iter().skip(1).any(|p| p.to_string() == id);
        if !is_parent {
            problems.push(SourceProblem {
                source: name.clone(),
                code: "not-a-parent".into(),
                message: format!("trailer names {id}, which is not one of this commit's additional parents"),
            });
        }
        match pin_of(&name) {
            Some(pin) if pin == id => {}
            Some(pin) => problems.push(SourceProblem {
                source: name.clone(),
                code: "pin-mismatch".into(),
                message: format!("trailer names {id} but {} pins {pin}", source_path(open_root, &name)),
            }),
            None => problems.push(SourceProblem {
                source: name.clone(),
                code: "pin-mismatch".into(),
                message: format!("trailer names {id} but this commit's tree has no {}", source_path(open_root, &name)),
            }),
        }
        trailed.insert(name, id);
    }

    // Moved pins are recorded.
    let first_parent_pins = match parents.first().and_then(|p| commit_tree(repo, *p)) {
        Some(t) => pins(&ctx, t, open_root, true)?,
        None => BTreeMap::new(),
    };
    let mut other_parent_pins: Vec<BTreeMap<String, String>> = Vec::new();
    for p in parents.iter().skip(1) {
        if let Some(t) = commit_tree(repo, *p) {
            other_parent_pins.push(pins(&ctx, t, open_root, true)?);
        }
    }
    for d in &sources {
        if first_parent_pins.get(&d.name) == Some(&d.commit) {
            continue;
        }
        let recorded = trailed.get(&d.name) == Some(&d.commit)
            || other_parent_pins.iter().any(|m| m.get(&d.name) == Some(&d.commit));
        if !recorded {
            problems.push(SourceProblem {
                source: d.name.clone(),
                code: "unrecorded".into(),
                message: format!(
                    "the pin moved to {} with no {RECONCILED_TRAILER} trailer for it and no parent carrying it",
                    d.commit
                ),
            });
        }
    }

    // Every pin is an ancestor of the commit.
    for d in &sources {
        let reachable = record::parse_object_id(&d.commit)
            .ok()
            .is_some_and(|id| is_ancestor(repo, id, commit_id));
        if !reachable {
            let why = if record::parse_object_id(&d.commit).ok().and_then(|id| repo.find_commit(id).ok()).is_none() {
                "is not in this repository"
            } else {
                "is not an ancestor of this commit"
            };
            problems.push(SourceProblem {
                source: d.name.clone(),
                code: "unreachable".into(),
                message: format!("pinned commit {} {why}", d.commit),
            });
        }
    }

    Ok(SourceReport {
        commit: info.hash,
        sources,
        problems,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_renders_source_files() {
        let id = "4f1c2e0b9a7d6c5b4a3928170f6e5d4c3b2a1908";
        let text = render_source(Some("Mirrored nightly"), id).unwrap();
        assert_eq!(text, format!("[source]\ncommit = \"{id}\"\ndescription = \"Mirrored nightly\"\n"));
        let d = parse_source("crm", &text, "x").unwrap();
        assert_eq!(d.commit, id);
        assert_eq!(d.description.as_deref(), Some("Mirrored nightly"));
        assert_eq!(render_source(None, id).unwrap(), format!("[source]\ncommit = \"{id}\"\n"));
    }

    #[test]
    fn malformed_source_files_are_config_invalid() {
        for bad in [
            "commit = 'x'\n",
            "[source]\n",
            "[source]\ncommit = 'abc'\n",
            "[source]\ncommit = '4F1C2E0B9A7D6C5B4A3928170F6E5D4C3B2A1908'\n",
            "[source]\ncommit = '4f1c2e0b9a7d6c5b4a3928170f6e5d4c3b2a1908'\nbranch = 'main'\n",
            "[source]\ncommit = '4f1c2e0b9a7d6c5b4a3928170f6e5d4c3b2a1908'\ndescription = 1\n",
            "[source]\ncommit = '4f1c2e0b9a7d6c5b4a3928170f6e5d4c3b2a1908'\n[other]\n",
        ] {
            let err = parse_source("crm", bad, ".gitsheets/sources/crm.toml").unwrap_err();
            assert_eq!(err.code(), "config_invalid", "{bad}");
        }
    }

    #[test]
    fn reconciled_trailer_values() {
        let id = "4f1c2e0b9a7d6c5b4a3928170f6e5d4c3b2a1908";
        assert_eq!(parse_reconciled(&format!("crm={id}")), Some(("crm".into(), id.into())));
        assert_eq!(parse_reconciled("crm=abc"), None);
        assert_eq!(parse_reconciled(&format!("bad name={id}")), None);
        assert_eq!(parse_reconciled(id), None);
    }
}
