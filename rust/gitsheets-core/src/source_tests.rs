//! Reference tables, named sources and reconcile commits
//! (`specs/behaviors/references.md`, `specs/behaviors/sources.md`): the three
//! canonical forms, declaration changes, reconcile from a declared ref, the
//! nearest reconcile, merges, the commit check, history replay, shallow
//! clones, follow and usage.

use super::*;
use crate::source::{self as src, check_commit, Pins, SourceReport};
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
/// `account`: one fixed target in crm (a bare key). `contacts`: several
/// sheets of crm (`{ sheet, key }`). `links`: two sources and this tree
/// (`{ source?, sheet, key }`).
const DEALS: &str = "[gitsheet]\nroot = 'deals'\npath = '${{ slug }}'\n\n[gitsheet.fields.account]\nreference = { source = 'crm', sheet = 'accounts' }\n\n[gitsheet.fields.contacts]\nreference = { targets = ['crm:*'] }\n\n[gitsheet.fields.links]\nreference = { targets = ['crm:*', 'erp:items', 'invoices'] }\n";
const CRM_REF: &str = "refs/heads/mirror/crm";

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
    dir: tempfile::TempDir,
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
    /// Move `refs/heads/mirror/crm` to a new mirror commit on top of its tip.
    fn mirror(&self, files: &[(&str, Option<&str>)]) -> ObjectId {
        let tip = holo_repo::resolve_ref(&self.repo, CRM_REF).unwrap();
        let c = raw(&self.repo, tip, &[], files, "crm mirror\n");
        holo_repo::update_ref(&self.repo, CRM_REF, c, tip).unwrap();
        c
    }
}

/// A repository with a working branch `main` (local sheets plus `deals`, and
/// crm declared with ref refs/heads/mirror/crm), and an unrelated source
/// history on that branch (accounts a1, a2; contacts p1).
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
    holo_repo::update_ref(&repo, CRM_REF, crm1, None).unwrap();
    let decl = src::render_source(Some("CRM mirror"), CRM_REF).unwrap();
    let main = raw(
        &repo,
        None,
        &[],
        &[
            (".gitsheets/invoices.toml", Some(INVOICES)),
            (".gitsheets/estimates.toml", Some(ESTIMATES)),
            (".gitsheets/notes.toml", Some(NOTES)),
            (".gitsheets/deals.toml", Some(DEALS)),
            (".gitsheets/sources/crm.toml", Some(&decl)),
            ("invoices/2026-014.toml", Some("number = \"2026-014\"\n")),
            ("estimates/E-7.toml", Some("number = \"E-7\"\n")),
        ],
        "init\n",
    );
    holo_repo::update_ref(&repo, "refs/heads/main", main, None).unwrap();
    std::fs::write(dir.path().join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    let git = dir.path().join(".git").to_string_lossy().into_owned();
    (Fx { dir, git, repo }, crm1)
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
    Migrate(&'a str),
}

type TxResult = crate::transaction::TransactionResult;

fn transact_with(git: &str, o: TransactionOptions, ops: &[Op<'_>]) -> Result<TxResult> {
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
        match op {
            Op::Upsert(n, text) => {
                let (ctx, tree) = tx.split();
                let sheet = sheets.get_mut(*n).unwrap();
                let c = sheet.prepare_upsert(&ctx, tree, &canonical::parse(text)?, None, false)?;
                sheet.stage_upsert(&ctx, tree, &c)?;
            }
            Op::Delete(n, path) => {
                let (ctx, tree) = tx.split();
                sheets.get_mut(*n).unwrap().delete_at_path(&ctx, tree, path)?
            }
            Op::RawWrite(path, text) => {
                let (ctx, tree) = tx.split();
                tree.write_child(&ctx, path, text).map_err(record::map_ht)?;
            }
            Op::Migrate(n) => {
                let path = format!(".gitsheets/{n}.toml");
                let mut s = tx.open_sheet(n, &path, ".", "")?;
                tx.migrate_references(&mut s, &path)?;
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

fn reconcile(pairs: &[(&str, Option<&str>)]) -> TransactionOptions {
    TransactionOptions {
        reconcile: pairs.iter().map(|(n, r)| ((*n).to_string(), r.map(str::to_string))).collect(),
        message: "Reconcile\n".into(),
        ..opts()
    }
}

fn reconcile_to(name: &str, id: ObjectId) -> TransactionOptions {
    let s = id.to_string();
    reconcile(&[(name, Some(s.as_str()))])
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

fn check_sheet_at(repo: &gix::Repository, at: ObjectId, sheet: &str) -> Result<Vec<ValidationIssue>> {
    let ctx = tctx(repo);
    let mut tree = holo_repo::create_tree_from_ref(repo, &at.to_string()).unwrap();
    let s = Sheet::open(&ctx, &mut tree, sheet, &format!(".gitsheets/{sheet}.toml"), ".", "")?;
    check_records(&ctx, &mut tree, &s, ".", &mut Pins::at(Some(at)))
}

fn check_sheet(fx: &Fx, at: ObjectId, sheet: &str) -> Vec<ValidationIssue> {
    check_sheet_at(&fx.repo, at, sheet).unwrap()
}

fn report(fx: &Fx, at: ObjectId) -> SourceReport {
    check_commit(&fx.repo, &at.to_string(), ".").unwrap()
}

fn codes(r: &SourceReport) -> Vec<(String, String)> {
    r.problems.iter().map(|p| (p.source.clone(), p.code.clone())).collect()
}

fn commit_of(r: &TxResult) -> ObjectId {
    record::parse_object_id(r.commit_hash.as_ref().expect("committed")).unwrap()
}

fn blob(fx: &Fx, at: ObjectId, path: &str) -> String {
    let ctx = tctx(&fx.repo);
    let mut tree = fx.tree_at(at);
    String::from_utf8(record::read_blob_entry(&ctx, &mut tree, path).unwrap().unwrap().1).unwrap()
}

// ── the three canonical forms ────────────────────────────────────────────────

#[test]
fn several_sheets_of_this_tree_store_sheet_and_key() {
    let (fx, _) = setup();
    let note = "slug = \"n1\"\n[subject]\nkey = \"2026-014\"\nsheet = \"invoices\"\n";
    assert!(transact(&fx.git, &[Op::Upsert("notes", note.into())]).unwrap().is_some());

    let missing = "slug = \"n3\"\n[subject]\nkey = \"2026-999\"\nsheet = \"invoices\"\n";
    let issues = refused(transact(&fx.git, &[Op::Upsert("notes", missing.into())]));
    assert!(issues[0].message.contains("\"2026-999\" matches no invoices record (by key)"), "{}", issues[0].message);

    let disallowed = "slug = \"n4\"\n[subject]\nkey = \"n1\"\nsheet = \"notes\"\n";
    let issues = refused(transact(&fx.git, &[Op::Upsert("notes", disallowed.into())]));
    assert!(issues[0].message.contains("does not allow (allowed: invoices, estimates)"), "{}", issues[0].message);

    for (bad, needle) in [
        ("slug = \"n5\"\nsubject = \"invoices:2026-014\"\n", "is a table { sheet, key }"),
        ("slug = \"n6\"\n[subject]\nsheet = \"invoices\"\n", "needs `key`"),
        ("slug = \"n7\"\n[subject]\nkey = \"2026-014\"\n", "needs `sheet`"),
        ("slug = \"n8\"\n[subject]\nkey = \"2026-014\"\nsheet = \"invoices\"\nrev = 2\n", "unknown key \"rev\""),
        ("slug = \"n9\"\n[subject]\nkey = \"2026-014\"\nsheet = \"invoices\"\nsource = \"crm\"\n", "every target of this field is in this tree"),
    ] {
        let issues = refused(transact(&fx.git, &[Op::Upsert("notes", bad.into())]));
        assert!(issues[0].message.contains(needle), "{needle}: {}", issues[0].message);
        assert_eq!(issues[0].path, vec!["subject".to_string()]);
    }
}

#[test]
fn a_list_and_any_local_sheet_and_deleting_a_target_in_use() {
    let (fx, _) = setup();
    let note = "slug = \"n1\"\n\n[[related]]\nkey = \"2026-014\"\nsheet = \"invoices\"\n\n[[related]]\nkey = \"E-7\"\nsheet = \"estimates\"\n";
    assert!(transact(&fx.git, &[Op::Upsert("notes", note.into())]).unwrap().is_some());
    let bad = "slug = \"n3\"\n\n[[related]]\nkey = \"x\"\nsheet = \"nosuch\"\n";
    let issues = refused(transact(&fx.git, &[Op::Upsert("notes", bad.into())]));
    assert!(issues[0].message.contains("there is no sheet \"nosuch\""), "{}", issues[0].message);
    let issues = refused(transact(&fx.git, &[Op::Delete("estimates", "E-7")]));
    assert_eq!(issues[0].record.as_deref(), Some("n1"));
    assert_eq!(issues[0].path, vec!["related".to_string(), "1".to_string()]);
}

#[test]
fn each_form_stores_only_what_the_declaration_leaves_open_and_round_trips() {
    let (fx, crm1) = setup();
    let erp1 = raw(&fx.repo, None, &[], &[(".gitsheets/items.toml", Some(ITEMS)), ("items/i1.toml", Some("id = \"i1\"\n"))], "erp\n");
    holo_repo::update_ref(&fx.repo, "refs/heads/mirror/erp", erp1, None).unwrap();
    let r = transact_with(
        &fx.git,
        reconcile(&[("crm", None), ("erp", Some("refs/heads/mirror/erp"))]),
        &[],
    )
    .unwrap();
    assert_eq!(parents_of(&fx.repo, commit_of(&r)).len(), 3);
    // Every part given, inline and out of order: each field keeps only what
    // its declaration leaves open.
    let given = "slug = \"d1\"\naccount = { source = \"crm\", sheet = \"accounts\", key = \"a1\" }\ncontacts = [{ source = \"crm\", sheet = \"contacts\", key = \"p1\" }, { sheet = \"accounts\", key = \"a2\" }]\nlinks = [{ source = \"erp\", sheet = \"items\", key = \"i1\" }, { source = \"crm\", sheet = \"accounts\", key = \"a1\" }, { sheet = \"invoices\", key = \"2026-014\" }]\n";
    let c = commit_of(&transact_with(&fx.git, opts(), &[Op::Upsert("deals", given.into())]).unwrap());
    let stored = blob(&fx, c, "deals/d1.toml");
    assert_eq!(
        stored,
        "account = \"a1\"\nslug = \"d1\"\n\n[[contacts]]\nkey = \"p1\"\nsheet = \"contacts\"\n\n[[contacts]]\nkey = \"a2\"\nsheet = \"accounts\"\n\n[[links]]\nkey = \"i1\"\nsheet = \"items\"\nsource = \"erp\"\n\n[[links]]\nkey = \"a1\"\nsheet = \"accounts\"\nsource = \"crm\"\n\n[[links]]\nkey = \"2026-014\"\nsheet = \"invoices\"\n"
    );
    // Stable: parse + serialize is the identity, and writing it again changes nothing.
    assert_eq!(canonical::serialize(&canonical::parse(&stored).unwrap()).unwrap(), stored);
    assert!(transact(&fx.git, &[Op::Upsert("deals", stored.clone())]).unwrap().is_none());
    // Single values of each form.
    let single = "slug = \"d2\"\naccount = \"a2\"\n[contacts]\nkey = \"p1\"\nsheet = \"contacts\"\n[links]\nkey = \"i1\"\nsheet = \"items\"\nsource = \"erp\"\n";
    let c2 = commit_of(&transact_with(&fx.git, opts(), &[Op::Upsert("deals", single.into())]).unwrap());
    let s2 = blob(&fx, c2, "deals/d2.toml");
    assert_eq!(canonical::serialize(&canonical::parse(&s2).unwrap()).unwrap(), s2);
    // A fixed part that does not match is refused, not normalized away.
    for (bad, needle) in [
        ("slug = \"d3\"\naccount = { source = \"erp\", sheet = \"accounts\", key = \"a1\" }\n", "names one fixed target (crm:accounts)"),
        ("slug = \"d4\"\n[contacts]\nkey = \"p1\"\nsheet = \"contacts\"\nsource = \"erp\"\n", "every target of this field is in source \"crm\""),
        ("slug = \"d5\"\n[links]\nkey = \"i9\"\nsheet = \"items\"\n", "names a items record, which this field does not allow"),
    ] {
        let issues = refused(transact(&fx.git, &[Op::Upsert("deals", bad.into())]));
        assert!(issues[0].message.contains(needle), "{needle}: {}", issues[0].message);
    }
    // Reading returns the full target whatever the record stores.
    let ctx = tctx(&fx.repo);
    let mut tree = fx.tree_at(c2);
    let sheet = Sheet::open(&ctx, &mut tree, "deals", ".gitsheets/deals.toml", ".", "").unwrap();
    let f = follow(&ctx, &mut tree, &sheet, ".", "d2", "contacts", &mut Pins::at(Some(c2))).unwrap();
    assert_eq!((f[0].source.as_deref(), f[0].sheet.as_str(), f[0].key.as_str()), (Some("crm"), "contacts", "p1"));
    let _ = crm1;
}

#[test]
fn widening_and_narrowing_a_declaration_need_the_records_rewritten_in_the_same_commit() {
    let (fx, _) = setup();
    let erp1 = raw(&fx.repo, None, &[], &[(".gitsheets/items.toml", Some(ITEMS)), ("items/i1.toml", Some("id = \"i1\"\n"))], "erp\n");
    holo_repo::update_ref(&fx.repo, "refs/heads/mirror/erp", erp1, None).unwrap();
    transact_with(&fx.git, reconcile(&[("crm", None), ("erp", Some("refs/heads/mirror/erp"))]), &[Op::Upsert("deals", deal("d1", "a1"))]).unwrap();
    let before = fx.head();

    // Widen `account` from crm:accounts to two sources.
    let wide = DEALS.replace("reference = { source = 'crm', sheet = 'accounts' }", "reference = { targets = ['crm:accounts', 'erp:items'] }");
    let issues = refused(transact(&fx.git, &[Op::RawWrite(".gitsheets/deals.toml", &wide)]));
    assert_eq!(issues[0].record.as_deref(), Some("d1"));
    assert!(issues[0].message.contains("previous declaration"), "{}", issues[0].message);
    assert!(issues[0].message.contains("migrate-references"), "{}", issues[0].message);
    assert_eq!(fx.head(), before);
    let c = commit_of(&transact_with(&fx.git, opts(), &[Op::RawWrite(".gitsheets/deals.toml", &wide), Op::Migrate("deals")]).unwrap());
    assert_eq!(blob(&fx, c, "deals/d1.toml"), "slug = \"d1\"\n\n[account]\nkey = \"a1\"\nsheet = \"accounts\"\nsource = \"crm\"\n");
    assert!(check_sheet(&fx, c, "deals").is_empty());

    // Narrow it back to one sheet of crm: the source becomes implied again.
    let narrow = wide.replace("reference = { targets = ['crm:accounts', 'erp:items'] }", "reference = { targets = ['crm:*'] }");
    refused(transact(&fx.git, &[Op::RawWrite(".gitsheets/deals.toml", &narrow)]));
    let c = commit_of(&transact_with(&fx.git, opts(), &[Op::RawWrite(".gitsheets/deals.toml", &narrow), Op::Migrate("deals")]).unwrap());
    assert_eq!(blob(&fx, c, "deals/d1.toml"), "slug = \"d1\"\n\n[account]\nkey = \"a1\"\nsheet = \"accounts\"\n");
    // And all the way back to the one-target form: a bare key.
    let c = commit_of(&transact_with(&fx.git, opts(), &[Op::RawWrite(".gitsheets/deals.toml", DEALS), Op::Migrate("deals")]).unwrap());
    assert_eq!(blob(&fx, c, "deals/d1.toml"), "account = \"a1\"\nslug = \"d1\"\n");
}

// ── reconcile ────────────────────────────────────────────────────────────────

#[test]
fn reconcile_by_name_resolves_the_declared_ref_and_records_parent_and_trailer() {
    let (fx, crm1) = setup();
    let before = fx.head();
    let r = transact_with(&fx.git, reconcile(&[("crm", None)]), &[Op::Upsert("deals", deal("d1", "a1"))]).unwrap();
    let c = commit_of(&r);
    assert_eq!(parents_of(&fx.repo, c), vec![before, crm1]);
    let info = crate::history::commit_info(&fx.repo, &c.to_string()).unwrap();
    assert_eq!(info.trailers, vec![("Reconciled".to_string(), format!("crm={crm1}"))]);
    assert_eq!(r.reconciled, vec![("crm".to_string(), crm1.to_string())]);
    // The source file is untouched; nothing of the source is merged in.
    assert_eq!(blob(&fx, c, ".gitsheets/sources/crm.toml"), src::render_source(Some("CRM mirror"), CRM_REF).unwrap());
    let ctx = tctx(&fx.repo);
    let mut tree = fx.tree_at(c);
    assert!(record::tree_entry_hash(&ctx, &mut tree, "accounts/a1.toml").unwrap().is_none());
    let rep = report(&fx, c);
    assert!(rep.problems.is_empty(), "{:?}", rep.problems);
    assert_eq!(rep.sources[0].commit.as_deref(), Some(crm1.to_string().as_str()));
    // A reconcile with no record changes commits: the parent and trailer are the record.
    let crm2 = fx.mirror(&[("accounts/a3.toml", Some(&account("a3")))]);
    let r = transact_with(&fx.git, reconcile(&[("crm", None)]), &[]).unwrap();
    assert_eq!(parents_of(&fx.repo, commit_of(&r))[1], crm2);
    // Already there: nothing to commit.
    assert!(transact_with(&fx.git, reconcile(&[("crm", None)]), &[]).unwrap().commit_hash.is_none());
}

#[test]
fn an_undeclared_source_and_declaring_one_by_reconciling() {
    let (fx, crm1) = setup();
    // Not reconciled yet: unresolved, with the reason.
    let issues = refused(transact(&fx.git, &[Op::Upsert("deals", deal("d1", "a1"))]));
    assert!(issues[0].message.contains("has not been reconciled"), "{}", issues[0].message);
    let r = issues[0].reference.as_ref().unwrap();
    assert_eq!((r.target.as_str(), r.target_source.as_deref()), ("accounts", Some("crm")));
    // An undeclared source: reconcile <name> alone is refused; <name>=<ref> declares it.
    let erp1 = raw(&fx.repo, None, &[], &[(".gitsheets/items.toml", Some(ITEMS)), ("items/i1.toml", Some("id = \"i1\"\n"))], "erp\n");
    holo_repo::update_ref(&fx.repo, "refs/heads/mirror/erp", erp1, None).unwrap();
    let err = Transaction::begin(&fx.git, reconcile(&[("erp", None)])).err().unwrap();
    assert_eq!(err.code(), "reconcile_invalid");
    assert!(err.message().contains("is not declared"), "{}", err.message());
    let err = Transaction::begin(&fx.git, reconcile(&[("erp", Some("mirror/erp"))])).err().unwrap();
    assert!(err.message().contains("full ref name"), "{}", err.message());
    let c = commit_of(&transact_with(&fx.git, reconcile(&[("erp", Some("refs/heads/mirror/erp"))]), &[]).unwrap());
    assert_eq!(blob(&fx, c, ".gitsheets/sources/erp.toml"), "[source]\nref = \"refs/heads/mirror/erp\"\n");
    assert_eq!(parents_of(&fx.repo, c)[1], erp1);
    let _ = crm1;
}

#[test]
fn an_explicit_commit_must_be_reachable_from_the_declared_ref() {
    let (fx, crm1) = setup();
    let crm2 = fx.mirror(&[("accounts/a3.toml", Some(&account("a3")))]);
    // An ancestor of the declared ref: fine (a reconcile back in time too).
    let c = commit_of(&transact_with(&fx.git, reconcile_to("crm", crm2), &[]).unwrap());
    assert_eq!(parents_of(&fx.repo, c)[1], crm2);
    let c = commit_of(&transact_with(&fx.git, reconcile_to("crm", crm1), &[]).unwrap());
    assert_eq!(parents_of(&fx.repo, c)[1], crm1);
    // Off the channel: refused.
    let stray = raw(&fx.repo, None, &[], &[(".gitsheets/accounts.toml", Some(ACCOUNTS))], "stray\n");
    let err = Transaction::begin(&fx.git, reconcile_to("crm", stray)).err().unwrap();
    assert_eq!(err.code(), "reconcile_invalid");
    assert!(err.message().contains("not reachable from the source's declared ref"), "{}", err.message());
}

#[test]
fn a_tag_or_commit_declaration_is_a_frozen_import() {
    // A tag.
    let (fx, crm1) = setup();
    fx.repo.reference("refs/tags/crm-2026", crm1, gix::refs::transaction::PreviousValue::Any, "tag").unwrap();
    let decl = src::render_source(None, "refs/tags/crm-2026").unwrap();
    transact(&fx.git, &[Op::RawWrite(".gitsheets/sources/crm.toml", &decl)]).unwrap();
    let c = commit_of(&transact_with(&fx.git, reconcile(&[("crm", None)]), &[]).unwrap());
    assert_eq!(parents_of(&fx.repo, c)[1], crm1);
    fx.mirror(&[("accounts/a9.toml", Some(&account("a9")))]);
    assert!(transact_with(&fx.git, reconcile(&[("crm", None)]), &[]).unwrap().commit_hash.is_none());
    // A full commit id.
    let (fx, crm1) = setup();
    let decl = src::render_source(None, &crm1.to_string()).unwrap();
    transact(&fx.git, &[Op::RawWrite(".gitsheets/sources/crm.toml", &decl)]).unwrap();
    let c = commit_of(&transact_with(&fx.git, reconcile(&[("crm", None)]), &[]).unwrap());
    assert_eq!(parents_of(&fx.repo, c)[1], crm1);
    fx.mirror(&[("accounts/a9.toml", Some(&account("a9")))]);
    assert!(transact_with(&fx.git, reconcile(&[("crm", None)]), &[]).unwrap().commit_hash.is_none());
    // The frozen commit is still checked: a record it lacks is unresolved.
    let issues = refused(transact(&fx.git, &[Op::Upsert("deals", deal("d9", "a9"))]));
    assert!(issues[0].message.contains("matches no crm:accounts record"), "{}", issues[0].message);
}

#[test]
fn a_declared_branch_resolves_through_its_remote_tracking_ref() {
    let (fx, crm1) = setup();
    fx.repo.reference("refs/remotes/origin/mirror/crm", crm1, gix::refs::transaction::PreviousValue::Any, "fetch").unwrap();
    fx.repo.find_reference(CRM_REF).unwrap().delete().unwrap();
    assert_eq!(src::resolve_declared_ref(&fx.repo, CRM_REF).unwrap(), Some(crm1));
    let c = commit_of(&transact_with(&fx.git, reconcile(&[("crm", None)]), &[]).unwrap());
    assert_eq!(parents_of(&fx.repo, c)[1], crm1);
}

#[test]
fn a_record_added_upstream_resolves_only_after_a_reconcile() {
    let (fx, crm1) = setup();
    transact_with(&fx.git, reconcile(&[("crm", None)]), &[]).unwrap();
    fx.mirror(&[("accounts/a3.toml", Some(&account("a3")))]);
    let issues = refused(transact(&fx.git, &[Op::Upsert("deals", deal("d3", "a3"))]));
    let note = format!("at the reconciled commit {}", &crm1.to_string()[..7]);
    assert!(issues[0].message.contains(&note), "{}", issues[0].message);
    assert!(transact_with(&fx.git, reconcile(&[("crm", None)]), &[Op::Upsert("deals", deal("d3", "a3"))]).unwrap().commit_hash.is_some());
}

#[test]
fn an_upstream_deletion_refuses_the_reconcile_unless_fixed_or_allowed() {
    let (fx, _) = setup();
    let first = commit_of(
        &transact_with(&fx.git, reconcile(&[("crm", None)]), &[Op::Upsert("deals", deal("d1", "a1")), Op::Upsert("deals", deal("d2", "a2"))]).unwrap(),
    );
    fx.mirror(&[("accounts/a1.toml", None)]);
    let before = fx.head();
    let issues = refused(transact_with(&fx.git, reconcile(&[("crm", None)]), &[]));
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].record.as_deref(), Some("d1"));
    assert!(issues[0].message.contains("is gone at the commit source \"crm\" is reconciled to now"), "{}", issues[0].message);
    assert_eq!(fx.head(), before);
    // Fixed in the same reconcile.
    assert!(transact_with(&fx.git, reconcile(&[("crm", None)]), &[Op::Delete("deals", "d1")]).is_ok());
    // Or, on another line of history, landed with allow_unresolved.
    let (fx, _) = setup();
    let first2 = commit_of(&transact_with(&fx.git, reconcile(&[("crm", None)]), &[Op::Upsert("deals", deal("d1", "a1"))]).unwrap());
    fx.mirror(&[("accounts/a1.toml", None)]);
    let mut o = reconcile(&[("crm", None)]);
    o.allow_unresolved = true;
    refused(transact_with(&fx.git, o.clone(), &[Op::Upsert("deals", deal("d9", "a1"))]));
    let r = transact_with(&fx.git, o, &[]).unwrap();
    assert_eq!(r.issues.iter().map(|i| i.record.clone().unwrap()).collect::<Vec<_>>(), vec!["d1"]);
    // History replay: now dangling, but the earlier commit is clean against its own reconcile.
    assert_eq!(check_sheet(&fx, fx.head(), "deals").len(), 1);
    assert!(check_sheet(&fx, first2, "deals").is_empty());
    let _ = first;
}

#[test]
fn the_nearest_reconcile_is_the_first_on_the_first_parent_chain() {
    let (fx, crm1) = setup();
    let c1 = commit_of(&transact_with(&fx.git, reconcile(&[("crm", None)]), &[Op::Upsert("deals", deal("d1", "a1"))]).unwrap());
    let crm2 = fx.mirror(&[("accounts/a3.toml", Some(&account("a3")))]);
    let c2 = commit_of(&transact_with(&fx.git, reconcile(&[("crm", None)]), &[Op::Upsert("deals", deal("d3", "a3"))]).unwrap());
    // Later ordinary commits leave it where it is.
    let c3 = commit_of(&transact_with(&fx.git, opts(), &[Op::Upsert("deals", deal("d4", "a2"))]).unwrap());
    let mut p = Pins::at(Some(c3));
    assert_eq!(p.get(&fx.repo, "crm").unwrap(), src::Pin::At(crm2));
    assert_eq!(Pins::at(Some(c1)).get(&fx.repo, "crm").unwrap(), src::Pin::At(crm1));
    assert_eq!(Pins::at(Some(c2)).get(&fx.repo, "crm").unwrap(), src::Pin::At(crm2));
    assert!(check_sheet(&fx, c1, "deals").is_empty());
    assert!(check_sheet(&fx, c3, "deals").is_empty());
}

#[test]
fn hand_written_reconciled_trailers_are_refused() {
    let (fx, crm1) = setup();
    let mut o = opts();
    o.trailers = vec![("Reconciled".into(), format!("crm={crm1}"))];
    assert_eq!(Transaction::begin(&fx.git, o).err().unwrap().code(), "reconcile_invalid");
}

#[test]
fn malformed_reconcile_options_are_refused_at_open() {
    let (fx, crm1) = setup();
    for (pairs, code) in [
        (vec![("bad name", None)], "reconcile_invalid"),
        (vec![("crm", None), ("crm", None)], "reconcile_invalid"),
        (vec![("crm", Some("refs/heads/nope".to_string()))], "parent_not_found"),
    ] {
        let o = TransactionOptions {
            reconcile: pairs.iter().map(|(n, c): &(&str, Option<String>)| (n.to_string(), c.clone())).collect(),
            ..opts()
        };
        let err = Transaction::begin(&fx.git, o).err().expect("refused");
        assert_eq!(err.code(), code, "{pairs:?}: {err}");
    }
    let o = TransactionOptions {
        orphan: true,
        branch: Some("fresh".into()),
        reconcile: vec![("crm".into(), Some(crm1.to_string()))],
        ..opts()
    };
    assert_eq!(Transaction::begin(&fx.git, o).err().unwrap().code(), "reconcile_invalid");
}

#[test]
fn changing_the_declared_ref_to_an_unrelated_history_checks_the_next_reconcile() {
    let (fx, _) = setup();
    transact_with(&fx.git, reconcile(&[("crm", None)]), &[Op::Upsert("deals", deal("d1", "a1"))]).unwrap();
    let other = raw(&fx.repo, None, &[], &[(".gitsheets/accounts.toml", Some(ACCOUNTS)), ("accounts/a2.toml", Some(&account("a2")))], "other\n");
    holo_repo::update_ref(&fx.repo, "refs/heads/other/crm", other, None).unwrap();
    // An ordinary edit: nothing is resolved, nothing moves.
    let decl = src::render_source(None, "refs/heads/other/crm").unwrap();
    assert!(transact(&fx.git, &[Op::RawWrite(".gitsheets/sources/crm.toml", &decl)]).unwrap().is_some());
    assert!(check_sheet(&fx, fx.head(), "deals").is_empty(), "still resolves through the last reconcile");
    // The next reconcile follows the new ref, and the stranded reference surfaces.
    let issues = refused(transact_with(&fx.git, reconcile(&[("crm", None)]), &[]));
    assert_eq!(issues[0].record.as_deref(), Some("d1"));
}

#[test]
fn one_reconcile_moves_several_sources() {
    let (fx, crm1) = setup();
    let erp1 = raw(&fx.repo, None, &[], &[(".gitsheets/items.toml", Some(ITEMS)), ("items/i1.toml", Some("id = \"i1\"\n"))], "erp\n");
    holo_repo::update_ref(&fx.repo, "refs/heads/mirror/erp", erp1, None).unwrap();
    let before = fx.head();
    let links = "account = \"a1\"\nslug = \"d1\"\n\n[[links]]\nkey = \"i1\"\nsheet = \"items\"\nsource = \"erp\"\n\n[[links]]\nkey = \"p1\"\nsheet = \"contacts\"\nsource = \"crm\"\n";
    let r = transact_with(&fx.git, reconcile(&[("crm", None), ("erp", Some("refs/heads/mirror/erp"))]), &[Op::Upsert("deals", links.into())]).unwrap();
    let c = commit_of(&r);
    assert_eq!(parents_of(&fx.repo, c), vec![before, crm1, erp1]);
    let info = crate::history::commit_info(&fx.repo, &c.to_string()).unwrap();
    assert_eq!(
        info.trailers,
        vec![("Reconciled".to_string(), format!("crm={crm1}")), ("Reconciled".to_string(), format!("erp={erp1}"))]
    );
    assert!(report(&fx, c).problems.is_empty());
}

// ── merges ───────────────────────────────────────────────────────────────────

fn merge(fx: &Fx, theirs: &str, commit: bool) -> Result<crate::merge::MergeResult> {
    crate::merge::merge_sheets(
        &fx.repo,
        &crate::merge::MergeOptions {
            ours: "refs/heads/main".into(),
            theirs: theirs.into(),
            commit,
            fast_forward: true,
            time_seconds: 1_700_000_100,
            author: Some(Author { name: "Jane".into(), email: "jane@example.org".into() }),
            open_root: ".".into(),
            prefer: crate::merge::Prefer::Fail,
            message: None,
            trailers: Vec::new(),
            committer: None,
            offset_minutes: 0,
        },
    )
}

#[test]
fn a_merge_takes_the_later_reconcile_and_rechecks_references() {
    let (fx, _) = setup();
    transact_with(&fx.git, reconcile(&[("crm", None)]), &[Op::Upsert("deals", deal("d1", "a1"))]).unwrap();
    let fork = fx.head();
    // ours: an ordinary commit. theirs (a feature branch): reconciles later.
    transact_with(&fx.git, opts(), &[Op::Upsert("deals", deal("d2", "a2"))]).unwrap();
    holo_repo::update_ref(&fx.repo, "refs/heads/feature", fork, None).unwrap();
    let crm2 = fx.mirror(&[("accounts/a3.toml", Some(&account("a3")))]);
    let mut o = reconcile(&[("crm", None)]);
    o.parent = Some("refs/heads/feature".into());
    transact_with(&fx.git, o, &[Op::Upsert("deals", deal("d3", "a3"))]).unwrap();
    let m = merge(&fx, "refs/heads/feature", true).unwrap();
    let mc = record::parse_object_id(m.commit.as_ref().unwrap()).unwrap();
    let info = crate::history::commit_info(&fx.repo, &mc.to_string()).unwrap();
    assert_eq!(info.trailers, vec![("Reconciled".to_string(), format!("crm={crm2}"))]);
    assert_eq!(Pins::at(Some(mc)).get(&fx.repo, "crm").unwrap(), src::Pin::At(crm2));
    assert!(report(&fx, mc).problems.is_empty(), "{:?}", report(&fx, mc).problems);
    assert!(check_sheet(&fx, mc, "deals").is_empty());

    // Both sides moved it, and the later commit lost a record ours references.
    let base = fx.head();
    holo_repo::update_ref(&fx.repo, "refs/heads/feature2", base, None).unwrap();
    let crm3 = fx.mirror(&[("people/p2.toml", Some("id = \"p2\"\n"))]);
    transact_with(&fx.git, reconcile_to("crm", crm3), &[]).unwrap();
    let crm4 = fx.mirror(&[("accounts/a2.toml", None)]);
    let mut o = reconcile_to("crm", crm4);
    o.parent = Some("refs/heads/feature2".into());
    o.allow_unresolved = true;
    transact_with(&fx.git, o, &[Op::Delete("deals", "d2")]).unwrap_or_else(|e| panic!("{e}"));
    // ours still has d2 (it was deleted only on feature2): fine, d2 gone in merged tree.
    let m = merge(&fx, "refs/heads/feature2", false).unwrap();
    assert!(m.issues.is_empty(), "{:?}", m.issues);
}

#[test]
fn a_merge_of_two_rewritten_mirror_histories_is_refused() {
    let (fx, _) = setup();
    transact_with(&fx.git, reconcile(&[("crm", None)]), &[]).unwrap();
    let fork = fx.head();
    let a = fx.mirror(&[("accounts/a3.toml", Some(&account("a3")))]);
    transact_with(&fx.git, reconcile_to("crm", a), &[]).unwrap();
    // A rewritten mirror: a sibling of a, reachable from a re-pointed ref.
    let crm1 = parents_of(&fx.repo, a)[0];
    let b = raw(&fx.repo, Some(crm1), &[], &[("accounts/a4.toml", Some(&account("a4")))], "rewritten\n");
    holo_repo::update_ref(&fx.repo, CRM_REF, b, Some(a)).unwrap();
    holo_repo::update_ref(&fx.repo, "refs/heads/feature", fork, None).unwrap();
    let mut o = reconcile(&[("crm", None)]);
    o.parent = Some("refs/heads/feature".into());
    transact_with(&fx.git, o, &[]).unwrap();
    let err = merge(&fx, "refs/heads/feature", true).unwrap_err();
    assert_eq!(err.code(), "not_an_ancestor", "{err}");
    assert!(err.message().contains("neither is an ancestor of the other"), "{}", err.message());
}

// ── the commit check ─────────────────────────────────────────────────────────

#[test]
fn the_commit_check_reports_each_disagreement() {
    let (fx, _) = setup();
    let ok = commit_of(&transact_with(&fx.git, reconcile(&[("crm", None)]), &[]).unwrap());
    let crm2 = fx.mirror(&[("accounts/a3.toml", Some(&account("a3")))]);
    let pair = |s: &str| ("crm".to_string(), s.to_string());
    // A trailer naming a commit that is not a parent.
    let msg = format!("x\n\nReconciled: crm={crm2}\n");
    let c = raw(&fx.repo, Some(ok), &[], &[], &msg);
    assert_eq!(codes(&report(&fx, c)), vec![pair("not-a-parent")]);
    // Parent and trailer: agreement (a plain-git reconcile is still a reconcile).
    let c = raw(&fx.repo, Some(ok), &[crm2], &[], &msg);
    assert!(report(&fx, c).problems.is_empty());
    // A malformed trailer, and one for an undeclared source.
    let c = raw(&fx.repo, Some(ok), &[crm2], &[], &format!("x\n\nReconciled: crm=nope\nReconciled: erp={crm2}\n"));
    assert_eq!(codes(&report(&fx, c)), vec![pair("invalid"), ("erp".to_string(), "undeclared".to_string())]);
    // A plain git merge that drops a later reconcile from its other parent.
    let later = raw(&fx.repo, Some(ok), &[crm2], &[], &msg);
    let side = raw(&fx.repo, Some(ok), &[], &[("x.txt", Some("x"))], "side\n");
    let dropped = raw(&fx.repo, Some(side), &[later], &[], "plain merge\n");
    assert_eq!(codes(&report(&fx, dropped)), vec![pair("unrecorded")]);
}

// ── shallow clones ───────────────────────────────────────────────────────────

fn git(dir: &std::path::Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

/// A shallow clone of `fx`'s main branch at `depth`.
fn shallow_clone(fx: &Fx, depth: usize) -> (tempfile::TempDir, String) {
    let into = tempfile::tempdir().unwrap();
    let url = format!("file://{}", fx.dir.path().display());
    let out = std::process::Command::new("git")
        .args(["clone", "-q", "--no-checkout", "--single-branch", "--branch", "main", "--depth", &depth.to_string(), &url])
        .arg(into.path().join("c"))
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    git(&into.path().join("c"), &["config", "user.name", "Jane"]);
    git(&into.path().join("c"), &["config", "user.email", "jane@example.org"]);
    let gd = into.path().join("c/.git").to_string_lossy().into_owned();
    (into, gd)
}

/// main: reconcile R (deals d1 → crm a1, notes n1 → invoices), then `after`
/// ordinary commits.
fn shallow_fixture(after: usize) -> Fx {
    let (fx, _) = setup();
    transact_with(
        &fx.git,
        reconcile(&[("crm", None)]),
        &[Op::Upsert("deals", deal("d1", "a1")), Op::Upsert("notes", "slug = \"n1\"\n[subject]\nkey = \"2026-014\"\nsheet = \"invoices\"\n".into())],
    )
    .unwrap();
    for i in 0..after {
        let path = format!("misc/{i}.txt");
        transact_with(&fx.git, opts(), &[Op::RawWrite(&path, "x")]).unwrap();
    }
    fx
}

fn expect_code<T: std::fmt::Debug>(r: Result<T>, code: &str) -> Error {
    let e = r.expect_err("needs the source");
    assert_eq!(e.code(), code, "{e}");
    e
}

#[test]
fn a_shallow_clone_works_until_a_source_is_needed() {
    // Depth 3 with the reconcile 4 commits back: the walk is cut short.
    let fx = shallow_fixture(4);
    let (_d, gd) = shallow_clone(&fx, 3);
    let repo = record::open_repo(&gd).unwrap();
    assert!(repo.is_shallow());

    // Succeed: a write with no source reference; a same-tree reference;
    // rewriting a record whose source reference did not change, also under a
    // new path; deleting a same-tree target nothing references.
    assert!(transact(&gd, &[Op::Upsert("estimates", "number = \"E-8\"\n".into())]).unwrap().is_some());
    assert!(transact(&gd, &[Op::Upsert("notes", "slug = \"n2\"\n[subject]\nkey = \"E-8\"\nsheet = \"estimates\"\n".into())]).unwrap().is_some());
    assert!(transact(&gd, &[Op::Upsert("deals", "account = \"a1\"\nslug = \"d1\"\nstage = \"won\"\n".into())]).unwrap().is_some());
    assert!(transact(&gd, &[Op::Delete("deals", "d1"), Op::Upsert("deals", "account = \"a1\"\nslug = \"d1-renamed\"\nstage = \"won\"\n".into())]).unwrap().is_some());
    let head = holo_repo::resolve_ref(&repo, "refs/heads/main").unwrap().unwrap();
    let issues = refused(transact(&gd, &[Op::Delete("invoices", "2026-014")]));
    assert_eq!(issues[0].record.as_deref(), Some("n1"), "a same-tree target in use is still guarded");

    // Fail, naming the source and the fix: a new source reference, a
    // whole-sheet check, follow and usage on the source, reconcile.
    let e = expect_code(transact(&gd, &[Op::Upsert("deals", deal("d5", "a2"))]), "source_history_incomplete");
    assert!(e.message().contains("source \"crm\"") && e.message().contains("--deepen"), "{}", e.message());
    expect_code(check_sheet_at(&repo, head, "deals"), "source_history_incomplete");
    // A config change to the referring sheet rechecks it whole: it needs the source.
    let changed = format!("{DEALS}\n# reviewed\n");
    expect_code(transact(&gd, &[Op::RawWrite(".gitsheets/deals.toml", &changed)]), "source_history_incomplete");
    let ctx = tctx(&repo);
    let mut tree = holo_repo::create_tree_from_ref(&repo, &head.to_string()).unwrap();
    let sheet = Sheet::open(&ctx, &mut tree, "deals", ".gitsheets/deals.toml", ".", "").unwrap();
    expect_code(follow(&ctx, &mut tree, &sheet, ".", "d1-renamed", "account", &mut Pins::at(Some(head))), "source_history_incomplete");
    expect_code(usage(&ctx, &mut tree, ".", Some("crm"), "accounts", &mut Pins::at(Some(head))), "source_history_incomplete");
    // Same-tree reads still answer.
    assert!(read_reference(&ctx, &mut tree, ".", None, "invoices", "2026-014", &mut Pins::at(Some(head))).unwrap().is_some());
    assert!(check_sheet_at(&repo, head, "notes").unwrap().is_empty());
    // Reconcile: the declared ref is not fetched; once it is, the walk to
    // the current reconcile is cut short.
    let e = expect_code(Transaction::begin(&gd, reconcile(&[("crm", None)])).map(|t| t.discard()), "reconcile_invalid");
    assert!(e.message().contains("resolves to no commit here; fetch it"), "{}", e.message());
    let clone_dir = std::path::Path::new(&gd).parent().unwrap().to_path_buf();
    git(&clone_dir, &["fetch", "-q", "--depth", "1", "origin", "+refs/heads/mirror/crm:refs/remotes/origin/mirror/crm"]);
    expect_code(Transaction::begin(&gd, reconcile(&[("crm", None)])).map(|t| t.discard()), "source_history_incomplete");
    // A deepen that reaches the reconcile fixes it.
    git(&clone_dir, &["fetch", "-q", "--deepen", "10", "origin", "main"]);
    assert!(check_sheet_at(&record::open_repo(&gd).unwrap(), head, "deals").unwrap().is_empty());
}

#[test]
fn a_shallow_clone_that_has_the_reconcile_but_not_the_source_names_the_commit_to_fetch() {
    let fx = shallow_fixture(0);
    let crm1 = holo_repo::resolve_ref(&fx.repo, CRM_REF).unwrap().unwrap();
    let (_d, gd) = shallow_clone(&fx, 1);
    let repo = record::open_repo(&gd).unwrap();
    let head = holo_repo::resolve_ref(&repo, "refs/heads/main").unwrap().unwrap();
    let e = expect_code(check_sheet_at(&repo, head, "deals"), "source_objects_missing");
    assert!(e.message().contains(&crm1.to_string()) && e.message().contains("git fetch"), "{}", e.message());
    // A write that changes no source reference still commits.
    assert!(transact(&gd, &[Op::Upsert("deals", "account = \"a1\"\nslug = \"d1\"\nstage = \"lost\"\n".into())]).unwrap().is_some());
    expect_code(transact(&gd, &[Op::Upsert("deals", deal("d5", "a2"))]), "source_objects_missing");
}

#[test]
fn a_tree_alone_cannot_resolve_a_source() {
    let (fx, _) = setup();
    transact_with(&fx.git, reconcile(&[("crm", None)]), &[Op::Upsert("deals", deal("d1", "a1"))]).unwrap();
    let ctx = tctx(&fx.repo);
    let mut tree = fx.tree_at(fx.head());
    let s = Sheet::open(&ctx, &mut tree, "deals", ".gitsheets/deals.toml", ".", "").unwrap();
    expect_code(check_records(&ctx, &mut tree, &s, ".", &mut Pins::at(None)), "source_history_incomplete");
}

// ── reading through, and usage ───────────────────────────────────────────────

#[test]
fn follow_read_reference_and_usage() {
    let (fx, _) = setup();
    fx.mirror(&[("accounts/a3.toml", Some(&account("a3")))]);
    let d3 = "account = \"a2\"\nslug = \"d3\"\n\n[[contacts]]\nkey = \"a2\"\nsheet = \"accounts\"\n";
    transact_with(
        &fx.git,
        reconcile(&[("crm", None)]),
        &[Op::Upsert("deals", deal("d1", "a1")), Op::Upsert("deals", deal("d2", "a2")), Op::Upsert("deals", d3.into())],
    )
    .unwrap();
    let head = fx.head();
    let ctx = tctx(&fx.repo);
    let mut tree = fx.tree_at(head);
    let s = Sheet::open(&ctx, &mut tree, "deals", ".gitsheets/deals.toml", ".", "").unwrap();
    let acct = follow(&ctx, &mut tree, &s, ".", "d1", "account", &mut Pins::at(Some(head))).unwrap();
    let Some(Value::Table(rec)) = &acct[0].record else { panic!("{acct:?}") };
    assert_eq!(rec.get("name"), Some(&Value::String("Account a1".into())));
    assert_eq!(follow(&ctx, &mut tree, &s, ".", "nope", "account", &mut Pins::at(Some(head))).unwrap_err().code(), "record_not_found");
    assert!(read_reference(&ctx, &mut tree, ".", Some("crm"), "accounts", "a2", &mut Pins::at(Some(head))).unwrap().is_some());
    assert!(read_reference(&ctx, &mut tree, ".", Some("crm"), "accounts", "a9", &mut Pins::at(Some(head))).unwrap().is_none());
    let u = usage(&ctx, &mut tree, ".", Some("crm"), "accounts", &mut Pins::at(Some(head))).unwrap();
    let counts: Vec<(String, usize)> = u.keys.iter().map(|(k, h)| (k.clone(), h.len())).collect();
    assert_eq!(counts, vec![("a1".into(), 1), ("a2".into(), 3), ("a3".into(), 0)]);
    let holders: Vec<String> = u.keys[1].1.iter().map(|h| format!("{}/{}:{}", h.sheet, h.record, h.path.join("."))).collect();
    assert_eq!(holders, vec!["deals/d2:account", "deals/d3:account", "deals/d3:contacts.0"]);
}

// ── performance ──────────────────────────────────────────────────────────────

fn write_files(dir: &std::path::Path, files: impl Iterator<Item = (String, String)>) {
    for (path, text) in files {
        let p = dir.join(path);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }
}

/// `cargo test --release -p gitsheets-core --lib -- --ignored --nocapture
/// bench_validation_of_100k_source_references`: 100,000 working records,
/// each holding one reference into a 100,000-record source sheet, with the
/// nearest reconcile `GAP` commits behind the working commit. A whole-sheet
/// check, the usage query, and the commit pass for one written record (a new
/// source reference, and an unchanged one). Committed with git and packed,
/// as a clone's objects are.
#[test]
#[ignore]
fn bench_validation_of_100k_source_references() {
    const N: usize = 100_000;
    const GAP: usize = 3_000;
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

    let deals_cfg = "[gitsheet]\nroot = 'deals'\npath = '${{ slug }}'\n\n[gitsheet.fields.account]\nreference = { targets = ['crm:accounts', 'erp:items'] }\n";
    let deal_text = |i: usize, a: usize| format!("slug = \"d{i:06}\"\n\n[account]\nkey = \"a{a:06}\"\nsheet = \"accounts\"\nsource = \"crm\"\n");
    write_files(
        d,
        [
            (".gitsheets/deals.toml".to_string(), deals_cfg.to_string()),
            (".gitsheets/sources/crm.toml".to_string(), src::render_source(None, "refs/heads/mirror").unwrap()),
        ]
        .into_iter(),
    );
    write_files(d, (0..N).map(|i| (format!("deals/d{i:06}.toml"), deal_text(i, i))));
    git(d, &["add", "-A"]);
    let w_tree_hex = git(d, &["write-tree"]);
    let msg = format!("work\n\nReconciled: crm={source_hex}");
    let mut tip = git(d, &["commit-tree", &w_tree_hex, "-p", &source_hex, "-m", &msg]);
    // GAP ordinary commits after the reconcile (same tree; the walk reads
    // only commit objects).
    let mut stream = String::new();
    for i in 0..GAP {
        stream.push_str(&format!("commit refs/heads/main\ncommitter Seed <seed@example.org> 1600000000 +0000\ndata {}\nstep {i:05}\n", 11));
        if i == 0 {
            stream.push_str(&format!("from {tip}\n"));
        }
        stream.push('\n');
    }
    {
        use std::io::Write;
        let mut child = std::process::Command::new("git")
            .arg("-C")
            .arg(d)
            .args(["fast-import", "--quiet"])
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(stream.as_bytes()).unwrap();
        assert!(child.wait().unwrap().success());
    }
    tip = git(d, &["rev-parse", "refs/heads/main"]);
    git(d, &["repack", "-adq"]);
    let setup_time = t0.elapsed();
    let repo = gix::open(d).unwrap();
    let working = record::parse_object_id(&tip).unwrap();
    let w_root = record::parse_object_id(&w_tree_hex).unwrap();

    let fresh = || Context::new(&repo, Box::leak(Box::new(holo_tree::TreeCache::new())));

    let t0 = std::time::Instant::now();
    let mut pins = Pins::at(Some(working));
    assert!(matches!(pins.get(&repo, "crm").unwrap(), src::Pin::At(_)));
    let walk = t0.elapsed();
    let walked = pins.walked();

    let c = fresh();
    let mut tree = holo_repo::create_tree_from_ref(&repo, &working.to_string()).unwrap();
    let sheet = Sheet::open(&c, &mut tree, "deals", ".gitsheets/deals.toml", ".", "").unwrap();
    let t0 = std::time::Instant::now();
    let issues = check_records(&c, &mut tree, &sheet, ".", &mut Pins::at(Some(working))).unwrap();
    let check = t0.elapsed();
    assert!(issues.is_empty(), "{:?}", &issues[..issues.len().min(3)]);

    let c = fresh();
    let mut tree = holo_repo::create_tree_from_ref(&repo, &working.to_string()).unwrap();
    let t0 = std::time::Instant::now();
    let u = usage(&c, &mut tree, ".", Some("crm"), "accounts", &mut Pins::at(Some(working))).unwrap();
    let usage_time = t0.elapsed();
    assert_eq!(u.keys.len(), N);

    let one_pass = |text: &str| {
        let c = fresh();
        let mut t = holo_repo::create_tree_from_ref(&repo, &working.to_string()).unwrap();
        t.write_child(&c, "deals/d000000.toml", text).unwrap();
        let one = t.write(&c).unwrap();
        let t0 = std::time::Instant::now();
        run_pass(&c, Some(w_root), one, ".", &[], &mut Pins::at(Some(working)), &mut Pins::on(Some(working), &[])).unwrap();
        t0.elapsed()
    };
    let pass_new = one_pass(&deal_text(0, 1));
    let pass_same = one_pass(&deal_text(0, 0).replace("slug = \"d000000\"\n", "slug = \"d000000\"\nstage = \"won\"\n"));

    println!(
        "100k source-qualified references, nearest reconcile {GAP} commits back (fixture {setup_time:.2?}): walk to it {walk:.2?} ({walked} commits), checkRecords {check:.2?}, usage {usage_time:.2?}, commit pass for one written record: new source reference {pass_new:.2?}, unchanged source reference {pass_same:.2?}"
    );
}
