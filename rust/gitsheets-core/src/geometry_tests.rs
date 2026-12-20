//! `x-` extension annotations (`specs/behaviors/validation.md`) and the
//! geometry marks read from them (`specs/behaviors/geometry.md`): accepted
//! anywhere, never affecting validation; the marks read only from the record's
//! top-level properties; the config errors for a mark gitsheets cannot use.

use holo_tree::{Context, MutableTree, TreeCache};

use crate::canonical;
use crate::contract::{self, ContractHashInput};
use crate::error::{Error, ValidationIssue};
use crate::geometry::Declaration;
use crate::sheet::Sheet;
use crate::validation::{value_to_json, CompiledSchema};
use crate::value::Value;

fn tctx(repo: &gix::Repository) -> Context<'_> {
    Context::new(repo, Box::leak(Box::new(TreeCache::new())))
}

fn temp_repo() -> (tempfile::TempDir, gix::Repository) {
    let dir = tempfile::tempdir().unwrap();
    let repo = gix::init(dir.path()).unwrap();
    (dir, repo)
}

fn tree_with(ctx: &Context<'_>, files: &[(&str, &str)]) -> MutableTree {
    let mut tree = MutableTree::empty();
    for (path, text) in files {
        tree.write_child_bytes(ctx, path, text.as_bytes()).unwrap();
    }
    tree.write(ctx).unwrap();
    tree
}

fn toml(text: &str) -> Value {
    canonical::parse(text).unwrap()
}

fn compile(schema: &str) -> Result<CompiledSchema, Error> {
    CompiledSchema::compile(&toml(schema))
}

/// Issues reduced to what a result is: path + failing keyword.
fn outcome(s: &CompiledSchema, record: &Value) -> Vec<(Vec<String>, Option<String>)> {
    let mut out: Vec<_> = s
        .validate(record)
        .into_iter()
        .map(|i: ValidationIssue| (i.path, i.code))
        .collect();
    out.sort();
    out
}

// ── x- annotations ─────────────────────────────────────────────────────────────

const PLAIN: &str = r#"
type = 'object'
required = ['slug']
[properties.slug]
type = 'string'
[properties.lat]
type = 'number'
minimum = -90
maximum = 90
[properties.tags]
type = 'array'
items = { type = 'string' }
[definitions.code]
type = 'string'
"#;

const ANNOTATED: &str = r#"
type = 'object'
required = ['slug']
x-root-note = 'anywhere'
x-structured = { type = 'bogus', frobnicate = 1, properties = { a = 3 } }
[properties.slug]
type = 'string'
x-ogc-role = 'id'
[properties.lat]
type = 'number'
minimum = -90
maximum = 90
x-gitsheets-role = 'latitude'
x-unit = 'degree'
[properties.tags]
type = 'array'
items = { type = 'string', x-nested = true }
[definitions.code]
type = 'string'
x-in-definitions = ['a', 'b']
"#;

#[test]
fn x_annotations_are_accepted_anywhere_and_never_change_a_result() {
    let plain = compile(PLAIN).unwrap();
    let annotated = compile(ANNOTATED)
        .expect("x- annotations compile at the root, on properties, nested, in definitions");
    for record in [
        "slug = 'a'\nlat = 1\n",
        "lat = 95\n",
        "slug = 3\ntags = [1]\n",
        "slug = 'a'\ntags = ['x']\nlat = -91\n",
    ] {
        let r = toml(record);
        assert_eq!(outcome(&plain, &r), outcome(&annotated, &r), "{record}");
    }
}

#[test]
fn a_non_x_unknown_keyword_still_fails() {
    for schema in [
        "type = 'object'\nfrobnicate = true\n",
        "type = 'object'\nx_underscore = true\n",
        "type = 'object'\nX-upper = true\n",
        "type = 'object'\n[properties.a]\ntype = 'string'\nxgeometry = 1\n",
    ] {
        let err = match compile(schema) {
            Ok(_) => panic!("{schema} should not compile"),
            Err(e) => e,
        };
        assert_eq!(err.code(), "config_invalid", "{schema}");
    }
}

#[test]
fn an_unknown_format_on_an_object_property_is_accepted_and_ignored() {
    let s = compile(
        "type = 'object'\n[properties.shape]\ntype = 'object'\nformat = 'geometry-point'\nx-ogc-role = 'primary-geometry'\n",
    )
    .unwrap();
    assert!(s
        .validate(&toml("[shape]\ntype = 'Point'\ncoordinates = [500, 500]\n"))
        .is_empty());
    assert!(s
        .validate(&toml("shape = 'not an object'\n"))
        .iter()
        .any(|i| i.code.as_deref() == Some("type")));
}

// ── reading the marks ──────────────────────────────────────────────────────────

fn places_config(schema_toml: &str) -> String {
    format!("[gitsheet]\nroot = 'places'\npath = '${{{{ slug }}}}'\n{schema_toml}")
}

fn open(repo: &gix::Repository, files: &[(&str, &str)]) -> Result<Sheet, Error> {
    let ctx = tctx(repo);
    let mut tree = tree_with(&ctx, files);
    Sheet::open(&ctx, &mut tree, "places", ".gitsheets/places.toml", ".", "")
}

fn open_err(r: Result<Sheet, Error>) -> Error {
    match r {
        Ok(_) => panic!("expected the sheet to fail to open"),
        Err(e) => e,
    }
}

fn local(props: &str) -> String {
    places_config(&format!(
        "[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n[gitsheet.schema.properties.slug]\ntype = 'string'\n{props}"
    ))
}

const PAIR: &str = "[gitsheet.schema.properties.lat]\ntype = 'number'\nx-gitsheets-role = 'latitude'\n[gitsheet.schema.properties.lng]\ntype = 'number'\nx-gitsheets-role = 'longitude'\n";

fn geometry_of(props: &str) -> Result<Option<Declaration>, Error> {
    let (_d, repo) = temp_repo();
    let cfg = local(props);
    open(&repo, &[(".gitsheets/places.toml", cfg.as_str())]).map(|s| s.geometry().cloned())
}

#[test]
fn the_pair_form_is_read_from_two_roles() {
    assert_eq!(
        geometry_of(PAIR).unwrap(),
        Some(Declaration::Pair {
            latitude: "lat".into(),
            longitude: "lng".into()
        })
    );
}

#[test]
fn the_field_form_is_read_with_its_format() {
    let d = geometry_of(
        "[gitsheet.schema.properties.shape]\ntype = 'object'\nx-ogc-role = 'primary-geometry'\nformat = 'geometry-point'\n",
    )
    .unwrap();
    assert_eq!(
        d,
        Some(Declaration::Field {
            field: "shape".into(),
            format: Some("geometry-point".into())
        })
    );
}

#[test]
fn ogcs_own_example_with_no_type_opens() {
    let d = geometry_of(
        "[gitsheet.schema.properties.footprint]\nx-ogc-role = 'primary-geometry'\nformat = 'geometry-multipolygon'\n",
    )
    .unwrap();
    assert_eq!(
        d,
        Some(Declaration::Field {
            field: "footprint".into(),
            format: Some("geometry-multipolygon".into())
        })
    );
}

#[test]
fn no_marks_no_geometry_and_other_ogc_roles_are_plain_annotations() {
    assert_eq!(geometry_of("").unwrap(), None);
    assert_eq!(
        geometry_of(
            "[gitsheet.schema.properties.shape]\ntype = 'object'\nx-ogc-role = 'secondary-geometry'\n"
        )
        .unwrap(),
        None
    );
}

#[test]
fn roles_below_the_top_level_are_plain_annotations() {
    let d = geometry_of(
        "[gitsheet.schema.properties.place]\ntype = 'object'\n[gitsheet.schema.properties.place.properties.shape]\ntype = 'object'\nx-ogc-role = 'primary-geometry'\n[gitsheet.schema.definitions.lat]\ntype = 'number'\nx-gitsheets-role = 'latitude'\n",
    )
    .unwrap();
    assert_eq!(d, None);
}

#[test]
fn a_mark_gitsheets_cannot_use_is_a_config_error() {
    let field = |name: &str| {
        format!("[gitsheet.schema.properties.{name}]\ntype = 'object'\nx-ogc-role = 'primary-geometry'\n")
    };
    let role = |name: &str, r: &str, t: &str| {
        format!("[gitsheet.schema.properties.{name}]\ntype = '{t}'\nx-gitsheets-role = '{r}'\n")
    };
    for (props, needle) in [
        (
            format!("{}{}", field("a"), field("b")),
            "more than one property is marked x-ogc-role",
        ),
        (role("lat", "latitude", "number"), "none is marked 'longitude'"),
        (role("lng", "longitude", "number"), "none is marked 'latitude'"),
        (
            format!("{PAIR}{}", role("lat2", "latitude", "number")),
            "more than one property is marked x-gitsheets-role = 'latitude'",
        ),
        (format!("{PAIR}{}", field("shape")), "both a x-ogc-role"),
        (
            role("lat", "lattitude", "number"),
            "must be 'latitude' or 'longitude'",
        ),
        (
            format!(
                "{}{}",
                role("lat", "latitude", "string"),
                role("lng", "longitude", "number")
            ),
            "property \"lat\" is marked by x-gitsheets-role to hold a number",
        ),
        (
            "[gitsheet.schema.properties.shape]\ntype = 'string'\nx-ogc-role = 'primary-geometry'\n"
                .to_string(),
            "property \"shape\" is marked by x-ogc-role to hold a GeoJSON geometry object",
        ),
    ] {
        let err = geometry_of(&props).unwrap_err();
        assert_eq!(err.code(), "config_invalid", "{props}");
        let msg = err.to_string();
        assert!(
            msg.contains(".gitsheets/places.toml [gitsheet.schema]: geometry:"),
            "{msg}"
        );
        assert!(msg.contains(needle), "{props}: {msg}");
    }
}

#[test]
fn a_pair_role_accepts_integer_and_no_type() {
    let d = geometry_of(
        "[gitsheet.schema.properties.lat]\ntype = 'integer'\nx-gitsheets-role = 'latitude'\n[gitsheet.schema.properties.lng]\nx-gitsheets-role = 'longitude'\n",
    )
    .unwrap();
    assert!(matches!(d, Some(Declaration::Pair { .. })));
}

#[test]
fn a_root_ref_schema_file_carries_annotations_and_marks() {
    let (_d, repo) = temp_repo();
    let cfg = places_config("[gitsheet.schema]\n\"$ref\" = './schemas/place.schema.json'\n");
    let file = r#"{"type":"object","required":["slug"],"x-note":"in a file","properties":{"slug":{"type":"string"},"lat":{"type":"number","x-gitsheets-role":"latitude"},"lng":{"type":"number","x-gitsheets-role":"longitude"}}}"#;
    let sheet = open(
        &repo,
        &[
            (".gitsheets/places.toml", cfg.as_str()),
            (".gitsheets/schemas/place.schema.json", file),
        ],
    )
    .expect("a schema file with x- annotations opens");
    assert_eq!(
        sheet.geometry(),
        Some(&Declaration::Pair {
            latitude: "lat".into(),
            longitude: "lng".into()
        })
    );
}

// ── contracts ──────────────────────────────────────────────────────────────────

const CONTRACT: &str = "example.org/places/v1";
const CONTRACT_PAIR: &str = "type = 'object'\n[properties.lat]\ntype = 'number'\nminimum = -90\nmaximum = 90\nx-gitsheets-role = 'latitude'\n[properties.lng]\ntype = 'number'\nminimum = -180\nmaximum = 180\nx-gitsheets-role = 'longitude'\n";

fn contract_doc(body: &str) -> Value {
    toml(&format!("\"$id\" = 'https://{CONTRACT}'\n{body}"))
}

fn contract_file(body: &str) -> (String, String) {
    (
        format!(".gitsheets/contracts/{CONTRACT}.toml"),
        canonical::serialize(&contract_doc(body)).unwrap(),
    )
}

fn implementing(local_props: &str) -> String {
    places_config(&format!(
        "implements = ['{CONTRACT}']\n[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n{local_props}"
    ))
}

#[test]
fn a_contract_marks_geometry_and_validates_by_its_ordinary_keywords() {
    let (_d, repo) = temp_repo();
    let cfg = implementing("");
    let (p, t) = contract_file(CONTRACT_PAIR);
    let files = [
        (".gitsheets/places.toml", cfg.as_str()),
        (p.as_str(), t.as_str()),
    ];
    let ctx = tctx(&repo);
    let mut tree = tree_with(&ctx, &files);
    let mut sheet =
        Sheet::open(&ctx, &mut tree, "places", ".gitsheets/places.toml", ".", "").unwrap();
    assert_eq!(
        sheet.geometry(),
        Some(&Declaration::Pair {
            latitude: "lat".into(),
            longitude: "lng".into()
        })
    );
    let err = match sheet.prepare_upsert(
        &ctx,
        &mut tree,
        &toml("slug = 'a'\nlat = 0\nlng = 200\n"),
        None,
        false,
    ) {
        Ok(_) => panic!("an out-of-range longitude fails the contract's maximum"),
        Err(e) => e,
    };
    let issues = err.issues();
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].code.as_deref(), Some("maximum"));
    assert_eq!(issues[0].contract.as_deref(), Some(CONTRACT));
}

#[test]
fn a_contract_with_an_unusable_mark_is_contract_invalid() {
    let bad = "type = 'object'\n[properties.lat]\ntype = 'number'\nx-gitsheets-role = 'latitude'\n";
    let (_d, repo) = temp_repo();
    let cfg = implementing("");
    let (p, t) = contract_file(bad);
    let err = open_err(open(
        &repo,
        &[
            (".gitsheets/places.toml", cfg.as_str()),
            (p.as_str(), t.as_str()),
        ],
    ));
    assert_eq!(err.code(), "contract_invalid");

    let err = contract::check_contract_document(CONTRACT, &value_to_json(&contract_doc(bad)))
        .unwrap_err();
    assert_eq!(err.code(), "contract_invalid");
    contract::check_contract_document(CONTRACT, &value_to_json(&contract_doc(CONTRACT_PAIR)))
        .expect("a contract with x- annotations and a usable mark adopts");
}

#[test]
fn documents_that_mark_different_geometry_fail_open_naming_both() {
    let (_d, repo) = temp_repo();
    let cfg = implementing(
        "[gitsheet.schema.properties.shape]\ntype = 'object'\nx-ogc-role = 'primary-geometry'\n",
    );
    let (p, t) = contract_file(CONTRACT_PAIR);
    let err = open_err(open(
        &repo,
        &[
            (".gitsheets/places.toml", cfg.as_str()),
            (p.as_str(), t.as_str()),
        ],
    ));
    assert_eq!(err.code(), "config_invalid");
    let msg = err.to_string();
    assert!(msg.contains(&format!("contract {CONTRACT:?}")), "{msg}");
    assert!(
        msg.contains(".gitsheets/places.toml [gitsheet.schema]"),
        "{msg}"
    );
}

#[test]
fn documents_that_mark_the_same_geometry_or_one_that_marks_none_open() {
    let (_d, repo) = temp_repo();
    let (p, t) = contract_file(CONTRACT_PAIR);
    let same = implementing(PAIR);
    open(
        &repo,
        &[
            (".gitsheets/places.toml", same.as_str()),
            (p.as_str(), t.as_str()),
        ],
    )
    .expect("same marks open");

    let (p2, t2) = contract_file("type = 'object'\n[properties.name]\ntype = 'string'\n");
    let sheet = open(
        &repo,
        &[
            (".gitsheets/places.toml", same.as_str()),
            (p2.as_str(), t2.as_str()),
        ],
    )
    .unwrap();
    assert!(sheet.geometry().is_some(), "producer-local geometry");
}

#[test]
fn an_annotation_is_part_of_a_contracts_identity() {
    let a = contract_doc(CONTRACT_PAIR);
    let text = canonical::serialize(&a).unwrap();
    assert!(text.contains("x-gitsheets-role = \"latitude\""), "{text}");
    assert_eq!(
        canonical::serialize(&canonical::parse(&text).unwrap()).unwrap(),
        text
    );

    let b = contract_doc(&CONTRACT_PAIR.replace(
        "x-gitsheets-role = 'latitude'\n",
        "x-gitsheets-role = 'latitude'\nx-unit = 'degree'\n",
    ));
    let ha = contract::canonical_contract_hash(ContractHashInput::Data(a)).unwrap();
    let hb = contract::canonical_contract_hash(ContractHashInput::Data(b)).unwrap();
    assert_ne!(
        ha, hb,
        "documents differing only in an annotation are different contracts"
    );
}
