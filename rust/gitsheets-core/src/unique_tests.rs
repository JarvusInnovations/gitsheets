//! Unique fields (`specs/behaviors/unique-fields.md`) and the partition read
//! the in-memory indexes refresh from (`specs/behaviors/indexing.md`).

use std::collections::HashMap;

use holo_tree::{Context, MutableTree, TreeCache};

use crate::engine::Engine;
use crate::error::{Result, ValidationIssue};
use crate::path_template::Template;
use crate::query::{query_partitions, query_records, Filter, RecordPartition};
use crate::record::TOML_EXTENSION;
use crate::reference::check_records;
use crate::sheet::Sheet;
use crate::source::Pins;
use crate::{canonical, config};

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

const CONFIG: &str = "[gitsheet]\nroot = 'items'\npath = '${{ area }}/${{ slug }}'\n[gitsheet.fields.code]\nunique = true\n[gitsheet.fields.off]\nunique = false\n";

fn check(files: &[(&str, &str)]) -> Result<Vec<ValidationIssue>> {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let mut tree = tree_of(&ctx, files);
    let mut sheet = Sheet::open(&ctx, &mut tree, "items", ".gitsheets/items.toml", ".", "")?;
    check_records(&ctx, &mut tree, &mut sheet, ".", &mut Pins::at(None), false)
}

#[test]
fn check_reports_every_duplicate_by_type_and_value() {
    let issues = check(&[
        (".gitsheets/items.toml", CONFIG),
        ("items/a/1.toml", "area = 'a'\ncode = '5'\noff = 1\nslug = '1'\n"),
        ("items/a/2.toml", "area = 'a'\ncode = 5\noff = 1\nslug = '2'\n"),
        ("items/b/3.toml", "area = 'b'\ncode = '5'\nslug = '3'\n"),
        ("items/b/4.toml", "area = 'b'\ncode = 5\nslug = '4'\n"),
        ("items/b/5.toml", "area = 'b'\ncode = '5'\nslug = '5'\n"),
        // Not duplicates: case, whitespace and absence.
        ("items/c/6.toml", "area = 'c'\ncode = 'x'\nslug = '6'\n"),
        ("items/c/7.toml", "area = 'c'\ncode = 'X'\nslug = '7'\n"),
        ("items/c/8.toml", "area = 'c'\ncode = 'x '\nslug = '8'\n"),
        ("items/c/9.toml", "area = 'c'\nslug = '9'\n"),
        ("items/c/99.toml", "area = 'c'\nslug = '99'\n"),
    ])
    .unwrap();
    let got: Vec<_> = issues
        .iter()
        .map(|i| {
            let u = i.unique.as_ref().unwrap();
            (i.source.as_str(), i.path.join("."), i.record.as_deref().unwrap(), u.value.as_str(), u.records.join(" "))
        })
        .collect();
    assert_eq!(
        got,
        vec![
            ("unique", "code".to_string(), "a/1", "5", "a/1 b/3 b/5".to_string()),
            ("unique", "code".to_string(), "a/2", "5", "a/2 b/4".to_string()),
        ]
    );
    assert_eq!(issues[0].message, "\"5\" is held by 3 records: a/1, b/3, b/5");
    assert_eq!(issues[1].message, "5 is held by 2 records: a/2, b/4");
}

#[test]
fn check_reports_a_value_it_cannot_compare() {
    let issues = check(&[
        (".gitsheets/items.toml", CONFIG),
        ("items/a/1.toml", "area = 'a'\ncode = 1.5\nslug = '1'\n"),
        ("items/a/2.toml", "area = 'a'\ncode = ['x']\nslug = '2'\n"),
    ])
    .unwrap();
    let got: Vec<_> = issues.iter().map(|i| (i.record.as_deref().unwrap(), i.message.as_str())).collect();
    assert_eq!(
        got,
        vec![
            ("a/1", "a unique field holds a string or an integer; this is of type float"),
            ("a/2", "a unique field holds a string or an integer; this is of type array"),
        ]
    );
    assert!(issues.iter().all(|i| i.unique.is_none()));
}

#[test]
fn bad_declarations_are_config_errors() {
    let head = "[gitsheet]\npath = '${{ slug }}'\n[gitsheet.fields.code]\n";
    for (config, want) in [
        (format!("{head}unique = 'yes'\n"), "must be a boolean"),
        (format!("{head}unique = true\n[gitsheet.format]\ntype = 'markdown'\nbody = 'code'\n"), "names the body field"),
        (
            "[gitsheet]\npath = 'all'\n[gitsheet.fields.code]\nunique = true\n[gitsheet.rollup]\nfrom = 'src'\n[gitsheet.rollup.aggregates.n]\ncount = true\n".to_string(),
            "is not allowed on a rollup sheet",
        ),
    ] {
        let err = check(&[
            (".gitsheets/items.toml", &config),
            (".gitsheets/src.toml", "[gitsheet]\npath = '${{ slug }}'\n"),
        ])
        .expect_err(want);
        assert_eq!(err.code(), "config_invalid");
        assert!(err.message().contains("gitsheet.fields.code.unique"), "{}", err.message());
        assert!(err.message().contains(want), "{}", err.message());
    }
    let parsed = config::parse_config(&canonical::parse(CONFIG).unwrap(), "x").unwrap();
    assert!(parsed.fields["code"].unique && !parsed.fields["off"].unique);
}

/// The partitions of `items` in `tree`, and that all of them together are what
/// a full query returns, in its order.
fn partitions(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    template: &str,
    known: &HashMap<String, String>,
) -> Vec<RecordPartition> {
    let mut engine = Engine::new().unwrap();
    let t = Template::compile(template, &mut engine).unwrap();
    let mut read = |known: &HashMap<String, String>| {
        query_partitions(ctx, tree, "items", &t, &mut engine, TOML_EXTENSION, None, known).unwrap()
    };
    let out = read(known);
    let all: Vec<_> = read(&HashMap::new()).into_iter().flat_map(|p| p.records.unwrap()).collect();
    let full = query_records(ctx, tree, "items", &t, &Filter::new(), &mut engine, TOML_EXTENSION).unwrap();
    assert_eq!(all.len(), full.len());
    // A full query sorts by path; `a-b/x` sorts before `a/x`.
    assert_eq!(
        all.iter().map(|(p, _)| p).collect::<Vec<_>>(),
        full.iter().map(|(p, _)| p).collect::<Vec<_>>()
    );
    out
}

#[test]
fn a_partition_read_skips_what_did_not_change() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let mut tree = tree_of(
        &ctx,
        &[
            ("items/a/x.toml", "n = 1\n"),
            ("items/a/x/photo.toml", "not = 'a record'\n"),
            ("items/a-b/x.toml", "n = 2\n"),
            ("items/c/y.toml", "n = 3\n"),
            ("items/stray.toml", "n = 4\n"),
        ],
    );
    let template = "${{ area }}/${{ slug }}";
    let first = partitions(&ctx, &mut tree, template, &HashMap::new());
    let names: Vec<_> = first.iter().map(|p| p.path.as_str()).collect();
    assert_eq!(names, ["a-b", "a", "c"]);
    let known: HashMap<_, _> = first.iter().map(|p| (p.path.clone(), p.hash.clone())).collect();

    assert!(partitions(&ctx, &mut tree, template, &known).iter().all(|p| p.records.is_none()));

    tree.write_child(&ctx, "items/c/z.toml", "n = 5\n").unwrap();
    let next = partitions(&ctx, &mut tree, template, &known);
    let read: Vec<_> = next.iter().filter(|p| p.records.is_some()).map(|p| p.path.as_str()).collect();
    assert_eq!(read, ["c"]);
    assert_eq!(next[2].records.as_ref().unwrap().len(), 2);
}

#[test]
fn partitions_follow_the_template() {
    let (_d, repo) = temp_repo();
    let ctx = tctx(&repo);
    let none = HashMap::new();
    let mut tree = tree_of(
        &ctx,
        &[("items/2026/01/a.toml", "n = 1\n"), ("items/2026/02/b.toml", "n = 2\n"), ("items/2026/02/b/c.toml", "n = 3\n")],
    );
    let names = |ps: Vec<RecordPartition>| ps.into_iter().map(|p| p.path).collect::<Vec<_>>();
    assert_eq!(names(partitions(&ctx, &mut tree, "${{ at: YYYY/MM }}/${{ id }}", &none)), ["2026/01", "2026/02"]);
    assert_eq!(names(partitions(&ctx, &mut tree, "2026/02/${{ id }}", &none)), ["2026/02"]);
    // One component, recursive or not: the sheet is its only partition.
    assert_eq!(names(partitions(&ctx, &mut tree, "${{ id/** }}", &none)), [""]);
    assert_eq!(names(partitions(&ctx, &mut tree, "${{ id }}", &none)), [""]);
    let mut empty = MutableTree::empty();
    assert!(partitions(&ctx, &mut empty, "${{ id }}", &none).is_empty());
}
