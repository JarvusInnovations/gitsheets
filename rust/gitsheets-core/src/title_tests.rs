//! The `title` config key and the title listing over a tree
//! (`specs/behaviors/titles.md`). The fallback rules are in `title.rs`.

use std::collections::HashSet;

use holo_tree::{Context, MutableTree, TreeCache};

use crate::error::Error;
use crate::query::TitleEntry;
use crate::sheet::Sheet;
use crate::title::TitleSource;

fn open(files: &[(&str, &str)], check: impl FnOnce(&Context<'_>, &mut MutableTree, Result<Sheet, Error>)) {
    let dir = tempfile::tempdir().unwrap();
    let repo = gix::init(dir.path()).unwrap();
    let cache = TreeCache::new();
    let ctx = Context::new(&repo, &cache);
    let mut tree = MutableTree::empty();
    for (path, text) in files {
        tree.write_child(&ctx, path, text).unwrap();
    }
    let sheet = Sheet::open(&ctx, &mut tree, "staff", ".gitsheets/staff.toml", ".", "");
    check(&ctx, &mut tree, sheet);
}

fn config(title: &str, rest: &str) -> String {
    format!("[gitsheet]\nroot = 'staff'\npath = '${{{{ slug }}}}'\n{title}\n{rest}")
}

const SCHEMA: &str = "[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n[gitsheet.schema.properties.slug]\ntype = 'string'\n[gitsheet.schema.properties.last]\ntype = 'string'\n";

fn open_error(title: &str, rest: &str) -> Option<String> {
    let mut out = None;
    open(&[(".gitsheets/staff.toml", &config(title, rest))], |_, _, sheet| {
        out = sheet.err().map(|e| {
            assert_eq!(e.code(), "config_invalid", "{e:?}");
            e.message().to_string()
        });
    });
    out
}

#[test]
fn a_title_must_be_a_non_empty_string() {
    for bad in ["title = 7", "title = ''", "title = ['${{ slug }}']", "title = true"] {
        let message = open_error(bad, "").expect(bad);
        assert!(message.contains("staff.toml: gitsheet.title must be a non-empty string"), "{message}");
    }
}

#[test]
fn a_title_that_does_not_parse_is_a_config_error_naming_the_key() {
    for bad in ["title = '${{ last'", "title = '${{ last +* }}'", "title = '${{ d: YYYY-MM }}'"] {
        let message = open_error(bad, "").expect(bad);
        assert!(message.starts_with(".gitsheets/staff.toml: gitsheet.title: "), "{message}");
    }
}

#[test]
fn a_field_the_schema_does_not_declare_is_a_config_error() {
    let message = open_error("title = '${{ lsat }}'", SCHEMA).unwrap();
    assert!(message.contains("gitsheet.title references field \"lsat\""), "{message}");
    // Declared is enough: unlike a path field it need not be required.
    assert_eq!(open_error("title = '${{ last }}'", SCHEMA), None);
    // As for path: an expression is not analysed, and no schema, no check.
    assert_eq!(open_error("title = '${{ lsat.trim() }}'", SCHEMA), None);
    assert_eq!(open_error("title = '${{ lsat }}'", ""), None);
}

#[test]
fn a_listing_reads_only_the_blobs_it_is_not_told_of() {
    let files = [
        (".gitsheets/staff.toml", config("title = '${{ last }}'", "")),
        ("staff/a.toml", "last = 'Hollowbrook'\nslug = 'a'\n".to_string()),
        ("staff/b.toml", "slug = 'b'\n".to_string()),
        ("staff/a/photo.toml", "not = 'a record'\n".to_string()),
    ];
    let files: Vec<(&str, &str)> = files.iter().map(|(p, t)| (*p, t.as_str())).collect();
    open(&files, |ctx, tree, sheet| {
        let mut sheet = sheet.unwrap();
        let all = sheet.titles(ctx, tree, &HashSet::new()).unwrap();
        let seen: Vec<_> = all
            .iter()
            .map(|e| (e.path.as_str(), e.title.as_ref().map(|t| (t.text.as_str(), t.source)).unwrap()))
            .collect();
        assert_eq!(
            seen,
            [("a", ("Hollowbrook", TitleSource::Template)), ("b", ("b", TitleSource::Key))]
        );
        let known = HashSet::from([all[0].blob.clone()]);
        let again = sheet.titles(ctx, tree, &known).unwrap();
        assert_eq!(again[0], TitleEntry { title: None, ..all[0].clone() });
        assert_eq!(again[1], all[1]);
    });
}

#[test]
fn a_record_that_does_not_parse_has_its_key_and_stops_no_other() {
    let files = [
        (".gitsheets/staff.toml", config("title = '${{ last }}'", "")),
        ("staff/a.toml", "last = 'Hollowbrook'\nslug = 'a'\n".to_string()),
        ("staff/b.toml", "this is not toml\n".to_string()),
    ];
    let files: Vec<(&str, &str)> = files.iter().map(|(p, t)| (*p, t.as_str())).collect();
    open(&files, |ctx, tree, sheet| {
        let titles = sheet.unwrap().titles(ctx, tree, &HashSet::new()).unwrap();
        let text: Vec<_> = titles.iter().map(|e| e.title.as_ref().unwrap().text.as_str()).collect();
        assert_eq!(text, ["Hollowbrook", "b"]);
    });
}
