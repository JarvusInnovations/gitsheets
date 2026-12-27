//! Record checks and generated ids through the write path, contracts and the
//! merge (`specs/behaviors/checks.md`, `specs/behaviors/generated-ids.md`,
//! `specs/behaviors/contracts.md` "Checks").

use holo_tree::{repo as holo_repo, Context, MutableTree, ObjectId, TreeCache};

use crate::contract::{
    adoption_issues, canonical_contract_hash, check_contract_document, contract_path,
    verify_sheet_contract, ContractHashInput, Rung, VerifyMode,
};
use crate::error::{Result, ValidationIssue};
use crate::generate::IdSource;
use crate::merge::{merge_sheets, MergeOptions, MergeOutcome, Prefer};
use crate::reference::check_records;
use crate::sheet::{PrepareOptions, Sheet};
use crate::source::Pins;
use crate::transaction::{Author, Transaction, TransactionOptions, TransactionResult};
use crate::value::Value;
use crate::{canonical, query};

fn tctx(repo: &gix::Repository) -> Context<'_> {
    Context::new(repo, Box::leak(Box::new(TreeCache::new())))
}

fn temp_repo() -> (tempfile::TempDir, gix::Repository) {
    let dir = tempfile::tempdir().unwrap();
    let repo = gix::init(dir.path()).unwrap();
    (dir, repo)
}

fn tree_of(ctx: &Context<'_>, files: &[(&str, &str)]) -> MutableTree {
    let mut tree = MutableTree::empty();
    for (path, text) in files {
        tree.write_child(ctx, path, text).unwrap();
    }
    tree
}

fn open(ctx: &Context<'_>, tree: &mut MutableTree, name: &str) -> Result<Sheet> {
    Sheet::open(ctx, tree, name, &format!(".gitsheets/{name}.toml"), ".", "")
}

fn rec(toml: &str) -> Value {
    canonical::parse(toml).unwrap()
}

/// Prepare and stage one record; the path it landed at.
fn put(ctx: &Context<'_>, tree: &mut MutableTree, sheet: &mut Sheet, record: &str) -> Result<String> {
    let c = sheet.prepare_upsert(ctx, tree, &rec(record), None, false)?;
    Ok(sheet.stage_upsert(ctx, tree, &c)?.path)
}

fn field<'a>(record: &'a Value, name: &str) -> &'a str {
    match record {
        Value::Table(t) => match &t[name] {
            Value::String(s) => s,
            other => panic!("{name} is {other:?}"),
        },
        other => panic!("{other:?}"),
    }
}

fn codes(issues: &[ValidationIssue]) -> Vec<(&str, &str, Option<&str>)> {
    issues
        .iter()
        .map(|i| (i.source.as_str(), i.code.as_deref().unwrap_or(""), i.contract.as_deref()))
        .collect()
}

// ── checks in the write path ─────────────────────────────────────────────────

const SCHEMA: &str = "\n[gitsheet.schema]\ntype = 'object'\nrequired = ['id', 'lines']\n[gitsheet.schema.properties.lines]\ntype = 'array'\n";
const BALANCED: &str = "\n[[gitsheet.checks]]\nname = 'balanced'\nexpr = 'lines.reduce((s, l) => s + l.amount, 0) === 0'\nmessage = 'lines must sum to zero'\n";
const TWO_LINES: &str = "\n[[gitsheet.checks]]\nname = 'two-lines'\nexpr = 'lines.length >= 2'\n";
const LEDGER: &str = "[gitsheet]\nroot = 'ledger'\npath = '${{ id }}'\n";

fn ledger(extra: &str) -> String {
    format!("{LEDGER}{BALANCED}{TWO_LINES}{SCHEMA}{extra}")
}

const GOOD: &str = "id = 'a'\nlines = [{ amount = 5 }, { amount = -5 }]\n";
const UNBALANCED: &str = "id = 'b'\nlines = [{ amount = 5 }, { amount = -4 }]\n";

#[test]
fn every_failing_check_is_an_issue_and_nothing_is_staged() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let mut tree = tree_of(&ctx, &[(".gitsheets/ledger.toml", &ledger(""))]);
    let mut sheet = open(&ctx, &mut tree, "ledger").unwrap();
    put(&ctx, &mut tree, &mut sheet, GOOD).unwrap();

    let err = put(&ctx, &mut tree, &mut sheet, "id = 'b'\nlines = [{ amount = 5 }]\n").unwrap_err();
    assert_eq!(err.code(), "validation_failed");
    assert_eq!(codes(err.issues()), [("check", "balanced", None), ("check", "two-lines", None)]);
    assert_eq!(err.issues()[0].message, "lines must sum to zero");
    assert_eq!(err.issues()[1].message, "check \"two-lines\" failed");
    // willChange throws what upsert does.
    let wc = sheet.will_change(&ctx, &mut tree, &rec(UNBALANCED), None, false).unwrap_err();
    assert_eq!(codes(wc.issues()), [("check", "balanced", None)]);
    assert_eq!(sheet.list(&ctx, &mut tree, true).unwrap().len(), 1);
}

#[test]
fn checks_wait_for_the_schema() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let mut tree = tree_of(&ctx, &[(".gitsheets/ledger.toml", &ledger(""))]);
    let mut sheet = open(&ctx, &mut tree, "ledger").unwrap();
    // `lines` is not an array: the checks would throw, but never run.
    let issues = sheet.validate_record(&rec("id = 'a'\nlines = 3\n"));
    assert_eq!(codes(&issues), [("json-schema", "type", None)]);
}

#[test]
fn checks_compile_once_at_open() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let mut tree = tree_of(&ctx, &[(".gitsheets/ledger.toml", &ledger(""))]);
    let mut sheet = open(&ctx, &mut tree, "ledger").unwrap();
    assert_eq!(sheet.snippet_count(), 2);
    for i in 0..5 {
        put(&ctx, &mut tree, &mut sheet, &GOOD.replace("'a'", &format!("'a{i}'"))).unwrap();
        let _ = sheet.will_change(&ctx, &mut tree, &rec(UNBALANCED), None, false);
    }
    check_records(&ctx, &mut tree, &mut sheet, ".", &mut Pins::at(None), true).unwrap();
    sheet.query(&ctx, &mut tree, &query::Filter::new(), true).unwrap();
    assert_eq!(sheet.snippet_count(), 2);
}

#[test]
fn a_bad_check_fails_the_open_naming_it() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    for (check, want) in [
        ("name = 'x'\nexpr = 'a ==='", "gitsheet.checks: check \"x\" failed to compile"),
        ("name = 'x'", "gitsheet.checks \"x\" needs `expr`"),
        ("name = 'x y'\nexpr = 'true'", "gitsheet.checks[0].name"),
    ] {
        let config = format!("{LEDGER}[[gitsheet.checks]]\n{check}\n");
        let mut tree = tree_of(&ctx, &[(".gitsheets/ledger.toml", &config)]);
        let err = open(&ctx, &mut tree, "ledger").err().unwrap();
        assert_eq!(err.code(), "config_invalid");
        assert!(err.message().starts_with(".gitsheets/ledger.toml: "), "{}", err.message());
        assert!(err.message().contains(want), "{}", err.message());
    }
}

#[test]
fn the_whole_sheet_check_reports_records_older_than_the_check() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let mut tree = tree_of(
        &ctx,
        &[(".gitsheets/ledger.toml", &ledger("")), ("ledger/a.toml", GOOD), ("ledger/b.toml", UNBALANCED)],
    );
    let mut sheet = open(&ctx, &mut tree, "ledger").unwrap();
    for references in [true, false] {
        let issues =
            check_records(&ctx, &mut tree, &mut sheet, ".", &mut Pins::at(None), references).unwrap();
        assert_eq!(codes(&issues), [("check", "balanced", None)]);
        assert_eq!(issues[0].record.as_deref(), Some("b"));
    }
    // It stays readable.
    assert_eq!(sheet.list(&ctx, &mut tree, true).unwrap().len(), 2);
}

#[test]
fn a_rollup_record_is_checked_like_its_schema() {
    let source = "[gitsheet]\nroot = 'tx'\npath = '${{ year }}/${{ id }}'\n";
    let rollup = "[gitsheet]\nroot = 'yearly'\npath = '${{ year }}'\n[[gitsheet.checks]]\nname = 'non-negative'\nexpr = 'total >= 0'\n[gitsheet.rollup]\nfrom = 'tx'\n[gitsheet.rollup.aggregates.total]\nsum = 'amount'\n";
    let (_d, git_dir) = committed(&[(".gitsheets/tx.toml", source), (".gitsheets/yearly.toml", rollup)]);
    write(&git_dir, "tx", TransactionOptions::default(), &["id = 'a'\nyear = '2026'\namount = 5\n"]).unwrap();
    let err = write(&git_dir, "tx", TransactionOptions::default(), &["id = 'b'\nyear = '2026'\namount = -9\n"])
        .unwrap_err();
    assert_eq!(codes(err.issues()), [("check", "non-negative", None)]);
    assert!(err.message().contains("rollup \"yearly\""), "{}", err.message());
}

// ── contract checks ──────────────────────────────────────────────────────────

const V1: &str = "example.com/ledger/tx/v1";
const V1_1: &str = "example.com/ledger/tx/v1.1";

fn document(name: &str, checks: serde_json::Value) -> Value {
    let mut doc = serde_json::json!({
        "$id": format!("https://{name}"),
        "type": "object",
        "required": ["id", "lines"],
        "properties": { "id": { "type": "string" }, "lines": { "type": "array" } },
    });
    if !checks.is_null() {
        doc["checks"] = checks;
    }
    crate::contract::resolve_contract_document(ContractHashInput::Json(doc.to_string())).unwrap()
}

fn balanced() -> serde_json::Value {
    serde_json::json!([{ "name": "balanced", "expr": "lines.reduce((s, l) => s + l.amount, 0) === 0" }])
}

fn vendor(ctx: &Context<'_>, tree: &mut MutableTree, name: &str, doc: &Value) {
    tree.write_child(ctx, &contract_path(name), &canonical::serialize(doc).unwrap()).unwrap();
}

#[test]
fn contract_checks_compose_with_the_sheets_own_and_name_their_contract() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let config = format!(
        "[gitsheet]\nroot = 'ledger'\npath = '${{{{ id }}}}'\nimplements = ['{V1}', '{V1_1}']\n{BALANCED}{TWO_LINES}"
    );
    let mut tree = tree_of(&ctx, &[(".gitsheets/ledger.toml", &config)]);
    vendor(&ctx, &mut tree, V1, &document(V1, balanced()));
    vendor(&ctx, &mut tree, V1_1, &document(V1_1, balanced()));
    let mut sheet = open(&ctx, &mut tree, "ledger").unwrap();
    assert_eq!(sheet.snippet_count(), 4);
    put(&ctx, &mut tree, &mut sheet, GOOD).unwrap();
    // The same name in two contracts and the sheet: all run, told apart.
    let err = put(&ctx, &mut tree, &mut sheet, "id = 'b'\nlines = [{ amount = 5 }]\n").unwrap_err();
    assert_eq!(
        codes(err.issues()),
        [
            ("check", "balanced", Some(V1)),
            ("check", "balanced", Some(V1_1)),
            ("check", "balanced", None),
            ("check", "two-lines", None),
        ]
    );
    // The schema half of the document is still enforced, and still first.
    let err = put(&ctx, &mut tree, &mut sheet, "id = 'c'\nlines = 1\n").unwrap_err();
    assert_eq!(codes(err.issues()), [("json-schema", "type", Some(V1)), ("json-schema", "type", Some(V1_1))]);
}

#[test]
fn malformed_contract_checks_are_contract_invalid() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let config = format!("[gitsheet]\npath = '${{{{ id }}}}'\nimplements = ['{V1}']\n");
    for (checks, want) in [
        (serde_json::json!("x"), "checks must be an array"),
        (serde_json::json!([{ "name": "a", "expr": "(" }]), "check \"a\" failed to compile"),
        (serde_json::json!([{ "name": "a" }]), "needs `expr`"),
        (
            serde_json::json!([{ "name": "a", "expr": "1" }, { "name": "a", "expr": "2" }]),
            "checks names \"a\" twice",
        ),
    ] {
        let doc = document(V1, checks);
        let at_adopt =
            check_contract_document(V1, &crate::validation::value_to_json(&doc)).unwrap_err();
        let mut tree = tree_of(&ctx, &[(".gitsheets/ledger.toml", &config)]);
        vendor(&ctx, &mut tree, V1, &doc);
        let at_open = open(&ctx, &mut tree, "ledger").err().unwrap();
        for err in [at_adopt, at_open] {
            assert_eq!((err.code(), err.contract()), ("contract_invalid", Some(V1)));
            assert!(err.message().contains(want), "{}", err.message());
        }
    }
    // Only the document's root may hold checks.
    let mut json = crate::validation::value_to_json(&document(V1, serde_json::Value::Null));
    json["properties"]["lines"]["checks"] = balanced();
    let err = check_contract_document(V1, &json).unwrap_err();
    assert!(err.message().contains("unknown JSON Schema keyword 'checks'"), "{}", err.message());
}

#[test]
fn checks_are_part_of_a_contracts_identity() {
    let hash = |checks| canonical_contract_hash(ContractHashInput::Data(document(V1, checks))).unwrap();
    let plain = hash(serde_json::Value::Null);
    let checked = hash(balanced());
    assert_ne!(plain, checked);
    let mut reworded = balanced();
    reworded[0]["message"] = "lines must sum to zero".into();
    assert_ne!(checked, hash(reworded));
    assert_eq!(checked, hash(balanced()));
}

#[test]
fn both_verification_rungs_cover_checks() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let declaring = format!("[gitsheet]\nroot = 'ledger'\npath = '${{{{ id }}}}'\nimplements = ['{V1}']\n");
    let verify = |tree: &mut MutableTree, checks, mode| {
        let sheet = open(&ctx, tree, "ledger").unwrap();
        verify_sheet_contract(&ctx, tree, ".", &sheet, ContractHashInput::Data(document(V1, checks)), mode)
    };

    // Rung 1: the vendored document must hold the same checks.
    let mut tree = tree_of(&ctx, &[(".gitsheets/ledger.toml", &declaring), ("ledger/a.toml", GOOD)]);
    vendor(&ctx, &mut tree, V1, &document(V1, serde_json::Value::Null));
    let err = verify(&mut tree, balanced(), VerifyMode::Declared).unwrap_err();
    assert_eq!(err.code(), "contract_unsatisfied");
    // …and a miss falls through to the consumer's own checks on the data.
    assert_eq!(verify(&mut tree, balanced(), VerifyMode::Verify).unwrap().rung, Rung::Structural);
    vendor(&ctx, &mut tree, V1, &document(V1, balanced()));
    assert_eq!(verify(&mut tree, balanced(), VerifyMode::Declared).unwrap().rung, Rung::Declared);

    // Rung 2 on a sheet that declares nothing.
    let plain = "[gitsheet]\nroot = 'ledger'\npath = '${{ id }}'\n";
    let mut tree = tree_of(
        &ctx,
        &[(".gitsheets/ledger.toml", plain), ("ledger/a.toml", GOOD), ("ledger/b.toml", UNBALANCED)],
    );
    let err = verify(&mut tree, balanced(), VerifyMode::Verify).unwrap_err();
    assert_eq!(codes(err.issues()), [("check", "balanced", Some(V1))]);
    assert_eq!(err.issues()[0].record.as_deref(), Some("b"));
    assert!(verify(&mut tree, serde_json::Value::Null, VerifyMode::Structural).is_ok());
}

#[test]
fn adoption_is_gated_on_the_candidates_checks() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let issues = |files: &[(&str, &str)], vendored: Option<Value>, candidate: Value| {
        let mut tree = tree_of(&ctx, files);
        if let Some(doc) = vendored {
            vendor(&ctx, &mut tree, V1, &doc);
        }
        let mut sheet = open(&ctx, &mut tree, "ledger").unwrap();
        adoption_issues(&ctx, &mut tree, ".", ".gitsheets/ledger.toml", &mut sheet, ContractHashInput::Data(candidate))
            .unwrap()
    };
    let plain = format!("{LEDGER}{TWO_LINES}{SCHEMA}");
    let bad = [(".gitsheets/ledger.toml", plain.as_str()), ("ledger/a.toml", GOOD), ("ledger/b.toml", UNBALANCED)];
    let found = issues(&bad, None, document(V1, balanced()));
    assert_eq!(codes(&found), [("check", "balanced", Some(V1))]);
    assert_eq!(found[0].record.as_deref(), Some("b"));
    assert!(issues(&bad[..2], None, document(V1, balanced())).is_empty());
    // A re-adopted name replaces its vendored document instead of adding to it.
    let declaring = format!("[gitsheet]\nroot = 'ledger'\npath = '${{{{ id }}}}'\nimplements = ['{V1}']\n");
    let found = issues(
        &[(".gitsheets/ledger.toml", &declaring), ("ledger/b.toml", UNBALANCED)],
        Some(document(V1, balanced())),
        document(V1, serde_json::Value::Null),
    );
    assert!(found.is_empty(), "{found:?}");
}

// ── generated ids ────────────────────────────────────────────────────────────

/// 2026-01-01T00:00:00Z.
const NOW: u64 = 1_767_225_600_000;

const NOTES: &str = "[gitsheet]\nroot = 'notes'\npath = '${{ id }}'\n[gitsheet.fields.id]\ngenerate = 'microid'\n[gitsheet.schema]\ntype = 'object'\nrequired = ['id', 'title']\n[gitsheet.schema.properties.id]\ntype = 'string'\n";

fn notes(ctx: &Context<'_>, config: &str, entropy: Vec<u8>) -> (MutableTree, Sheet) {
    let mut tree = tree_of(ctx, &[(".gitsheets/notes.toml", config)]);
    let mut sheet = open(ctx, &mut tree, "notes").unwrap();
    sheet.set_id_source(IdSource::fixed(NOW, entropy));
    (tree, sheet)
}

#[test]
fn a_create_fills_the_field_before_validation_and_path() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    for (kind, id) in [("microid", "30ag0001"), ("ulid", "01kdvdna00000g40r40m30e209")] {
        for given in ["title = 'A'\n", "id = ''\ntitle = 'A'\n"] {
            let (mut tree, mut sheet) = notes(&ctx, &NOTES.replace("microid", kind), (0..10).collect());
            let c = sheet.prepare_upsert(&ctx, &mut tree, &rec(given), None, false).unwrap();
            assert_eq!(field(&c.normalized, "id"), id);
            assert_eq!(c.record_path, id);
            assert_eq!(c.generated, [("id".to_string(), id.to_string())]);
            assert_eq!(c.next_text, format!("id = \"{id}\"\ntitle = \"A\"\n"));
        }
    }
}

#[test]
fn a_record_that_brings_its_own_value_keeps_it() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let (mut tree, mut sheet) = notes(&ctx, NOTES, vec![0]);
    let c = sheet
        .prepare_upsert(&ctx, &mut tree, &rec("id = 'Hand Made'\ntitle = 'A'\n"), None, false)
        .unwrap();
    assert_eq!(c.record_path, "Hand Made");
    assert!(c.generated.is_empty());
}

#[test]
fn an_update_never_generates() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    // The id is not in the path: a slug that exists makes it an update.
    let config = "[gitsheet]\nroot = 'notes'\npath = '${{ slug }}'\n[gitsheet.fields.id]\ngenerate = 'ulid'\n";
    let (mut tree, mut sheet) = notes(&ctx, config, vec![7]);
    let c = sheet.prepare_upsert(&ctx, &mut tree, &rec("slug = 'a'\n"), None, false).unwrap();
    assert_eq!(c.generated.len(), 1);
    sheet.stage_upsert(&ctx, &mut tree, &c).unwrap();
    let c = sheet.prepare_upsert(&ctx, &mut tree, &rec("slug = 'a'\nx = 1\n"), None, false).unwrap();
    assert!(c.generated.is_empty());
    assert_eq!(c.next_text, "slug = \"a\"\nx = 1\n");
    // Loaded from a path that still holds a record: an update, even renamed.
    let prev = Some("a".to_string());
    let c = sheet.prepare_upsert(&ctx, &mut tree, &rec("slug = 'b'\n"), prev.clone(), false).unwrap();
    assert!(c.generated.is_empty());
    // Loaded from one that is gone: a create.
    sheet.delete_at_path(&ctx, &mut tree, "a").unwrap();
    let c = sheet.prepare_upsert(&ctx, &mut tree, &rec("slug = 'b'\n"), prev, false).unwrap();
    assert_eq!(c.generated.len(), 1);
}

#[test]
fn a_clash_in_the_tree_draws_again_and_exhaustion_stages_nothing() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    // Draws 0, 0, 1: the second record's first draw is taken.
    let (mut tree, mut sheet) = notes(&ctx, NOTES, vec![0, 0, 0, 0, 0, 1]);
    let a = put(&ctx, &mut tree, &mut sheet, "title = 'A'\n").unwrap();
    let b = put(&ctx, &mut tree, &mut sheet, "title = 'B'\n").unwrap();
    assert!(a.ends_with("000") && b.ends_with("001"), "{a} {b}");
    assert_eq!(a[..5], b[..5]);

    sheet.set_id_source(IdSource::fixed(NOW, vec![0]));
    let err = put(&ctx, &mut tree, &mut sheet, "title = 'C'\n").unwrap_err();
    assert_eq!((err.code(), err.status()), ("id_generation_failed", 409));
    assert!(err.message().contains("no free path after 128"), "{}", err.message());
    assert_eq!(sheet.list(&ctx, &mut tree, true).unwrap().len(), 2);
}

#[test]
fn generating_leaves_other_errors_to_the_pipeline() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let (mut tree, mut sheet) = notes(&ctx, NOTES, vec![0]);
    // Another required field is missing; the id is not among the issues.
    let err = put(&ctx, &mut tree, &mut sheet, "x = 1\n").unwrap_err();
    assert_eq!(err.issues().len(), 1);
    assert!(err.issues()[0].message.contains("title"), "{}", err.issues()[0].message);
}

#[test]
fn preflights_do_not_generate() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let (mut tree, mut sheet) = notes(&ctx, NOTES, vec![0]);
    let r = rec("title = 'A'\n");
    assert_eq!(sheet.will_change(&ctx, &mut tree, &r, None, false).unwrap_err().code(), "validation_failed");
    assert_eq!(sheet.path_for_record(&r).unwrap_err().code(), "path_render_failed");
    assert_eq!(sheet.normalize_record(&r).unwrap(), r);
    assert_eq!(codes(&sheet.validate_record(&r)), [("json-schema", "required", None)]);
    let schemaless = "[gitsheet]\npath = '${{ id }}'\n[gitsheet.fields.id]\ngenerate = 'ulid'\n";
    let (mut tree, mut sheet) = notes(&ctx, schemaless, vec![0]);
    assert_eq!(sheet.will_change(&ctx, &mut tree, &r, None, false).unwrap_err().code(), "path_render_failed");
}

#[test]
fn filling_a_batch_keeps_its_paths_apart_and_a_taken_one_is_refused() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let (mut tree, mut sheet) = notes(&ctx, NOTES, vec![0, 0, 0, 0, 0, 1, 0, 1, 0, 2]);
    let own = sheet.prepare_upsert(&ctx, &mut tree, &rec("title = 'x'\n"), None, false).unwrap().record_path;
    sheet.set_id_source(IdSource::fixed(NOW, vec![0, 0, 0, 0, 0, 1, 0, 1, 0, 2]));
    let batch = [
        rec("title = 'A'\n"),
        rec("title = 'B'\n"),
        rec(&format!("id = '{own}'\ntitle = 'own'\n")),
    ];
    let filled = sheet.generate_fields(&ctx, &mut tree, &batch, &[]).unwrap();
    let ids: Vec<&str> = filled.iter().map(|f| field(&f.record, "id")).collect();
    assert!(ids[0].ends_with("001") && ids[1].ends_with("002") && ids[2] == own, "{ids:?}");
    assert!(filled[2].generated.is_empty());
    assert!(sheet.list(&ctx, &mut tree, true).unwrap().is_empty(), "nothing is written");

    // Taken since: refused, not replaced.
    let taken = filled[0].record.clone();
    put(&ctx, &mut tree, &mut sheet, &format!("id = '{}'\ntitle = 'first'\n", ids[0])).unwrap();
    let opts = PrepareOptions { must_create: true, ..Default::default() };
    let err = sheet.prepare_upsert_with(&ctx, &mut tree, &taken, opts).unwrap_err();
    assert_eq!(err.code(), "id_generation_failed");
}

#[test]
fn filling_a_batch_treats_a_repeated_path_as_an_update() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let config = "[gitsheet]\npath = '${{ slug }}'\n[gitsheet.fields.id]\ngenerate = 'ulid'\n";
    let (mut tree, mut sheet) = notes(&ctx, config, vec![1, 2, 3]);
    let batch = [rec("slug = 'a'\n"), rec("slug = 'a'\nx = 1\n"), rec("slug = 'b'\n")];
    let filled = sheet.generate_fields(&ctx, &mut tree, &batch, &[]).unwrap();
    assert_eq!(filled.iter().map(|f| f.generated.len()).collect::<Vec<_>>(), [1, 0, 1]);
}

#[test]
fn generate_needs_a_string_field_of_a_written_sheet() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let head = "[gitsheet]\npath = '${{ slug }}'\n";
    let schema = "[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n";
    let gen = "[gitsheet.fields.id]\ngenerate = 'ulid'\n";
    for (config, want) in [
        (format!("{head}{gen}{schema}"), "needs a string field: declare"),
        (format!("{head}{gen}{schema}[gitsheet.schema.properties.id]\ntype = 'integer'\n"), "gives \"id\" another type"),
        (format!("{head}{gen}{schema}[gitsheet.schema.properties.id]\nminLength = 3\n"), "needs a string field: declare"),
        (format!("{head}{gen}reference = {{ sheet = 'notes' }}\n"), "cannot be combined with `reference`"),
        (format!("{head}{gen}[gitsheet.format]\ntype = 'markdown'\nbody = 'id'\n"), "names the body field"),
        (
            format!("[gitsheet]\npath = 'all'\n{gen}[gitsheet.rollup]\nfrom = 'other'\n[gitsheet.rollup.aggregates.n]\ncount = true\n"),
            "is not allowed on a rollup sheet",
        ),
    ] {
        let mut tree = tree_of(&ctx, &[(".gitsheets/notes.toml", &config), (".gitsheets/other.toml", head)]);
        let err = open(&ctx, &mut tree, "notes").err().expect(want);
        assert_eq!(err.code(), "config_invalid");
        assert!(err.message().contains("gitsheet.fields.id.generate"), "{}", err.message());
        assert!(err.message().contains(want), "{}", err.message());
    }
    for config in [
        format!("{head}{gen}"),
        format!("{head}{gen}{schema}[gitsheet.schema.properties.id]\ntype = ['string', 'integer']\n"),
        format!("{head}{gen}{schema}[gitsheet.schema.properties.id]\n'$ref' = '#/definitions/id'\n[gitsheet.schema.definitions.id]\ntype = 'string'\n"),
    ] {
        let mut tree = tree_of(&ctx, &[(".gitsheets/notes.toml", &config)]);
        open(&ctx, &mut tree, "notes").unwrap();
    }
    // A contract may be what types the field.
    let config = format!("[gitsheet]\npath = '${{{{ id }}}}'\nimplements = ['{V1}']\n{gen}");
    let mut tree = tree_of(&ctx, &[(".gitsheets/notes.toml", &config)]);
    vendor(&ctx, &mut tree, V1, &document(V1, serde_json::Value::Null));
    open(&ctx, &mut tree, "notes").unwrap();
}

// ── through transactions and branches ────────────────────────────────────────

fn author() -> Author {
    Author { name: "Jane".into(), email: "jane@x.org".into() }
}

fn begin(git_dir: &str, opts: TransactionOptions) -> Result<Transaction> {
    Transaction::begin(
        git_dir,
        TransactionOptions { author: Some(author()), message: "tx".into(), time_seconds: 1_700_000_000, ..opts },
    )
}

/// A repository whose `main` holds `files`.
fn committed(files: &[(&str, &str)]) -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().unwrap();
    gix::init(dir.path()).unwrap();
    std::fs::write(dir.path().join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    let git_dir = dir.path().join(".git").to_string_lossy().into_owned();
    let mut tx = begin(&git_dir, TransactionOptions::default()).unwrap();
    {
        let (ctx, tree) = tx.split();
        for (path, text) in files {
            tree.write_child(&ctx, path, text).unwrap();
        }
    }
    tx.mark_mutated();
    tx.finalize().unwrap();
    (dir, git_dir)
}

/// Upsert `records` into `sheet` in one transaction.
fn write(git_dir: &str, sheet: &str, opts: TransactionOptions, records: &[&str]) -> Result<(TransactionResult, Vec<String>)> {
    let mut tx = begin(git_dir, opts)?;
    let mut s = tx.open_sheet(sheet, &format!(".gitsheets/{sheet}.toml"), ".", "")?;
    let mut paths = Vec::new();
    for r in records {
        let (ctx, tree) = tx.split();
        paths.push(put(&ctx, tree, &mut s, r)?);
    }
    tx.mark_mutated();
    Ok((tx.finalize()?, paths))
}

/// Commit onto a new `branch` off `main`, with one id source for all.
fn from_main(branch: &str) -> TransactionOptions {
    TransactionOptions {
        parent: Some("main".into()),
        branch: Some(branch.into()),
        id_source: IdSource::fixed(NOW, vec![9]),
        ..Default::default()
    }
}

fn merge_b_into_a() -> MergeOptions {
    MergeOptions {
        ours: "refs/heads/a".into(),
        theirs: "refs/heads/b".into(),
        open_root: ".".into(),
        prefer: Prefer::Fail,
        commit: true,
        message: None,
        trailers: Vec::new(),
        fast_forward: true,
        author: Some(author()),
        committer: Some(author()),
        time_seconds: 1_700_000_100,
        offset_minutes: 0,
    }
}

#[test]
fn records_of_one_transaction_never_share_a_path() {
    let (_d, git_dir) = committed(&[(".gitsheets/notes.toml", NOTES)]);
    // Many draws of a two-value entropy: each clash with a staged record redraws.
    let opts = TransactionOptions {
        id_source: IdSource::fixed(NOW, vec![0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 2]),
        ..Default::default()
    };
    let (_, paths) = write(&git_dir, "notes", opts, &["title = 'A'\n", "title = 'B'\n", "title = 'C'\n"]).unwrap();
    assert_eq!(paths.iter().map(|p| &p[5..]).collect::<Vec<_>>(), ["000", "001", "002"]);
}

#[test]
fn one_path_made_on_two_branches_is_a_merge_conflict() {
    let (_d, git_dir) = committed(&[(".gitsheets/notes.toml", NOTES)]);
    let (_, a) = write(&git_dir, "notes", from_main("a"), &["title = 'A'\n"]).unwrap();
    let (_, b) = write(&git_dir, "notes", from_main("b"), &["title = 'B'\n"]).unwrap();
    assert_eq!(a, b);
    let repo = gix::open(&git_dir).unwrap();
    let tip = |r: &str| -> ObjectId { holo_repo::resolve_ref(&repo, r).unwrap().unwrap() };
    let before = tip("refs/heads/a");
    let r = merge_sheets(&repo, &merge_b_into_a()).unwrap();
    assert_eq!(r.outcome, MergeOutcome::Conflict);
    assert_eq!(r.conflicts.len(), 1);
    assert_eq!(r.conflicts[0].path, format!("notes/{}.toml", a[0]));
    assert_eq!(tip("refs/heads/a"), before, "nothing moved");
}

#[test]
fn a_merge_can_break_a_check_and_the_whole_sheet_check_reports_it() {
    let config = "[gitsheet]\nroot = 'budget'\npath = '${{ id }}'\n[[gitsheet.checks]]\nname = 'within'\nexpr = 'a + b <= 10'\n";
    let (_d, git_dir) =
        committed(&[(".gitsheets/budget.toml", config), ("budget/x.toml", "a = 1\nb = 1\nid = \"x\"\n")]);
    // Each side satisfies the check; their field merge does not.
    for (branch, record) in [("a", "id = 'x'\na = 9\nb = 1\n"), ("b", "id = 'x'\na = 1\nb = 9\n")] {
        write(&git_dir, "budget", from_main(branch), &[record]).unwrap();
    }
    let repo = gix::open(&git_dir).unwrap();
    let r = merge_sheets(&repo, &merge_b_into_a()).unwrap();
    assert_eq!(r.outcome, MergeOutcome::Merged);
    let ctx = tctx(&repo);
    let mut tree = holo_repo::create_tree_from_ref(&repo, "refs/heads/a").unwrap();
    let mut sheet = open(&ctx, &mut tree, "budget").unwrap();
    let issues = check_records(&ctx, &mut tree, &mut sheet, ".", &mut Pins::at(None), true).unwrap();
    assert_eq!(codes(&issues), [("check", "within", None)]);
}
