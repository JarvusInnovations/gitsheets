//! The `Transaction` half of the orchestration state machine.
//!
//! A [`Transaction`] is the unit of atomicity: mutations stage into a private
//! in-memory tree built from a parent ref; on success the tree commits and the
//! configured branch advances; on discard nothing moves. A behavior-preserving
//! Rust port of `packages/gitsheets/src/transaction.ts` +
//! `Repository.transact`/`#resolveParent`, per
//! [`specs/api/transaction.md`](../../../specs/api/transaction.md) and
//! [`specs/behaviors/transactions.md`](../../../specs/behaviors/transactions.md).
//!
//! The lifecycle pieces this owns:
//!
//! - **parent resolution** — branch vs. commit-hash vs. default-HEAD, and the
//!   branch-to-advance.
//! - **optimistic concurrency** — re-resolve the parent ref at commit; a move is
//!   [`Error::ParentMoved`], and so is a branch whose tip the new commit would
//!   not descend from. The CAS `update_ref` is the actual race guard.
//! - **no-op detection** — skip the commit when the resulting tree hash equals
//!   the parent commit's tree hash (and on a fresh repo, an initial commit IS
//!   produced).
//! - **commit + ref update** — holo-tree's `commit_tree` + CAS `update_ref` with
//!   explicit author/committer identity.
//!
//! ## Single-writer model
//!
//! One open transaction per git directory at a time, guarded by a process-wide
//! registry that detects an overlapping open as [`Error::TransactionInProgress`].
//! The *async queueing* of contended transactions (Node's `AsyncLocalStorage`
//! mutex, Python's `asyncio` lock) is inherently host-runtime-specific and stays
//! in the binding; the core owns the detectable correctness guard (this registry
//! plus the optimistic `parent_moved` CAS).

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use holo_tree::{repo as holo_repo, Context, MutableTree, ObjectId, TreeCache};

use crate::error::{Error, Result};
use crate::generate::IdSource;
use crate::record;

/// Commit identity (author / committer).
#[derive(Clone, Debug)]
pub struct Author {
    pub name: String,
    pub email: String,
}

/// Options for opening a transaction. `time_seconds` / `offset_minutes` carry
/// the host's wall-clock + local-timezone offset for the commit signature (a
/// host concern, exactly as the JS `commitTreeWithRepo` computes them).
#[derive(Clone, Debug, Default)]
pub struct TransactionOptions {
    pub parent: Option<String>,
    /// Orphan root commit: ignore `parent`, start from the empty tree, commit
    /// with no parents (always — there is no parent tree to compare against).
    /// `branch`, when set, is created and must not already exist
    /// (specs/api/transaction.md "Parent ref handling").
    pub orphan: bool,
    pub branch: Option<String>,
    pub author: Option<Author>,
    pub committer: Option<Author>,
    pub message: String,
    pub trailers: Vec<(String, String)>,
    pub time_seconds: i64,
    pub offset_minutes: i32,
    /// Additional parents after the first (`specs/behaviors/transactions.md`
    /// "Additional parents"). `None` = not given; in replace mode `Some(vec![])`
    /// drops the replaced tip's extra parents.
    pub also_parents: Option<Vec<String>>,
    /// Replace mode: the tip the caller expects to replace
    /// ("Replacing the tip").
    pub replace: Option<String>,
    /// Commit even when nothing changed ("Empty commits").
    pub allow_empty: bool,
    /// Reconcile these sources, in order: source name and an optional
    /// commit-ish to reconcile to (default: the declared ref's commit now)
    /// (`specs/behaviors/sources.md` "Reconciling").
    pub reconcile: Vec<(String, Option<String>)>,
    /// With `reconcile`: land the commit when moving a pin loses records that
    /// unwritten working records still reference, returning those issues.
    pub allow_unresolved: bool,
    /// The clock and randomness generated ids are made from
    /// (`specs/behaviors/generated-ids.md`); each sheet opened reads it from
    /// the start. Fixed only by tests.
    pub id_source: IdSource,
}

/// The outcome of [`Transaction::finalize`]. A no-op (no mutation, or resulting
/// tree equals the parent's) returns `commit_hash = None` — the consumer's
/// no-op signal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TransactionResult {
    pub commit_hash: Option<String>,
    pub tree_hash: Option<String>,
    pub ref_name: Option<String>,
    pub parent_commit_hash: Option<String>,
    /// Replace mode: the tip that was replaced (`None` otherwise, and on a no-op).
    pub replaced_commit_hash: Option<String>,
    /// Reconcile with `allow_unresolved`: the reference issues the commit
    /// landed with. Empty otherwise.
    pub issues: Vec<crate::error::ValidationIssue>,
    /// The sources the commit moved, with the commit each now stands at.
    pub reconciled: Vec<(String, String)>,
}

// ── process-wide open-transaction registry ────────────────────────────────────

fn registry() -> &'static Mutex<HashSet<String>> {
    static REGISTRY: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashSet::new()))
}

fn registry_key(git_dir: &str) -> String {
    std::fs::canonicalize(git_dir)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| git_dir.to_string())
}

/// A live transaction: owns its repo handle + private root tree, the resolved
/// parent/branch, identity, and message. `!Send` (holds a `gix::Repository` and
/// holo-tree's thread-local-cached tree) — constructed and used on one thread.
pub struct Transaction {
    repo: gix::Repository,
    /// The consumer-owned tree cache for this transaction (holo-tree 0.5):
    /// scoped to the private tree, moves with it, never thread-implicit.
    cache: TreeCache,
    root: MutableTree,
    registry_key: String,
    parent_commit_hash: Option<ObjectId>,
    parent_ref: Option<String>,
    branch_ref: Option<String>,
    /// The tip of `branch_ref` at open when it is a ref other than the parent
    /// ref (`None` = absent → created at commit). The CAS expectation for the
    /// ref update; for the parent ref itself the expectation is
    /// `parent_commit_hash`.
    branch_old: Option<ObjectId>,
    orphan: bool,
    author: Author,
    committer: Author,
    message: String,
    trailers: Vec<(String, String)>,
    time_seconds: i64,
    offset_minutes: i32,
    any_mutation: bool,
    closed: bool,
    /// Parents after the first, in order.
    /// merge (`false`).
    extra_parents: Vec<ObjectId>,
    /// Replace mode: the tip being replaced and its tree.
    replace_tip: Option<(ObjectId, ObjectId)>,
    allow_empty: bool,
    /// Sources this transaction moves, in order (reconciles already at
    /// their commit are left out).
    reconciled: Vec<(String, ObjectId)>,
    /// Source files a first reconcile declares: (name, declared ref).
    declare: Vec<(String, String)>,
    allow_unresolved: bool,
    id_source: IdSource,
}

impl Transaction {
    /// Open a transaction against the git directory `git_dir`. Resolves the
    /// parent ref + branch-to-advance, captures `parentCommitHash`, builds the
    /// private root tree, and acquires the single-writer slot for this repo.
    pub fn begin(git_dir: &str, opts: TransactionOptions) -> Result<Self> {
        validate_trailers(&opts.trailers)?;

        let repo = record::open_repo(git_dir)?;
        let key = registry_key(git_dir);
        {
            let mut set = registry().lock().expect("registry poisoned");
            if set.contains(&key) {
                return Err(Error::TransactionInProgress {
                    message: format!(
                        "a transaction is already open for {git_dir} — finalize it first"
                    ),
                });
            }
            set.insert(key.clone());
        }

        // From here on, any early return must release the slot.
        let result = (|| {
            if opts.orphan && opts.replace.is_some() {
                return Err(Error::CommitFailed {
                    message: "replace cannot be combined with an orphan commit (parent: null)".into(),
                });
            }
            if opts.orphan && opts.also_parents.as_ref().is_some_and(|v| !v.is_empty()) {
                return Err(Error::CommitFailed {
                    message: "alsoParents cannot be combined with an orphan commit (parent: null): there is no first parent to add parents after".into(),
                });
            }
            let (parent_ref, mut parent_commit_hash, branch_ref) = if opts.orphan {
                (None, None, opts.branch.as_deref().map(qualify_ref))
            } else {
                resolve_parent(&repo, opts.parent.as_deref(), opts.branch.as_deref())?
            };

            // Replace mode: the parent ref must be the branch the tip is on
            // (or a detached HEAD the host advances), and its tip must be the
            // commit the caller named.
            let mut replace_tip: Option<(ObjectId, ObjectId)> = None;
            let mut extra_parents: Vec<ObjectId> = Vec::new();
            if let Some(expected) = opts.replace.as_deref() {
                if opts.parent.is_some() && parent_ref.is_none() {
                    return Err(Error::CommitFailed {
                        message: "replace needs a branch to move: parent names a commit, not a branch".into(),
                    });
                }
                if branch_ref.is_some() && branch_ref != parent_ref {
                    return Err(Error::CommitFailed {
                        message: "replace moves the parent ref; opts.branch must be omitted or equal to it".into(),
                    });
                }
                let tip = check_tip(&repo, expected, parent_commit_hash)?;
                check_unpublished(&repo, tip)?;
                let commit = repo.find_commit(tip).map_err(|e| Error::CommitFailed {
                    message: format!("find commit {tip}: {e}"),
                })?;
                let tip_tree = commit
                    .tree_id()
                    .map_err(|e| Error::CommitFailed {
                        message: format!("tree of {tip}: {e}"),
                    })?
                    .detach();
                let tip_parents: Vec<ObjectId> = commit.parent_ids().map(|p| p.detach()).collect();
                parent_commit_hash = tip_parents.first().copied();
                if opts.also_parents.is_none() {
                    extra_parents = tip_parents.iter().skip(1).copied().collect();
                }
                replace_tip = Some((tip, tip_tree));
            }

            if let Some(also) = opts.also_parents.as_ref() {
                for spec in also {
                    let id = resolve_parent_commit(&repo, spec)?;
                    if Some(id) == parent_commit_hash {
                        return Err(Error::CommitFailed {
                            message: format!("alsoParents entry {spec} is the first parent"),
                        });
                    }
                    if extra_parents.contains(&id) {
                        return Err(Error::CommitFailed {
                            message: format!("alsoParents names {id} twice"),
                        });
                    }
                    extra_parents.push(id);
                }
                if !also.is_empty() && parent_commit_hash.is_none() {
                    return Err(Error::CommitFailed {
                        message: "alsoParents needs a first parent: the branch is unborn (or the replaced tip is a root commit); make a first commit without additional parents".into(),
                    });
                }
            }

            // `Reconciled` trailers are written by reconcile alone: the trailer
            // is the record of which parent is which source.
            if opts.trailers.iter().any(|(k, _)| k == crate::source::RECONCILED_TRAILER) {
                return Err(Error::ReconcileInvalid {
                    message: format!(
                        "a {} trailer is written by reconcile, never by hand: pass reconcile instead",
                        crate::source::RECONCILED_TRAILER
                    ),
                });
            }
            let mut trailers = opts.trailers.clone();

            // A branch other than the parent ref: capture its tip (the CAS
            // expectation at commit); absent means "create". An orphan only
            // ever creates — refuse to re-point an existing branch at a
            // parentless root.
            let branch_old = match &branch_ref {
                Some(b) if parent_ref.as_deref() != Some(b.as_str()) => {
                    let current = holo_repo::resolve_ref(&repo, b).map_err(record::map_ht)?;
                    if opts.orphan && current.is_some() {
                        return Err(Error::CommitFailed {
                            message: format!(
                                "branch {b} already exists — an orphan commit (parent: null) only creates a new branch; delete the ref or pick another name"
                            ),
                        });
                    }
                    current
                }
                _ => None,
            };

            let author = resolve_author(&repo, opts.author);
            let committer = opts.committer.unwrap_or_else(|| author.clone());

            let start = match replace_tip {
                Some((tip, _)) => Some(tip),
                None => parent_commit_hash,
            };
            let mut root = match &start {
                Some(hash) => holo_repo::create_tree_from_ref(&repo, &hash.to_string())
                    .map_err(record::map_ht)?,
                None => MutableTree::empty(),
            };

            // Reconcile (specs/behaviors/sources.md "Reconciling"): each
            // source that moves gets its commit as an additional parent and a
            // `Reconciled` trailer; one already at that commit is left alone.
            let (reconciled, declare) = resolve_reconciles(&repo, &mut root, parent_commit_hash, &opts.reconcile)?;
            for (name, id) in &reconciled {
                if Some(*id) == parent_commit_hash {
                    return Err(Error::ReconcileInvalid {
                        message: format!("reconcile {name}: {id} is the first parent itself"),
                    });
                }
                if !extra_parents.contains(id) {
                    extra_parents.push(*id);
                }
                trailers.push((crate::source::RECONCILED_TRAILER.to_string(), format!("{name}={id}")));
            }

            // Moving a branch must keep every commit already on it: one of
            // the new commit's parents has to contain the branch's tip
            // (specs/behaviors/transactions.md "Moving another branch").
            if let (Some(branch), Some(tip)) = (&branch_ref, branch_old) {
                let kept = parent_commit_hash
                    .iter()
                    .chain(&extra_parents)
                    .any(|p| crate::source::is_ancestor(&repo, tip, *p));
                if !kept {
                    return Err(Error::ParentMoved {
                        message: format!(
                            "{branch} is at {tip}, which the parent {} does not contain: committing there would drop commits from the branch (to write on top of it, pass the branch or its tip as parent)",
                            opt_hash(&parent_commit_hash),
                        ),
                    });
                }
            }

            Ok(Transaction {
                repo,
                cache: TreeCache::new(),
                root,
                registry_key: key.clone(),
                parent_commit_hash,
                parent_ref,
                branch_ref,
                branch_old,
                orphan: opts.orphan,
                author,
                committer,
                message: opts.message,
                trailers,
                time_seconds: opts.time_seconds,
                offset_minutes: opts.offset_minutes,
                any_mutation: !reconciled.is_empty() || !declare.is_empty(),
                closed: false,
                extra_parents,
                replace_tip,
                allow_empty: opts.allow_empty,
                reconciled,
                declare,
                allow_unresolved: opts.allow_unresolved,
                id_source: opts.id_source,
            })
        })();

        if result.is_err() {
            registry().lock().expect("registry poisoned").remove(&key);
        }
        result
    }

    /// Borrow the repo handle + root tree together (disjoint) so a `Sheet` can
    /// run a mutation against this transaction's private tree.
    pub fn split(&mut self) -> (Context<'_>, &mut MutableTree) {
        let Self { repo, cache, root, .. } = self;
        (Context::new(repo, cache), root)
    }

    /// A tree-operation context over this transaction's repo + cache.
    pub fn ctx(&self) -> Context<'_> {
        Context::new(&self.repo, &self.cache)
    }

    pub fn repo(&self) -> &gix::Repository {
        &self.repo
    }

    /// Open a sheet against this transaction's private tree (config read +
    /// template / schema / comparators compiled once).
    pub fn open_sheet(
        &mut self,
        name: &str,
        config_path: &str,
        open_root: &str,
        prefix: &str,
    ) -> Result<crate::sheet::Sheet> {
        let id_source = self.id_source.clone();
        let (ctx, tree) = self.split();
        let mut sheet =
            crate::sheet::Sheet::open(&ctx, tree, name, config_path, open_root, prefix)?;
        sheet.set_id_source(id_source);
        Ok(sheet)
    }

    pub fn parent_commit_hash(&self) -> Option<String> {
        self.parent_commit_hash.map(|h| h.to_string())
    }

    /// Mark that a mutating method ran in this transaction. The authoritative
    /// no-op check is still tree-hash equality at finalize; this flag is the
    /// cheap short-circuit (matches `tx.markMutated`).
    pub fn mark_mutated(&mut self) {
        self.any_mutation = true;
    }

    /// Whether a mutating method has run in this transaction (the flag
    /// `finalize`'s no-op short-circuit reads).
    pub fn is_mutated(&self) -> bool {
        self.any_mutation
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    /// Finalize: commit-on-success-only with no-op detection + the optimistic
    /// `parent_moved` re-check + CAS ref movement. Consumes the transaction.
    pub fn finalize(mut self) -> Result<TransactionResult> {
        self.closed = true;
        let parent_str = self.parent_commit_hash.map(|h| h.to_string());

        let no_change = TransactionResult {
            commit_hash: None,
            tree_hash: None,
            ref_name: None,
            parent_commit_hash: parent_str.clone(),
            replaced_commit_hash: None,
            issues: Vec::new(),
            reconciled: Vec::new(),
        };

        if !self.any_mutation && !self.orphan && !self.allow_empty && self.replace_tip.is_none() {
            self.release();
            return Ok(no_change);
        }

        // Replace mode: the tip must still be the one replaced, and still
        // unpublished. `parent_moved` never applies here.
        if let Some((tip, _)) = self.replace_tip {
            let current = match self.current_tip() {
                Ok(c) => c,
                Err(e) => {
                    self.release();
                    return Err(e);
                }
            };
            if current != Some(tip) {
                self.release();
                return Err(tip_mismatch(&tip.to_string(), current));
            }
            if let Err(e) = check_unpublished(&self.repo, tip) {
                self.release();
                return Err(e);
            }
        }

        // Optimistic concurrency: re-check the parent ref hasn't moved.
        if let (Some(parent_ref), None) = (&self.parent_ref, self.replace_tip) {
            let current = holo_repo::resolve_ref(&self.repo, parent_ref).map_err(record::map_ht)?;
            if current != self.parent_commit_hash {
                self.release();
                return Err(Error::ParentMoved {
                    message: format!(
                        "parent ref {parent_ref} moved during transaction (expected {}, found {})",
                        opt_hash(&self.parent_commit_hash),
                        opt_hash(&current),
                    ),
                });
            }
        }

        // The same check for a branch other than the parent ref, against the
        // tip captured at open.
        if let Err(e) = self.check_other_branch() {
            self.release();
            return Err(e);
        }

        // A first reconcile of an undeclared source declares it, in the
        // same commit (specs/behaviors/sources.md "Declaring a source").
        if let Err(e) = self.write_declarations() {
            self.release();
            return Err(e);
        }

        // The rollup pass: regenerate the rollups of every partition this
        // transaction touched, into the same tree (specs/behaviors/rollups.md
        // "Maintenance at commit"). An error aborts the commit.
        if let Err(e) = self.rollup_pass() {
            self.release();
            return Err(e);
        }

        // The reference pass: every reference this transaction wrote must
        // resolve, and no target it removed may still be referenced
        // (specs/behaviors/references.md "Integrity at commit").
        let tolerated = match self.reference_pass() {
            Ok(t) => t,
            Err(e) => {
                self.release();
                return Err(e);
            }
        };

        let tree_hash = match self.root.write(&Context::new(&self.repo, &self.cache)) {
            Ok(h) => h,
            Err(e) => {
                self.release();
                return Err(record::map_ht(e));
            }
        };

        // No-op detection: resulting tree equals the (new) first parent's tree.
        // A reconcile that moves a source commits even though the tree is
        // unchanged: the commit itself (parent + trailer) is the record.
        if let (Some(parent), false) = (self.parent_commit_hash, self.allow_empty || !self.reconciled.is_empty()) {
            let mut parent_tree =
                match holo_repo::create_tree_from_ref(&self.repo, &parent.to_string()) {
                    Ok(t) => t,
                    Err(e) => {
                        self.release();
                        return Err(record::map_ht(e));
                    }
                };
            let parent_tree_hash = match parent_tree.write(&Context::new(&self.repo, &self.cache)) {
                Ok(h) => h,
                Err(e) => {
                    self.release();
                    return Err(record::map_ht(e));
                }
            };
            if parent_tree_hash == tree_hash {
                self.release();
                return Ok(no_change);
            }
        }

        let full_message = format_commit_message(&self.message, &self.trailers);
        let author_sig = match build_signature(&self.author, self.time_seconds, self.offset_minutes) {
            Ok(s) => s,
            Err(e) => {
                self.release();
                return Err(e);
            }
        };
        let committer_sig =
            match build_signature(&self.committer, self.time_seconds, self.offset_minutes) {
                Ok(s) => s,
                Err(e) => {
                    self.release();
                    return Err(e);
                }
            };

        let mut parents: Vec<ObjectId> = self.parent_commit_hash.into_iter().collect();
        parents.extend(self.extra_parents.iter().copied());
        let commit_id = match holo_repo::commit_tree(
            &self.repo,
            tree_hash,
            &parents,
            &full_message,
            Some(author_sig),
            Some(committer_sig),
        ) {
            Ok(id) => id,
            Err(e) => {
                self.release();
                return Err(Error::CommitFailed {
                    message: format!("holo-tree commit_tree failed: {e}"),
                });
            }
        };

        if let Some(branch) = &self.branch_ref {
            // The parent ref advances from the parent commit; any other branch
            // from the tip captured at open (`None` → created).
            let expected = if let Some((tip, _)) = self.replace_tip {
                Some(tip)
            } else if self.parent_ref.as_deref() == Some(branch.as_str()) {
                self.parent_commit_hash
            } else {
                self.branch_old
            };
            // `update_ref` with no expectation overwrites; a branch that was
            // absent must still be.
            let moved = match expected {
                Some(_) => holo_repo::update_ref(&self.repo, branch, commit_id, expected)
                    .map_err(|e| e.to_string()),
                None => create_ref(&self.repo, branch, commit_id),
            };
            if let Err(e) = moved {
                if let Some((tip, _)) = self.replace_tip {
                    let current = self.current_tip().ok().flatten();
                    if current != Some(tip) {
                        self.release();
                        return Err(tip_mismatch(&tip.to_string(), current));
                    }
                } else if !self.orphan {
                    // Lost the race after the checks above: still a moved ref.
                    let current = holo_repo::resolve_ref(&self.repo, branch).ok().flatten();
                    if current != expected {
                        self.release();
                        return Err(branch_moved(branch, expected, current));
                    }
                }
                self.release();
                return Err(Error::CommitFailed {
                    message: format!("update-ref {branch} failed: {e}"),
                });
            }
        }

        let ref_name = self.branch_ref.clone();
        self.release();
        Ok(TransactionResult {
            commit_hash: Some(commit_id.to_string()),
            tree_hash: Some(tree_hash.to_string()),
            ref_name,
            parent_commit_hash: parent_str,
            replaced_commit_hash: self.replace_tip.map(|(t, _)| t.to_string()),
            issues: tolerated,
            reconciled: self.reconciled.iter().map(|(n, id)| (n.clone(), id.to_string())).collect(),
        })
    }

    /// A branch other than the parent ref must still be where it was at open
    /// (absent included). An orphan only creates, so there it is
    /// `commit_failed`, as at open.
    fn check_other_branch(&self) -> Result<()> {
        let Some(branch) = &self.branch_ref else { return Ok(()) };
        if self.parent_ref.as_deref() == Some(branch.as_str()) {
            return Ok(());
        }
        let current = holo_repo::resolve_ref(&self.repo, branch).map_err(record::map_ht)?;
        if current == self.branch_old {
            return Ok(());
        }
        if self.orphan {
            return Err(Error::CommitFailed {
                message: format!(
                    "branch {branch} was created during the transaction — an orphan commit (parent: null) only creates a new branch"
                ),
            });
        }
        Err(branch_moved(branch, self.branch_old, current))
    }

    /// The current tip of the ref this transaction moves: the parent ref, or
    /// `HEAD` when it is detached (the host advances it).
    fn current_tip(&self) -> Result<Option<ObjectId>> {
        let name = self.parent_ref.as_deref().unwrap_or("HEAD");
        holo_repo::resolve_ref(&self.repo, name).map_err(record::map_ht)
    }

    /// Replace mode: the tip being replaced.
    pub fn replaced_tip(&self) -> Option<String> {
        self.replace_tip.map(|(t, _)| t.to_string())
    }

    /// The commit-time rollup pass over the private tree, against the parent
    /// commit's tree (none for an orphan or a fresh repo: every partition).
    fn rollup_pass(&mut self) -> Result<()> {
        let ctx = Context::new(&self.repo, &self.cache);
        let current = self.root.write(&ctx).map_err(record::map_ht)?;
        let parent_tree = match self.parent_commit_hash {
            Some(parent) => Some(
                holo_repo::create_tree_from_ref(&self.repo, &parent.to_string())
                    .map_err(record::map_ht)?
                    .hash,
            ),
            None => None,
        };
        match self.replace_tip {
            // Replace mode: the union of what the replaced tip and the
            // replacement changed against the new first parent.
            Some((_, tip_tree)) => crate::rollup::run_pass(
                &ctx,
                &mut self.root,
                &[(parent_tree, current), (parent_tree, tip_tree)],
                ".",
                false,
            ),
            None => crate::rollup::run_pass(&ctx, &mut self.root, &[(parent_tree, current)], ".", false),
        }
    }

    /// The commit-time reference pass over the private tree, against the
    /// first parent's tree (none for an orphan or a fresh repo: every
    /// referring sheet is checked in full).
    fn reference_pass(&mut self) -> Result<Vec<crate::error::ValidationIssue>> {
        let ctx = Context::new(&self.repo, &self.cache);
        let current = self.root.write(&ctx).map_err(record::map_ht)?;
        let parent_tree = match self.parent_commit_hash {
            Some(parent) => Some(
                holo_repo::create_tree_from_ref(&self.repo, &parent.to_string())
                    .map_err(record::map_ht)?
                    .hash,
            ),
            None => None,
        };
        let tolerate: Vec<String> = if self.allow_unresolved {
            self.reconciled.iter().map(|(n, _)| n.clone()).collect()
        } else {
            Vec::new()
        };
        let mut old_pins = crate::source::Pins::at(self.parent_commit_hash);
        let mut new_pins = crate::source::Pins::on(self.parent_commit_hash, &self.reconciled);
        crate::reference::run_pass(&ctx, parent_tree, current, ".", &tolerate, &mut old_pins, &mut new_pins)
    }

    /// Rewrite the references of every record of `sheet` that the sheet's
    /// config change in this transaction left in the previous declaration's
    /// form (`specs/behaviors/references.md` "Changing a declaration"). The
    /// previous config is the first parent's; with no parent, or no config
    /// there, nothing changes. Returns the record paths rewritten.
    pub fn migrate_references(&mut self, sheet: &mut crate::sheet::Sheet, config_path: &str) -> Result<Vec<String>> {
        let Some(parent) = self.parent_commit_hash else { return Ok(Vec::new()) };
        let ctx = Context::new(&self.repo, &self.cache);
        let ptree = self
            .repo
            .find_commit(parent)
            .ok()
            .and_then(|c| c.tree_id().ok())
            .map(|t| t.detach())
            .ok_or_else(|| Error::RefNotFound { message: format!("commit {parent} not found") })?;
        let previous = match crate::reference::config_at(&ctx, ptree, config_path) {
            Ok(c) => c,
            Err(Error::ConfigMissing { .. }) => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let out = crate::reference::migrate_sheet_references(&ctx, &mut self.root, sheet, &previous)?;
        if !out.is_empty() {
            self.any_mutation = true;
        }
        Ok(out)
    }

    /// The commit each source stands at for this transaction's tree: the
    /// first parent's, moved by this transaction's reconciles.
    pub fn pins(&self) -> crate::source::Pins {
        crate::source::Pins::on(self.parent_commit_hash, &self.reconciled)
    }

    /// Write the declaration of every source a first reconcile declares.
    fn write_declarations(&mut self) -> Result<()> {
        let ctx = Context::new(&self.repo, &self.cache);
        for (name, r) in &self.declare {
            let text = crate::source::render_source(None, r)?;
            self.root
                .write_child(&ctx, &crate::source::source_path(".", name), &text)
                .map_err(record::map_ht)?;
        }
        Ok(())
    }

    /// Discard the transaction without committing (handler threw). Releases the
    /// single-writer slot.
    pub fn discard(mut self) {
        self.closed = true;
        self.release();
    }

    fn release(&self) {
        registry()
            .lock()
            .expect("registry poisoned")
            .remove(&self.registry_key);
    }
}

impl Drop for Transaction {
    fn drop(&mut self) {
        // Safety net: a leaked/panicked transaction frees its slot.
        if !self.registry_key.is_empty() {
            if let Ok(mut set) = registry().lock() {
                set.remove(&self.registry_key);
            }
        }
    }
}

fn opt_hash(h: &Option<ObjectId>) -> String {
    h.map(|h| h.to_string()).unwrap_or_else(|| "null".into())
}

fn branch_moved(branch: &str, expected: Option<ObjectId>, actual: Option<ObjectId>) -> Error {
    Error::ParentMoved {
        message: format!(
            "{branch} moved during the transaction (expected {}, found {})",
            opt_hash(&expected),
            opt_hash(&actual),
        ),
    }
}

/// Create `name` at `target`, failing when it already exists. (holo-tree's
/// `update_ref` with no expected value overwrites.) The reflog line is the
/// one `update_ref` writes.
fn create_ref(
    repo: &gix::Repository,
    name: &str,
    target: ObjectId,
) -> std::result::Result<(), String> {
    use gix::refs::transaction::{Change, LogChange, PreviousValue, RefEdit, RefLog};
    let commit = repo.find_commit(target).map_err(|e| e.to_string())?;
    let committer = commit.committer().map_err(|e| e.to_string())?;
    let edit = RefEdit {
        change: Change::Update {
            log: LogChange {
                mode: RefLog::AndReference,
                force_create_reflog: false,
                message: "holo-tree".into(),
            },
            expected: PreviousValue::MustNotExist,
            new: gix::refs::Target::Object(target),
        },
        name: name.try_into().map_err(|e: gix::refs::name::Error| e.to_string())?,
        deref: false,
    };
    repo.edit_references_as(Some(edit), Some(committer))
        .map(|_| ())
        .map_err(|e| e.to_string())
}

fn tip_mismatch(expected: &str, actual: Option<ObjectId>) -> Error {
    let actual = actual.map(|a| a.to_string());
    Error::TipMismatch {
        message: format!(
            "the branch tip is {}, not {expected}: refusing to replace a commit the caller has not seen",
            actual.as_deref().unwrap_or("unborn (no commits)")
        ),
        expected: expected.to_string(),
        actual,
    }
}

/// Replace mode at open: resolve the expected tip and compare it with the
/// ref's tip. Returns the tip.
fn check_tip(repo: &gix::Repository, expected: &str, tip: Option<ObjectId>) -> Result<ObjectId> {
    let resolved = repo
        .rev_parse_single(expected)
        .ok()
        .and_then(|id| id.object().ok())
        .and_then(|o| o.peel_to_commit().ok())
        .map(|c| c.id);
    match (resolved, tip) {
        (Some(e), Some(t)) if e == t => Ok(t),
        _ => Err(tip_mismatch(expected, tip)),
    }
}

/// `tip_published` when any remote-tracking ref contains `tip` (plain
/// reachability, every parent edge).
pub(crate) fn check_unpublished(repo: &gix::Repository, tip: ObjectId) -> Result<()> {
    let platform = repo.references().map_err(|e| Error::CommitFailed {
        message: format!("list refs: {e}"),
    })?;
    let iter = platform.prefixed("refs/remotes/").map_err(|e| Error::CommitFailed {
        message: format!("list remote-tracking refs: {e}"),
    })?;
    for r in iter {
        let Ok(mut r) = r else { continue };
        let name = r.name().as_bstr().to_string();
        let Ok(id) = r.peel_to_id() else { continue };
        let id = id.detach();
        let contains = id == tip || matches!(repo.merge_base(tip, id), Ok(b) if b.detach() == tip);
        if contains {
            return Err(Error::TipPublished {
                message: format!(
                    "the tip {tip} is already on a remote ({name} contains it); replacing it would make the branch non-fast-forward there, and gitsheets never force-pushes"
                ),
            });
        }
    }
    Ok(())
}

/// Resolve an additional parent to a commit, or `parent_not_found`.
/// The sources a transaction moves, and the ones a first reconcile declares.
type Reconciles = (Vec<(String, ObjectId)>, Vec<(String, String)>);

/// Resolve a transaction's `reconcile` entries against the tree it starts
/// from (`specs/behaviors/sources.md` "Reconciling"): the commit each source
/// moves to (left out when it is already there), and the sources a first
/// reconcile declares. `reconcile_invalid` for a bad or repeated name, no
/// first parent, an undeclared source without a declarable ref, a declared
/// ref that resolves to nothing, or an explicit commit the declared ref does
/// not reach.
fn resolve_reconciles(
    repo: &gix::Repository,
    root: &mut MutableTree,
    parent: Option<ObjectId>,
    entries: &[(String, Option<String>)],
) -> Result<Reconciles> {
    use crate::source::{self, Pin};
    let mut moved = Vec::new();
    let mut declare = Vec::new();
    if entries.is_empty() {
        return Ok((moved, declare));
    }
    let invalid = |m: String| Error::ReconcileInvalid { message: m };
    if parent.is_none() {
        return Err(invalid(
            "reconcile needs a first parent: the branch is unborn (or the commit is an orphan); make a first commit, then reconcile".into(),
        ));
    }
    let cache = TreeCache::new();
    let ctx = Context::new(repo, &cache);
    let mut pins = source::Pins::at(parent);
    let mut seen: HashSet<String> = HashSet::new();
    for (name, rev) in entries {
        if !crate::config::valid_source_name(name) {
            return Err(invalid(format!(
                "reconcile names {name:?}, which is not a source name (letters, digits, `_`, `.`, `-`, starting with a letter or digit)"
            )));
        }
        if !seen.insert(name.clone()) {
            return Err(invalid(format!("reconcile names source {name:?} twice")));
        }
        let target = match source::read_source(&ctx, root, ".", name)? {
            Some(decl) => {
                let declared = source::resolve_declared_ref(repo, &decl.ref_name)?.ok_or_else(|| {
                    invalid(format!(
                        "source {name:?} declares ref {}, which resolves to no commit here; fetch it, or reconcile to an explicit commit the ref will reach once fetched",
                        decl.ref_name
                    ))
                })?;
                match rev {
                    None => declared,
                    Some(r) => {
                        let x = resolve_commit_spec(repo, r, &format!("reconcile {name}"))?;
                        if !source::is_ancestor(repo, x, declared) {
                            return Err(invalid(format!(
                                "reconcile {name}={r}: {x} is not reachable from the source's declared ref {} ({declared}); reconcile only to commits of the declared channel, or change the declaration",
                                decl.ref_name
                            )));
                        }
                        x
                    }
                }
            }
            None => {
                let Some(r) = rev else {
                    return Err(invalid(format!(
                        "source {name:?} is not declared (no {}): declare it with its ref, or reconcile {name}=<ref> to declare it with that ref",
                        source::source_path(".", name)
                    )));
                };
                if !source::valid_declared_ref(r) {
                    return Err(invalid(format!(
                        "reconcile {name}={r} would declare the source, and a declared ref is a full ref name (refs/heads/…, refs/remotes/…, refs/tags/…) or a full commit id"
                    )));
                }
                declare.push((name.clone(), r.clone()));
                source::resolve_declared_ref(repo, r)?
                    .ok_or_else(|| invalid(format!("reconcile {name}={r}: {r} resolves to no commit here")))?
            }
        };
        let current = if declare.iter().any(|(n, _)| n == name) {
            Pin::Never
        } else {
            pins.get(repo, name)?
        };
        if current != Pin::At(target) {
            moved.push((name.clone(), target));
        }
    }
    Ok((moved, declare))
}

fn resolve_parent_commit(repo: &gix::Repository, spec: &str) -> Result<ObjectId> {
    resolve_commit_spec(repo, spec, "additional parent")
}

/// Resolve a commit-ish to a commit id; `parent_not_found` naming `what`.
fn resolve_commit_spec(repo: &gix::Repository, spec: &str, what: &str) -> Result<ObjectId> {
    let not_found = |why: String| Error::ParentNotFound {
        message: format!("{what} {spec:?} {why}"),
    };
    let id = repo
        .rev_parse_single(spec)
        .map_err(|e| not_found(format!("does not resolve: {e}")))?;
    let obj = id.object().map_err(|e| not_found(format!("could not be loaded: {e}")))?;
    if obj.kind != gix::object::Kind::Commit {
        return Err(not_found(format!("is a {}, not a commit", obj.kind)));
    }
    Ok(obj.id)
}

// ── parent resolution (port of Repository.#resolveParent) ─────────────────────

fn resolve_parent(
    repo: &gix::Repository,
    parent: Option<&str>,
    branch: Option<&str>,
) -> Result<(Option<String>, Option<ObjectId>, Option<String>)> {
    match parent {
        None => {
            if let Some(head_ref) = head_branch_ref(repo) {
                let commit = holo_repo::resolve_ref(repo, &head_ref).map_err(record::map_ht)?;
                let branch_ref = branch.map(qualify_ref).unwrap_or_else(|| head_ref.clone());
                Ok((Some(head_ref), commit, Some(branch_ref)))
            } else {
                // Detached HEAD or fresh repo.
                let head_hash = holo_repo::resolve_ref(repo, "HEAD").map_err(record::map_ht)?;
                Ok((None, head_hash, branch.map(qualify_ref)))
            }
        }
        Some(p) => {
            if is_likely_branch(p) {
                let ref_name = qualify_ref(p);
                let commit = holo_repo::resolve_ref(repo, &ref_name).map_err(record::map_ht)?;
                let Some(commit) = commit else {
                    return Err(Error::RefNotFound {
                        message: format!("ref not found: {p}"),
                    });
                };
                let branch_ref = branch.map(qualify_ref).unwrap_or_else(|| ref_name.clone());
                Ok((Some(ref_name), Some(commit), Some(branch_ref)))
            } else {
                let resolved = holo_repo::resolve_ref(repo, p).map_err(record::map_ht)?;
                let Some(resolved) = resolved else {
                    return Err(Error::RefNotFound {
                        message: format!("cannot resolve commit: {p}"),
                    });
                };
                Ok((None, Some(resolved), branch.map(qualify_ref)))
            }
        }
    }
}

/// The symbolic-ref name HEAD points at (e.g. `refs/heads/main`), even when the
/// branch is unborn. `None` when HEAD is detached.
fn head_branch_ref(repo: &gix::Repository) -> Option<String> {
    let head = repo.head().ok()?;
    head.referent_name().map(|n| n.as_bstr().to_string())
}

pub(crate) fn is_likely_branch(p: &str) -> bool {
    let ref_like = !p.is_empty()
        && p.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '-'));
    let hash_like = (4..=40).contains(&p.len()) && p.chars().all(|c| c.is_ascii_hexdigit());
    ref_like && !hash_like
}

pub(crate) fn qualify_ref(name: &str) -> String {
    if name.starts_with("refs/") {
        name.to_string()
    } else {
        format!("refs/heads/{name}")
    }
}

pub(crate) fn resolve_author(repo: &gix::Repository, explicit: Option<Author>) -> Author {
    if let Some(a) = explicit {
        return a;
    }
    if let Some(Ok(sig)) = repo.author() {
        let name = sig.name.to_string();
        let email = sig.email.to_string();
        if !name.is_empty() && !email.is_empty() {
            return Author { name, email };
        }
    }
    Author {
        name: "Anonymous".into(),
        email: "anonymous@gitsheets.local".into(),
    }
}

// ── commit message + trailers (port of transaction.ts) ────────────────────────

const TRAILER_KEY_ERR: &str =
    "does not match HTTP-header style (e.g., \"Subject-Id\", \"Action\")";

pub(crate) fn validate_trailers(trailers: &[(String, String)]) -> Result<()> {
    for (key, value) in trailers {
        if !is_http_header_key(key) {
            return Err(Error::TrailerInvalid {
                message: format!("trailer key {key:?} {TRAILER_KEY_ERR}"),
            });
        }
        if value.contains('\r') || value.contains('\n') {
            return Err(Error::TrailerInvalid {
                message: format!(
                    "trailer {key:?} has invalid value (must be string with no newlines): {value:?}"
                ),
            });
        }
    }
    Ok(())
}

/// HTTP-header style: hyphen-separated segments, each `[A-Z][a-z0-9]*`. Matches
/// the `HTTP_HEADER_KEY_RE` in `transaction.ts`.
fn is_http_header_key(key: &str) -> bool {
    if key.is_empty() {
        return false;
    }
    key.split('-').all(|seg| {
        let mut chars = seg.chars();
        match chars.next() {
            Some(c) if c.is_ascii_uppercase() => {}
            _ => return false,
        }
        chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
    })
}

/// Format the commit message: subject/body (trimmed trailing whitespace) plus
/// trailers appended after a blank line. Matches `formatCommitMessage`.
pub fn format_commit_message(message: &str, trailers: &[(String, String)]) -> String {
    let body = message.trim_end();
    if trailers.is_empty() {
        return format!("{body}\n");
    }
    let lines: Vec<String> = trailers
        .iter()
        .map(|(k, v)| format!("{k}: {v}"))
        .collect();
    format!("{body}\n\n{}\n", lines.join("\n"))
}

pub(crate) fn build_signature(
    author: &Author,
    seconds: i64,
    offset_minutes: i32,
) -> Result<gix::actor::Signature> {
    let (sign, abs) = if offset_minutes < 0 {
        ('-', -offset_minutes)
    } else {
        ('+', offset_minutes)
    };
    let hh = abs / 60;
    let mm = abs % 60;
    let time = format!("{seconds} {sign}{hh:02}{mm:02}");
    gix::actor::SignatureRef {
        name: author.name.as_str().into(),
        email: author.email.as_str().into(),
        time: time.as_str(),
    }
    .to_owned()
    .map_err(|e| Error::CommitFailed {
        message: format!("invalid commit signature: {e}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tree-op context over a test-lifetime cache (holo-tree 0.5).
    fn tctx(repo: &gix::Repository) -> holo_tree::Context<'_> {
        holo_tree::Context::new(repo, Box::leak(Box::new(holo_tree::TreeCache::new())))
    }
    use crate::record::{self, write_records, TOML_EXTENSION};
    use crate::sheet::Sheet;
    use crate::value::Value;
    use indexmap::IndexMap;

    fn config_value(path: &str, root: &str) -> Value {
        let mut gs = IndexMap::new();
        gs.insert("path".to_string(), Value::String(path.to_string()));
        gs.insert("root".to_string(), Value::String(root.to_string()));
        let mut top = IndexMap::new();
        top.insert("gitsheet".to_string(), Value::Table(gs));
        Value::Table(top)
    }

    fn record_value(pairs: &[(&str, &str)]) -> Value {
        let mut m = IndexMap::new();
        for (k, v) in pairs {
            m.insert((*k).to_string(), Value::String((*v).to_string()));
        }
        Value::Table(m)
    }

    /// A throwaway repo with a committed `.gitsheets/people.toml` (`path =
    /// ${ slug }`, root = `people`) on `refs/heads/main`, HEAD symbolic to it.
    /// Returns the tempdir, the git-dir path, and the initial commit hash.
    fn setup(config: Value) -> (tempfile::TempDir, String, ObjectId) {
        let dir = tempfile::tempdir().unwrap();
        let repo = gix::init(dir.path()).unwrap();
        let git_dir = dir.path().join(".git").to_string_lossy().into_owned();

        let mut tree = MutableTree::empty();
        write_records(
            &tctx(&repo),
            &mut tree,
            ".gitsheets",
            &[("people".into(), config)],
            TOML_EXTENSION,
        )
        .unwrap();
        let tree_hash = tree.write(&tctx(&repo)).unwrap();
        let sig = build_signature(
            &Author {
                name: "Seed".into(),
                email: "seed@x.org".into(),
            },
            1_600_000_000,
            0,
        )
        .unwrap();
        let commit =
            holo_repo::commit_tree(&repo, tree_hash, &[], "init\n", Some(sig.clone()), Some(sig))
                .unwrap();
        holo_repo::update_ref(&repo, "refs/heads/main", commit, None).unwrap();
        std::fs::write(dir.path().join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        (dir, git_dir, commit)
    }

    /// Regression for hologit#476 / gitsheets#220: the commit + ref-update path
    /// must not depend on ambient git config. We open the repo with `isolated()`
    /// options — no environment / global / system config, so no `user.name` /
    /// `user.email` is visible — enable reflogs in LOCAL config (honored under
    /// isolation, and needed so the reflog-identity path actually runs), then
    /// drive the same `commit_tree` + `update_ref` that `finalize` uses. The old
    /// holo-tree read the reflog committer from ambient config and failed here
    /// with "The reflog could not be created or updated"; the fix derives it from
    /// the commit's committer, so no machine identity is needed. This is why CI
    /// no longer configures a git identity.
    #[test]
    fn commit_and_ref_update_need_no_ambient_git_identity() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        gix::init(dir.path()).unwrap();
        let mut cfg = std::fs::OpenOptions::new()
            .append(true)
            .open(dir.path().join(".git/config"))
            .unwrap();
        writeln!(cfg, "[core]\n\tlogallrefupdates = true").unwrap();
        drop(cfg);

        // No ambient git identity visible to this handle.
        let repo = gix::open_opts(dir.path(), gix::open::Options::isolated()).unwrap();

        let mut tree = MutableTree::empty();
        let tree_hash = tree.write(&tctx(&repo)).unwrap();
        let sig = build_signature(
            &Author { name: "Test".into(), email: "test@test".into() },
            1_600_000_000,
            0,
        )
        .unwrap();
        let commit =
            holo_repo::commit_tree(&repo, tree_hash, &[], "init\n", Some(sig.clone()), Some(sig))
                .unwrap();

        // The assertion: the ref update (which writes a reflog) succeeds despite
        // no ambient git identity. Panics on the pre-fix holo-tree.
        holo_repo::update_ref(&repo, "refs/heads/main", commit, None).unwrap();
        assert_eq!(
            holo_repo::resolve_ref(&repo, "refs/heads/main").unwrap(),
            Some(commit),
        );
    }

    fn default_opts(message: &str) -> TransactionOptions {
        TransactionOptions {
            orphan: false,
            parent: None,
            branch: None,
            author: Some(Author {
                name: "Jane Doe".into(),
                email: "jane@x.org".into(),
            }),
            committer: None,
            message: message.to_string(),
            trailers: vec![],
            time_seconds: 1_700_000_000,
            offset_minutes: -300,
            ..Default::default()
        }
    }

    /// `Transaction::begin` expecting an error (the Ok type isn't `Debug`).
    fn begin_err(git_dir: &str, opts: TransactionOptions) -> Error {
        match Transaction::begin(git_dir, opts) {
            Err(e) => e,
            Ok(tx) => {
                tx.discard();
                panic!("expected Transaction::begin to fail")
            }
        }
    }

    /// Drive a single staged upsert through a transaction → finalize.
    fn upsert_one(git_dir: &str, opts: TransactionOptions, rec: Value) -> TransactionResult {
        let mut tx = Transaction::begin(git_dir, opts).unwrap();
        {
            let (repo, tree) = tx.split();
            let mut sheet =
                Sheet::open(&repo, tree, "people", ".gitsheets/people.toml", ".", "").unwrap();
            let candidate = sheet.prepare_upsert(&repo, tree, &rec, None, false).unwrap();
            sheet.stage_upsert(&repo, tree, &candidate).unwrap();
        }
        tx.mark_mutated();
        tx.finalize().unwrap()
    }

    #[test]
    fn record_and_attachment_land_in_one_commit_atomically() {
        let (dir, git_dir, parent) = setup(config_value("${{ slug }}", "people"));

        // One transaction: upsert the record AND stage an attachment for it.
        let mut tx = Transaction::begin(&git_dir, default_opts("add jane + avatar")).unwrap();
        let attach_hash;
        {
            let (repo, tree) = tx.split();
            let mut sheet =
                Sheet::open(&repo, tree, "people", ".gitsheets/people.toml", ".", "").unwrap();
            let rec = record_value(&[("slug", "jane")]);
            let candidate = sheet.prepare_upsert(&repo, tree, &rec, None, false).unwrap();
            sheet.stage_upsert(&repo, tree, &candidate).unwrap();
            // Blob-write primitive → set_attachments (place-by-hash into the SAME
            // live tree the record staged into).
            attach_hash = record::write_blob(repo.repo, b"AVATAR").unwrap();
            sheet
                .set_attachments(&repo, tree, "jane", &[("avatar.jpg".into(), attach_hash.clone())])
                .unwrap();
        }
        tx.mark_mutated();
        let result = tx.finalize().unwrap();

        let commit_hash = result.commit_hash.expect("one commit produced");

        // The new commit is a single child of the parent (one commit, not two).
        let repo = record::open_repo(&git_dir).unwrap();
        let obj = repo.rev_parse_single(commit_hash.as_str()).unwrap().object().unwrap();
        let commit = obj.try_into_commit().unwrap();
        let parents: Vec<_> = commit.parent_ids().collect();
        assert_eq!(parents.len(), 1);
        assert_eq!(parents[0].to_string(), parent.to_string());

        // That ONE commit's tree contains BOTH the record and the attachment.
        let mut committed = record::resolve_tree(&repo, &commit_hash).unwrap();
        let record_blob = committed.read_blob(&tctx(&repo), "people/jane.toml").unwrap();
        assert!(record_blob.is_some(), "record file is in the commit");
        let attach_child = committed.get_child(&tctx(&repo), "people/jane/avatar.jpg").unwrap();
        match attach_child {
            Some(holo_tree::Child::Blob { hash, .. }) => {
                assert_eq!(hash.to_string(), attach_hash, "attachment blob is the written one");
            }
            _ => panic!("attachment blob missing from the committed tree"),
        }
        drop(dir);
    }

    #[test]
    fn full_upsert_commits_with_identity_trailers_and_record() {
        let (dir, git_dir, parent) = setup(config_value("${{ slug }}", "people"));
        let mut opts = default_opts("people: add jane");
        opts.trailers = vec![("Action".into(), "person.create".into())];
        let result = upsert_one(
            &git_dir,
            opts,
            record_value(&[("slug", "jane"), ("email", "jane@x.org")]),
        );

        let commit_hash = result.commit_hash.expect("a commit was produced");
        assert_eq!(result.ref_name.as_deref(), Some("refs/heads/main"));
        assert_eq!(result.parent_commit_hash.as_deref(), Some(parent.to_string().as_str()));

        // The branch advanced to the new commit.
        let repo = record::open_repo(&git_dir).unwrap();
        let head = holo_repo::resolve_ref(&repo, "refs/heads/main").unwrap().unwrap();
        assert_eq!(head.to_string(), commit_hash);

        // Author/committer identity + message + trailer survived.
        let obj = repo.rev_parse_single("HEAD").unwrap().object().unwrap();
        let commit = obj.try_into_commit().unwrap();
        let author = commit.author().unwrap();
        assert_eq!(author.name.to_string(), "Jane Doe");
        assert_eq!(author.email.to_string(), "jane@x.org");
        let committer = commit.committer().unwrap();
        assert_eq!(committer.name.to_string(), "Jane Doe"); // committer falls back to author
        let message = commit.message_raw().unwrap().to_string();
        assert!(message.contains("people: add jane"));
        assert!(message.contains("Action: person.create"));

        // The record landed at people/jane.toml with canonical bytes.
        let read = record::read_records_at_ref(
            &git_dir,
            &commit_hash,
            "people",
            &["jane".into()],
            TOML_EXTENSION,
        )
        .unwrap();
        assert_eq!(
            read[0].as_ref().unwrap(),
            &record_value(&[("email", "jane@x.org"), ("slug", "jane")])
        );
        drop(dir);
    }

    #[test]
    fn reupsert_of_byte_identical_record_is_a_noop() {
        let (_dir, git_dir, _parent) = setup(config_value("${{ slug }}", "people"));
        let rec = record_value(&[("slug", "jane"), ("email", "jane@x.org")]);
        let first = upsert_one(&git_dir, default_opts("add jane"), rec.clone());
        assert!(first.commit_hash.is_some());

        // Re-upsert the exact same record: the resulting tree equals the parent's
        // → no commit (tree-hash equality no-op).
        let second = upsert_one(&git_dir, default_opts("re-add jane"), rec);
        assert_eq!(second.commit_hash, None);
        assert_eq!(second.tree_hash, None);
        assert_eq!(second.ref_name, None);
    }

    #[test]
    fn no_mutation_short_circuits_to_noop() {
        let (_dir, git_dir, _parent) = setup(config_value("${{ slug }}", "people"));
        let tx = Transaction::begin(&git_dir, default_opts("nothing")).unwrap();
        // Never mark mutated → no commit.
        let result = tx.finalize().unwrap();
        assert_eq!(result.commit_hash, None);
    }

    #[test]
    fn parent_moved_when_branch_advances_mid_transaction() {
        let (_dir, git_dir, parent) = setup(config_value("${{ slug }}", "people"));
        let mut tx = Transaction::begin(&git_dir, default_opts("add jane")).unwrap();
        {
            let (repo, tree) = tx.split();
            let mut sheet =
                Sheet::open(&repo, tree, "people", ".gitsheets/people.toml", ".", "").unwrap();
            let rec = record_value(&[("slug", "jane")]);
            let candidate = sheet.prepare_upsert(&repo, tree, &rec, None, false).unwrap();
            sheet.stage_upsert(&repo, tree, &candidate).unwrap();
        }
        tx.mark_mutated();

        // Externally advance refs/heads/main (a separate process committed).
        let repo2 = record::open_repo(&git_dir).unwrap();
        let mut t = holo_repo::create_tree_from_ref(&repo2, &parent.to_string()).unwrap();
        write_records(
            &tctx(&repo2),
            &mut t,
            "people",
            &[("intruder".into(), record_value(&[("slug", "intruder")]))],
            TOML_EXTENSION,
        )
        .unwrap();
        let th = t.write(&tctx(&repo2)).unwrap();
        let sig = build_signature(
            &Author {
                name: "Other".into(),
                email: "o@x.org".into(),
            },
            1_700_000_001,
            0,
        )
        .unwrap();
        let c1 = holo_repo::commit_tree(&repo2, th, &[parent], "external\n", Some(sig.clone()), Some(sig))
            .unwrap();
        holo_repo::update_ref(&repo2, "refs/heads/main", c1, Some(parent)).unwrap();

        let err = tx.finalize().unwrap_err();
        assert_eq!(err.code(), "parent_moved");
    }

    #[test]
    fn concurrent_open_on_same_repo_is_transaction_in_progress() {
        let (_dir, git_dir, _parent) = setup(config_value("${{ slug }}", "people"));
        let tx1 = Transaction::begin(&git_dir, default_opts("first")).unwrap();
        let err = begin_err(&git_dir, default_opts("second"));
        assert_eq!(err.code(), "transaction_in_progress");
        // Releasing the first frees the slot.
        tx1.discard();
        let tx2 = Transaction::begin(&git_dir, default_opts("third")).unwrap();
        tx2.discard();
    }

    #[test]
    fn validation_rejection_prevents_any_write() {
        // Schema requires email to match a pattern.
        let mut gs = IndexMap::new();
        gs.insert("path".to_string(), Value::String("${ slug }".to_string()));
        gs.insert("root".to_string(), Value::String("people".to_string()));
        let mut schema = IndexMap::new();
        schema.insert("type".to_string(), Value::String("object".to_string()));
        let mut props = IndexMap::new();
        let mut email_schema = IndexMap::new();
        email_schema.insert("type".to_string(), Value::String("string".to_string()));
        email_schema.insert("format".to_string(), Value::String("email".to_string()));
        props.insert("email".to_string(), Value::Table(email_schema));
        schema.insert("properties".to_string(), Value::Table(props));
        schema.insert(
            "required".to_string(),
            Value::Array(vec![Value::String("email".to_string())]),
        );
        gs.insert("schema".to_string(), Value::Table(schema));
        let mut top = IndexMap::new();
        top.insert("gitsheet".to_string(), Value::Table(gs));

        let (_dir, git_dir, _parent) = setup(Value::Table(top));
        let mut tx = Transaction::begin(&git_dir, default_opts("bad")).unwrap();
        let err = {
            let (repo, tree) = tx.split();
            let mut sheet =
                Sheet::open(&repo, tree, "people", ".gitsheets/people.toml", ".", "").unwrap();
            let bad = record_value(&[("slug", "jane"), ("email", "not-an-email")]);
            sheet.prepare_upsert(&repo, tree, &bad, None, false).unwrap_err()
        };
        assert_eq!(err.code(), "validation_failed");
        // No stage happened → no mutation → finalize is a no-op.
        let result = tx.finalize().unwrap();
        assert_eq!(result.commit_hash, None);
    }

    #[test]
    fn commit_onto_a_branch_name_advances_that_branch() {
        let (_dir, git_dir, parent) = setup(config_value("${{ slug }}", "people"));
        // Create a feature branch at the same parent.
        let repo = record::open_repo(&git_dir).unwrap();
        holo_repo::update_ref(&repo, "refs/heads/feature", parent, None).unwrap();

        let mut opts = default_opts("on feature");
        opts.parent = Some("feature".into());
        let result = upsert_one(&git_dir, opts, record_value(&[("slug", "fx")]));
        assert_eq!(result.ref_name.as_deref(), Some("refs/heads/feature"));
        // main is untouched.
        let repo = record::open_repo(&git_dir).unwrap();
        let main = holo_repo::resolve_ref(&repo, "refs/heads/main").unwrap().unwrap();
        assert_eq!(main, parent);
    }

    #[test]
    fn commit_onto_a_hash_advances_no_branch() {
        let (_dir, git_dir, parent) = setup(config_value("${{ slug }}", "people"));
        let mut opts = default_opts("detached");
        opts.parent = Some(parent.to_string());
        let result = upsert_one(&git_dir, opts, record_value(&[("slug", "d")]));
        assert!(result.commit_hash.is_some());
        assert_eq!(result.ref_name, None);
    }

    // ── orphan commits + branch creation (specs/api/transaction.md) ─────────

    fn parents_of(git_dir: &str, commit: &str) -> Vec<String> {
        let repo = record::open_repo(git_dir).unwrap();
        let id = gix::ObjectId::from_hex(commit.as_bytes()).unwrap();
        let obj = repo.find_object(id).unwrap();
        let c = obj.try_into_commit().unwrap();
        c.parent_ids().map(|p| p.to_string()).collect()
    }

    #[test]
    fn orphan_commit_starts_empty_has_no_parents_and_creates_its_branch() {
        let (_dir, git_dir, parent) = setup(config_value("${{ slug }}", "people"));
        let mut opts = default_opts("snapshot");
        opts.orphan = true;
        opts.parent = Some("main".into()); // ignored for an orphan
        opts.branch = Some("snapshot".into());
        let mut tx = Transaction::begin(&git_dir, opts).unwrap();
        assert_eq!(tx.parent_commit_hash(), None);
        // The private tree is empty even though main has history.
        {
            let (ctx, tree) = tx.split();
            assert!(tree.get_child(&ctx, ".gitsheets/people.toml").unwrap().is_none());
            tree.write_child(&ctx, "README.md", "scrubbed\n").unwrap();
        }
        tx.mark_mutated();
        let result = tx.finalize().unwrap();
        let commit = result.commit_hash.clone().unwrap();
        assert!(parents_of(&git_dir, &commit).is_empty());
        assert_eq!(result.ref_name.as_deref(), Some("refs/heads/snapshot"));
        assert_eq!(result.parent_commit_hash, None);
        let repo = record::open_repo(&git_dir).unwrap();
        let tip = holo_repo::resolve_ref(&repo, "refs/heads/snapshot").unwrap().unwrap();
        assert_eq!(tip.to_string(), commit);
        // main is untouched.
        assert_eq!(holo_repo::resolve_ref(&repo, "refs/heads/main").unwrap().unwrap(), parent);
    }

    #[test]
    fn orphan_without_branch_is_detached_and_always_commits() {
        let (_dir, git_dir, _parent) = setup(config_value("${{ slug }}", "people"));
        let mut opts = default_opts("empty root");
        opts.orphan = true;
        let tx = Transaction::begin(&git_dir, opts).unwrap();
        // No mutation at all: an orphan still commits (nothing to compare to).
        let result = tx.finalize().unwrap();
        let commit = result.commit_hash.unwrap();
        assert!(parents_of(&git_dir, &commit).is_empty());
        assert_eq!(result.ref_name, None);
        assert_eq!(result.tree_hash.as_deref(), Some(crate::record::EMPTY_TREE_HASH));
    }

    #[test]
    fn orphan_refuses_an_existing_branch_at_open() {
        let (_dir, git_dir, _parent) = setup(config_value("${{ slug }}", "people"));
        let mut opts = default_opts("x");
        opts.orphan = true;
        opts.branch = Some("main".into());
        let err = begin_err(&git_dir, opts);
        assert_eq!(err.code(), "commit_failed");
        assert!(err.message().contains("already exists"));
    }

    #[test]
    fn branch_option_creates_a_missing_branch_from_the_parent() {
        let (_dir, git_dir, parent) = setup(config_value("${{ slug }}", "people"));
        let mut opts = default_opts("fork");
        opts.parent = Some("main".into());
        opts.branch = Some("review/batch-7".into());
        let result = upsert_one(&git_dir, opts, record_value(&[("slug", "fx")]));
        assert_eq!(result.ref_name.as_deref(), Some("refs/heads/review/batch-7"));
        let repo = record::open_repo(&git_dir).unwrap();
        let tip = holo_repo::resolve_ref(&repo, "refs/heads/review/batch-7").unwrap().unwrap();
        assert_eq!(tip.to_string(), result.commit_hash.unwrap());
        assert_eq!(parents_of(&git_dir, &tip.to_string()), vec![parent.to_string()]);
        // main stays put.
        assert_eq!(holo_repo::resolve_ref(&repo, "refs/heads/main").unwrap().unwrap(), parent);
    }

    #[test]
    fn branch_option_cas_fails_when_that_branch_moved_mid_transaction() {
        let (_dir, git_dir, parent) = setup(config_value("${{ slug }}", "people"));
        let repo = record::open_repo(&git_dir).unwrap();
        holo_repo::update_ref(&repo, "refs/heads/other", parent, None).unwrap();
        let mut opts = default_opts("onto other");
        opts.parent = Some("main".into());
        opts.branch = Some("other".into());
        let mut tx = Transaction::begin(&git_dir, opts).unwrap();
        {
            let (ctx, tree) = tx.split();
            tree.write_child(&ctx, "x.txt", "x").unwrap();
        }
        tx.mark_mutated();
        // Someone else moves `other` while the transaction is open.
        let moved = holo_repo::commit_tree(&repo, holo_tree::tree::empty_tree_id(), &[parent], "elsewhere\n", None, None).unwrap();
        holo_repo::update_ref(&repo, "refs/heads/other", moved, Some(parent)).unwrap();
        let err = tx.finalize().err().unwrap();
        assert_eq!(err.code(), "parent_moved");
    }

    #[test]
    fn unknown_parent_branch_is_ref_not_found() {
        let (_dir, git_dir, _parent) = setup(config_value("${{ slug }}", "people"));
        let mut opts = default_opts("x");
        opts.parent = Some("nope".into());
        let err = begin_err(&git_dir, opts);
        assert_eq!(err.code(), "ref_not_found");
    }

    #[test]
    fn invalid_trailer_key_is_rejected() {
        let (_dir, git_dir, _parent) = setup(config_value("${{ slug }}", "people"));
        let mut opts = default_opts("x");
        opts.trailers = vec![("not a header".into(), "v".into())];
        let err = begin_err(&git_dir, opts);
        assert_eq!(err.code(), "trailer_invalid");
    }

    #[test]
    fn commit_message_formatting_matches_js() {
        assert_eq!(format_commit_message("subject", &[]), "subject\n");
        assert_eq!(
            format_commit_message("subject\n\nbody", &[("A".into(), "1".into())]),
            "subject\n\nbody\n\nA: 1\n"
        );
        assert_eq!(
            format_commit_message(
                "s",
                &[("Action".into(), "x".into()), ("Reason".into(), "y".into())]
            ),
            "s\n\nAction: x\nReason: y\n"
        );
    }

    #[test]
    fn repeated_trailer_keys_are_written_in_order_and_read_back() {
        // specs/behaviors/transactions.md "Repeated keys and order".
        let pairs: Vec<(String, String)> = [
            ("Action", "record.write"),
            ("Subject-Type", "people"),
            ("Subject-Id", "jane"),
            ("Subject-Type", "events"),
            ("Subject-Id", "2026/meetup"),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        validate_trailers(&pairs).unwrap();
        let text = format_commit_message("two changes\n", &pairs);
        assert_eq!(
            text,
            "two changes\n\nAction: record.write\nSubject-Type: people\nSubject-Id: jane\nSubject-Type: events\nSubject-Id: 2026/meetup\n"
        );
        let parsed = crate::history::parse_message(&text);
        assert_eq!(parsed.trailers, pairs);
        assert_eq!(parsed.subject, "two changes");
    }

    #[test]
    fn a_repeated_key_with_a_bad_second_value_is_rejected() {
        let pairs = vec![
            ("Action".to_string(), "ok".to_string()),
            ("Action".to_string(), "a\nb".to_string()),
        ];
        assert_eq!(
            validate_trailers(&pairs).unwrap_err().code(),
            "trailer_invalid"
        );
    }

    #[test]
    fn http_header_key_validation() {
        assert!(is_http_header_key("Action"));
        assert!(is_http_header_key("Subject-Id"));
        assert!(is_http_header_key("User-Ip"));
        assert!(is_http_header_key("Response-Code"));
        assert!(!is_http_header_key("action"));
        assert!(!is_http_header_key("subject_id"));
        assert!(!is_http_header_key(""));
        assert!(!is_http_header_key("Has Space"));
    }
}
