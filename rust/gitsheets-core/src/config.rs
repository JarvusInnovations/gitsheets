//! Sheet configuration — parsing `.gitsheets/<name>.toml` into a [`SheetConfig`].
//!
//! This is the first half of the `Sheet` state machine: turning the persisted
//! `[gitsheet]` definition block into the typed shape the upsert/query pipeline
//! composes (path template source, field sort rules, JSON Schema, storage
//! format). A behavior-preserving Rust port of `loadConfig` in
//! `packages/gitsheets/src/sheet.ts`, per `specs/api/sheet.md` and
//! `specs/api/store.md`.
//!
//! Config parsing is a **definition** concern, so malformed/missing config maps
//! to the `ConfigError` taxonomy ([`Error::ConfigMissing`] /
//! [`Error::ConfigInvalid`]) — never a record error.

use crate::checks::{parse_checks, CheckDef};
use crate::error::{Error, Result};
use crate::generate::GenerateKind;
use crate::title::Titler;
use crate::value::Value;
use indexmap::IndexMap;

/// A sort rule for an array-valued field (`[gitsheet.fields.<name>] sort = …`).
/// Mirrors the JS `SortRule` union: a boolean, a list of field names (ASC each),
/// a `{field: "ASC"|"DESC"}` directive map, or a raw-JS comparator body.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SortRule {
    /// `true` → natural/locale-ish ascending; `false` → leave order untouched.
    All(bool),
    /// `["a", "b"]` → compare by each field, ascending.
    Fields(Vec<String>),
    /// `{a = "ASC", b = "DESC"}` → compare by each field in the given direction.
    Directives(Vec<(String, SortDir)>),
    /// A raw-JS comparator body `(a, b) => { <rule> }` — the escape hatch.
    Raw(String),
}

/// A sort direction in a `{field: dir}` directive map.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SortDir {
    Asc,
    Desc,
}

/// Per-field configuration (`[gitsheet.fields.<name>]`): the per-field rules
/// that are not record shape — `sort` (normalization), `reference`
/// (`specs/behaviors/references.md`) and `generate`
/// (`specs/behaviors/generated-ids.md`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FieldConfig {
    pub sort: Option<SortRule>,
    pub reference: Option<ReferenceConfig>,
    pub generate: Option<GenerateKind>,
}

/// A parsed `[gitsheet.fields.<name>].reference` (`specs/behaviors/references.md`
/// "Declaration"): one fixed target, whose values are bare keys (or values of
/// a target field), or a list of allowed targets, whose values are reference
/// tables `{ sheet, key, source? }`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReferenceConfig {
    /// `{ sheet, field?, source? }` — the form references have always had,
    /// plus an optional source.
    One {
        /// The target sheet's name.
        sheet: String,
        /// The target field that identifies a record; `None` → the target's key.
        field: Option<String>,
        /// The source the target sheet belongs to; `None` → this tree.
        source: Option<String>,
    },
    /// `{ targets = [...] }` — values name their own target.
    Many { targets: Vec<TargetPattern> },
}

/// One entry of a `targets` list: `'<sheet>'`, `'*'`, `'<source>:<sheet>'`
/// or `'<source>:*'`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct TargetPattern {
    /// `None` → this tree.
    pub source: Option<String>,
    /// `None` → any sheet (`*`).
    pub sheet: Option<String>,
}

impl TargetPattern {
    /// Whether a concrete `(source, sheet)` is allowed by this pattern.
    pub fn allows(&self, source: Option<&str>, sheet: &str) -> bool {
        self.source.as_deref() == source && self.sheet.as_deref().is_none_or(|s| s == sheet)
    }

    /// The pattern as written in config.
    pub fn render(&self) -> String {
        let sheet = self.sheet.as_deref().unwrap_or("*");
        match &self.source {
            Some(src) => format!("{src}:{sheet}"),
            None => sheet.to_string(),
        }
    }
}

/// Whether `name` is a valid source name (`specs/behaviors/sources.md` "The
/// source file"): one or more of `A-Z a-z 0-9 _ . -`, starting with a letter
/// or digit.
pub fn valid_source_name(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// The storage format a sheet's records are written as.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FormatKind {
    Toml,
    Markdown,
    Mdx,
}

impl FormatKind {
    /// The file extension (with leading dot) records of this format are written
    /// as. Matches the JS `Format.extension`.
    pub fn extension(self) -> &'static str {
        match self {
            FormatKind::Toml => ".toml",
            FormatKind::Markdown => ".md",
            FormatKind::Mdx => ".mdx",
        }
    }

    fn from_type(s: &str) -> Result<Self> {
        match s {
            "toml" => Ok(FormatKind::Toml),
            "markdown" => Ok(FormatKind::Markdown),
            "mdx" => Ok(FormatKind::Mdx),
            other => Err(Error::ConfigInvalid {
                message: format!("unknown sheet format {other:?} — registered: toml, markdown, mdx"),
            }),
        }
    }
}

/// Resolved `[gitsheet.format]` config. Defaults to `type = "toml"`.
#[derive(Clone, Debug, PartialEq)]
pub struct FormatConfig {
    pub kind: FormatKind,
    /// The field holding the body text (markdown/mdx only).
    pub body: Option<String>,
    /// The field denormalized from the body's first H1 (markdown/mdx only).
    pub title: Option<String>,
    /// Whether to normalize the body on write with the native
    /// `dprint-plugin-markdown` formatter (markdown/mdx only). Defaults to
    /// `true`; `normalize = false` frames the body verbatim. See
    /// [`crate::codec::normalize_body`].
    pub normalize: bool,
}

impl FormatConfig {
    pub fn extension(&self) -> &'static str {
        self.kind.extension()
    }
}

/// A parsed sheet definition.
#[derive(Clone, Debug, PartialEq)]
pub struct SheetConfig {
    /// The data subtree this sheet's records live under (default `.`).
    pub root: String,
    /// The path-template source (`gitsheet.path`).
    pub path: String,
    /// The title-template source (`gitsheet.title`), when declared
    /// (`specs/behaviors/titles.md`). Not `[gitsheet.format].title`, which
    /// names the field a markdown body's heading is copied to.
    pub title: Option<String>,
    /// Per-field config, keyed by field name.
    pub fields: IndexMap<String, FieldConfig>,
    /// The `[gitsheet.schema]` JSON Schema, if present.
    pub schema: Option<Value>,
    /// The storage format.
    pub format: FormatConfig,
    /// Declared contract names (`gitsheet.implements`) — see
    /// `specs/behaviors/contracts.md` "Declaration: implements". Empty when
    /// the sheet declares no contracts (the default, and the only case for a
    /// sheet written before contracts existed).
    pub implements: Vec<String>,
    /// The `[gitsheet.rollup]` table, when this is a rollup sheet
    /// (`specs/behaviors/rollups.md`). Resolved against its source at
    /// sheet-open ([`crate::rollup`]).
    pub rollup: Option<RollupConfig>,
    /// The `[gitsheet.attachments]` policy, when the sheet declares one
    /// (`specs/behaviors/attachments.md` "Attachment policy"). `None`: no
    /// limits.
    pub attachments: Option<AttachmentPolicy>,
    /// `[[gitsheet.checks]]`, in declared order (`specs/behaviors/checks.md`).
    /// Compiled at sheet-open.
    pub checks: Vec<CheckDef>,
}

impl SheetConfig {
    /// This sheet's title rule on its own (`specs/behaviors/titles.md`).
    pub fn titler(&self) -> Result<Titler> {
        Titler::compile(&self.path, self.title.as_deref(), self.format.body.as_deref())
    }

    /// [`Titler::title_beside`], compiling the rule each time: for reporting a
    /// problem, not for a listing.
    pub(crate) fn title_beside(&self, record: &Value, key: &str) -> Option<String> {
        if self.title.is_none() && self.format.body.is_none() {
            return None;
        }
        self.titler().ok()?.title_beside(record, key)
    }
}

/// An attachment type the policy can allow: its MIME type, the name
/// extensions that give it, and the leading bytes its content must have
/// (`specs/behaviors/attachments.md` "Attachment types").
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AttachmentType {
    Jpeg,
    Png,
    Webp,
}

impl AttachmentType {
    /// Every type, in the spec's table order.
    pub const ALL: [AttachmentType; 3] = [
        AttachmentType::Jpeg,
        AttachmentType::Png,
        AttachmentType::Webp,
    ];

    pub fn mime(self) -> &'static str {
        match self {
            AttachmentType::Jpeg => "image/jpeg",
            AttachmentType::Png => "image/png",
            AttachmentType::Webp => "image/webp",
        }
    }

    pub fn from_mime(mime: &str) -> Option<AttachmentType> {
        Self::ALL.into_iter().find(|t| t.mime() == mime)
    }

    /// The type an attachment name's extension gives (the text after the
    /// last `.`, compared case-insensitively), if any.
    pub fn from_name(name: &str) -> Option<AttachmentType> {
        let (_, ext) = name.rsplit_once('.')?;
        match ext.to_ascii_lowercase().as_str() {
            "jpg" | "jpeg" => Some(AttachmentType::Jpeg),
            "png" => Some(AttachmentType::Png),
            "webp" => Some(AttachmentType::Webp),
            _ => None,
        }
    }

    /// Whether `bytes` begin with this type's signature.
    pub fn signature_matches(self, bytes: &[u8]) -> bool {
        match self {
            AttachmentType::Jpeg => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
            AttachmentType::Png => {
                bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
            }
            AttachmentType::Webp => {
                bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP"
            }
        }
    }

    /// The most leading bytes any signature needs.
    pub const SIGNATURE_LEN: usize = 12;
}

/// A parsed `[gitsheet.attachments]` table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttachmentPolicy {
    /// `maxSize`: the largest attachment a write may place, in bytes.
    pub max_size: u64,
    /// `types`: the types a write may place, in declaration order.
    pub types: Vec<AttachmentType>,
    /// `maxCount`: the most attachments a write that adds one may leave a
    /// record with.
    pub max_count: u64,
    /// `metadata`: whether a write strips the attachment's metadata
    /// (`specs/behaviors/attachments.md` "Metadata stripping"). Absent in the
    /// table: [`AttachmentMetadata::Strip`].
    pub metadata: AttachmentMetadata,
}

/// The `metadata` key of `[gitsheet.attachments]`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum AttachmentMetadata {
    /// Remove metadata blocks before storing (the default).
    #[default]
    Strip,
    /// Store the bytes exactly as given.
    Keep,
}

impl AttachmentMetadata {
    pub fn as_str(self) -> &'static str {
        match self {
            AttachmentMetadata::Strip => "strip",
            AttachmentMetadata::Keep => "keep",
        }
    }
}

/// A parsed `[gitsheet.rollup]` table: the source sheet and the aggregates
/// (already parsed — a malformed aggregate is `config_invalid` here).
#[derive(Clone, Debug)]
pub struct RollupConfig {
    /// `from` — the source sheet's name, in the same `.gitsheets/` directory.
    pub from: String,
    /// `[gitsheet.rollup.aggregates]`, in declaration order.
    pub aggregates: crate::aggregate::Aggregates,
}

impl PartialEq for RollupConfig {
    fn eq(&self, other: &Self) -> bool {
        self.from == other.from
            && self.aggregates.specs.len() == other.aggregates.specs.len()
            && self
                .aggregates
                .specs
                .iter()
                .zip(&other.aggregates.specs)
                .all(|(a, b)| a.name == b.name && a.form == b.form && a.group_by == b.group_by)
    }
}

fn as_table(v: &Value) -> Option<&IndexMap<String, Value>> {
    match v {
        Value::Table(t) => Some(t),
        _ => None,
    }
}

fn as_str(v: &Value) -> Option<&str> {
    match v {
        Value::String(s) => Some(s.as_str()),
        _ => None,
    }
}

/// Parse a sheet config from the already-parsed config-file [`Value`]. `source`
/// names the config path for diagnostics (e.g. `.gitsheets/users.toml`).
///
/// Mirrors `loadConfig` (`sheet.ts`): requires a `[gitsheet]` table with a
/// non-empty `path`; reads `root` (default `.`), `fields.<f>.sort`, `schema`,
/// and `[gitsheet.format]`; enforces the body-field rules (markdown requires a
/// body; the body field must not collide with the path template).
pub fn parse_config(raw: &Value, source: &str) -> Result<SheetConfig> {
    let top = as_table(raw).ok_or_else(|| Error::ConfigInvalid {
        message: format!("{source}: config is not a table"),
    })?;
    let gitsheet = top
        .get("gitsheet")
        .and_then(as_table)
        .ok_or_else(|| Error::ConfigInvalid {
            message: format!("{source}: missing [gitsheet] table"),
        })?;

    // path (required, non-empty)
    let path = gitsheet
        .get("path")
        .and_then(as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Error::ConfigInvalid {
            message: format!("{source}: gitsheet.path must be a non-empty string"),
        })?
        .to_string();

    // title (optional, non-empty)
    let title = match gitsheet.get("title") {
        None => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(_) => {
            return Err(Error::ConfigInvalid {
                message: format!("{source}: gitsheet.title must be a non-empty string"),
            })
        }
    };

    // root (default ".")
    let root = match gitsheet.get("root") {
        None => ".".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(_) => {
            return Err(Error::ConfigInvalid {
                message: format!("{source}: gitsheet.root must be a string"),
            })
        }
    };

    // fields
    let mut fields: IndexMap<String, FieldConfig> = IndexMap::new();
    if let Some(fields_val) = gitsheet.get("fields") {
        let fields_table = as_table(fields_val).ok_or_else(|| Error::ConfigInvalid {
            message: format!("{source}: gitsheet.fields must be a table"),
        })?;
        for (fname, fcfg) in fields_table {
            let Some(fcfg_table) = as_table(fcfg) else {
                continue;
            };
            let mut entry = FieldConfig::default();
            if let Some(sort) = fcfg_table.get("sort") {
                entry.sort = Some(parse_sort_rule(sort, source, fname)?);
            }
            if let Some(reference) = fcfg_table.get("reference") {
                entry.reference = Some(parse_reference(reference, source, fname)?);
            }
            if let Some(generate) = fcfg_table.get("generate") {
                let kind = as_str(generate).and_then(GenerateKind::from_name);
                entry.generate = Some(kind.ok_or_else(|| Error::ConfigInvalid {
                    message: format!(
                        "{source}: gitsheet.fields.{fname}.generate must be \"ulid\" or \"microid\""
                    ),
                })?);
            }
            fields.insert(fname.clone(), entry);
        }
    }

    // schema
    let schema = match gitsheet.get("schema") {
        None => None,
        Some(v @ Value::Table(_)) => Some(v.clone()),
        Some(_) => {
            return Err(Error::ConfigInvalid {
                message: format!(
                    "{source}: gitsheet.schema must be a table representing a JSON Schema"
                ),
            })
        }
    };

    // format
    let format = parse_format(gitsheet.get("format"), source)?;

    // implements (declared contract names — pure intent, validated against
    // the name rules; resolution against the vendored store happens at
    // sheet-open, not here, since it needs the committed tree).
    let mut implements: Vec<String> = Vec::new();
    if let Some(impl_val) = gitsheet.get("implements") {
        let Value::Array(items) = impl_val else {
            return Err(Error::ConfigInvalid {
                message: format!("{source}: gitsheet.implements must be an array of strings"),
            });
        };
        for item in items {
            let Value::String(name) = item else {
                return Err(Error::ConfigInvalid {
                    message: format!("{source}: gitsheet.implements entries must be strings"),
                });
            };
            crate::contract::validate_name(name).map_err(|e| Error::ConfigInvalid {
                message: format!("{source}: gitsheet.implements: {}", e.message()),
            })?;
            implements.push(name.clone());
        }
    }

    // `injectedFields` shipped in 2.8.0 as an exemption from the template
    // check and was removed the next release: a record carries every field
    // its path renders (specs/principles.md "Records carry their own path").
    // Reject the key loudly so nobody silently loses the check's escape.
    if gitsheet.contains_key("injectedFields") {
        return Err(Error::ConfigInvalid {
            message: format!(
                "{source}: gitsheet.injectedFields was removed — a record carries every field its path template renders; add the field to the schema's `required` list instead (specs/principles.md \"Records carry their own path\")"
            ),
        });
    }

    // Body-field presence rules. (The body↔template *collision* check needs the
    // compiled template's field names, so it lives in `Sheet::open`.)
    if format.body.is_some() {
        if !matches!(format.kind, FormatKind::Markdown | FormatKind::Mdx) {
            return Err(Error::ConfigInvalid {
                message: format!(
                    "{source}: [gitsheet.format].body only applies to markdown/mdx formats"
                ),
            });
        }
    } else if matches!(format.kind, FormatKind::Markdown | FormatKind::Mdx) {
        return Err(Error::ConfigInvalid {
            message: format!(
                "{source}: [gitsheet.format].body is required when type is \"markdown\" or \"mdx\""
            ),
        });
    }

    let rollup = match gitsheet.get("rollup") {
        None => None,
        Some(raw) => Some(parse_rollup(raw, source)?),
    };

    let attachments = match gitsheet.get("attachments") {
        None => None,
        Some(raw) => Some(parse_attachment_policy(raw, source)?),
    };

    let checks = match gitsheet.get("checks") {
        None => Vec::new(),
        Some(raw) => parse_checks(&crate::validation::value_to_json(raw)).map_err(|why| {
            Error::ConfigInvalid {
                message: format!("{source}: gitsheet.checks{why}"),
            }
        })?,
    };

    Ok(SheetConfig {
        root,
        path,
        title,
        fields,
        schema,
        format,
        implements,
        rollup,
        attachments,
        checks,
    })
}

/// Parse `[gitsheet.attachments]` strictly: `maxSize`, `types` and
/// `maxCount` required, `metadata` optional (`"strip"` or `"keep"`), no other
/// key, positive integers, a non-empty `types` from the type table
/// (`specs/behaviors/attachments.md` "Attachment policy").
fn parse_attachment_policy(raw: &Value, source: &str) -> Result<AttachmentPolicy> {
    let invalid = |m: String| Error::ConfigInvalid {
        message: format!("{source}: gitsheet.attachments{m}"),
    };
    let table = as_table(raw)
        .ok_or_else(|| invalid(" must be a table with maxSize, types and maxCount".into()))?;
    for key in table.keys() {
        if !matches!(key.as_str(), "maxSize" | "types" | "maxCount" | "metadata") {
            return Err(invalid(format!(
                " has unknown key {key:?} — expected maxSize, types, maxCount and optionally metadata"
            )));
        }
    }
    let metadata = match table.get("metadata") {
        None => AttachmentMetadata::Strip,
        Some(Value::String(v)) if v == "strip" => AttachmentMetadata::Strip,
        Some(Value::String(v)) if v == "keep" => AttachmentMetadata::Keep,
        Some(_) => return Err(invalid(".metadata must be \"strip\" or \"keep\"".into())),
    };
    let positive = |key: &str| -> Result<u64> {
        match table.get(key) {
            None => Err(invalid(format!(".{key} is required"))),
            Some(Value::Integer(n)) if *n > 0 => Ok(*n as u64),
            Some(_) => Err(invalid(format!(".{key} must be a positive integer"))),
        }
    };
    let max_size = positive("maxSize")?;
    let max_count = positive("maxCount")?;
    let allowed = AttachmentType::ALL.map(|t| t.mime()).join(", ");
    let types = match table.get("types") {
        None => return Err(invalid(".types is required".into())),
        Some(Value::Array(items)) if !items.is_empty() => {
            let mut out = Vec::new();
            for item in items {
                let Value::String(mime) = item else {
                    return Err(invalid(format!(
                        ".types entries must be strings, one of: {allowed}"
                    )));
                };
                let t = AttachmentType::from_mime(mime).ok_or_else(|| {
                    invalid(format!(
                        ".types has {mime:?}, which is not one of: {allowed}"
                    ))
                })?;
                if !out.contains(&t) {
                    out.push(t);
                }
            }
            out
        }
        Some(_) => {
            return Err(invalid(format!(
                ".types must be a non-empty array of: {allowed}"
            )))
        }
    };
    Ok(AttachmentPolicy {
        max_size,
        types,
        max_count,
        metadata,
    })
}

fn parse_reference(raw: &Value, source: &str, field: &str) -> Result<ReferenceConfig> {
    let invalid = |m: &str| Error::ConfigInvalid {
        message: format!("{source}: gitsheet.fields.{field}.reference {m}"),
    };
    let table = as_table(raw).ok_or_else(|| {
        invalid("must be a table like { sheet = '<target sheet>', field = '<target field>' } or { targets = ['<sheet>', '<source>:<sheet>'] }")
    })?;
    if table.contains_key("targets") {
        if let Some(other) = table.keys().find(|k| k.as_str() != "targets") {
            return Err(invalid(&format!(
                "has key {other:?} beside `targets` — a reference to several targets takes `targets` alone"
            )));
        }
        let Some(Value::Array(items)) = table.get("targets") else {
            return Err(invalid("`targets` must be a non-empty array of strings"));
        };
        if items.is_empty() {
            return Err(invalid("`targets` must be a non-empty array of strings"));
        }
        let mut targets: Vec<TargetPattern> = Vec::new();
        for item in items {
            let Value::String(entry) = item else {
                return Err(invalid("`targets` must be a non-empty array of strings"));
            };
            let pattern = parse_target(entry).map_err(|m| invalid(&format!("target {entry:?} {m}")))?;
            if targets.contains(&pattern) {
                return Err(invalid(&format!("lists target {entry:?} twice")));
            }
            targets.push(pattern);
        }
        return Ok(ReferenceConfig::Many { targets });
    }
    for key in table.keys() {
        if key != "sheet" && key != "field" && key != "source" {
            return Err(invalid(&format!(
                "has unknown key {key:?} — expected `sheet` and optionally `field` and `source`, or `targets`"
            )));
        }
    }
    let sheet = match table.get("sheet") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => return Err(invalid("needs `sheet`, the target sheet's name (a non-empty string), or `targets`")),
    };
    let target_field = match table.get("field") {
        None => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(_) => return Err(invalid("`field` must be a non-empty string naming a field of the target sheet")),
    };
    let target_source = match table.get("source") {
        None => None,
        Some(Value::String(s)) if valid_source_name(s) => Some(s.clone()),
        Some(_) => {
            return Err(invalid(
                "`source` must be a source name (letters, digits, `_`, `.`, `-`, starting with a letter or digit)",
            ))
        }
    };
    Ok(ReferenceConfig::One {
        sheet,
        field: target_field,
        source: target_source,
    })
}

/// Parse one `targets` entry; the error is the reason, for the caller to
/// wrap.
fn parse_target(entry: &str) -> std::result::Result<TargetPattern, String> {
    let (src, sheet) = match entry.split_once(':') {
        Some((src, sheet)) => (Some(src), sheet),
        None => (None, entry),
    };
    if sheet.is_empty() || sheet.contains(':') {
        return Err("must be '<sheet>', '*', '<source>:<sheet>' or '<source>:*'".into());
    }
    if let Some(src) = src {
        if !valid_source_name(src) {
            return Err(format!(
                "names source {src:?}, which is not a source name (letters, digits, `_`, `.`, `-`, starting with a letter or digit)"
            ));
        }
    }
    Ok(TargetPattern {
        source: src.map(str::to_string),
        sheet: if sheet == "*" { None } else { Some(sheet.to_string()) },
    })
}

fn parse_rollup(raw: &Value, source: &str) -> Result<RollupConfig> {
    let invalid = |m: String| Error::ConfigInvalid {
        message: format!("{source}: [gitsheet.rollup] {m}"),
    };
    let table = as_table(raw).ok_or_else(|| invalid("must be a table".into()))?;
    for key in table.keys() {
        if key != "from" && key != "aggregates" {
            return Err(invalid(format!(
                "has unknown key {key:?} — expected `from` and `aggregates`"
            )));
        }
    }
    let from = table
        .get("from")
        .and_then(as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("needs `from`, the source sheet's name (a non-empty string)".into()))?
        .to_string();
    let aggs_raw = table
        .get("aggregates")
        .ok_or_else(|| invalid("needs an `[gitsheet.rollup.aggregates]` table".into()))?;
    let aggregates = crate::aggregate::Aggregates::from_value(aggs_raw)
        .map_err(|e| invalid(format!("aggregates: {}", e.message())))?;
    if aggregates.specs.is_empty() {
        return Err(invalid("aggregates must declare at least one aggregate".into()));
    }
    Ok(RollupConfig { from, aggregates })
}

fn parse_format(raw: Option<&Value>, source: &str) -> Result<FormatConfig> {
    let Some(raw) = raw else {
        return Ok(FormatConfig {
            kind: FormatKind::Toml,
            body: None,
            title: None,
            normalize: true,
        });
    };
    let table = as_table(raw).ok_or_else(|| Error::ConfigInvalid {
        message: format!("{source}: [gitsheet.format] must be a table"),
    })?;
    let kind = match table.get("type") {
        Some(Value::String(s)) => FormatKind::from_type(s).map_err(|e| Error::ConfigInvalid {
            message: format!("{source}: {}", e.message()),
        })?,
        _ => FormatKind::Toml,
    };
    let body = table.get("body").and_then(as_str).map(|s| s.to_string());
    let title = table.get("title").and_then(as_str).map(|s| s.to_string());
    // normalize: defaults to `true` (native dprint body normalization on write);
    // `normalize = false` frames the body verbatim. A non-boolean value is a
    // config error.
    let normalize = match table.get("normalize") {
        None => true,
        Some(Value::Boolean(b)) => *b,
        Some(_) => {
            return Err(Error::ConfigInvalid {
                message: format!("{source}: [gitsheet.format].normalize must be a boolean"),
            })
        }
    };
    Ok(FormatConfig {
        kind,
        body,
        title,
        normalize,
    })
}

fn parse_sort_rule(sort: &Value, source: &str, field: &str) -> Result<SortRule> {
    match sort {
        Value::Boolean(b) => Ok(SortRule::All(*b)),
        Value::String(s) => Ok(SortRule::Raw(s.clone())),
        Value::Array(items) => {
            let mut names = Vec::with_capacity(items.len());
            for it in items {
                match it {
                    Value::String(s) => names.push(s.clone()),
                    _ => {
                        return Err(Error::ConfigInvalid {
                            message: format!(
                                "{source}: gitsheet.fields.{field}.sort[] must be string field names"
                            ),
                        })
                    }
                }
            }
            Ok(SortRule::Fields(names))
        }
        Value::Table(map) => {
            let mut directives = Vec::with_capacity(map.len());
            for (k, v) in map {
                let dir = match v {
                    Value::String(s) if s == "ASC" => SortDir::Asc,
                    Value::String(s) if s == "DESC" => SortDir::Desc,
                    _ => {
                        return Err(Error::ConfigInvalid {
                            message: format!(
                                "{source}: gitsheet.fields.{field}.sort.{k} must be 'ASC' or 'DESC'"
                            ),
                        })
                    }
                };
                directives.push((k.clone(), dir));
            }
            Ok(SortRule::Directives(directives))
        }
        _ => Err(Error::ConfigInvalid {
            message: format!("{source}: gitsheet.fields.{field}.sort has invalid shape"),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::canonical;

    fn cfg(toml: &str) -> Result<SheetConfig> {
        let v = canonical::parse(toml).expect("parse toml");
        parse_config(&v, ".gitsheets/test.toml")
    }

    #[test]
    fn parses_minimal_toml_sheet() {
        let c = cfg("[gitsheet]\npath = '${{ slug }}'\nroot = 'people'\n").unwrap();
        assert_eq!(c.path, "${{ slug }}");
        assert_eq!(c.root, "people");
        assert_eq!(c.format.kind, FormatKind::Toml);
        assert_eq!(c.format.extension(), ".toml");
    }

    #[test]
    fn injected_fields_is_rejected_by_name() {
        let err = cfg("[gitsheet]\npath = '${{ org }}/${{ slug }}'\ninjectedFields = ['org']\n").err().unwrap();
        assert_eq!(err.code(), "config_invalid");
        assert!(err.message().contains("injectedFields was removed"));
        assert!(err.message().contains("principles.md"));
    }

    // ── [gitsheet.attachments] (specs/behaviors/attachments.md "Attachment policy")

    const POLICY: &str = "[gitsheet]\npath = '${{ slug }}'\n\n[gitsheet.attachments]\nmaxSize = 5_242_880\ntypes = ['image/jpeg', 'image/png', 'image/webp']\nmaxCount = 6\n";

    #[test]
    fn parses_an_attachment_policy() {
        let c = cfg(POLICY).unwrap();
        let p = c.attachments.unwrap();
        assert_eq!(p.max_size, 5_242_880);
        assert_eq!(p.max_count, 6);
        // Absent `metadata` is strip: a policy is private by default.
        assert_eq!(p.metadata, AttachmentMetadata::Strip);
        assert_eq!(
            p.types,
            vec![
                AttachmentType::Jpeg,
                AttachmentType::Png,
                AttachmentType::Webp
            ]
        );
    }

    #[test]
    fn attachment_metadata_is_strip_or_keep() {
        for (v, want) in [
            ("'strip'", AttachmentMetadata::Strip),
            ("'keep'", AttachmentMetadata::Keep),
        ] {
            let c = cfg(&format!("{POLICY}metadata = {v}\n")).unwrap();
            assert_eq!(c.attachments.unwrap().metadata, want, "{v}");
        }
        for v in ["'Strip'", "'remove'", "''", "true", "1", "['strip']"] {
            let err = cfg(&format!("{POLICY}metadata = {v}\n")).unwrap_err();
            assert_eq!(err.code(), "config_invalid", "{v}");
            assert_eq!(
                err.message(),
                ".gitsheets/test.toml: gitsheet.attachments.metadata must be \"strip\" or \"keep\"",
                "{v}"
            );
        }
    }

    #[test]
    fn no_attachment_table_is_no_policy_and_other_keys_are_ignored() {
        let c =
            cfg("[gitsheet]\npath = '${{ slug }}'\n\n[gitsheet.submissions]\nmode = 'direct'\n")
                .unwrap();
        assert_eq!(c.attachments, None);
    }

    #[test]
    fn a_malformed_attachment_policy_is_config_invalid_naming_the_key() {
        let head = "[gitsheet]\npath = '${{ slug }}'\n\n[gitsheet.attachments]\n";
        let cases: &[(&str, &str)] = &[
            (
                "types = ['image/png']\nmaxCount = 1\n",
                "maxSize is required",
            ),
            ("maxSize = 1\nmaxCount = 1\n", "types is required"),
            (
                "maxSize = 1\ntypes = ['image/png']\n",
                "maxCount is required",
            ),
            (
                "maxSize = 0\ntypes = ['image/png']\nmaxCount = 1\n",
                "maxSize must be a positive integer",
            ),
            (
                "maxSize = -5\ntypes = ['image/png']\nmaxCount = 1\n",
                "maxSize must be a positive integer",
            ),
            (
                "maxSize = 1.5\ntypes = ['image/png']\nmaxCount = 1\n",
                "maxSize must be a positive integer",
            ),
            (
                "maxSize = '1'\ntypes = ['image/png']\nmaxCount = 1\n",
                "maxSize must be a positive integer",
            ),
            (
                "maxSize = 1\ntypes = ['image/png']\nmaxCount = 0\n",
                "maxCount must be a positive integer",
            ),
            (
                "maxSize = 1\ntypes = []\nmaxCount = 1\n",
                "types must be a non-empty array",
            ),
            (
                "maxSize = 1\ntypes = 'image/png'\nmaxCount = 1\n",
                "types must be a non-empty array",
            ),
            (
                "maxSize = 1\ntypes = ['image/gif']\nmaxCount = 1\n",
                "\"image/gif\", which is not one of",
            ),
            (
                "maxSize = 1\ntypes = [1]\nmaxCount = 1\n",
                "types entries must be strings",
            ),
            (
                "maxSize = 1\ntypes = ['image/png']\nmaxCount = 1\nmaxBytes = 2\n",
                "unknown key \"maxBytes\"",
            ),
        ];
        for (body, want) in cases {
            let err = cfg(&format!("{head}{body}")).unwrap_err();
            assert_eq!(err.code(), "config_invalid", "{body}");
            assert!(err.message().contains(want), "{body}: {}", err.message());
            assert!(
                err.message()
                    .starts_with(".gitsheets/test.toml: gitsheet.attachments"),
                "{}",
                err.message()
            );
        }
        let err = cfg("[gitsheet]\npath = '${{ slug }}'\nattachments = 5\n").unwrap_err();
        assert!(err
            .message()
            .contains("gitsheet.attachments must be a table"));
    }

    #[test]
    fn attachment_types_by_name_and_signature() {
        assert_eq!(
            AttachmentType::from_name("a.JPG"),
            Some(AttachmentType::Jpeg)
        );
        assert_eq!(
            AttachmentType::from_name("a.b.jpeg"),
            Some(AttachmentType::Jpeg)
        );
        assert_eq!(
            AttachmentType::from_name("a.png"),
            Some(AttachmentType::Png)
        );
        assert_eq!(
            AttachmentType::from_name("a.webp"),
            Some(AttachmentType::Webp)
        );
        assert_eq!(AttachmentType::from_name("a.gif"), None);
        assert_eq!(AttachmentType::from_name("noext"), None);
        assert!(AttachmentType::Jpeg.signature_matches(&[0xFF, 0xD8, 0xFF, 0xE0]));
        assert!(!AttachmentType::Jpeg.signature_matches(&[0xFF, 0xD8]));
        assert!(AttachmentType::Png.signature_matches(b"\x89PNG\r\n\x1a\nrest"));
        assert!(AttachmentType::Webp.signature_matches(b"RIFF\0\0\0\0WEBPVP8 "));
        assert!(!AttachmentType::Webp.signature_matches(b"RIFF\0\0\0\0WAVE"));
    }

    #[test]
    fn defaults_root_to_dot() {
        let c = cfg("[gitsheet]\npath = '${{ slug }}'\n").unwrap();
        assert_eq!(c.root, ".");
    }

    #[test]
    fn missing_gitsheet_table_is_config_invalid() {
        let err = cfg("foo = 1\n").unwrap_err();
        assert_eq!(err.code(), "config_invalid");
    }

    #[test]
    fn empty_path_is_config_invalid() {
        let err = cfg("[gitsheet]\npath = ''\n").unwrap_err();
        assert_eq!(err.code(), "config_invalid");
    }

    #[test]
    fn parses_field_sort_rules() {
        let c = cfg(
            "[gitsheet]\npath = '${{ slug }}'\n[gitsheet.fields.tags]\nsort = true\n[gitsheet.fields.cats]\nsort = ['a', 'b']\n[gitsheet.fields.dirs]\nsort = { a = 'ASC', b = 'DESC' }\n",
        )
        .unwrap();
        assert_eq!(c.fields["tags"].sort, Some(SortRule::All(true)));
        assert_eq!(
            c.fields["cats"].sort,
            Some(SortRule::Fields(vec!["a".into(), "b".into()]))
        );
        assert_eq!(
            c.fields["dirs"].sort,
            Some(SortRule::Directives(vec![
                ("a".into(), SortDir::Asc),
                ("b".into(), SortDir::Desc)
            ]))
        );
    }

    #[test]
    fn markdown_requires_body() {
        let err = cfg("[gitsheet]\npath = '${{ slug }}'\n[gitsheet.format]\ntype = 'markdown'\n")
            .unwrap_err();
        assert_eq!(err.code(), "config_invalid");
        assert!(err.message().contains("body is required"));
    }

    #[test]
    fn body_only_on_markdown() {
        let err = cfg(
            "[gitsheet]\npath = '${{ slug }}'\n[gitsheet.format]\ntype = 'toml'\nbody = 'content'\n",
        )
        .unwrap_err();
        assert_eq!(err.code(), "config_invalid");
    }
    #[test]
    fn markdown_with_valid_body_parses() {
        let c = cfg("[gitsheet]\npath = '${{ slug }}'\n[gitsheet.format]\ntype = 'markdown'\nbody = 'content'\ntitle = 'name'\n")
            .unwrap();
        assert_eq!(c.format.kind, FormatKind::Markdown);
        assert_eq!(c.format.body.as_deref(), Some("content"));
        assert_eq!(c.format.title.as_deref(), Some("name"));
        assert_eq!(c.format.extension(), ".md");
    }

    #[test]
    fn parses_schema_block() {
        let c = cfg("[gitsheet]\npath = '${{ slug }}'\n[gitsheet.schema]\ntype = 'object'\n").unwrap();
        assert!(c.schema.is_some());
    }

    #[test]
    fn defaults_implements_to_empty() {
        let c = cfg("[gitsheet]\npath = '${{ slug }}'\n").unwrap();
        assert!(c.implements.is_empty());
    }

    #[test]
    fn parses_implements_array() {
        let c = cfg(
            "[gitsheet]\npath = '${{ slug }}'\nimplements = ['gitsheets.io/meals/v1', 'gitsheets.io/meals/v1.1']\n",
        )
        .unwrap();
        assert_eq!(
            c.implements,
            vec!["gitsheets.io/meals/v1".to_string(), "gitsheets.io/meals/v1.1".to_string()]
        );
    }

    #[test]
    fn invalid_contract_name_in_implements_is_config_invalid() {
        let err = cfg("[gitsheet]\npath = '${{ slug }}'\nimplements = ['no-slash-here']\n").unwrap_err();
        assert_eq!(err.code(), "config_invalid");
        assert!(err.message().contains("implements"));
    }

    #[test]
    fn implements_non_array_is_config_invalid() {
        let err = cfg("[gitsheet]\npath = '${{ slug }}'\nimplements = 'oops'\n").unwrap_err();
        assert_eq!(err.code(), "config_invalid");
    }

    #[test]
    fn implements_non_string_entry_is_config_invalid() {
        let err = cfg("[gitsheet]\npath = '${{ slug }}'\nimplements = [1]\n").unwrap_err();
        assert_eq!(err.code(), "config_invalid");
    }

    #[test]
    fn parses_references_inline_and_table() {
        let c = cfg("[gitsheet]\npath = '${{ slug }}'\n[gitsheet.fields.org]\nreference = { sheet = 'orgs', field = 'title' }\n[gitsheet.fields.owner.reference]\nsheet = 'people'\n").unwrap();
        assert_eq!(
            c.fields["org"].reference,
            Some(ReferenceConfig::One { sheet: "orgs".into(), field: Some("title".into()), source: None })
        );
        assert_eq!(
            c.fields["owner"].reference,
            Some(ReferenceConfig::One { sheet: "people".into(), field: None, source: None })
        );
    }

    #[test]
    fn parses_source_and_target_lists() {
        let c = cfg("[gitsheet]\npath = '${{ slug }}'\n[gitsheet.fields.acct]\nreference = { source = 'crm', sheet = 'accounts' }\n[gitsheet.fields.subject]\nreference = { targets = ['invoices', '*', 'crm:accounts', 'crm:*'] }\n").unwrap();
        assert_eq!(
            c.fields["acct"].reference,
            Some(ReferenceConfig::One { sheet: "accounts".into(), field: None, source: Some("crm".into()) })
        );
        let Some(ReferenceConfig::Many { targets }) = &c.fields["subject"].reference else { panic!() };
        let rendered: Vec<String> = targets.iter().map(TargetPattern::render).collect();
        assert_eq!(rendered, vec!["invoices", "*", "crm:accounts", "crm:*"]);
        assert!(targets[1].allows(None, "anything"));
        assert!(!targets[1].allows(Some("crm"), "anything"));
        assert!(targets[2].allows(Some("crm"), "accounts"));
        assert!(!targets[2].allows(Some("crm"), "contacts"));
        assert!(targets[3].allows(Some("crm"), "contacts"));
        assert!(!targets[3].allows(Some("erp"), "contacts"));
    }

    #[test]
    fn source_names() {
        for good in ["crm", "a", "0", "my-src.v2_x"] {
            assert!(valid_source_name(good), "{good}");
        }
        for bad in ["", "-x", ".x", "a:b", "a=b", "a b", "a/b"] {
            assert!(!valid_source_name(bad), "{bad}");
        }
    }

    #[test]
    fn malformed_references_are_config_invalid() {
        for bad in [
            "reference = 'orgs'",
            "reference = { field = 'title' }",
            "reference = { sheet = '' }",
            "reference = { sheet = 'orgs', field = 1 }",
            "reference = { sheet = 'orgs', on_delete = 'cascade' }",
            "reference = { sheet = 'orgs', source = 'bad name' }",
            "reference = { sheet = 'orgs', source = ':x' }",
            "reference = { targets = [] }",
            "reference = { targets = 'orgs' }",
            "reference = { targets = [1] }",
            "reference = { targets = ['orgs', 'orgs'] }",
            "reference = { targets = ['orgs'], sheet = 'orgs' }",
            "reference = { targets = ['a:b:c'] }",
            "reference = { targets = ['crm:'] }",
            "reference = { targets = [':accounts'] }",
            "reference = { targets = ['bad name:accounts'] }",
        ] {
            let err = cfg(&format!("[gitsheet]\npath = '${{{{ slug }}}}'\n[gitsheet.fields.org]\n{bad}\n")).unwrap_err();
            assert_eq!(err.code(), "config_invalid", "{bad}");
            assert!(err.message().contains("gitsheet.fields.org.reference"), "{bad}: {}", err.message());
        }
    }

    #[test]
    fn parses_generate_and_refuses_other_kinds() {
        let head = "[gitsheet]\npath = '${{ id }}'\n[gitsheet.fields.id]\n";
        for (kind, want) in [("ulid", GenerateKind::Ulid), ("microid", GenerateKind::Microid)] {
            let c = cfg(&format!("{head}generate = '{kind}'\n")).unwrap();
            assert_eq!(c.fields["id"].generate, Some(want));
        }
        for bad in ["'uuid'", "'ULID'", "''", "true", "1", "{ kind = 'ulid' }"] {
            let err = cfg(&format!("{head}generate = {bad}\n")).unwrap_err();
            assert_eq!(err.code(), "config_invalid", "{bad}");
            assert!(err.message().contains("gitsheet.fields.id.generate must be"), "{}", err.message());
        }
    }

    #[test]
    fn parses_checks_in_order_and_names_the_config_on_error() {
        let head = "[gitsheet]\npath = '${{ id }}'\n";
        assert!(cfg(head).unwrap().checks.is_empty());
        let c = cfg(&format!("{head}[[gitsheet.checks]]\nname = 'b'\nexpr = 'true'\n[[gitsheet.checks]]\nname = 'a'\nexpr = 'x > 1'\nmessage = 'm'\n")).unwrap();
        assert_eq!(c.checks.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["b", "a"]);
        assert_eq!(c.checks[1].message.as_deref(), Some("m"));
        let err = cfg(&format!("{head}[[gitsheet.checks]]\nname = 'b'\n")).unwrap_err();
        assert_eq!(err.code(), "config_invalid");
        assert_eq!(
            err.message(),
            ".gitsheets/test.toml: gitsheet.checks \"b\" needs `expr`, a non-empty JS expression"
        );
    }

    #[test]
    fn normalize_defaults_to_true_when_absent() {
        let c = cfg("[gitsheet]\npath = '${{ slug }}'\n[gitsheet.format]\ntype = 'markdown'\nbody = 'body'\n").unwrap();
        assert!(c.format.normalize);
    }

    #[test]
    fn normalize_false_disables() {
        let c = cfg("[gitsheet]\npath = '${{ slug }}'\n[gitsheet.format]\ntype = 'markdown'\nbody = 'body'\nnormalize = false\n").unwrap();
        assert!(!c.format.normalize);
    }

    #[test]
    fn normalize_non_boolean_is_config_invalid() {
        let err = cfg("[gitsheet]\npath = '${{ slug }}'\n[gitsheet.format]\ntype = 'markdown'\nbody = 'body'\nnormalize = 'yes'\n").unwrap_err();
        assert_eq!(err.code(), "config_invalid");
        assert!(err.message().contains("normalize must be a boolean"));
    }

    #[test]
    fn toml_format_defaults_normalize_true() {
        // The toml-default branch still produces a stable normalize flag.
        let c = cfg("[gitsheet]\npath = '${{ slug }}'\n").unwrap();
        assert!(c.format.normalize);
    }
}
