//! Reference tables, named sources and reconcile commits
//! (`specs/behaviors/references.md`, `specs/behaviors/sources.md`): the
//! commit-time pass over several targets and through pins, reconcile
//! transactions, the pin rule, the commit check, history replay, follow and
//! usage.

use super::*;
use crate::source::{self as src, check_commit, SourceReport};
use crate::transaction::{build_signature, Author, Transaction, TransactionOptions};
use holo_tree::repo as holo_repo;

fn tctx(repo: &gix::Repository) -> Context<'_> {
    Context::new(repo, Box::leak(Box::new(holo_tree::TreeCache::new())))
}

// ── fixtures ─────────────────────────────────────────────────────────────────

const ACCOUNTS: &str = "[gitsheet]\nroot = 'accounts'\npath = '${{ id }}'\n";
const CONTACTS: &str = "[gitsheet]\nroot = 'people'\npath = '${{ id }}'\n";
const ITEMS: &str = "[gitsheet]\nroot = 'items'\npath = '${{ id }}'\n";
const INVOICES: &str = "[gitsheet]\nroot = 'invoices'\npath = '${{ number }}'\n";
const ESTIMATES: &str = "[gitsheet]\nroot = 'estimates'\npath = '${{ number }}'\n";
const NOTES: &str = "[gitsheet]\nroot = 'notes'\npath = '${{ slug }}'\n\n[gitsheet.fields.subject]\nreference = { targets = ['invoices', 'estimates'] }\n\n[gitsheet.fields.related]\nreference = { targets = ['*'] }\n";
const DEALS: &str = "[gitsheet]\nroot = 'deals'\npath = '${{ slug }}'\n\n[gitsheet.fields.account]\nreference = { source = 'crm', sheet = 'accounts' }\n\n[gitsheet.fields.links]\nreference = { targets = ['crm:*', 'erp:items', 'invoices'] }\n";

fn sig() -> gix::actor::Signature {
    build_signature(&Author { name: "Seed".into(), email: "seed@example.org".into() }, 1_600_000_000, 0).unwrap()
}

/// Commit `files` on top of `parent` (or as a root) with `extra` additional
/// parents and `message`; plain git, no gitsheets checks.
fn raw(repo: &gix::Repository, parent: Option<ObjectId>, extra: &[ObjectId], files: &[(&str, Option<&str>)], message: &str) -> ObjectId {
    let ctx = tctx(repo);
    let mut tree = match parent {
        Some(p) => holo_repo::create_tree_from_ref(repo, &p.to_string()).unwrap(),
        None => MutableTree::empty(),
    };
    for (path, text) in files {
        match text {
            Some(t) => {
                tree.write_child(&ctx, path, t).unwrap();
            }
            None => {
                tree.delete_child_deep(&ctx, path).unwrap();
            }
        }
    }
    let hash = tree.write(&ctx).unwrap();
    let mut parents: Vec<ObjectId> = parent.into_iter().collect();
    parents.extend_from_slice(extra);
    holo_repo::commit_tree(repo, hash, &parents, message, Some(sig()), Some(sig())).unwrap()
}

fn account(id: &str) -> String {
    format!("id = \"{id}\"\nname = \"Account {id}\"\n")
}

struct Fx {
    _dir: tempfile::TempDir,
    git: String,
    repo: gix::Repository,
}

impl Fx {
    fn head(&self) -> ObjectId {
        holo_repo::resolve_ref(&self.repo, "refs/heads/main").unwrap().unwrap()
    }
    fn tree_at(&self, commit: ObjectId) -> MutableTree {
        holo_repo::create_tree_from_ref(&self.repo, &commit.to_string()).unwrap()
    }
}

/// A repository with a working branch `main` (local sheets plus `deals`),
/// and an unrelated source history `crm` (accounts a1, a2; contacts p1).
fn setup() -> (Fx, ObjectId) {
    let dir = tempfile::tempdir().unwrap();
    let repo = gix::init(dir.path()).unwrap();
    let crm1 = raw(
        &repo,
        None,
        &[],
        &[
            (".gitsheets/accounts.toml", Some(ACCOUNTS)),
            (".gitsheets/contacts.toml", Some(CONTACTS)),
            ("accounts/a1.toml", Some(&account("a1"))),
            ("accounts/a2.toml", Some(&account("a2"))),
            ("people/p1.toml", Some("id = \"p1\"\n")),
        ],
        "crm mirror 1\n",
    );
    holo_repo::update_ref(&repo, "refs/heads/mirror/crm", crm1, None).unwrap();
    let main = raw(
        &repo,
        None,
        &[],
        &[
            (".gitsheets/invoices.toml", Some(INVOICES)),
            (".gitsheets/estimates.toml", Some(ESTIMATES)),
            (".gitsheets/notes.toml", Some(NOTES)),
            (".gitsheets/deals.toml", Some(DEALS)),
            ("invoices/2026-014.toml", Some("number = \"2026-014\"\n")),
            ("estimates/E-7.toml", Some("number = \"E-7\"\n")),
        ],
        "init\n",
    );
    holo_repo::update_ref(&repo, "refs/heads/main", main, None).unwrap();
    std::fs::write(dir.path().join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    let git = dir.path().join(".git").to_string_lossy().into_owned();
    (Fx { _dir: dir, git, repo }, crm1)
}

fn opts() -> TransactionOptions {
    TransactionOptions {
        author: Some(Author { name: "Jane".into(), email: "jane@example.org".into() }),
        message: "tx\n".into(),
        time_seconds: 1_700_000_000,
        ..Default::default()
    }
}

enum Op<'a> {
    Upsert(&'a str, String),
    Delete(&'a str, &'a str),
    RawWrite(&'a str, &'a str),
}

fn transact_with(git: &str, o: TransactionOptions, ops: &[Op<'_>]) -> Result<crate::transaction::TransactionResult> {
    let mut tx = Transaction::begin(git, o)?;
    let mut sheets: BTreeMap<String, Sheet> = BTreeMap::new();
    for op in ops {
        if let Op::Upsert(n, _) | Op::Delete(n, _) = op {
            if !sheets.contains_key(*n) {
                let s = tx.open_sheet(n, &format!(".gitsheets/{n}.toml"), ".", "")?;
                sheets.insert((*n).to_string(), s);
            }
        }
    }
    for op in ops {
        let (ctx, tree) = tx.split();
        match op {
            Op::Upsert(n, text) => {
                let sheet = sheets.get_mut(*n).unwrap();
                let c = sheet.prepare_upsert(&ctx, tree, &canonical::parse(text)?, None, false)?;
                sheet.stage_upsert(&ctx, tree, &c)?;
            }
            Op::Delete(n, path) => sheets.get_mut(*n).unwrap().delete_at_path(&ctx, tree, path)?,
            Op::RawWrite(path, text) => {
                tree.write_child(&ctx, path, text).map_err(record::map_ht)?;
            }
        }
    }
    if !ops.is_empty() {
        tx.mark_mutated();
    }
    tx.finalize()
}

fn transact(git: &str, ops: &[Op<'_>]) -> Result<Option<String>> {
    Ok(transact_with(git, opts(), ops)?.commit_hash)
}

fn reconcile(pairs: &[(&str, ObjectId)]) -> TransactionOptions {
    TransactionOptions {
        reconcile: pairs.iter().map(|(n, id)| ((*n).to_string(), id.to_string())).collect(),
        message: "Reconcile\n".into(),
        ..opts()
    }
}

fn refused<T: std::fmt::Debug>(r: Result<T>) -> Vec<ValidationIssue> {
    let err = r.expect_err("the commit is refused");
    assert_eq!(err.code(), "reference_unresolved", "{err}");
    err.issues().to_vec()
}

fn deal(slug: &str, acct: &str) -> String {
    format!("account = \"{acct}\"\nslug = \"{slug}\"\n")
}

fn parents_of(repo: &gix::Repository, c: ObjectId) -> Vec<ObjectId> {
    repo.find_commit(c).unwrap().parent_ids().map(|p| p.detach()).collect()
}

fn check_sheet(fx: &Fx, at: ObjectId, sheet: &str) -> Vec<ValidationIssue> {
    let ctx = tctx(&fx.repo);
    let mut tree = fx.tree_at(at);
    let s = Sheet::open(&ctx, &mut tree, sheet, &format!(".gitsheets/{sheet}.toml"), ".", "").unwrap();
    check_records(&ctx, &mut tree, &s, ".").unwrap()
}

fn report(fx: &Fx, at: ObjectId) -> SourceReport {
    check_commit(&fx.repo, &at.to_string(), ".").unwrap()
}

fn codes(r: &SourceReport) -> Vec<(String, String)> {
    r.problems.iter().map(|p| (p.source.clone(), p.code.clone())).collect()
}

fn commit_of(r: &crate::transaction::TransactionResult) -> ObjectId {
    record::parse_object_id(r.commit_hash.as_ref().expect("committed")).unwrap()
}

// ── reference tables over local sheets ───────────────────────────────────────

#[test]
fn a_reference_table_names_one_of_several_local_sheets() {
    let (fx, _) = setup();
    let note = "slug = \"n1\"\n[subject]\nkey = \"2026-014\"\nsheet = \"invoices\"\n";
    assert!(transact(&fx.git, &[Op::Upsert("notes", note.into())]).unwrap().is_some());
    let note = "slug = \"n2\"\n[subject]\nkey = \"E-7\"\nsheet = \"estimates\"\n";
    assert!(transact(&fx.git, &[Op::Upsert("notes", note.into())]).unwrap().is_some());

    let missing = "slug = \"n3\"\n[subject]\nkey = \"2026-999\"\nsheet = \"invoices\"\n";
    let issues = refused(transact(&fx.git, &[Op::Upsert("notes", missing.into())]));
    assert!(issues[0].message.contains("\"2026-999\" matches no invoices record (by key)"), "{}", issues[0].message);
    assert_eq!(issues[0].reference.as_ref().unwrap().target, "invoices");

    let disallowed = "slug = \"n4\"\n[subject]\nkey = \"n1\"\nsheet = \"notes\"\n";
    let issues = refused(transact(&fx.git, &[Op::Upsert("notes", disallowed.into())]));
    assert!(issues[0].message.contains("does not allow (allowed: invoices, estimates)"), "{}", issues[0].message);

    for (bad, needle) in [
        ("slug = \"n5\"\nsubject = \"invoices:2026-014\"\n", "is a table { sheet, key, source? }"),
        ("slug = \"n6\"\n[subject]\nsheet = \"invoices\"\n", "needs `key`"),
        ("slug = \"n7\"\n[subject]\nkey = \"2026-014\"\n", "needs `sheet`"),
        ("slug = \"n8\"\n[subject]\nkey = \"2026-014\"\nsheet = \"invoices\"\nrev = 2\n", "unknown key \"rev\""),
    ] {
        let issues = refused(transact(&fx.git, &[Op::Upsert("notes", bad.into())]));
        assert!(issues[0].message.contains(needle), "{needle}: {}", issues[0].message);
        assert_eq!(issues[0].path, vec!["subject".to_string()]);
    }
}

#[test]
fn a_list_of_reference_tables_and_any_local_sheet() {
    let (fx, _) = setup();
    let note = "slug = \"n1\"\n\n[[related]]\nkey = \"2026-014\"\nsheet = \"invoices\"\n\n[[related]]\nkey = \"E-7\"\nsheet = \"estimates\"\n";
    assert!(transact(&fx.git, &[Op::Upsert("notes", note.into())]).unwrap().is_some());
    // `*` reaches the referring sheet itself too.
    let note2 = "slug = \"n2\"\n\n[[related]]\nkey = \"n1\"\nsheet = \"notes\"\n";
    assert!(transact(&fx.git, &[Op::Upsert("notes", note2.into())]).unwrap().is_some());
    let bad = "slug = \"n3\"\n\n[[related]]\nkey = \"x\"\nsheet = \"nosuch\"\n";
    let issues = refused(transact(&fx.git, &[Op::Upsert("notes", bad.into())]));
    assert_eq!(issues[0].path, vec!["related".to_string(), "0".to_string()]);
    assert!(issues[0].message.contains("there is no sheet \"nosuch\""), "{}", issues[0].message);
    // Deleting a target a reference table names is refused, naming the referrer.
    let issues = refused(transact(&fx.git, &[Op::Delete("estimates", "E-7")]));
    assert_eq!(issues[0].record.as_deref(), Some("n1"));
    assert_eq!(issues[0].path, vec!["related".to_string(), "1".to_string()]);
    assert!(issues[0].message.contains("still referenced"), "{}", issues[0].message);
}

#[test]
fn reference_tables_round_trip_through_canonical_normalization() {
    let (fx, _) = setup();
    // Given inline and out of order: written as sorted [[array]] and [table]
    // sections, stable under parse + serialize.
    let note = "related = [{ sheet = \"estimates\", key = \"E-7\" }, { sheet = \"invoices\", key = \"2026-014\" }]\nsubject = { sheet = \"invoices\", key = \"2026-014\" }\nslug = \"n1\"\n";
    let c = transact(&fx.git, &[Op::Upsert("notes", note.into())]).unwrap().unwrap();
    let ctx = tctx(&fx.repo);
    let mut tree = fx.tree_at(record::parse_object_id(&c).unwrap());
    let (_, bytes) = record::read_blob_entry(&ctx, &mut tree, "notes/n1.toml").unwrap().unwrap();
    let text = String::from_utf8(bytes).unwrap();
    assert_eq!(
        text,
        "slug = \"n1\"\n\n[[related]]\nkey = \"E-7\"\nsheet = \"estimates\"\n\n[[related]]\nkey = \"2026-014\"\nsheet = \"invoices\"\n\n[subject]\nkey = \"2026-014\"\nsheet = \"invoices\"\n"
    );
    assert_eq!(canonical::serialize(&canonical::parse(&text).unwrap()).unwrap(), text);
    // The one-target form keeps its bare key, also stable.
    let d = "account = \"a1\"\nslug = \"d1\"\n";
    assert_eq!(canonical::serialize(&canonical::parse(d).unwrap()).unwrap(), d);
    // A source-qualified table sorts `source` last.
    let s = "[link]\nsource = \"crm\"\nkey = \"a1\"\nsheet = \"accounts\"\n";
    assert_eq!(
        canonical::serialize(&canonical::parse(s).unwrap()).unwrap(),
        "[link]\nkey = \"a1\"\nsheet = \"accounts\"\nsource = \"crm\"\n"
    );
}

// ── sources ──────────────────────────────────────────────────────────────────

#[test]
fn an_undeclared_source_leaves_references_unresolved() {
    let (fx, _) = setup();
    let issues = refused(transact(&fx.git, &[Op::Upsert("deals", deal("d1", "a1"))]));
    let r = issues[0].reference.as_ref().unwrap();
    assert_eq!((r.target.as_str(), r.target_source.as_deref()), ("accounts", Some("crm")));
    assert!(issues[0].message.contains("source \"crm\" is not declared"), "{}", issues[0].message);
}

#[test]
fn a_reconcile_commit_takes_the_parent_trailer_and_pin_together() {
    let (fx, crm1) = setup();
    let before = fx.head();
    let r = transact_with(&fx.git, reconcile(&[("crm", crm1)]), &[Op::Upsert("deals", deal("d1", "a1"))]).unwrap();
    let c = commit_of(&r);
    assert_eq!(parents_of(&fx.repo, c), vec![before, crm1]);
    let info = crate::history::commit_info(&fx.repo, &c.to_string()).unwrap();
    assert_eq!(info.trailers, vec![("Reconciled".to_string(), format!("crm={crm1}"))]);
    let ctx = tctx(&fx.repo);
    let mut tree = fx.tree_at(c);
    let decl = src::read_source(&ctx, &mut tree, ".", "crm").unwrap().unwrap();
    assert_eq!(decl.commit, crm1.to_string());
    // The source's files are not merged in.
    assert!(record::tree_entry_hash(&ctx, &mut tree, "accounts/a1.toml").unwrap().is_none());
    assert!(record::tree_entry_hash(&ctx, &mut tree, ".gitsheets/accounts.toml").unwrap().is_none());
    assert!(report(&fx, c).problems.is_empty(), "{:?}", report(&fx, c).problems);
    assert!(r.issues.is_empty());
}

#[test]
fn a_record_added_upstream_after_the_pin_resolves_only_after_a_reconcile() {
    let (fx, crm1) = setup();
    transact_with(&fx.git, reconcile(&[("crm", crm1)]), &[]).unwrap();
    let crm2 = raw(&fx.repo, Some(crm1), &[], &[("accounts/a3.toml", Some(&account("a3")))], "crm mirror 2\n");
    let issues = refused(transact(&fx.git, &[Op::Upsert("deals", deal("d3", "a3"))]));
    let note = format!("at the pinned commit {}", &crm1.to_string()[..7]);
    assert!(issues[0].message.contains(&note), "{}", issues[0].message);
    let r = transact_with(&fx.git, reconcile(&[("crm", crm2)]), &[Op::Upsert("deals", deal("d3", "a3"))]).unwrap();
    assert!(r.commit_hash.is_some());
}

#[test]
fn reconciling_to_the_current_pin_commits_nothing() {
    let (fx, crm1) = setup();
    transact_with(&fx.git, reconcile(&[("crm", crm1)]), &[]).unwrap();
    let r = transact_with(&fx.git, reconcile(&[("crm", crm1)]), &[]).unwrap();
    assert!(r.commit_hash.is_none());
}

#[test]
fn an_upstream_deletion_refuses_the_reconcile_naming_the_referrers() {
    let (fx, crm1) = setup();
    transact_with(
        &fx.git,
        reconcile(&[("crm", crm1)]),
        &[Op::Upsert("deals", deal("d1", "a1")), Op::Upsert("deals", deal("d2", "a2"))],
    )
    .unwrap();
    let crm2 = raw(&fx.repo, Some(crm1), &[], &[("accounts/a1.toml", None)], "crm mirror 2: a1 deleted upstream\n");
    let before = fx.head();

    let issues = refused(transact_with(&fx.git, reconcile(&[("crm", crm2)]), &[]));
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].record.as_deref(), Some("d1"));
    assert_eq!(issues[0].path, vec!["account".to_string()]);
    assert!(issues[0].message.contains("gone at the new pin of source \"crm\""), "{}", issues[0].message);
    assert_eq!(fx.head(), before, "nothing moved");

    // Fixing the referrer in the same reconcile commits.
    let fixed = transact_with(&fx.git, reconcile(&[("crm", crm2)]), &[Op::Delete("deals", "d1")]).unwrap();
    assert!(fixed.commit_hash.is_some());
}

#[test]
fn allow_unresolved_lands_the_pin_and_returns_the_issues() {
    let (fx, crm1) = setup();
    let first = transact_with(&fx.git, reconcile(&[("crm", crm1)]), &[Op::Upsert("deals", deal("d1", "a1"))]).unwrap();
    let pinned_at_crm1 = commit_of(&first);
    let crm2 = raw(&fx.repo, Some(crm1), &[], &[("accounts/a1.toml", None)], "crm mirror 2\n");

    // A record this transaction writes is never tolerated.
    let mut o = reconcile(&[("crm", crm2)]);
    o.allow_unresolved = true;
    refused(transact_with(&fx.git, o.clone(), &[Op::Upsert("deals", deal("d9", "a1"))]));

    let r = transact_with(&fx.git, o, &[]).unwrap();
    assert!(r.commit_hash.is_some());
    assert_eq!(r.issues.len(), 1);
    assert_eq!(r.issues[0].record.as_deref(), Some("d1"));
    let head = fx.head();
    // The dangling reference is what the whole-sheet check now reports...
    let now = check_sheet(&fx, head, "deals");
    assert_eq!(now.len(), 1);
    assert!(now[0].message.contains("matches no crm:accounts record"), "{}", now[0].message);
    // ...and history replays against the old pin: the earlier commit is clean.
    assert!(check_sheet(&fx, pinned_at_crm1, "deals").is_empty());
    // The next write to that referrer is refused until fixed.
    refused(transact(&fx.git, &[Op::Upsert("deals", "account = \"a1\"\nslug = \"d1\"\nstage = \"won\"\n".into())]));
}

#[test]
fn history_replays_each_commit_against_its_own_pin() {
    let (fx, crm1) = setup();
    let c1 = commit_of(&transact_with(&fx.git, reconcile(&[("crm", crm1)]), &[Op::Upsert("deals", deal("d1", "a1"))]).unwrap());
    let crm2 = raw(&fx.repo, Some(crm1), &[], &[("accounts/a3.toml", Some(&account("a3")))], "crm 2\n");
    let c2 = commit_of(&transact_with(&fx.git, reconcile(&[("crm", crm2)]), &[Op::Upsert("deals", deal("d3", "a3"))]).unwrap());
    // A plain-git commit that refers to a3 while still pinned to crm1.
    let pin1 = src::render_source(None, &crm1.to_string()).unwrap();
    let back = raw(&fx.repo, Some(c2), &[], &[(".gitsheets/sources/crm.toml", Some(&pin1))], "pin back by hand\n");
    assert!(check_sheet(&fx, c1, "deals").is_empty());
    assert!(check_sheet(&fx, c2, "deals").is_empty());
    let old_pin = check_sheet(&fx, back, "deals");
    assert_eq!(old_pin.len(), 1);
    assert_eq!(old_pin[0].record.as_deref(), Some("d3"));
}

#[test]
fn one_reconcile_moves_several_sources() {
    let (fx, crm1) = setup();
    let erp1 = raw(
        &fx.repo,
        None,
        &[],
        &[(".gitsheets/items.toml", Some(ITEMS)), ("items/i1.toml", Some("id = \"i1\"\n"))],
        "erp mirror 1\n",
    );
    let before = fx.head();
    let links = "account = \"a1\"\nslug = \"d1\"\n\n[[links]]\nkey = \"i1\"\nsheet = \"items\"\nsource = \"erp\"\n\n[[links]]\nkey = \"p1\"\nsheet = \"contacts\"\nsource = \"crm\"\n\n[[links]]\nkey = \"2026-014\"\nsheet = \"invoices\"\n";
    let r = transact_with(&fx.git, reconcile(&[("crm", crm1), ("erp", erp1)]), &[Op::Upsert("deals", links.into())]).unwrap();
    let c = commit_of(&r);
    assert_eq!(parents_of(&fx.repo, c), vec![before, crm1, erp1]);
    let info = crate::history::commit_info(&fx.repo, &c.to_string()).unwrap();
    assert_eq!(
        info.trailers,
        vec![
            ("Reconciled".to_string(), format!("crm={crm1}")),
            ("Reconciled".to_string(), format!("erp={erp1}")),
        ]
    );
    assert!(report(&fx, c).problems.is_empty());
    let names: Vec<String> = report(&fx, c).sources.iter().map(|s| s.name.clone()).collect();
    assert_eq!(names, vec!["crm", "erp"]);

    // `crm:*` allows any crm sheet, but `erp:items` only items.
    let bad = "slug = \"d2\"\n\n[[links]]\nkey = \"x\"\nsheet = \"orders\"\nsource = \"erp\"\n";
    let issues = refused(transact(&fx.git, &[Op::Upsert("deals", bad.into())]));
    assert!(issues[0].message.contains("does not allow (allowed: crm:*, erp:items, invoices)"), "{}", issues[0].message);
    // A crm sheet the pinned tree lacks.
    let bad = "slug = \"d3\"\n\n[[links]]\nkey = \"x\"\nsheet = \"orders\"\nsource = \"crm\"\n";
    let issues = refused(transact(&fx.git, &[Op::Upsert("deals", bad.into())]));
    assert!(issues[0].message.contains("source \"crm\" has no sheet \"orders\" at the pinned commit"), "{}", issues[0].message);
    assert_eq!(issues[0].reference.as_ref().unwrap().target_source.as_deref(), Some("crm"));
}

#[test]
fn a_source_star_target_sees_deletions_in_any_sheet_of_the_source() {
    let (fx, crm1) = setup();
    let d = "slug = \"d1\"\n\n[[links]]\nkey = \"p1\"\nsheet = \"contacts\"\nsource = \"crm\"\n";
    transact_with(&fx.git, reconcile(&[("crm", crm1)]), &[Op::Upsert("deals", d.into())]).unwrap();
    let crm2 = raw(&fx.repo, Some(crm1), &[], &[("people/p1.toml", None)], "crm mirror 2\n");
    let issues = refused(transact_with(&fx.git, reconcile(&[("crm", crm2)]), &[]));
    assert_eq!(issues[0].path, vec!["links".to_string(), "0".to_string()]);
    assert_eq!(issues[0].reference.as_ref().unwrap().target, "contacts");
}

#[test]
fn a_pin_moved_without_a_reconcile_is_refused() {
    let (fx, crm1) = setup();
    let text = src::render_source(None, &crm1.to_string()).unwrap();
    let err = transact(&fx.git, &[Op::RawWrite(".gitsheets/sources/crm.toml", &text)]).unwrap_err();
    assert_eq!(err.code(), "reconcile_invalid", "{err}");
    // Editing only the description commits.
    transact_with(&fx.git, reconcile(&[("crm", crm1)]), &[]).unwrap();
    let described = src::render_source(Some("CRM mirror"), &crm1.to_string()).unwrap();
    assert!(transact(&fx.git, &[Op::RawWrite(".gitsheets/sources/crm.toml", &described)]).unwrap().is_some());
    // A later reconcile keeps the description.
    let crm2 = raw(&fx.repo, Some(crm1), &[], &[("accounts/a9.toml", Some(&account("a9")))], "crm 2\n");
    let r = transact_with(&fx.git, reconcile(&[("crm", crm2)]), &[]).unwrap();
    let ctx = tctx(&fx.repo);
    let mut tree = fx.tree_at(commit_of(&r));
    let decl = src::read_source(&ctx, &mut tree, ".", "crm").unwrap().unwrap();
    assert_eq!((decl.commit, decl.description.as_deref()), (crm2.to_string(), Some("CRM mirror")));
}

#[test]
fn malformed_reconcile_options_are_refused_at_open() {
    let (fx, crm1) = setup();
    for (pairs, code) in [
        (vec![("bad name", crm1.to_string())], "reconcile_invalid"),
        (vec![("crm", crm1.to_string()), ("crm", crm1.to_string())], "reconcile_invalid"),
        (vec![("crm", "refs/heads/nope".to_string())], "parent_not_found"),
        (vec![("crm", "refs/heads/main".to_string())], "reconcile_invalid"),
    ] {
        let o = TransactionOptions {
            reconcile: pairs.iter().map(|(n, c)| (n.to_string(), c.clone())).collect(),
            ..opts()
        };
        let err = Transaction::begin(&fx.git, o).err().expect("refused");
        assert_eq!(err.code(), code, "{pairs:?}: {err}");
    }
    let o = TransactionOptions {
        orphan: true,
        branch: Some("fresh".into()),
        reconcile: vec![("crm".into(), crm1.to_string())],
        ..opts()
    };
    assert_eq!(Transaction::begin(&fx.git, o).err().unwrap().code(), "reconcile_invalid");
}

#[test]
fn reconcile_by_branch_name_stores_only_the_commit_id() {
    let (fx, crm1) = setup();
    let o = TransactionOptions {
        reconcile: vec![("crm".into(), "mirror/crm".into())],
        ..opts()
    };
    let r = transact_with(&fx.git, o, &[]).unwrap();
    let info = crate::history::commit_info(&fx.repo, &commit_of(&r).to_string()).unwrap();
    assert_eq!(info.trailers[0].1, format!("crm={crm1}"));
    // Moving the branch changes nothing about what the working commit resolves.
    let crm2 = raw(&fx.repo, Some(crm1), &[], &[("accounts/a2.toml", None)], "crm 2\n");
    holo_repo::update_ref(&fx.repo, "refs/heads/mirror/crm", crm2, Some(crm1)).unwrap();
    transact(&fx.git, &[Op::Upsert("deals", deal("d2", "a2"))]).unwrap().unwrap();
}

#[test]
fn the_commit_check_reports_each_disagreement() {
    let (fx, crm1) = setup();
    let ok = commit_of(&transact_with(&fx.git, reconcile(&[("crm", crm1)]), &[]).unwrap());
    let crm2 = raw(&fx.repo, Some(crm1), &[], &[("accounts/a3.toml", Some(&account("a3")))], "crm 2\n");
    let pin2 = src::render_source(None, &crm2.to_string()).unwrap();
    let pair = |s: &str| ("crm".to_string(), s.to_string());

    // Plain git: the pin moved, no trailer, no parent.
    let c = raw(&fx.repo, Some(ok), &[], &[(".gitsheets/sources/crm.toml", Some(&pin2))], "hand edit\n");
    assert_eq!(codes(&report(&fx, c)), vec![pair("unrecorded"), pair("unreachable")]);
    // A trailer naming a commit that is not a parent.
    let msg = format!("x\n\nReconciled: crm={crm2}\n");
    let c = raw(&fx.repo, Some(ok), &[], &[(".gitsheets/sources/crm.toml", Some(&pin2))], &msg);
    assert_eq!(codes(&report(&fx, c)), vec![pair("not-a-parent"), pair("unreachable")]);
    // Parent and trailer, but the file still pins the old commit.
    let c = raw(&fx.repo, Some(ok), &[crm2], &[], &msg);
    assert_eq!(codes(&report(&fx, c)), vec![pair("pin-mismatch")]);
    // All three agree.
    let c = raw(&fx.repo, Some(ok), &[crm2], &[(".gitsheets/sources/crm.toml", Some(&pin2))], &msg);
    assert!(report(&fx, c).problems.is_empty());
    // A malformed file and a malformed trailer.
    let c = raw(
        &fx.repo,
        Some(ok),
        &[],
        &[(".gitsheets/sources/crm.toml", Some("[source]\ncommit = 'x'\n"))],
        "x\n\nReconciled: crm=nope\n",
    );
    assert_eq!(codes(&report(&fx, c)), vec![pair("invalid"), pair("invalid")]);
    // A merge carrying a pin from its other parent is recorded.
    let side = raw(&fx.repo, Some(ok), &[crm2], &[(".gitsheets/sources/crm.toml", Some(&pin2))], &msg);
    let merged = raw(&fx.repo, Some(ok), &[side], &[(".gitsheets/sources/crm.toml", Some(&pin2))], "merge\n");
    assert!(report(&fx, merged).problems.is_empty(), "{:?}", report(&fx, merged).problems);
}

#[test]
fn the_merge_pin_rule() {
    let (fx, crm1) = setup();
    let ok = commit_of(&transact_with(&fx.git, reconcile(&[("crm", crm1)]), &[]).unwrap());
    let crm2 = raw(&fx.repo, Some(crm1), &[], &[("accounts/a3.toml", Some(&account("a3")))], "crm 2\n");
    let pin2 = src::render_source(None, &crm2.to_string()).unwrap();
    let ctx = tctx(&fx.repo);
    let ours_tree = fx.tree_at(ok).hash;
    // theirs reconciled crm2: reachable, fine.
    let theirs = raw(&fx.repo, Some(ok), &[crm2], &[(".gitsheets/sources/crm.toml", Some(&pin2))], "r\n");
    src::check_merge_pins(&ctx, ours_tree, fx.tree_at(theirs).hash, theirs, ".").unwrap();
    // theirs moved the pin by hand: refused.
    let bad = raw(&fx.repo, Some(ok), &[], &[(".gitsheets/sources/crm.toml", Some(&pin2))], "hand\n");
    let err = src::check_merge_pins(&ctx, ours_tree, fx.tree_at(bad).hash, bad, ".").unwrap_err();
    assert_eq!(err.code(), "reconcile_invalid");
}

// ── reading through, and usage ───────────────────────────────────────────────

#[test]
fn follow_and_read_reference_through_local_and_source_references() {
    let (fx, crm1) = setup();
    transact_with(&fx.git, reconcile(&[("crm", crm1)]), &[]).unwrap();
    // zz does not exist upstream: write the record with plain git, then follow.
    let d = "account = \"a1\"\nslug = \"d1\"\n\n[[links]]\nkey = \"2026-014\"\nsheet = \"invoices\"\n\n[[links]]\nkey = \"zz\"\nsheet = \"contacts\"\nsource = \"crm\"\n";
    let c = raw(&fx.repo, Some(fx.head()), &[], &[("deals/d1.toml", Some(d))], "plain\n");
    let ctx = tctx(&fx.repo);
    let mut tree = fx.tree_at(c);
    let s = Sheet::open(&ctx, &mut tree, "deals", ".gitsheets/deals.toml", ".", "").unwrap();

    let acct = follow(&ctx, &mut tree, &s, ".", "d1", "account").unwrap();
    assert_eq!(acct.len(), 1);
    assert_eq!((acct[0].source.as_deref(), acct[0].sheet.as_str(), acct[0].key.as_str()), (Some("crm"), "accounts", "a1"));
    let Some(Value::Table(rec)) = &acct[0].record else { panic!("{acct:?}") };
    assert_eq!(rec.get("name"), Some(&Value::String("Account a1".into())));

    let links = follow(&ctx, &mut tree, &s, ".", "d1", "links").unwrap();
    assert_eq!(links.len(), 2);
    assert!(links[0].record.is_some());
    assert_eq!(links[0].source, None);
    assert!(links[1].record.is_none());
    assert!(links[1].problem.as_deref().unwrap().contains("matches no crm:contacts record"), "{:?}", links[1].problem);

    assert_eq!(follow(&ctx, &mut tree, &s, ".", "nope", "account").unwrap_err().code(), "record_not_found");
    assert_eq!(follow(&ctx, &mut tree, &s, ".", "d1", "slug").unwrap_err().code(), "config_invalid");

    assert!(read_reference(&ctx, &mut tree, ".", Some("crm"), "accounts", "a2").unwrap().is_some());
    assert!(read_reference(&ctx, &mut tree, ".", Some("crm"), "accounts", "a9").unwrap().is_none());
    assert!(read_reference(&ctx, &mut tree, ".", None, "invoices", "2026-014").unwrap().is_some());
    assert!(read_reference(&ctx, &mut tree, ".", Some("erp"), "items", "i1").unwrap().is_none());
}

#[test]
fn usage_counts_who_refers_to_each_source_record() {
    let (fx, crm1) = setup();
    let crm2 = raw(&fx.repo, Some(crm1), &[], &[("accounts/a3.toml", Some(&account("a3")))], "crm 2\n");
    let d3 = "account = \"a2\"\nslug = \"d3\"\n\n[[links]]\nkey = \"a2\"\nsheet = \"accounts\"\nsource = \"crm\"\n";
    transact_with(
        &fx.git,
        reconcile(&[("crm", crm2)]),
        &[Op::Upsert("deals", deal("d1", "a1")), Op::Upsert("deals", deal("d2", "a2")), Op::Upsert("deals", d3.into())],
    )
    .unwrap();
    let ctx = tctx(&fx.repo);
    let mut tree = fx.tree_at(fx.head());
    let u = usage(&ctx, &mut tree, ".", Some("crm"), "accounts").unwrap();
    let counts: Vec<(String, usize)> = u.keys.iter().map(|(k, h)| (k.clone(), h.len())).collect();
    assert_eq!(counts, vec![("a1".into(), 1), ("a2".into(), 3), ("a3".into(), 0)]);
    let holders: Vec<String> = u.keys[1].1.iter().map(|h| format!("{}/{}:{}", h.sheet, h.record, h.path.join("."))).collect();
    assert_eq!(holders, vec!["deals/d2:account", "deals/d3:account", "deals/d3:links.0"]);
    assert_eq!(usage(&ctx, &mut tree, ".", Some("crm"), "nosuch").unwrap_err().code(), "config_missing");
}

// ── performance ──────────────────────────────────────────────────────────────

fn git(dir: &std::path::Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

fn write_files(dir: &std::path::Path, files: impl Iterator<Item = (String, String)>) {
    for (path, text) in files {
        let p = dir.join(path);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }
}

/// `cargo test --release -p gitsheets-core --lib -- --ignored --nocapture
/// bench_validation_of_100k_source_references`: a whole-sheet check of
/// 100,000 working records, each holding one reference into a 100,000-record
/// source sheet; the usage query over the same data; and the commit-time pass
/// for one written record. The fixture is committed with git and packed
/// (`git repack -ad`), as a clone's objects are.
#[test]
#[ignore]
fn bench_validation_of_100k_source_references() {
    const N: usize = 100_000;
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    git(d, &["init", "-q", "-b", "mirror"]);
    git(d, &["config", "user.name", "Seed"]);
    git(d, &["config", "user.email", "seed@example.org"]);

    let t0 = std::time::Instant::now();
    write_files(d, std::iter::once((".gitsheets/accounts.toml".to_string(), ACCOUNTS.to_string())));
    write_files(d, (0..N).map(|i| (format!("accounts/a{i:06}.toml"), account(&format!("a{i:06}")))));
    git(d, &["add", "-A"]);
    git(d, &["commit", "-qm", "mirror"]);
    let source_hex = git(d, &["rev-parse", "HEAD"]);
    git(d, &["read-tree", "--empty"]);
    std::fs::remove_dir_all(d.join("accounts")).unwrap();
    std::fs::remove_dir_all(d.join(".gitsheets")).unwrap();

    let deals_cfg = "[gitsheet]\nroot = 'deals'\npath = '${{ slug }}'\n\n[gitsheet.fields.account]\nreference = { targets = ['crm:accounts'] }\n";
    let deal_text = |i: usize, a: usize| {
        format!("slug = \"d{i:06}\"\n\n[account]\nkey = \"a{a:06}\"\nsheet = \"accounts\"\nsource = \"crm\"\n")
    };
    write_files(
        d,
        [
            (".gitsheets/deals.toml".to_string(), deals_cfg.to_string()),
            (".gitsheets/sources/crm.toml".to_string(), src::render_source(None, &source_hex).unwrap()),
        ]
        .into_iter(),
    );
    write_files(d, (0..N).map(|i| (format!("deals/d{i:06}.toml"), deal_text(i, i))));
    git(d, &["add", "-A"]);
    let w_tree_hex = git(d, &["write-tree"]);
    let working_hex = git(d, &["commit-tree", &w_tree_hex, "-p", &source_hex, "-m", "work"]);
    git(d, &["update-ref", "refs/heads/main", &working_hex]);
    git(d, &["repack", "-adq"]);
    let setup_time = t0.elapsed();
    let repo = gix::open(d).unwrap();
    let working = record::parse_object_id(&working_hex).unwrap();
    let w_root = record::parse_object_id(&w_tree_hex).unwrap();

    let fresh = || Context::new(&repo, Box::leak(Box::new(holo_tree::TreeCache::new())));
    let c = fresh();
    let mut tree = holo_repo::create_tree_from_ref(&repo, &working.to_string()).unwrap();
    let sheet = Sheet::open(&c, &mut tree, "deals", ".gitsheets/deals.toml", ".", "").unwrap();
    let t0 = std::time::Instant::now();
    let issues = check_records(&c, &mut tree, &sheet, ".").unwrap();
    let check = t0.elapsed();
    assert!(issues.is_empty(), "{:?}", &issues[..issues.len().min(3)]);

    // The same pass with no references declared: what reading and parsing
    // the 100,000 records costs on its own.
    let c = fresh();
    let mut tree = holo_repo::create_tree_from_ref(&repo, &working.to_string()).unwrap();
    let t0 = std::time::Instant::now();
    let texts = record::list_record_texts(&c, &mut tree, "deals", ".toml").unwrap();
    for (_, t) in &texts {
        codec::parse(t, &sheet.config.format).unwrap();
    }
    let read_parse = t0.elapsed();

    let c = fresh();
    let mut tree = holo_repo::create_tree_from_ref(&repo, &working.to_string()).unwrap();
    let t0 = std::time::Instant::now();
    let u = usage(&c, &mut tree, ".", Some("crm"), "accounts").unwrap();
    let usage_time = t0.elapsed();
    assert_eq!(u.keys.len(), N);
    assert!(u.keys.iter().all(|(_, h)| h.len() == 1));

    // The commit-time pass after one written record.
    let c = fresh();
    let mut t = holo_repo::create_tree_from_ref(&repo, &working.to_string()).unwrap();
    t.write_child(&c, "deals/d000000.toml", &deal_text(0, 1)).unwrap();
    let one = t.write(&c).unwrap();
    let t0 = std::time::Instant::now();
    run_pass(&c, Some(w_root), one, ".", &[]).unwrap();
    let pass_one = t0.elapsed();

    println!(
        "100k source-qualified references (fixture {setup_time:.2?}): checkRecords {check:.2?} (of which reading + parsing the records alone {read_parse:.2?}), usage {usage_time:.2?}, commit pass for one written record {pass_one:.2?}"
    );
}
