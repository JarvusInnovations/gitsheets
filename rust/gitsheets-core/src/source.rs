//! Named sources — branches a working tree refers to without merging their
//! files in (`specs/behaviors/sources.md`).
//!
//! - The source file `.gitsheets/sources/<name>.toml` declares the channel:
//!   `[source]` with `ref` (a ref name or a full commit id) and optionally
//!   `description`. It never holds the commit last reconciled to.
//! - The commit a source stands at, at a working commit, comes from the
//!   graph: the nearest reconcile for it along the working commit's
//!   first-parent chain ([`Pins`], walked lazily, once per pass).
//! - [`merge_pins`] — which reconcile a merge keeps when both sides moved.
//! - [`check_commit`] — the check behind `repo.checkSources`.

use std::collections::{BTreeMap, HashMap, HashSet};

use holo_tree::{Context, MutableTree, ObjectId};
use indexmap::IndexMap;

use crate::canonical;
use crate::config::valid_source_name;
use crate::error::{Error, Result};
use crate::history;
use crate::record;
use crate::sheet::join_path;
use crate::value::Value;

/// The trailer key a reconcile commit carries, once per source it moves.
pub const RECONCILED_TRAILER: &str = "Reconciled";

/// One declared source.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceDecl {
    pub name: String,
    pub description: Option<String>,
    /// The channel: a ref name (`refs/heads/…`, `refs/remotes/…`,
    /// `refs/tags/…`) or a full commit id.
    pub ref_name: String,
}

/// `<open_root>/.gitsheets/sources`.
pub fn sources_dir(open_root: &str) -> String {
    join_path(&[open_root, ".gitsheets", "sources"])
}

/// `<open_root>/.gitsheets/sources/<name>.toml`.
pub fn source_path(open_root: &str, name: &str) -> String {
    join_path(&[open_root, ".gitsheets", "sources", &format!("{name}.toml")])
}

/// A full lowercase commit id (40 or 64 hex digits).
pub fn is_full_commit_id(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// A declared ref is a full commit id or a full ref name: `refs/` then
/// non-empty segments, none `.` / `..`, no whitespace and none of `~^:?*[\`.
pub fn valid_declared_ref(s: &str) -> bool {
    if is_full_commit_id(s) {
        return true;
    }
    let Some(rest) = s.strip_prefix("refs/") else { return false };
    !rest.is_empty()
        && rest.split('/').all(|seg| !seg.is_empty() && seg != "." && seg != ".." && !seg.ends_with(".lock"))
        && !s.chars().any(|c| c.is_whitespace() || "~^:?*[\\".contains(c))
        && !s.contains("@{")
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
        return Err(invalid("needs a [source] table with `ref`"));
    };
    if t.contains_key("commit") {
        return Err(invalid(
            "[source].commit is not part of a source file: declare the channel with `ref`; the commit last reconciled to is read from the reconcile commits",
        ));
    }
    if let Some(other) = t.keys().find(|k| k.as_str() != "ref" && k.as_str() != "description") {
        return Err(invalid(&format!(
            "[source] has unknown key {other:?} — expected `ref` and optionally `description`"
        )));
    }
    let ref_name = match t.get("ref") {
        Some(Value::String(r)) if valid_declared_ref(r) => r.clone(),
        _ => {
            return Err(invalid(
                "[source].ref must be a full ref name (refs/heads/…, refs/remotes/…, refs/tags/…) or a full commit id",
            ))
        }
    };
    let description = match t.get("description") {
        None => None,
        Some(Value::String(d)) => Some(d.clone()),
        Some(_) => return Err(invalid("[source].description must be a string")),
    };
    Ok(SourceDecl {
        name: name.to_string(),
        description,
        ref_name,
    })
}

/// The canonical text of a source file.
pub fn render_source(description: Option<&str>, ref_name: &str) -> Result<String> {
    let mut t = IndexMap::new();
    if let Some(d) = description {
        t.insert("description".to_string(), Value::String(d.to_string()));
    }
    t.insert("ref".to_string(), Value::String(ref_name.to_string()));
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

/// The names of the source files in `tree`, sorted.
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

/// Every source declared in `tree`, sorted by name.
pub fn list_sources(ctx: &Context<'_>, tree: &mut MutableTree, open_root: &str) -> Result<Vec<SourceDecl>> {
    let mut out = Vec::new();
    for name in source_names(ctx, tree, open_root)? {
        if let Some(d) = read_source(ctx, tree, open_root, &name)? {
            out.push(d);
        }
    }
    Ok(out)
}

/// Resolve a declared ref to the commit it names now
/// (`sources.md` "Resolving the declared ref"): a full commit id as itself;
/// any ref as given, tags peeled; and `refs/heads/<b>` that is not a local
/// branch as the remote-tracking `refs/remotes/<remote>/<b>` (`origin`
/// preferred; several other remotes is an error). `Ok(None)` when nothing
/// resolves.
pub fn resolve_declared_ref(repo: &gix::Repository, ref_name: &str) -> Result<Option<ObjectId>> {
    let peel = |spec: &str| -> Option<ObjectId> {
        repo.rev_parse_single(spec)
            .ok()
            .and_then(|id| id.object().ok())
            .and_then(|o| o.peel_to_commit().ok())
            .map(|c| c.id)
    };
    if is_full_commit_id(ref_name) {
        let id = record::parse_object_id(ref_name)?;
        return Ok(repo.find_commit(id).ok().map(|_| id));
    }
    if let Some(id) = peel(ref_name) {
        return Ok(Some(id));
    }
    let Some(branch) = ref_name.strip_prefix("refs/heads/") else { return Ok(None) };
    let listing = |e: &dyn std::fmt::Display| Error::CommitFailed { message: format!("listing refs: {e}") };
    let refs = repo.references().map_err(|e| listing(&e))?;
    let mut hits: Vec<(String, ObjectId)> = Vec::new();
    for r in refs.prefixed("refs/remotes/").map_err(|e| listing(&e))? {
        let Ok(mut r) = r else { continue };
        let full = r.name().as_bstr().to_string();
        let Some(rest) = full.strip_prefix("refs/remotes/") else { continue };
        let Some((remote, b)) = rest.split_once('/') else { continue };
        if b != branch {
            continue;
        }
        if let Ok(id) = r.peel_to_id() {
            hits.push((remote.to_string(), id.detach()));
        }
    }
    if let Some((_, id)) = hits.iter().find(|(r, _)| r == "origin") {
        return Ok(Some(*id));
    }
    match hits.len() {
        0 => Ok(None),
        1 => Ok(Some(hits[0].1)),
        _ => Err(Error::ReconcileInvalid {
            message: format!(
                "declared ref {ref_name} is not a local branch and several remotes have it ({}); declare the remote-tracking ref you mean",
                hits.iter().map(|(r, _)| format!("refs/remotes/{r}/{branch}")).collect::<Vec<_>>().join(", ")
            ),
        }),
    }
}

/// The `Reconciled` trailers of a commit message, as `(source, commit id)`;
/// malformed values are left out (the check reports them).
pub fn reconciled_in(message: &str) -> Vec<(String, String)> {
    history::parse_message(message)
        .trailers
        .into_iter()
        .filter(|(k, _)| k == RECONCILED_TRAILER)
        .filter_map(|(_, v)| parse_reconciled(&v))
        .collect()
}

/// Parse a `Reconciled` trailer value `<name>=<full commit id>`.
pub fn parse_reconciled(value: &str) -> Option<(String, String)> {
    let (name, id) = value.split_once('=')?;
    (valid_source_name(name) && is_full_commit_id(id)).then(|| (name.to_string(), id.to_string()))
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

fn shallow_set(repo: &gix::Repository) -> HashSet<ObjectId> {
    match repo.shallow_commits() {
        Ok(Some(c)) => c.iter().copied().collect(),
        _ => HashSet::new(),
    }
}

/// What the nearest reconcile for a source says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pin {
    /// The source stands at this commit.
    At(ObjectId),
    /// The whole first-parent history was walked and no commit reconciled it.
    Never,
}

/// The commit each source stands at, at one working commit
/// (`sources.md` "The reconciled commit"). The nearest reconcile is the
/// first commit on the working commit's **first-parent chain** — the
/// working commit itself first — whose message carries a well-formed
/// `Reconciled: <source>=<id>` trailer for that source. The chain is walked
/// lazily, only as far as a source asked for needs, and at most once per
/// instance, so many records or many sources cost one walk.
pub struct Pins {
    /// Sources moved by the commit being made (a reconcile, a merge), which
    /// answer before the walk.
    overrides: BTreeMap<String, ObjectId>,
    /// Where the walk continues.
    next: Option<ObjectId>,
    /// The walk was given no commit at all (a tree alone).
    no_history: bool,
    found: HashMap<String, ObjectId>,
    shallow: Option<HashSet<ObjectId>>,
    /// Where the walk stopped early (a shallow boundary, a missing commit).
    cut: Option<ObjectId>,
    walked: usize,
}

impl Pins {
    /// Pins read from `commit`'s history (`None`: a tree with no history).
    pub fn at(commit: Option<ObjectId>) -> Self {
        Pins {
            overrides: BTreeMap::new(),
            next: commit,
            no_history: commit.is_none(),
            found: HashMap::new(),
            shallow: None,
            cut: None,
            walked: 0,
        }
    }

    /// Pins of a commit being made on top of `parent` that moves `overrides`.
    pub fn on(parent: Option<ObjectId>, overrides: &[(String, ObjectId)]) -> Self {
        let mut p = Pins::at(parent);
        p.overrides = overrides.iter().cloned().collect();
        p
    }

    /// The sources this commit moves.
    pub fn moved(&self) -> Vec<(String, ObjectId)> {
        self.overrides.iter().map(|(k, v)| (k.clone(), *v)).collect()
    }

    /// Commits walked so far.
    pub fn walked(&self) -> usize {
        self.walked
    }

    /// The commit `source` stands at. `source_history_incomplete` when the
    /// first-parent chain ends at a shallow boundary or a missing commit
    /// before a reconcile for it was found, or when there is no history.
    pub fn get(&mut self, repo: &gix::Repository, source: &str) -> Result<Pin> {
        if let Some(id) = self.overrides.get(source) {
            return Ok(Pin::At(*id));
        }
        loop {
            if let Some(id) = self.found.get(source) {
                return Ok(Pin::At(*id));
            }
            let Some(c) = self.next else {
                if self.no_history {
                    return Err(Error::SourceHistoryIncomplete {
                        message: format!(
                            "source {source:?}: this read has a tree and no commit, and a source is resolved from a commit's history (its nearest reconcile); read at a commit"
                        ),
                    });
                }
                if let Some(cut) = self.cut {
                    return Err(Error::SourceHistoryIncomplete {
                        message: format!(
                            "source {source:?}: the history ends at {cut} (a shallow clone, or a missing commit) before a reconcile of the source was found; deepen it (git fetch --deepen=<n>, or git fetch --unshallow) so the nearest reconcile is in the repository"
                        ),
                    });
                }
                return Ok(Pin::Never);
            };
            let commit = match repo.find_commit(c) {
                Ok(k) => k,
                Err(_) => {
                    self.next = None;
                    self.cut = Some(c);
                    continue;
                }
            };
            self.walked += 1;
            let message = commit.message_raw().map(|m| m.to_string()).unwrap_or_default();
            for (name, id) in reconciled_in(&message) {
                if let Ok(id) = record::parse_object_id(&id) {
                    self.found.entry(name).or_insert(id);
                }
            }
            let parent = commit.parent_ids().next().map(|p| p.detach());
            let boundary = self.shallow.get_or_insert_with(|| shallow_set(repo)).contains(&c);
            if boundary {
                self.next = None;
                self.cut = Some(c);
            } else {
                self.next = parent;
            }
        }
    }
}

/// The pins for a read at `spec`: `history`, when given, is the commit whose
/// history resolves sources (a read through a tree hash names the commit it
/// came from); otherwise `spec` itself when it names a commit (a ref, a
/// commit id); otherwise no history (a bare tree: resolving a source errors).
pub fn pins_for_read(repo: &gix::Repository, spec: &str, history: Option<&str>) -> Pins {
    let commit_of = |s: &str| -> Option<ObjectId> {
        repo.rev_parse_single(s)
            .ok()
            .and_then(|id| id.object().ok())
            .and_then(|o| match o.kind {
                gix::object::Kind::Commit | gix::object::Kind::Tag => o.peel_to_commit().ok().map(|c| c.id),
                _ => None,
            })
    };
    Pins::at(history.and_then(commit_of).or_else(|| commit_of(spec)))
}

/// The tree of the commit `source` stands at; `source_objects_missing`
/// naming the commit to fetch.
pub fn pinned_tree(repo: &gix::Repository, source: &str, id: ObjectId) -> Result<ObjectId> {
    let missing = || Error::SourceObjectsMissing {
        message: format!(
            "source {source:?}: the nearest reconcile names commit {id}, whose objects are not in this repository; fetch it (git fetch <remote> {id}, or fetch the source's branch)"
        ),
    };
    let commit = repo.find_commit(id).map_err(|_| missing())?;
    let tree = commit.tree_id().map_err(|_| missing())?.detach();
    repo.find_tree(tree).map_err(|_| missing())?;
    Ok(tree)
}

/// For a merge of `theirs` into `ours` (`sources.md` "Merges"): the sources
/// the merged commit moves relative to `ours`, each with the commit it takes.
/// Only reconciles on either side since the histories met are looked at, so
/// no deeper history is read. Only `theirs` moved a source: its commit is
/// taken. Both moved: the later one (an ancestor of the other) is taken; when
/// neither is an ancestor of the other (a rewritten mirror):
/// `not_an_ancestor`.
pub fn merge_pins(repo: &gix::Repository, ours: ObjectId, theirs: ObjectId, names: &[String]) -> Result<Vec<(String, ObjectId)>> {
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let side = |tip: ObjectId, other: ObjectId| -> BTreeMap<String, ObjectId> {
        let only: HashSet<ObjectId> = match repo.rev_walk([tip]).with_hidden([other]).all() {
            Ok(walk) => walk.filter_map(|i| i.ok().map(|i| i.id)).collect(),
            Err(_) => HashSet::new(),
        };
        let mut out = BTreeMap::new();
        let mut c = Some(tip);
        while let Some(id) = c {
            if !only.contains(&id) {
                break;
            }
            let Ok(commit) = repo.find_commit(id) else { break };
            let message = commit.message_raw().map(|m| m.to_string()).unwrap_or_default();
            for (name, x) in reconciled_in(&message) {
                if let Ok(x) = record::parse_object_id(&x) {
                    out.entry(name).or_insert(x);
                }
            }
            c = commit.parent_ids().next().map(|p| p.detach());
        }
        out
    };
    let ours_moved = side(ours, theirs);
    let theirs_moved = side(theirs, ours);
    let mut out = Vec::new();
    for name in names {
        let Some(&b) = theirs_moved.get(name) else { continue };
        match ours_moved.get(name) {
            // Only theirs moved it since the histories met: that reconcile
            // was checked against the shared state; take it.
            None => out.push((name.clone(), b)),
            Some(&a) if a == b => {}
            Some(&a) if is_ancestor(repo, a, b) => out.push((name.clone(), b)),
            Some(&a) if is_ancestor(repo, b, a) => {}
            Some(&a) => {
                return Err(Error::NotAnAncestor {
                    message: format!(
                        "source {name:?} was reconciled to {a} on one side and to {b} on the other, and neither is an ancestor of the other (the source's history was rewritten); reconcile one side to the other's commit, then merge"
                    ),
                })
            }
        }
    }
    Ok(out)
}

/// One problem `check_commit` found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceProblem {
    pub source: String,
    /// `invalid` | `undeclared` | `not-a-parent` | `unreachable` | `unrecorded`.
    pub code: String,
    pub message: String,
}

/// One source at a commit: its declaration and the commit it stands at.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceState {
    pub decl: SourceDecl,
    /// The nearest reconcile's commit (`None`: never reconciled).
    pub commit: Option<String>,
}

/// What `check_commit` reports.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceReport {
    pub commit: String,
    pub sources: Vec<SourceState>,
    pub problems: Vec<SourceProblem>,
}

/// The sources declared in `tree`, each with the commit it stands at per
/// `pins` (`None` pins: the commit is not read).
pub fn list_states(ctx: &Context<'_>, tree: &mut MutableTree, open_root: &str, pins: Option<&mut Pins>) -> Result<Vec<SourceState>> {
    let decls = list_sources(ctx, tree, open_root)?;
    let mut out = Vec::new();
    match pins {
        None => out.extend(decls.into_iter().map(|decl| SourceState { decl, commit: None })),
        Some(p) => {
            for decl in decls {
                let commit = match p.get(ctx.repo, &decl.name)? {
                    Pin::At(id) => Some(id.to_string()),
                    Pin::Never => None,
                };
                out.push(SourceState { decl, commit });
            }
        }
    }
    Ok(out)
}

/// Check one commit's reconcile records (`sources.md` "Checking a commit").
/// Never errors for a problem it finds; `ref_not_found` when `rev` is not a
/// commit; a history error when the history it needs is not there.
pub fn check_commit(repo: &gix::Repository, rev: &str, open_root: &str) -> Result<SourceReport> {
    let info = history::commit_info(repo, rev)?;
    let commit_id = record::parse_object_id(&info.hash)?;
    let tree_id = record::parse_object_id(&info.tree)?;
    let parents: Vec<ObjectId> = info.parents.iter().map(|p| record::parse_object_id(p)).collect::<Result<_>>()?;
    let cache = holo_tree::TreeCache::new();
    let ctx = Context::new(repo, &cache);
    let mut tree = MutableTree::new(tree_id);

    let mut problems = Vec::new();
    let mut declared: Vec<SourceDecl> = Vec::new();
    for name in source_names(&ctx, &mut tree, open_root)? {
        match read_source(&ctx, &mut tree, open_root, &name) {
            Ok(Some(d)) => declared.push(d),
            Ok(None) => {}
            Err(e) => problems.push(SourceProblem {
                source: name.clone(),
                code: "invalid".into(),
                message: e.message().to_string(),
            }),
        }
    }
    let is_declared = |n: &str| declared.iter().any(|d| d.name == n);
    let mut parent_pins: Vec<Pins> = parents.iter().skip(1).map(|p| Pins::at(Some(*p))).collect();

    // Each trailer names an additional parent, or what a merged parent
    // already stood at (a merge carrying a reconcile over).
    let mut trailed: BTreeMap<String, ObjectId> = BTreeMap::new();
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
        let x = record::parse_object_id(&id)?;
        if !is_declared(&name) {
            problems.push(SourceProblem {
                source: name.clone(),
                code: "undeclared".into(),
                message: format!("trailer reconciles {name:?}, which this commit's tree does not declare"),
            });
        }
        let direct = parents.iter().skip(1).any(|p| *p == x);
        let mut carried = false;
        if !direct {
            for pins in parent_pins.iter_mut() {
                if matches!(pins.get(repo, &name), Ok(Pin::At(p)) if p == x) {
                    carried = true;
                    break;
                }
            }
        }
        if repo.find_commit(x).is_err() {
            problems.push(SourceProblem {
                source: name.clone(),
                code: "unreachable".into(),
                message: format!("{id} is not in this repository; fetch it (git fetch <remote> {id})"),
            });
        } else if !direct && !carried {
            problems.push(SourceProblem {
                source: name.clone(),
                code: "not-a-parent".into(),
                message: format!(
                    "trailer names {id}, which is neither an additional parent of this commit nor what a merged parent stood at"
                ),
            });
        }
        trailed.insert(name, x);
    }

    // A merged parent that stood later for a source than this commit does,
    // with no trailer taking it, dropped that reconcile (a plain git merge).
    let mut here = Pins::at(Some(commit_id));
    let mut sources = Vec::new();
    for d in declared {
        let now = here.get(repo, &d.name)?;
        for (i, pins) in parent_pins.iter_mut().enumerate() {
            let Ok(Pin::At(theirs)) = pins.get(repo, &d.name) else { continue };
            let later = match now {
                Pin::Never => true,
                Pin::At(n) => n != theirs && is_ancestor(repo, n, theirs),
            };
            if later && !trailed.contains_key(&d.name) {
                problems.push(SourceProblem {
                    source: d.name.clone(),
                    code: "unrecorded".into(),
                    message: format!(
                        "parent {} stood at {theirs}, later than this commit does, and this merge carries no {RECONCILED_TRAILER} trailer taking it",
                        parents[i + 1]
                    ),
                });
            }
        }
        let commit = match now {
            Pin::At(id) => Some(id.to_string()),
            Pin::Never => None,
        };
        sources.push(SourceState { decl: d, commit });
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
        let text = render_source(Some("Mirrored nightly"), "refs/heads/mirror/crm").unwrap();
        assert_eq!(text, "[source]\ndescription = \"Mirrored nightly\"\nref = \"refs/heads/mirror/crm\"\n");
        let d = parse_source("crm", &text, "x").unwrap();
        assert_eq!(d.ref_name, "refs/heads/mirror/crm");
        assert_eq!(d.description.as_deref(), Some("Mirrored nightly"));
        let id = "4f1c2e0b9a7d6c5b4a3928170f6e5d4c3b2a1908";
        assert_eq!(parse_source("crm", &render_source(None, id).unwrap(), "x").unwrap().ref_name, id);
        assert_eq!(parse_source("crm", "[source]\nref = \"refs/tags/v1\"\n", "x").unwrap().ref_name, "refs/tags/v1");
    }

    #[test]
    fn malformed_source_files_are_config_invalid() {
        for bad in [
            "ref = 'refs/heads/x'\n",
            "[source]\n",
            "[source]\nref = 'mirror/crm'\n",
            "[source]\nref = 'refs/heads/a b'\n",
            "[source]\nref = 'refs/heads/../x'\n",
            "[source]\nref = 'refs/'\n",
            "[source]\nref = 'abc'\n",
            "[source]\nref = 'refs/heads/x'\ncommit = '4f1c2e0b9a7d6c5b4a3928170f6e5d4c3b2a1908'\n",
            "[source]\nref = 'refs/heads/x'\nbranch = 'main'\n",
            "[source]\nref = 'refs/heads/x'\ndescription = 1\n",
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
        assert_eq!(
            reconciled_in(&format!("subject\n\nbody\n\nAction: x\nReconciled: crm={id}\n")),
            vec![("crm".to_string(), id.to_string())]
        );
    }
}
