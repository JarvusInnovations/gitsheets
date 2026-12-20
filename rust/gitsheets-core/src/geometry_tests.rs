//! Geometry declarations — `specs/behaviors/geometry.md`: the compile-time
//! rules (root only, shape, fields, agreement across a sheet's documents) and
//! the write-time assertion with its issue shape, on bare schemas, sheets,
//! schema files and contracts.

use holo_tree::{Context, MutableTree, TreeCache};

use crate::canonical;
use crate::contract;
use crate::error::{Error, IssueSource, ValidationIssue};
use crate::geometry::Declaration;
use crate::sheet::Sheet;
use crate::validation::{CompiledSchema, GEOMETRY_KEYWORD};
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

fn compile_err(schema: &str) -> Error {
    match compile(schema) {
        Ok(_) => panic!("expected the schema to fail to compile"),
        Err(e) => e,
    }
}

const POINT_SCHEMA: &str = r#"
type = 'object'
x-gitsheets-geometry = { latitude = 'lat', longitude = 'lng' }
[properties.lat]
type = 'number'
[properties.lng]
type = 'number'
"#;

const ROUTE_SCHEMA: &str = r#"
type = 'object'
x-gitsheets-geometry = { field = 'route' }
[properties.route]
type = 'object'
"#;

fn geometry_issues(issues: &[ValidationIssue]) -> Vec<&ValidationIssue> {
    issues
        .iter()
        .filter(|i| i.code.as_deref() == Some(GEOMETRY_KEYWORD))
        .collect()
}

// ── point form ─────────────────────────────────────────────────────────────────

#[test]
fn point_in_range_and_absent_are_valid() {
    let s = compile(POINT_SCHEMA).unwrap();
    assert_eq!(
        s.geometry(),
        Some(&Declaration::Point {
            latitude: "lat".into(),
            longitude: "lng".into()
        })
    );
    assert!(s.validate(&toml("lat = 39.95\nlng = -75.16\n")).is_empty());
    assert!(
        s.validate(&toml("lat = 90\nlng = -180\n")).is_empty(),
        "bounds and integers"
    );
    assert!(s.validate(&toml("lat = -90.0\nlng = 180.0\n")).is_empty());
    assert!(
        s.validate(&toml("name = 'unplaced'\n")).is_empty(),
        "absent is valid"
    );
}

#[test]
fn half_present_pair_names_the_absent_field() {
    let s = compile(POINT_SCHEMA).unwrap();
    let issues = s.validate(&toml("lat = 39.95\n"));
    assert_eq!(issues.len(), 1);
    let i = &issues[0];
    assert_eq!(i.path, vec!["lng".to_string()]);
    assert_eq!(i.message, "lng is required with lat (x-gitsheets-geometry)");
    assert_eq!(i.source, IssueSource::JsonSchema);
    assert_eq!(i.code.as_deref(), Some(GEOMETRY_KEYWORD));
    assert_eq!(i.schema_path.as_deref(), Some("#/x-gitsheets-geometry"));
    assert_eq!(i.contract, None);

    let issues = s.validate(&toml("lng = 1\n"));
    assert_eq!(issues[0].path, vec!["lat".to_string()]);
    assert_eq!(
        issues[0].message,
        "lat is required with lng (x-gitsheets-geometry)"
    );
}

#[test]
fn out_of_range_and_non_finite_coordinates_are_issues() {
    let s = compile(POINT_SCHEMA).unwrap();
    let issues = s.validate(&toml("lat = 90.5\nlng = 0\n"));
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].path, vec!["lat".to_string()]);
    assert_eq!(issues[0].message, "latitude must be between -90 and 90");

    let issues = s.validate(&toml("lat = 0\nlng = -180.5\n"));
    assert_eq!(issues[0].path, vec!["lng".to_string()]);
    assert_eq!(issues[0].message, "longitude must be between -180 and 180");

    let issues = s.validate(&toml("lat = nan\nlng = inf\n"));
    let g = geometry_issues(&issues);
    assert_eq!(g.len(), 2, "{issues:?}");
}

#[test]
fn a_non_number_is_left_to_the_type_keyword() {
    let s = compile(POINT_SCHEMA).unwrap();
    let issues = s.validate(&toml("lat = '39.95'\nlng = -75.16\n"));
    assert!(issues.iter().any(|i| i.code.as_deref() == Some("type")));
    assert!(geometry_issues(&issues).is_empty(), "{issues:?}");
}

// ── object form ────────────────────────────────────────────────────────────────

#[test]
fn every_geometry_type_validates() {
    let s = compile(ROUTE_SCHEMA).unwrap();
    let ring = "[[0, 0], [1, 0], [1, 1], [0, 0]]";
    for (t, c) in [
        ("Point", "[-75.16, 39.95]".to_string()),
        ("Point", "[-75.16, 39.95, 12.5]".to_string()),
        ("MultiPoint", "[[0, 0], [1, 1]]".to_string()),
        ("LineString", "[[0, 0], [1, 1]]".to_string()),
        (
            "MultiLineString",
            "[[[0, 0], [1, 1]], [[2, 2], [3, 3]]]".to_string(),
        ),
        ("Polygon", format!("[{ring}]")),
        ("MultiPolygon", format!("[[{ring}], [{ring}]]")),
    ] {
        let r = toml(&format!("[route]\ntype = '{t}'\ncoordinates = {c}\n"));
        assert!(s.validate(&r).is_empty(), "{t} {c}: {:?}", s.validate(&r));
    }
    assert!(s.validate(&toml("name = 'no route'\n")).is_empty());
}

#[test]
fn a_malformed_geometry_object_is_one_issue_naming_the_first_problem() {
    let s = compile(ROUTE_SCHEMA).unwrap();
    for (body, message) in [
        ("type = 'LineString'\ncoordinates = [[0, 0]]", "route: LineString needs at least 2 positions"),
        (
            "type = 'LineString'\ncoordinates = [[0, 0], [1, 1], [0, 91]]",
            "route: position 3 latitude must be between -90 and 90",
        ),
        ("type = 'Point'\ncoordinates = [181, 0]", "route: position 1 longitude must be between -180 and 180"),
        ("type = 'Point'\ncoordinates = [0]", "route: position 1 must be an array of 2 or 3 numbers"),
        ("type = 'Point'\ncoordinates = [0, 0, 0, 0]", "route: position 1 must be an array of 2 or 3 numbers"),
        ("type = 'Circle'\ncoordinates = [0, 0]", "route: type must be one of Point, MultiPoint, LineString, MultiLineString, Polygon, MultiPolygon"),
        ("type = 'GeometryCollection'\ncoordinates = []", "route: type must be one of Point, MultiPoint, LineString, MultiLineString, Polygon, MultiPolygon"),
        ("type = 'Point'\ncoordinates = [0, 0]\nbbox = [0, 0, 0, 0]", "route: must have exactly the members type and coordinates"),
        ("type = 'Point'", "route: must have exactly the members type and coordinates"),
        ("type = 'MultiPoint'\ncoordinates = []", "route: MultiPoint needs at least 1 position"),
        (
            "type = 'Polygon'\ncoordinates = [[[0, 0], [1, 0], [1, 1], [0, 1]]]",
            "route: Polygon ring must end where it starts",
        ),
        ("type = 'Polygon'\ncoordinates = [[[0, 0], [1, 0], [0, 0]]]", "route: Polygon ring needs at least 4 positions"),
        ("type = 'Polygon'\ncoordinates = []", "route: Polygon needs at least 1 ring"),
        ("type = 'MultiPolygon'\ncoordinates = []", "route: MultiPolygon needs at least 1 Polygon"),
        ("type = 'MultiLineString'\ncoordinates = []", "route: MultiLineString needs at least 1 LineString"),
        ("type = 'LineString'\ncoordinates = 'x'", "route: LineString coordinates must be an array"),
    ] {
        let issues = s.validate(&toml(&format!("[route]\n{body}\n")));
        let g = geometry_issues(&issues);
        assert_eq!(g.len(), 1, "{body}: {issues:?}");
        assert_eq!(g[0].path, vec!["route".to_string()]);
        assert_eq!(g[0].message, message, "{body}");
    }
}

#[test]
fn a_non_table_geometry_field_is_left_to_the_type_keyword() {
    let s = compile(ROUTE_SCHEMA).unwrap();
    let issues = s.validate(&toml("route = 'LINESTRING(0 0, 1 1)'\n"));
    assert!(issues.iter().any(|i| i.code.as_deref() == Some("type")));
    assert!(geometry_issues(&issues).is_empty());
}

// ── compile-time rules ─────────────────────────────────────────────────────────

#[test]
fn rule_1_the_keyword_is_known_at_the_root_only() {
    for schema in [
        "type = 'object'\n[properties.place]\ntype = 'object'\nx-gitsheets-geometry = { field = 'shape' }\n",
        "type = 'object'\n[[allOf]]\nx-gitsheets-geometry = { field = 'shape' }\n",
        "type = 'object'\n[definitions.place]\nx-gitsheets-geometry = { field = 'shape' }\n",
    ] {
        let err = compile_err(schema);
        assert_eq!(err.code(), "config_invalid");
        assert!(err.to_string().contains("unknown JSON Schema keyword 'x-gitsheets-geometry'"), "{err}");
    }
}

#[test]
fn rule_2_the_declaration_has_one_form() {
    for (decl, needle) in [
        ("x-gitsheets-geometry = 'lat'", "must be a table"),
        ("x-gitsheets-geometry = {}", "got no keys"),
        (
            "x-gitsheets-geometry = { latitude = 'lat' }",
            "exactly latitude and longitude",
        ),
        (
            "x-gitsheets-geometry = { latitude = 'lat', longitude = 'lng', field = 'shape' }",
            "exactly latitude and longitude",
        ),
        (
            "x-gitsheets-geometry = { field = 'shape', crs = 'EPSG:4326' }",
            "crs",
        ),
        (
            "x-gitsheets-geometry = { field = '' }",
            "field must be a non-empty field name",
        ),
        (
            "x-gitsheets-geometry = { latitude = 1, longitude = 'lng' }",
            "latitude must be a non-empty field name",
        ),
        (
            "x-gitsheets-geometry = { latitude = 'lat', longitude = 'lat' }",
            "must name different fields",
        ),
    ] {
        let err = compile_err(&format!(
            "type = 'object'\n{decl}\n[properties.lat]\ntype = 'number'\n[properties.lng]\ntype = 'number'\n"
        ));
        assert_eq!(err.code(), "config_invalid", "{decl}");
        assert!(err.to_string().contains(needle), "{decl}: {err}");
    }
}

#[test]
fn rule_3_the_fields_are_declared_with_the_right_type() {
    let missing = compile_err(
        "type = 'object'\nx-gitsheets-geometry = { latitude = 'lat', longitude = 'lng' }\n[properties.lat]\ntype = 'number'\n",
    );
    assert_eq!(missing.code(), "config_invalid");
    assert!(
        missing
            .to_string()
            .contains("\"lng\", which the schema's top-level properties do not declare"),
        "{missing}"
    );

    let string_typed = compile_err(
        "type = 'object'\nx-gitsheets-geometry = { latitude = 'lat', longitude = 'lng' }\n[properties.lat]\ntype = 'string'\n[properties.lng]\ntype = 'number'\n",
    );
    assert!(
        string_typed
            .to_string()
            .contains("\"lat\", whose type must be 'number'"),
        "{string_typed}"
    );

    let untyped = compile_err(
        "type = 'object'\nx-gitsheets-geometry = { field = 'shape' }\n[properties.shape]\n",
    );
    assert!(
        untyped
            .to_string()
            .contains("\"shape\", whose type must be 'object'"),
        "{untyped}"
    );

    compile(
        "type = 'object'\nx-gitsheets-geometry = { latitude = 'lat', longitude = 'lng' }\n[properties.lat]\ntype = 'integer'\n[properties.lng]\ntype = ['number']\n",
    )
    .expect("integer and a number-only type array are numeric");
}

// ── sheets, schema files, contracts ────────────────────────────────────────────

const PLACES_SCHEMA: &str = "[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\nx-gitsheets-geometry = { latitude = 'lat', longitude = 'lng' }\n[gitsheet.schema.properties.slug]\ntype = 'string'\n[gitsheet.schema.properties.lat]\ntype = 'number'\n[gitsheet.schema.properties.lng]\ntype = 'number'\n";

fn places_config(extra: &str) -> String {
    format!("[gitsheet]\nroot = 'places'\npath = '${{{{ slug }}}}'\n{extra}")
}

/// A canonical vendored contract at its derived path.
fn contract_file(name: &str, body: &str) -> (String, String) {
    let doc = toml(&format!("\"$id\" = 'https://{name}'\n{body}"));
    (
        format!(".gitsheets/contracts/{name}.toml"),
        canonical::serialize(&doc).unwrap(),
    )
}

const CONTRACT: &str = "example.org/places/v1";
const CONTRACT_POINT: &str = "type = 'object'\nx-gitsheets-geometry = { latitude = 'lat', longitude = 'lng' }\n[properties.lat]\ntype = 'number'\n[properties.lng]\ntype = 'number'\n";

fn open_places(repo: &gix::Repository, files: &[(&str, &str)]) -> Result<Sheet, Error> {
    let ctx = tctx(repo);
    let mut tree = tree_with(&ctx, files);
    Sheet::open(&ctx, &mut tree, "places", ".gitsheets/places.toml", ".", "")
}

fn upsert_issues(
    repo: &gix::Repository,
    files: &[(&str, &str)],
    record: &str,
) -> Vec<ValidationIssue> {
    let ctx = tctx(repo);
    let mut tree = tree_with(&ctx, files);
    let mut sheet =
        Sheet::open(&ctx, &mut tree, "places", ".gitsheets/places.toml", ".", "").unwrap();
    match sheet.prepare_upsert(&ctx, &mut tree, &toml(record), None, false) {
        Ok(_) => Vec::new(),
        Err(e) => {
            assert_eq!(e.code(), "validation_failed", "{e}");
            e.issues().to_vec()
        }
    }
}

fn open_err(r: Result<Sheet, Error>) -> Error {
    match r {
        Ok(_) => panic!("expected the sheet to fail to open"),
        Err(e) => e,
    }
}

#[test]
fn a_sheet_schema_declares_and_asserts_geometry() {
    let (_d, repo) = temp_repo();
    let cfg = places_config(PLACES_SCHEMA);
    let files = [(".gitsheets/places.toml", cfg.as_str())];
    let sheet = open_places(&repo, &files).unwrap();
    assert_eq!(
        sheet.geometry(),
        Some(&Declaration::Point {
            latitude: "lat".into(),
            longitude: "lng".into()
        })
    );
    assert!(upsert_issues(&repo, &files, "slug = 'a'\nlat = 1\nlng = 2\n").is_empty());
    assert!(upsert_issues(&repo, &files, "slug = 'a'\n").is_empty());
    let issues = upsert_issues(&repo, &files, "slug = 'a'\nlat = 95\nlng = 2\n");
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].message, "latitude must be between -90 and 90");
    assert_eq!(
        issues[0].schema_path.as_deref(),
        Some("#/x-gitsheets-geometry")
    );
}

#[test]
fn a_sheet_without_a_declaration_has_no_geometry() {
    let (_d, repo) = temp_repo();
    let cfg = places_config("[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n");
    let sheet = open_places(&repo, &[(".gitsheets/places.toml", cfg.as_str())]).unwrap();
    assert_eq!(sheet.geometry(), None);
}

#[test]
fn a_bad_declaration_in_the_sheet_schema_fails_open_naming_the_config() {
    let (_d, repo) = temp_repo();
    let cfg = places_config(
        "[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\nx-gitsheets-geometry = { latitude = 'lat', longitude = 'lng' }\n",
    );
    let err = open_err(open_places(
        &repo,
        &[(".gitsheets/places.toml", cfg.as_str())],
    ));
    assert_eq!(err.code(), "config_invalid");
    assert!(
        err.to_string()
            .contains(".gitsheets/places.toml [gitsheet.schema]"),
        "{err}"
    );
}

#[test]
fn a_root_ref_schema_reads_the_fields_from_the_file() {
    let (_d, repo) = temp_repo();
    let cfg = places_config(
        "[gitsheet.schema]\n\"$ref\" = './schemas/place.schema.json'\nx-gitsheets-geometry = { latitude = 'lat', longitude = 'lng' }\n",
    );
    let file = r#"{"type":"object","required":["slug"],"properties":{"slug":{"type":"string"},"lat":{"type":"number"},"lng":{"type":"number"}}}"#;
    let files = [
        (".gitsheets/places.toml", cfg.as_str()),
        (".gitsheets/schemas/place.schema.json", file),
    ];
    let sheet = open_places(&repo, &files).expect("declaration beside a root $ref opens");
    assert!(sheet.geometry().is_some());
    assert_eq!(
        upsert_issues(&repo, &files, "slug = 'a'\nlat = 0\nlng = 200\n").len(),
        1
    );
}

#[test]
fn a_schema_file_root_still_rejects_the_keyword() {
    let (_d, repo) = temp_repo();
    let cfg = places_config("[gitsheet.schema]\n\"$ref\" = './schemas/place.schema.json'\n");
    let file = r#"{"type":"object","required":["slug"],"x-gitsheets-geometry":{"field":"shape"},"properties":{"slug":{"type":"string"},"shape":{"type":"object"}}}"#;
    let files = [
        (".gitsheets/places.toml", cfg.as_str()),
        (".gitsheets/schemas/place.schema.json", file),
    ];
    let err = open_err(open_places(&repo, &files));
    assert_eq!(err.code(), "config_invalid");
    assert!(err.to_string().contains("schema file"), "{err}");
    assert!(err.to_string().contains("x-gitsheets-geometry"), "{err}");
}

#[test]
fn a_contract_declares_geometry_and_issues_name_it() {
    let (_d, repo) = temp_repo();
    let cfg = places_config(&format!(
        "implements = ['{CONTRACT}']\n[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n"
    ));
    let (cpath, ctext) = contract_file(CONTRACT, CONTRACT_POINT);
    let files = [
        (".gitsheets/places.toml", cfg.as_str()),
        (cpath.as_str(), ctext.as_str()),
    ];
    let sheet = open_places(&repo, &files).unwrap();
    assert_eq!(
        sheet.geometry(),
        Some(&Declaration::Point {
            latitude: "lat".into(),
            longitude: "lng".into()
        })
    );
    let issues = upsert_issues(&repo, &files, "slug = 'a'\nlng = 2\n");
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].contract.as_deref(), Some(CONTRACT));
    assert_eq!(
        issues[0].schema_path.as_deref(),
        Some("#/allOf/0/x-gitsheets-geometry")
    );
    assert_eq!(issues[0].path, vec!["lat".to_string()]);
}

#[test]
fn a_bad_declaration_in_a_contract_is_contract_invalid() {
    let (_d, repo) = temp_repo();
    let cfg = places_config(&format!(
        "implements = ['{CONTRACT}']\n[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n"
    ));
    // The contract names fields it does not define (rule 3).
    let (cpath, ctext) = contract_file(
        CONTRACT,
        "type = 'object'\nx-gitsheets-geometry = { latitude = 'lat', longitude = 'lng' }\n",
    );
    let files = [
        (".gitsheets/places.toml", cfg.as_str()),
        (cpath.as_str(), ctext.as_str()),
    ];
    let err = open_err(open_places(&repo, &files));
    assert_eq!(err.code(), "contract_invalid");

    // The pre-vendor gate (`contracts adopt`) says the same.
    let doc = crate::validation::value_to_json(&toml(&format!(
        "\"$id\" = 'https://{CONTRACT}'\ntype = 'object'\nx-gitsheets-geometry = {{ field = 'shape' }}\n"
    )));
    let err = contract::check_contract_document(CONTRACT, &doc).unwrap_err();
    assert_eq!(err.code(), "contract_invalid");
    // ...and accepts a good one.
    let good = crate::validation::value_to_json(&toml(&format!(
        "\"$id\" = 'https://{CONTRACT}'\n{CONTRACT_POINT}"
    )));
    contract::check_contract_document(CONTRACT, &good)
        .expect("a contract declaring geometry adopts");
}

#[test]
fn rule_4_different_declarations_fail_open_naming_both() {
    let (_d, repo) = temp_repo();
    let cfg = places_config(&format!(
        "implements = ['{CONTRACT}']\n[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\nx-gitsheets-geometry = {{ latitude = 'lng', longitude = 'lat' }}\n[gitsheet.schema.properties.lat]\ntype = 'number'\n[gitsheet.schema.properties.lng]\ntype = 'number'\n"
    ));
    let (cpath, ctext) = contract_file(CONTRACT, CONTRACT_POINT);
    let files = [
        (".gitsheets/places.toml", cfg.as_str()),
        (cpath.as_str(), ctext.as_str()),
    ];
    let err = open_err(open_places(&repo, &files));
    assert_eq!(err.code(), "config_invalid");
    let msg = err.to_string();
    assert!(msg.contains(&format!("contract {CONTRACT:?}")), "{msg}");
    assert!(
        msg.contains(".gitsheets/places.toml [gitsheet.schema]"),
        "{msg}"
    );
}

#[test]
fn rule_4_two_contracts_that_differ_fail_open() {
    let (_d, repo) = temp_repo();
    let other = "example.org/routes/v1";
    let cfg = places_config(&format!(
        "implements = ['{CONTRACT}', '{other}']\n[gitsheet.schema]\ntype = 'object'\nrequired = ['slug']\n"
    ));
    let (p1, t1) = contract_file(CONTRACT, CONTRACT_POINT);
    let (p2, t2) = contract_file(other, ROUTE_SCHEMA);
    let files = [
        (".gitsheets/places.toml", cfg.as_str()),
        (p1.as_str(), t1.as_str()),
        (p2.as_str(), t2.as_str()),
    ];
    let err = open_err(open_places(&repo, &files));
    assert_eq!(err.code(), "config_invalid");
    assert!(err.to_string().contains(other), "{err}");
}

#[test]
fn rule_4_equal_declarations_are_one_and_each_branch_asserts() {
    let (_d, repo) = temp_repo();
    let cfg = places_config(&format!("implements = ['{CONTRACT}']\n{PLACES_SCHEMA}"));
    let (cpath, ctext) = contract_file(CONTRACT, CONTRACT_POINT);
    let files = [
        (".gitsheets/places.toml", cfg.as_str()),
        (cpath.as_str(), ctext.as_str()),
    ];
    let sheet = open_places(&repo, &files).expect("equal declarations open");
    assert!(sheet.geometry().is_some());
    let issues = upsert_issues(&repo, &files, "slug = 'a'\nlat = 0\nlng = 181\n");
    let mut contracts: Vec<Option<String>> = issues.iter().map(|i| i.contract.clone()).collect();
    contracts.sort();
    assert_eq!(
        contracts,
        vec![None, Some(CONTRACT.to_string())],
        "{issues:?}"
    );
}

#[test]
fn a_local_declaration_may_add_geometry_to_a_contract_without_one() {
    let (_d, repo) = temp_repo();
    let cfg = places_config(&format!("implements = ['{CONTRACT}']\n{PLACES_SCHEMA}"));
    let (cpath, ctext) = contract_file(
        CONTRACT,
        "type = 'object'\n[properties.name]\ntype = 'string'\n",
    );
    let files = [
        (".gitsheets/places.toml", cfg.as_str()),
        (cpath.as_str(), ctext.as_str()),
    ];
    open_places(&repo, &files).expect("producer-local geometry opens");
    let issues = upsert_issues(&repo, &files, "slug = 'a'\nlat = -91\nlng = 0\n");
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].contract, None);
    assert_eq!(
        issues[0].schema_path.as_deref(),
        Some("#/allOf/1/x-gitsheets-geometry")
    );
}

#[test]
fn the_declaration_survives_canonical_toml() {
    let doc = toml(&format!("\"$id\" = 'https://{CONTRACT}'\n{CONTRACT_POINT}"));
    let text = canonical::serialize(&doc).unwrap();
    assert!(
        text.contains("[x-gitsheets-geometry]\nlatitude = \"lat\"\nlongitude = \"lng\"\n"),
        "{text}"
    );
    assert_eq!(
        canonical::serialize(&canonical::parse(&text).unwrap()).unwrap(),
        text
    );
}
