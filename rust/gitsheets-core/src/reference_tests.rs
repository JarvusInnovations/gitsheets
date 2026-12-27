//! Reference tests (`specs/behaviors/references.md`): open-time rules, the
//! commit-time pass, and the whole-sheet check.

use super::*;
use crate::transaction::{build_signature, Author, Transaction, TransactionOptions};
use holo_tree::repo as holo_repo;

fn tctx(repo: &gix::Repository) -> Context<'_> {
    Context::new(repo, Box::leak(Box::new(holo_tree::TreeCache::new())))
}

const ORGS: &str = "[gitsheet]\nroot = 'orgs'\npath = '${{ slug }}'\n";
const CATS: &str = "[gitsheet]\nroot = 'cats'\npath = '${{ slug }}'\n";
const PEOPLE: &str = "[gitsheet]\nroot = 'people'\npath = '${{ slug }}'\n\n[gitsheet.fields.mentor]\nreference = { sheet = 'people' }\n";
const DATASETS: &str = "[gitsheet]\nroot = 'datasets'\npath = '${{ slug }}'\n\n[gitsheet.format]\ntype = 'markdown'\nbody = 'notes'\n\n[gitsheet.fields.organization]\nreference = { sheet = 'orgs', field = 'title' }\n\n[gitsheet.fields.category.reference]\nsheet = 'cats'\nfield = 'name'\n\n[gitsheet.fields.maintainer]\nreference = { sheet = 'people' }\n\n[gitsheet.schema]\ntype = 'object'\nrequired = ['slug', 'title']\n";

fn org(slug: &str, title: &str) -> String {
    format!("slug = \"{slug}\"\ntitle = \"{title}\"\n")
}
fn cat(slug: &str, name: &str) -> String {
    format!("name = \"{name}\"\nslug = \"{slug}\"\n")
}
fn ds(slug: &str, org: &str, cats: &[&str]) -> String {
    let cats: Vec<String> = cats.iter().map(|c| format!("\"{c}\"")).collect();
    format!("category = [{}]\norganization = \"{org}\"\nslug = \"{slug}\"\ntitle = \"{slug}\"\n", cats.join(", "))
}
fn ds_file(slug: &str, org: &str, cats: &[&str]) -> String {
    format!("+++\n{}+++\n\nNotes.\n", ds(slug, org, cats))
}

fn sig() -> gix::actor::Signature {
    build_signature(&Author { name: "Seed".into(), email: "seed@x.org".into() }, 1_600_000_000, 0).unwrap()
}

fn raw_commit(repo: &gix::Repository, parent: Option<ObjectId>, files: &[(&str, Option<&str>)]) -> ObjectId {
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
    let parents: Vec<ObjectId> = parent.into_iter().collect();
    holo_repo::commit_tree(repo, hash, &parents, "raw\n", Some(sig()), Some(sig())).unwrap()
}

/// The catalog: two orgs, two categories, one person, one dataset.
fn base_files() -> Vec<(String, String)> {
    vec![
        (".gitsheets/orgs.toml".into(), ORGS.into()),
        (".gitsheets/cats.toml".into(), CATS.into()),
        (".gitsheets/people.toml".into(), PEOPLE.into()),
        (".gitsheets/datasets.toml".into(), DATASETS.into()),
        ("orgs/city.toml".into(), org("city", "City of Philadelphia")),
        ("orgs/septa.toml".into(), org("septa", "SEPTA")),
        ("cats/env.toml".into(), cat("env", "Environment")),
        ("cats/transit.toml".into(), cat("transit", "Transportation")),
        ("people/jane.toml".into(), "slug = \"jane\"\n".into()),
        ("datasets/trees.md".into(), ds_file("trees", "City of Philadelphia", &["Environment"])),
    ]
}

fn setup_with(files: Vec<(String, String)>) -> (tempfile::TempDir, String, gix::Repository) {
    let dir = tempfile::tempdir().unwrap();
    let repo = gix::init(dir.path()).unwrap();
    let files: Vec<(&str, Option<&str>)> = files.iter().map(|(p, t)| (p.as_str(), Some(t.as_str()))).collect();
    let c = raw_commit(&repo, None, &files);
    holo_repo::update_ref(&repo, "refs/heads/main", c, None).unwrap();
    std::fs::write(dir.path().join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    let git_dir = dir.path().join(".git").to_string_lossy().into_owned();
    (dir, git_dir, repo)
}

fn setup() -> (tempfile::TempDir, String, gix::Repository) {
    setup_with(base_files())
}

fn opts() -> TransactionOptions {
    TransactionOptions {
        author: Some(Author { name: "Jane".into(), email: "jane@x.org".into() }),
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

fn transact(git_dir: &str, ops: &[Op<'_>]) -> Result<Option<String>> {
    let mut tx = Transaction::begin(git_dir, opts())?;
    let mut sheets: BTreeMap<String, Sheet> = BTreeMap::new();
    for op in ops {
        let name = match op {
            Op::Upsert(n, _) | Op::Delete(n, _) => *n,
            Op::RawWrite(..) => continue,
        };
        if !sheets.contains_key(name) {
            let s = tx.open_sheet(name, &format!(".gitsheets/{name}.toml"), ".", "")?;
            sheets.insert(name.to_string(), s);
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
    tx.mark_mutated();
    Ok(tx.finalize()?.commit_hash)
}

fn head(repo: &gix::Repository) -> ObjectId {
    holo_repo::resolve_ref(repo, "refs/heads/main").unwrap().unwrap()
}

fn upsert_ds(slug: &str, org: &str, cats: &[&str]) -> String {
    format!("{}notes = \"Notes.\"\n", ds(slug, org, cats))
}

fn refused(r: Result<Option<String>>) -> Vec<ValidationIssue> {
    let err = r.expect_err("the commit is refused");
    assert_eq!(err.code(), "reference_unresolved", "{err}");
    assert_eq!(err.class().as_str(), "ValidationError");
    assert_eq!(err.status(), 422);
    err.issues().to_vec()
}

#[test]
fn a_resolving_write_commits() {
    let (_d, git, _r) = setup();
    let c = transact(&git, &[Op::Upsert("datasets", upsert_ds("bus", "SEPTA", &["Transportation", "Environment"]))]);
    assert!(c.unwrap().is_some());
}

#[test]
fn an_unknown_organization_is_refused_naming_field_value_and_target() {
    let (_d, git, repo) = setup();
    let before = head(&repo);
    let issues = refused(transact(&git, &[Op::Upsert("datasets", upsert_ds("bus", "City of Philly", &["Environment"]))]));
    assert_eq!(issues.len(), 1);
    let i = &issues[0];
    assert_eq!(i.path, vec!["organization".to_string()]);
    assert_eq!(i.source, IssueSource::Reference);
    assert_eq!(i.record.as_deref(), Some("bus"));
    let r = i.reference.as_ref().unwrap();
    assert_eq!((r.sheet.as_str(), r.target.as_str(), r.value.as_str()), ("datasets", "orgs", "City of Philly"));
    assert!(i.message.contains("\"City of Philly\" matches no orgs record (by title)"), "{}", i.message);
    assert_eq!(head(&repo), before, "nothing moved");
}

#[test]
fn every_array_element_is_a_reference() {
    let (_d, git, _r) = setup();
    let issues = refused(transact(&git, &[Op::Upsert("datasets", upsert_ds("bus", "SEPTA", &["Environment", "Transit"]))]));
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].path, vec!["category".to_string(), "1".to_string()]);
    assert_eq!(issues[0].reference.as_ref().unwrap().value, "Transit");
}

#[test]
fn target_and_referrer_created_together_commit() {
    let (_d, git, _r) = setup();
    let c = transact(
        &git,
        &[
            Op::Upsert("datasets", upsert_ds("rail", "PATCO", &["Transportation"])),
            Op::Upsert("orgs", org("patco", "PATCO")),
        ],
    );
    assert!(c.unwrap().is_some());
}

#[test]
fn deleting_a_target_in_use_is_refused_and_rewriting_referrers_with_it_commits() {
    let (_d, git, _r) = setup();
    let issues = refused(transact(&git, &[Op::Delete("cats", "env")]));
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].record.as_deref(), Some("trees"));
    assert!(issues[0].message.contains("still referenced"), "{}", issues[0].message);

    let c = transact(
        &git,
        &[Op::Delete("cats", "env"), Op::Upsert("datasets", upsert_ds("trees", "City of Philadelphia", &["Transportation"]))],
    );
    assert!(c.unwrap().is_some());
}

#[test]
fn deleting_an_unreferenced_target_commits() {
    let (_d, git, _r) = setup();
    assert!(transact(&git, &[Op::Delete("orgs", "septa")]).unwrap().is_some());
}

#[test]
fn changing_the_identifying_field_of_a_target_in_use_is_refused() {
    let (_d, git, _r) = setup();
    let issues = refused(transact(&git, &[Op::Upsert("orgs", org("city", "City of Phila"))]));
    assert_eq!(issues[0].reference.as_ref().unwrap().value, "City of Philadelphia");
    // A duplicate title keeps the value identified: still fine to change one.
    let c = transact(&git, &[Op::Upsert("orgs", org("city2", "City of Philadelphia")), Op::Upsert("orgs", org("city", "City of Phila"))]);
    assert!(c.unwrap().is_some());
}

#[test]
fn key_references_resolve_by_record_path_and_guard_deletes() {
    let (_d, git, _r) = setup();
    let with = |m: &str| format!("maintainer = \"{m}\"\n{}", upsert_ds("bus", "SEPTA", &[]));
    assert!(transact(&git, &[Op::Upsert("datasets", with("jane"))]).unwrap().is_some());
    let issues = refused(transact(&git, &[Op::Upsert("datasets", with("joe"))]));
    assert!(issues[0].message.contains("(by key)"));
    let issues = refused(transact(&git, &[Op::Upsert("datasets", with("../orgs/city"))]));
    assert_eq!(issues[0].reference.as_ref().unwrap().value, "../orgs/city");
    let issues = refused(transact(&git, &[Op::Delete("people", "jane")]));
    assert_eq!(issues[0].record.as_deref(), Some("bus"));
}

#[test]
fn absent_and_empty_array_are_no_reference_but_empty_string_and_floats_are_unresolved() {
    let (_d, git, _r) = setup();
    let no_org = "category = []\nnotes = \"x\"\nslug = \"bare\"\ntitle = \"bare\"\n";
    assert!(transact(&git, &[Op::Upsert("datasets", no_org.to_string())]).unwrap().is_some());
    let issues = refused(transact(&git, &[Op::Upsert("datasets", upsert_ds("blank", "", &[]))]));
    assert_eq!(issues[0].reference.as_ref().unwrap().value, "");
    let float = "notes = \"x\"\norganization = 1.5\nslug = \"f\"\ntitle = \"f\"\n";
    let issues = refused(transact(&git, &[Op::Upsert("datasets", float.to_string())]));
    assert!(issues[0].message.contains("cannot name a orgs record"), "{}", issues[0].message);
}

#[test]
fn untouched_dangling_records_do_not_block_other_writes() {
    let mut files = base_files();
    files.push(("datasets/old.md".into(), ds_file("old", "Gone Org", &["Environment"])));
    let (_d, git, _r) = setup_with(files);
    assert!(transact(&git, &[Op::Upsert("datasets", upsert_ds("bus", "SEPTA", &[]))]).unwrap().is_some());
    // Writing the dangling record itself is refused.
    let issues = refused(transact(&git, &[Op::Upsert("datasets", upsert_ds("old", "Gone Org", &["Transportation"]))]));
    assert_eq!(issues[0].record.as_deref(), Some("old"));
}

#[test]
fn a_changed_definition_checks_the_whole_referring_sheet() {
    let mut files = base_files();
    files.push(("datasets/old.md".into(), ds_file("old", "Gone Org", &["Environment"])));
    let (_d, git, _r) = setup_with(files);
    let edited = format!("{DATASETS}\n[gitsheet.schema.properties.title]\ntype = 'string'\n");
    let issues = refused(transact(&git, &[Op::RawWrite(".gitsheets/datasets.toml", &edited)]));
    assert_eq!(issues[0].record.as_deref(), Some("old"));
    // So does a change to a target's config.
    let issues = refused(transact(&git, &[Op::RawWrite(".gitsheets/orgs.toml", &format!("{ORGS}# edited\n"))]));
    assert_eq!(issues[0].record.as_deref(), Some("old"));
}

#[test]
fn self_references_work() {
    let (_d, git, _r) = setup();
    assert!(transact(&git, &[Op::Upsert("people", "mentor = \"jane\"\nslug = \"joe\"\n".into())]).unwrap().is_some());
    let issues = refused(transact(&git, &[Op::Delete("people", "jane")]));
    assert_eq!(issues[0].reference.as_ref().unwrap().sheet, "people");
}

#[test]
fn integer_values_name_keys_by_decimal_rendering() {
    let mut files = base_files();
    files.push((".gitsheets/rooms.toml".into(), "[gitsheet]\nroot = 'rooms'\npath = '${{ id }}'\n".into()));
    files.push(("rooms/42.toml".into(), "id = 42\n".into()));
    files.push((".gitsheets/talks.toml".into(), "[gitsheet]\nroot = 'talks'\npath = '${{ slug }}'\n\n[gitsheet.fields.room]\nreference = { sheet = 'rooms' }\n".into()));
    let (_d, git, _r) = setup_with(files);
    assert!(transact(&git, &[Op::Upsert("talks", "room = 42\nslug = \"a\"\n".into())]).unwrap().is_some());
    refused(transact(&git, &[Op::Upsert("talks", "room = 43\nslug = \"b\"\n".into())]));
}

#[test]
fn a_tree_without_references_skips_the_pass() {
    let (_d, git, repo) = setup_with(vec![
        (".gitsheets/orgs.toml".into(), ORGS.into()),
        ("orgs/city.toml".into(), org("city", "City")),
    ]);
    let ctx = tctx(&repo);
    let tree = holo_repo::create_tree_from_ref(&repo, "refs/heads/main").unwrap().hash;
    let mut t = MutableTree::new(tree);
    assert!(load_sheets(&ctx, &mut t, ".").unwrap().is_none());
    assert!(transact(&git, &[Op::Delete("orgs", "city")]).unwrap().is_some());
}

#[test]
fn open_time_rules_are_config_invalid() {
    let cases = [
        ("[gitsheet]\npath = '${{ slug }}'\n[gitsheet.fields.org]\nreference = { sheet = 'nope' }\n", "has no config"),
        (
            "[gitsheet]\npath = '${{ slug }}'\n[gitsheet.format]\ntype = 'markdown'\nbody = 'org'\n[gitsheet.fields.org]\nreference = { sheet = 'orgs' }\n",
            "body field",
        ),
        ("[gitsheet]\npath = '${{ slug }}'\n[gitsheet.fields.org]\nreference = { sheet = 'datasets', field = 'notes' }\n", "body field of sheet"),
    ];
    for (cfg, needle) in cases {
        let mut files = base_files();
        files.push((".gitsheets/bad.toml".into(), cfg.into()));
        let (_d, git, _r) = setup_with(files);
        let mut tx = Transaction::begin(&git, opts()).unwrap();
        let err = tx.open_sheet("bad", ".gitsheets/bad.toml", ".", "").err().expect("open fails");
        assert_eq!(err.code(), "config_invalid");
        assert!(err.message().contains(needle), "{needle}: {}", err.message());
        assert!(err.message().contains("gitsheet.fields.org.reference"));
        tx.discard();
    }
}

#[test]
fn check_records_reports_schema_and_reference_issues_without_writing() {
    let mut files = base_files();
    files.push(("datasets/old.md".into(), ds_file("old", "Gone Org", &["Environment", "Nope"])));
    files.push(("datasets/untitled.md".into(), "+++\norganization = \"SEPTA\"\nslug = \"untitled\"\n+++\n\nx\n".into()));
    let (_d, _git, repo) = setup_with(files);
    let ctx = tctx(&repo);
    let mut tree = holo_repo::create_tree_from_ref(&repo, "refs/heads/main").unwrap();
    let mut sheet = Sheet::open(&ctx, &mut tree, "datasets", ".gitsheets/datasets.toml", ".", "").unwrap();
    let issues = check_records(&ctx, &mut tree, &mut sheet, ".", &mut source::Pins::at(None), true).unwrap();
    let summary: Vec<(String, String, String)> = issues
        .iter()
        .map(|i| (i.record.clone().unwrap(), i.path.join("."), i.source.as_str().to_string()))
        .collect();
    assert_eq!(
        summary,
        vec![
            ("old".into(), "category.1".into(), "reference".into()),
            ("old".into(), "organization".into(), "reference".into()),
            ("untitled".into(), "".into(), "json-schema".into()),
        ]
    );
}
