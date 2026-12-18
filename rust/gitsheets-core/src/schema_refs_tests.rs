//! Sheet-level tests for schema files (`$ref` to a JSON file in the tree) —
//! `specs/behaviors/validation.md` "Schema files", issue #391.

use holo_tree::{Context, MutableTree, TreeCache};

use crate::canonical;
use crate::error::Error;
use crate::sheet::Sheet;
use crate::validation::CompiledSchema;

fn tctx(repo: &gix::Repository) -> Context<'_> {
    Context::new(repo, Box::leak(Box::new(TreeCache::new())))
}

fn temp_repo() -> (tempfile::TempDir, gix::Repository) {
    let dir = tempfile::tempdir().unwrap();
    let repo = gix::init(dir.path()).unwrap();
    (dir, repo)
}

/// A tree holding `files` (path, text).
fn tree_with(ctx: &Context<'_>, files: &[(&str, &str)]) -> MutableTree {
    let mut tree = MutableTree::empty();
    for (path, text) in files {
        tree.write_child_bytes(ctx, path, text.as_bytes()).unwrap();
    }
    tree.write(ctx).unwrap();
    tree
}

const ITEM_SCHEMA: &str =
    r#"{"type":"object","required":["slug"],"properties":{"slug":{"type":"string"},"n":{"type":"integer"}}}"#;

fn items_config(schema_toml: &str) -> String {
    format!("[gitsheet]\nroot = 'items'\npath = '${{{{ slug }}}}'\n\n{schema_toml}")
}

fn open(repo: &gix::Repository, files: &[(&str, &str)]) -> Result<Sheet, Error> {
    let ctx = tctx(repo);
    let mut tree = tree_with(&ctx, files);
    Sheet::open(&ctx, &mut tree, "items", ".gitsheets/items.toml", ".", "")
}

fn rec(toml: &str) -> crate::Value {
    canonical::parse(toml).unwrap()
}

fn upsert(repo: &gix::Repository, files: &[(&str, &str)], record: &str) -> Result<(), Error> {
    let ctx = tctx(repo);
    let mut tree = tree_with(&ctx, files);
    let mut sheet = Sheet::open(&ctx, &mut tree, "items", ".gitsheets/items.toml", ".", "")?;
    sheet.prepare_upsert(&ctx, &mut tree, &rec(record), None, false).map(|_| ())
}

fn config_err(r: Result<Sheet, Error>) -> Error {
    match r {
        Ok(_) => panic!("expected the sheet to fail to open"),
        Err(e) => e,
    }
}

/// The #391 reproduction: the whole schema is a `$ref` to a JSON file.
#[test]
fn root_ref_to_json_file_opens_and_validates() {
    let (_d, repo) = temp_repo();
    let cfg = items_config("[gitsheet.schema]\n\"$ref\" = './schemas/item.schema.json'\n");
    let files = [
        (".gitsheets/items.toml", cfg.as_str()),
        (".gitsheets/schemas/item.schema.json", ITEM_SCHEMA),
    ];
    open(&repo, &files).expect("sheet with a root $ref opens");
    upsert(&repo, &files, "slug = 'a'\nn = 1\n").expect("valid record passes");
    let err = upsert(&repo, &files, "slug = 'a'\nn = 'x'\n").unwrap_err();
    assert_eq!(err.code(), "validation_failed");
}

#[test]
fn ref_climbing_out_of_gitsheets_dir_resolves() {
    let (_d, repo) = temp_repo();
    let cfg = items_config("[gitsheet.schema]\n\"$ref\" = '../schemas/item.schema.json'\n");
    let files = [(".gitsheets/items.toml", cfg.as_str()), ("schemas/item.schema.json", ITEM_SCHEMA)];
    open(&repo, &files).expect("../ ref opens");
}

#[test]
fn nested_ref_with_fragment_and_chained_files() {
    let (_d, repo) = temp_repo();
    let cfg = items_config(
        "[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n\
         [gitsheet.schema.properties.slug]\ntype = 'string'\n\
         [gitsheet.schema.properties.address]\n\"$ref\" = 'defs/common.json#/definitions/address'\n",
    );
    // common.json reaches a second file relative to itself, plus an internal ref.
    let common = r##"{"definitions":{"address":{"type":"object","properties":{"zip":{"$ref":"zip.json"},"city":{"$ref":"#/definitions/city"}}},"city":{"type":"string"}}}"##;
    let zip = r#"{"type":"string","pattern":"^[0-9]{5}$"}"#;
    let files = [
        (".gitsheets/items.toml", cfg.as_str()),
        (".gitsheets/defs/common.json", common),
        (".gitsheets/defs/zip.json", zip),
    ];
    upsert(&repo, &files, "slug = 'a'\n[address]\nzip = '19107'\ncity = 'Philadelphia'\n").unwrap();
    let err = upsert(&repo, &files, "slug = 'a'\n[address]\nzip = 'abc'\n").unwrap_err();
    assert_eq!(err.code(), "validation_failed");
    let err = upsert(&repo, &files, "slug = 'a'\n[address]\ncity = 5\n").unwrap_err();
    assert_eq!(err.code(), "validation_failed");
}

#[test]
fn cyclic_file_refs_are_fine() {
    let (_d, repo) = temp_repo();
    let cfg = items_config("[gitsheet.schema]\n\"$ref\" = './node.json'\n");
    let node = r#"{"type":"object","required":["slug"],"properties":{"slug":{"type":"string"},"child":{"$ref":"./node.json"}}}"#;
    let files = [(".gitsheets/items.toml", cfg.as_str()), (".gitsheets/node.json", node)];
    upsert(&repo, &files, "slug = 'a'\n[child]\nslug = 'b'\n").unwrap();
    assert!(upsert(&repo, &files, "slug = 'a'\n[child]\nslug = 1\n").is_err());
}

#[test]
fn template_coherence_reads_required_through_root_ref() {
    let (_d, repo) = temp_repo();
    let cfg = items_config("[gitsheet.schema]\n\"$ref\" = './item.json'\n");
    let not_required = r#"{"type":"object","properties":{"slug":{"type":"string"}}}"#;
    let files = [(".gitsheets/items.toml", cfg.as_str()), (".gitsheets/item.json", not_required)];
    let err = config_err(open(&repo, &files));
    assert_eq!(err.code(), "config_invalid");
    assert!(err.message().contains("\"slug\""), "{}", err.message());
}

#[test]
fn refused_forms_are_config_invalid_naming_the_ref() {
    let (_d, repo) = temp_repo();
    for (r, why) in [
        ("https://example.com/item.json", "URI scheme"),
        ("file:///etc/item.json", "URI scheme"),
        ("/schemas/item.json", "absolute path"),
        ("../../item.json", "climbs above"),
    ] {
        let cfg = items_config(&format!("[gitsheet.schema]\n\"$ref\" = '{r}'\n"));
        let err = config_err(open(&repo, &[(".gitsheets/items.toml", cfg.as_str())]));
        assert_eq!(err.code(), "config_invalid", "{r}");
        assert!(err.message().contains(r), "{r}: {}", err.message());
        assert!(err.message().contains(why), "{r}: {}", err.message());
    }
}

#[test]
fn missing_and_malformed_files_are_config_invalid() {
    let (_d, repo) = temp_repo();
    let cfg = items_config("[gitsheet.schema]\n\"$ref\" = './item.json'\n");
    let err = config_err(open(&repo, &[(".gitsheets/items.toml", cfg.as_str())]));
    assert_eq!(err.code(), "config_invalid");
    assert!(err.message().contains(".gitsheets/item.json"), "{}", err.message());
    assert!(err.message().contains("not in the tree"), "{}", err.message());

    let files = [(".gitsheets/items.toml", cfg.as_str()), (".gitsheets/item.json", "{ nope")];
    let err = config_err(open(&repo, &files));
    assert!(err.message().contains("not valid JSON"), "{}", err.message());

    let files = [(".gitsheets/items.toml", cfg.as_str()), (".gitsheets/item.json", "[1]")];
    let err = config_err(open(&repo, &files));
    assert!(err.message().contains("JSON Schema object"), "{}", err.message());
}

#[test]
fn strict_mode_covers_schema_files() {
    let (_d, repo) = temp_repo();
    let cfg = items_config("[gitsheet.schema]\n\"$ref\" = './item.json'\n");
    let typo = r#"{"type":"object","required":["slug"],"propertees":{}}"#;
    let files = [(".gitsheets/items.toml", cfg.as_str()), (".gitsheets/item.json", typo)];
    let err = config_err(open(&repo, &files));
    assert_eq!(err.code(), "config_invalid");
    assert!(err.message().contains("propertees"), "{}", err.message());
    assert!(err.message().contains(".gitsheets/item.json"), "{}", err.message());
}

#[test]
fn sheet_under_an_open_root_resolves_relative_to_its_config() {
    let (_d, repo) = temp_repo();
    let cfg = items_config("[gitsheet.schema]\n\"$ref\" = './item.json'\n");
    let ctx = tctx(&repo);
    let mut tree = tree_with(
        &ctx,
        &[("data/.gitsheets/items.toml", cfg.as_str()), ("data/.gitsheets/item.json", ITEM_SCHEMA)],
    );
    Sheet::open(&ctx, &mut tree, "items", "data/.gitsheets/items.toml", "data", "")
        .expect("opens under an open root");
}

#[test]
fn contracts_compose_with_a_file_ref_local_schema() {
    let (_d, repo) = temp_repo();
    let name = "example.com/c/v1";
    let contract = canonical::serialize(&rec(&format!(
        "'$id' = 'https://{name}'\ntype = 'object'\nrequired = ['title']\n"
    )))
    .unwrap();
    let contract_path = format!(".gitsheets/contracts/{name}.toml");
    let cfg = format!(
        "[gitsheet]\nroot = 'items'\npath = '${{{{ slug }}}}'\nimplements = ['{name}']\n\n[gitsheet.schema]\n\"$ref\" = './item.json'\n"
    );
    let files = [
        (".gitsheets/items.toml", cfg.as_str()),
        (".gitsheets/item.json", ITEM_SCHEMA),
        (contract_path.as_str(), contract.as_str()),
    ];
    open(&repo, &files).expect("contract + file-ref local schema opens");
    upsert(&repo, &files, "slug = 'a'\ntitle = 'T'\n").unwrap();
    // The contract branch still applies...
    assert_eq!(upsert(&repo, &files, "slug = 'a'\n").unwrap_err().code(), "validation_failed");
    // ...and so does the file-ref local schema.
    assert_eq!(
        upsert(&repo, &files, "slug = 'a'\ntitle = 'T'\nn = 'x'\n").unwrap_err().code(),
        "validation_failed"
    );
}

#[test]
fn compile_without_a_location_says_so() {
    let schema = rec("\"$ref\" = './item.json'\n");
    let err = match CompiledSchema::compile(&schema) {
        Ok(_) => panic!("compiled"),
        Err(e) => e,
    };
    assert_eq!(err.code(), "config_invalid");
    assert!(err.message().contains("./item.json"), "{}", err.message());
}
