//! Path-template parsing + rendering — record → on-disk path.
//!
//! The one path-template implementation, per
//! [`specs/behaviors/path-templates.md`](../../../specs/behaviors/path-templates.md).
//! The template determines where each record's file lives in the data tree, so
//! it is bytes-determining and belongs in the core (every binding must render
//! the same path for the same record). The Node binding's exported `Template`
//! is a wrapper over this module, not a second renderer.
//!
//! ## What's native vs engine-backed
//!
//! - **Literal** and **field-reference** (`${{ slug }}`) components render
//!   **natively** over the core [`Value`] — the declarative-first common case.
//! - **Date-bucket** components (`${{ publishedAt: YYYY/MM/DD }}`) also render
//!   **natively**, via chrono — never through the engine, so bucket paths are
//!   UTC-deterministic by construction (see the spec's "Date-bucket
//!   references"). One bucket token expands at *parse* time into one component
//!   per format part, so the query walk sees ordinary one-level components.
//! - **Expression** components (`${{ publishedAt.getUTCFullYear() }}`) are the
//!   escape hatch: compiled once into the embedded [`Engine`] and evaluated per
//!   record. This is where partition derivations beyond the closed bucket enum
//!   live.
//!
//! Query-tree traversal/pruning (the *other* job of a parsed template) is a
//! record-engine concern ([`crate::query`]); this module owns parse + render
//! and the per-component query planning ([`Template::plan_query`],
//! [`Template::render_component_partial`]).

use chrono::{Datelike, NaiveDate};

use crate::engine::{record_expression, Engine, SnippetError, SnippetHandle};
use crate::error::{Error, Result};
use crate::value::{Datetime, Value};

/// One parsed path component (a slash-separated segment), made of one or more
/// parts. A pure field-reference / literal component renders natively; a
/// component containing an expression part consults the engine.
#[derive(Debug)]
struct Component {
    parts: Vec<Part>,
    /// True iff this component is exactly one recursive (`field/**`) field part.
    recursive: bool,
}

#[derive(Debug)]
enum Part {
    Literal(String),
    Field {
        name: String,
        recursive: bool,
    },
    /// One segment of a date-bucket reference (`${{ field: YYYY/MM/DD }}`).
    /// The parser expands a bucket token into one `Bucket` part per format
    /// part, each its own component, so a `YYYY/MM/DD` bucket creates three
    /// real tree levels.
    Bucket {
        /// The referenced field, split on `.` (dotted references read nested
        /// tables).
        field: Vec<String>,
        unit: BucketUnit,
        /// Which bucket *token* of the template this part came from (0-based,
        /// in source order). The query walk's range-bound tracking is scoped
        /// to one token: the segments of `${{ d: YYYY/MM/DD }}` share a
        /// token, a second bucket token elsewhere in the template starts
        /// fresh. See [`Bounds::token`].
        token: usize,
    },
    Expression {
        handle: SnippetHandle,
        /// The raw expression source (inside `${{ … }}`), retained for
        /// [`Template::get_field_names`]'s best-effort identifier scan.
        source: String,
    },
}

/// What a component is rendered for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    /// A record's path: a bucket field that is not a date is an error.
    Path,
    /// Query planning: what cannot render widens the walk.
    Query,
    /// A label: what cannot render, a blank field included, is missing.
    Label,
}

/// Whether `text` shows a person nothing.
pub(crate) fn is_blank(text: &str) -> bool {
    text.chars().all(|c| c.is_whitespace() || c.is_control())
}

/// One path segment's date-bucket unit. `YYYY` in a `YYYY/WW` bucket is the
/// ISO week-based year ([`BucketUnit::IsoWeekYear`]), a *different* value from
/// the calendar year near year boundaries — see the spec's ISO-week rule.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BucketUnit {
    CalendarYear,
    Month,
    Day,
    IsoWeekYear,
    IsoWeek,
}

/// The closed format enum. Deliberately not a format language: anything
/// outside this set is `ConfigError('config_invalid')` at sheet-open.
const BUCKET_FORMATS: &[(&str, &[BucketUnit])] = &[
    ("YYYY", &[BucketUnit::CalendarYear]),
    ("YYYY/MM", &[BucketUnit::CalendarYear, BucketUnit::Month]),
    (
        "YYYY/MM/DD",
        &[BucketUnit::CalendarYear, BucketUnit::Month, BucketUnit::Day],
    ),
    ("YYYY/WW", &[BucketUnit::IsoWeekYear, BucketUnit::IsoWeek]),
];

/// One component's contribution to a query-tree walk: the value it renders to
/// against the (partial) query — `None` when un-renderable, in which case the
/// walk must expand across all subtrees at that level — plus whether it is the
/// recursive (`field/**`) component. A date-bucket component whose field the
/// query supplies as a **range** (`{ "$gte": …, "$lt": … }`) is neither exact
/// nor wildcard: `rendered` is `None` and `bounds` carries the rendered
/// lower/upper segment the walk must stay within (spec: "Range-pruned
/// traversal"). See [`Template::plan_query`].
#[derive(Clone, Debug)]
pub struct QueryComponentPlan {
    pub rendered: Option<String>,
    pub recursive: bool,
    pub bounds: Option<Bounds>,
}

/// The rendered lower / upper segment of a range-bounded bucket component.
/// Segments are fixed-width and zero-padded, so plain string comparison of a
/// child name against `lo` / `hi` orders the same as the dates do. Pruning
/// is inclusive at the date level on both sides (a superset — the record
/// filter applies the exact `$gt` / `$lt` cutoff), so `lo` and `hi` are
/// always inclusive.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bounds {
    pub lo: Option<String>,
    pub hi: Option<String>,
    /// The bucket token these bounds belong to — the walk tracks "still on
    /// the lower bound's prefix" / "still on the upper bound's prefix" per
    /// token, resetting when it crosses into a different token's segments.
    pub token: usize,
}

/// What one template component is, as far as a rollup partition cares
/// (`specs/behaviors/rollups.md` "Declaration"): only literal, plain-field, and
/// date-bucket components may form a partition, because only their key value
/// is recoverable from the rendered path. Everything else (an expression, a
/// multi-reference or prefixed/suffixed component, a recursive `field/**`)
/// is [`PartitionKind::Other`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PartitionKind {
    Literal(String),
    Field(String),
    Bucket {
        /// The referenced field, split on `.`.
        field: Vec<String>,
        unit: BucketUnit,
        /// The bucket token this segment belongs to (0-based, source order).
        token: usize,
    },
    /// A dotted reference (`${{ meta.cat }}`) — an expression to the renderer,
    /// named separately so a partition error can say why it is refused.
    Dotted(String),
    Other,
}

/// The range operators a filter value may carry, in the `$`-keyed object form
/// shared by every binding (`{ "$gte": a, "$lt": b }`). Shared with
/// [`crate::query`] so the planner and the record-level filter agree on the
/// vocabulary.
pub const RANGE_OPERATORS: &[&str] = &["$gt", "$gte", "$lt", "$lte"];

/// Is `map` a range object — a table whose keys are all range operators (at
/// least one)? A table with *some* `$`-prefixed keys that doesn't satisfy this
/// is malformed; the bindings reject it before it reaches the planner.
pub fn is_range_table(map: &indexmap::IndexMap<String, Value>) -> bool {
    !map.is_empty() && map.keys().all(|k| RANGE_OPERATORS.contains(&k.as_str()))
}

/// A parsed, compiled path template. Built once per template string (with its
/// expression parts compiled into the shared [`Engine`]); rendered many times.
#[derive(Debug)]
pub struct Template {
    source: String,
    components: Vec<Component>,
}

impl Template {
    /// Parse `source` and compile any expression components into `engine`,
    /// returning a reusable template. Expression compile failures surface as
    /// [`Error::PathRenderFailed`] (matching the host's `compileExpression`,
    /// which raises `path_render_failed` on a bad expression).
    pub fn compile(source: &str, engine: &mut Engine) -> Result<Self> {
        let components = parse_template(source, engine)?;
        Ok(Template {
            source: source.to_string(),
            components,
        })
    }

    /// The original template string.
    pub fn source(&self) -> &str {
        &self.source
    }

    /// Number of slash-separated components.
    pub fn component_count(&self) -> usize {
        self.components.len()
    }

    /// Each component's [`PartitionKind`], in order.
    pub fn partition_kinds(&self) -> Vec<PartitionKind> {
        self.components
            .iter()
            .map(|c| match c.parts.as_slice() {
                [Part::Literal(text)] => PartitionKind::Literal(text.clone()),
                [Part::Field { name, recursive: false }] => PartitionKind::Field(name.clone()),
                [Part::Bucket { field, unit, token }] => PartitionKind::Bucket {
                    field: field.clone(),
                    unit: *unit,
                    token: *token,
                },
                [Part::Expression { source, .. }]
                    if source.trim().contains('.')
                        && source.trim().split('.').all(|seg| {
                            !seg.is_empty() && seg.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
                        }) =>
                {
                    PartitionKind::Dotted(source.trim().to_string())
                }
                _ => PartitionKind::Other,
            })
            .collect()
    }

    /// Whether any component is recursive (`field/**`) — such a template
    /// renders a variable number of path segments.
    pub fn has_recursive(&self) -> bool {
        self.components.iter().any(|c| c.recursive)
    }

    /// Render the template against a full record into a slash-joined path
    /// (without the trailing file extension — the caller appends `.toml`/`.md`).
    ///
    /// Mirrors the host `Template.render`:
    /// - any component that can't render (a required field/expression is absent
    ///   or yields `null`/`undefined`/non-primitive) → [`Error::PathRenderFailed`]
    ///   naming the component;
    /// - a rendered segment containing a filesystem-illegal character →
    ///   [`Error::PathInvalidChars`].
    pub fn render(&self, record: &Value, engine: &mut Engine) -> Result<String> {
        let mut segments = Vec::with_capacity(self.components.len());
        for (i, component) in self.components.iter().enumerate() {
            let rendered = self.render_component(component, record, engine, Mode::Path)?;
            let Some(rendered) = rendered else {
                return Err(Error::PathRenderFailed {
                    message: format!(
                        "cannot render component {i} of \"{}\" — a required field or expression returned undefined",
                        self.source
                    ),
                });
            };
            reject_invalid_chars(&rendered, component.recursive, &self.source, i)?;
            segments.push(rendered);
        }
        Ok(segments.join("/"))
    }

    /// Render the template against a record as a *label* — a record's title
    /// (`specs/behaviors/titles.md`) — instead of a path. The components are
    /// the same and join the same way, but a label names no file, so no
    /// character is refused, and it must never fail a read: a component that
    /// cannot render, an expression that throws included, is `None`. So is one
    /// that names a blank field: to a person, an empty name is a missing one.
    pub fn render_label(&self, record: &Value, engine: &mut Engine) -> Option<String> {
        let mut segments = Vec::with_capacity(self.components.len());
        for component in &self.components {
            segments.push(self.render_component(component, record, engine, Mode::Label).ok().flatten()?);
        }
        Some(segments.join("/"))
    }

    /// Render a single component to `Some(text)` or `None` (un-renderable).
    /// Returns `Err` for a genuine engine failure (a non-reference JS
    /// exception while evaluating an expression) — and, in [`Mode::Path`]
    /// (full-record `render`), for a date-bucket field holding a value that
    /// isn't a date (wrong type / unparseable string). In [`Mode::Query`]
    /// (query planning) a bad bucket value degrades to un-renderable so the
    /// walk widens instead of erroring — matching how opaque filter values
    /// widen the walk today (spec: "Query traversal semantics").
    fn render_component(
        &self,
        component: &Component,
        record: &Value,
        engine: &mut Engine,
        mode: Mode,
    ) -> Result<Option<String>> {
        let mut out = String::new();
        for part in &component.parts {
            let piece = match part {
                Part::Literal(text) => Some(text.clone()),
                Part::Field { name, .. } => field_to_string(record, name)
                    .filter(|text| mode != Mode::Label || !is_blank(text)),
                Part::Bucket { field, unit, .. } => match bucket_date(record, field) {
                    Ok(Some(date)) => Some(render_bucket_unit(&date, *unit)),
                    Ok(None) => None,
                    Err(detail) if mode == Mode::Path => {
                        return Err(Error::PathRenderFailed {
                            message: format!(
                                "date-bucket reference in \"{}\": {detail}",
                                self.source
                            ),
                        });
                    }
                    Err(_) => None,
                },
                Part::Expression { handle, source } => match engine.call(*handle, std::slice::from_ref(record)) {
                    Ok(value) => engine.to_path_string(&value),
                    // An undefined identifier is "un-renderable", not fatal —
                    // lets a partial query walk the tree fully (host parity).
                    Err(SnippetError::UndefinedReference(_)) => None,
                    // Any other throw — including the deterministic realm's
                    // denial of the clock / entropy / host locale (spec:
                    // rust-core.md "Embedded code execution") — is a render
                    // failure naming the expression, in write and query alike.
                    Err(SnippetError::Other(message)) => {
                        return Err(Error::PathRenderFailed {
                            message: format!(
                                "expression ${{{{ {} }}}} in \"{}\" failed: {message}",
                                source.trim(),
                                self.source
                            ),
                        });
                    }
                },
            };
            match piece {
                Some(p) => out.push_str(&p),
                None => return Ok(None),
            }
        }
        Ok(Some(out))
    }

    /// Render component `index` against a (possibly partial) `query`, in the
    /// non-strict query mode [`Template::plan_query`] uses: `Ok(None)` when the
    /// component is un-renderable against the query (a field or expression it
    /// needs is absent, or a date-bucket field holds a non-date value) — the
    /// walk then expands across every subtree at that level — and `Err` only
    /// for a genuine expression throw (`path_render_failed`). Invalid-char
    /// rejection is not applied, as in `plan_query`. This is the per-component
    /// step of a binding's own tree walk (the Node `Template.queryTree`); it
    /// does not plan range bounds. An out-of-range `index` is
    /// [`Error::PathRenderFailed`].
    pub fn render_component_partial(
        &self,
        index: usize,
        query: &Value,
        engine: &mut Engine,
    ) -> Result<Option<String>> {
        let component = self.components.get(index).ok_or_else(|| Error::PathRenderFailed {
            message: format!(
                "component index {index} is out of range for \"{}\" ({} components)",
                self.source,
                self.components.len()
            ),
        })?;
        self.render_component(component, query, engine, Mode::Query)
    }

    /// Whether component `index` is the recursive (`field/**`) component.
    /// `false` for an out-of-range index.
    pub fn is_recursive_component(&self, index: usize) -> bool {
        self.components.get(index).is_some_and(|c| c.recursive)
    }

    /// Names of record fields that contribute to rendering this template — the
    /// query auto-derivation set consumers use to identify a record by its
    /// rendered path (e.g. `Sheet.patch`'s query derivation in the CLI). A
    /// behavior-preserving port of the host `Template.getFieldNames`:
    ///
    /// - `field` components contribute the field name directly;
    /// - `expression` components contribute a best-effort scan of the bare
    ///   identifiers in their source, minus JS keywords/globals. False positives
    ///   (e.g. `(slug || legacyId)` yields both) are fine — the caller passes
    ///   only known input fields downstream.
    ///
    /// Insertion-ordered and de-duplicated, matching the host's `Set` spread.
    pub fn get_field_names(&self) -> Vec<String> {
        self.scan_field_names(extract_identifiers)
    }

    /// [`Self::get_field_names`] for a title, whose expressions often hold
    /// text: words inside a string or a template literal are not taken for fields.
    pub fn label_field_names(&self) -> Vec<String> {
        self.scan_field_names(|source| extract_identifiers(&blank_text(source)))
    }

    fn scan_field_names(&self, identifiers: impl Fn(&str) -> Vec<String>) -> Vec<String> {
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for c in &self.components {
            for p in &c.parts {
                match p {
                    Part::Field { name, .. } => {
                        if seen.insert(name.clone()) {
                            out.push(name.clone());
                        }
                    }
                    // A bucket contributes its base (top-level) field name —
                    // the same contribution an expression scan would make for
                    // a dotted member access.
                    Part::Bucket { field, .. } => {
                        let name = &field[0];
                        if seen.insert(name.clone()) {
                            out.push(name.clone());
                        }
                    }
                    Part::Expression { source, .. } => {
                        for id in identifiers(source) {
                            if seen.insert(id.clone()) {
                                out.push(id);
                            }
                        }
                    }
                    Part::Literal(_) => {}
                }
            }
        }
        out
    }

    /// The top-level field of every *static* component part — a plain or
    /// recursive field reference, or a date bucket's base field — in source
    /// order, de-duplicated. Expression parts are skipped: which fields an
    /// expression needs is not statically decidable, so they are exempt from
    /// the template-coherence check (`specs/behaviors/path-templates.md`
    /// "Template fields must be schema-required"). A dotted bucket reference
    /// contributes its first segment; a dotted plain reference is an
    /// expression and so is skipped.
    pub fn static_field_names(&self) -> Vec<String> {
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for c in &self.components {
            for p in &c.parts {
                let name = match p {
                    Part::Field { name, .. } => name.clone(),
                    Part::Bucket { field, .. } => field[0].clone(),
                    Part::Expression { .. } | Part::Literal(_) => continue,
                };
                if seen.insert(name.clone()) {
                    out.push(name);
                }
            }
        }
        out
    }

    /// Render each component against a (possibly partial) `query` for the
    /// query-tree walk: the value the component renders to (`None` when a field
    /// or expression it needs is absent → the walk expands across all subtrees
    /// at that level), plus its recursive flag. This is the planning half of the
    /// host renderer's query *pruning* — see [`crate::query`] for the walk that
    /// consumes it. Invalid-char rejection is intentionally NOT applied here
    /// (the host applies it only in `render`, not in `queryTree`).
    pub fn plan_query(
        &self,
        query: &Value,
        engine: &mut Engine,
    ) -> Result<Vec<QueryComponentPlan>> {
        let mut out = Vec::with_capacity(self.components.len());
        for c in &self.components {
            // A bucket component whose field the query carries as a range
            // object plans to *bounds* (spec: "Range-pruned traversal") —
            // checked before plain rendering, where a table-valued bucket
            // field would merely degrade to un-renderable.
            if let Some(bounds) = bucket_range_bounds(c, query) {
                out.push(QueryComponentPlan {
                    rendered: None,
                    recursive: c.recursive,
                    bounds: Some(bounds),
                });
                continue;
            }
            let rendered = self.render_component(c, query, engine, Mode::Query)?;
            out.push(QueryComponentPlan {
                rendered,
                recursive: c.recursive,
                bounds: None,
            });
        }
        Ok(out)
    }
}

/// JS keywords + globals excluded from the [`Template::get_field_names`]
/// identifier scan — a verbatim port of `JS_RESERVED` in
/// `packages/gitsheets/src/path-template/index.ts`.
const JS_RESERVED: &[&str] = &[
    "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do",
    "else", "enum", "export", "extends", "false", "finally", "for", "function", "if", "import",
    "in", "instanceof", "new", "null", "return", "super", "switch", "this", "throw", "true", "try",
    "typeof", "undefined", "var", "void", "while", "with", "yield", "let", "static", "async",
    "await", "of", "Array", "Boolean", "Date", "Number", "Object", "String", "Math", "JSON",
    "RegExp", "Symbol", "Promise", "Map", "Set", "NaN", "Infinity", "globalThis",
];

/// Bare identifiers in an expression, matching the host regex
/// `/(?<![.\w$])([a-zA-Z_$][a-zA-Z0-9_$]*)/g` then the `JS_RESERVED` filter.
/// Members (`x.y`) contribute only `x` because the lookbehind rejects a start
/// preceded by `.`/word-char/`$`. Implemented as a manual scan (Rust `regex`
/// has no lookbehind).
fn extract_identifiers(source: &str) -> Vec<String> {
    let chars: Vec<char> = source.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '$';
    while i < chars.len() {
        let c = chars[i];
        if c.is_ascii_alphabetic() || c == '_' || c == '$' {
            // Lookbehind: a start char is a match only if the previous char is
            // not `.`, a word char, or `$`.
            let prev_ok = i == 0 || {
                let p = chars[i - 1];
                !(p == '.' || is_word(p))
            };
            let mut j = i + 1;
            while j < chars.len() && is_word(chars[j]) {
                j += 1;
            }
            if prev_ok {
                let id: String = chars[i..j].iter().collect();
                if !JS_RESERVED.contains(&id.as_str()) {
                    out.push(id);
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }
    out
}

/// `source` with the text of each string and template literal replaced by a
/// space, leaving the code inside `${…}`. A literal that never closes is taken
/// for something else, such as a quote in a regular expression, and left.
fn blank_text(source: &str) -> String {
    let chars: Vec<char> = source.chars().collect();
    let mut out = String::with_capacity(source.len());
    let mut i = 0;
    while i < chars.len() {
        match blank_literal(&chars, i) {
            Some((code, next)) => {
                out.push_str(&code);
                i = next;
            }
            None => {
                out.push(chars[i]);
                i += 1;
            }
        }
    }
    out
}

/// The literal opening at `start`, blanked, and where the source goes on;
/// `None` when none opens there or it never closes.
fn blank_literal(chars: &[char], start: usize) -> Option<(String, usize)> {
    let quote = chars[start];
    if !matches!(quote, '\'' | '"' | '`') {
        return None;
    }
    let mut out = String::from(" ");
    let mut i = start + 1;
    while i < chars.len() {
        match chars[i] {
            '\\' => i += 2,
            c if c == quote => return Some((out, i + 1)),
            '$' if quote == '`' && chars.get(i + 1) == Some(&'{') => {
                let (code, next) = blank_placeholder(chars, i + 2)?;
                out.push_str(&code);
                out.push(' ');
                i = next;
            }
            _ => i += 1,
        }
    }
    None
}

/// The code of a `${…}` from just after its opening brace, its own literals
/// blanked, and where the template literal goes on.
fn blank_placeholder(chars: &[char], start: usize) -> Option<(String, usize)> {
    let mut out = String::new();
    let mut depth = 0;
    let mut i = start;
    while i < chars.len() {
        if let Some((code, next)) = blank_literal(chars, i) {
            out.push_str(&code);
            i = next;
            continue;
        }
        match chars[i] {
            '}' if depth == 0 => return Some((out, i + 1)),
            '}' => depth -= 1,
            '{' => depth += 1,
            _ => {}
        }
        out.push(chars[i]);
        i += 1;
    }
    None
}

/// Native stringification of a field value for a path segment
/// (`specs/behaviors/path-templates.md` "Rendering"): strings as-is; integers
/// in decimal; floats by ECMAScript `Number::toString` ([`format_js_number`]);
/// booleans as `true` / `false`; everything with no unambiguous path form
/// (absent, arrays, tables, datetimes) → `None` (un-renderable).
fn field_to_string(record: &Value, name: &str) -> Option<String> {
    let Value::Table(map) = record else {
        return None;
    };
    match map.get(name) {
        None => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Integer(i)) => Some(i.to_string()),
        Some(Value::Float(f)) => Some(format_js_number(*f)),
        Some(Value::Boolean(b)) => Some(if *b { "true".into() } else { "false".into() }),
        // Datetime / Array / Table have no portable path form; a date goes in
        // a path through a bucket reference or an expression.
        Some(_) => None,
    }
}

/// ECMAScript `Number::toString(x)` (radix 10), so a float field renders the
/// same string an expression `${{ String(x) }}` would — and two distinct
/// floats never collapse to one path segment. Rust's `{:e}` formatting gives
/// the shortest round-tripping digits (the spec's `k` digits of `s`); this
/// lays them out by the spec's positional / exponential rules.
fn format_js_number(f: f64) -> String {
    if f.is_nan() {
        return "NaN".into();
    }
    if f == 0.0 {
        return "0".into(); // +0 and -0 alike
    }
    if f.is_infinite() {
        return if f > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if f < 0.0 {
        return format!("-{}", format_js_number(-f));
    }
    // "d.ddddde±x" → the digit string (k digits) and n = x + 1, so that
    // f = 0.<digits> × 10^n.
    let sci = format!("{f:e}");
    let (mantissa, exp) = sci.split_once('e').expect("{:e} has an exponent");
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let k = digits.len() as i32;
    let n = exp.parse::<i32>().expect("{:e} exponent is an integer") + 1;
    if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let sign = if e < 0 { '-' } else { '+' };
        if k == 1 {
            format!("{digits}e{sign}{}", e.abs())
        } else {
            format!("{}.{}e{sign}{}", &digits[..1], &digits[1..], e.abs())
        }
    }
}

// ── date-bucket rendering (spec: "Date-bucket references") ───────────────────

/// Resolve a (possibly dotted) bucket field against `record` and reduce it to
/// the **UTC calendar date** the bucket partitions on.
///
/// - `Ok(None)` — the field (or a dotted ancestor) is absent: the component is
///   un-renderable, same as the existing missing-field rule.
/// - `Err(detail)` — the field is present but isn't a date: wrong type, a TOML
///   local-time, or an unparseable string. `render` (strict) surfaces this as
///   `PathRenderFailed`; query planning degrades it to un-renderable.
fn bucket_date(record: &Value, field: &[String]) -> std::result::Result<Option<NaiveDate>, String> {
    let mut current = record;
    for seg in field {
        let Value::Table(map) = current else {
            return Ok(None);
        };
        match map.get(seg) {
            Some(v) => current = v,
            None => return Ok(None),
        }
    }
    value_to_bucket_date(current, &field.join(".")).map(Some)
}

/// Reduce one date-typed value (TOML datetime kinds or an accepted ISO 8601
/// string) to the UTC calendar date a bucket partitions on. `name` labels the
/// field in the error detail.
fn value_to_bucket_date(value: &Value, name: &str) -> std::result::Result<NaiveDate, String> {
    match value {
        Value::Datetime(dt) => date_from_toml_datetime(dt, name),
        Value::String(s) => parse_iso_date(s, name),
        other => Err(format!(
            "field \"{name}\" has type {} — date-bucket fields accept TOML \
             datetime/local-datetime/local-date values or ISO 8601 strings",
            other.type_name()
        )),
    }
}

/// Plan a range-bounded bucket component (spec: "Range-pruned traversal").
/// `Some(bounds)` when `component` is exactly one bucket part AND the query
/// carries that field as a range object whose bounds reduce to dates; `None`
/// otherwise (the caller falls back to exact / wildcard planning — a range
/// whose bound isn't a date widens, per the spec's widening rule).
fn bucket_range_bounds(component: &Component, query: &Value) -> Option<Bounds> {
    let [Part::Bucket { field, unit, token }] = component.parts.as_slice() else {
        return None;
    };
    // Resolve the (possibly dotted) field to the range object.
    let mut current = query;
    for seg in field {
        let Value::Table(map) = current else {
            return None;
        };
        current = map.get(seg)?;
    }
    let Value::Table(ops) = current else {
        return None;
    };
    if !is_range_table(ops) {
        return None;
    }
    let name = field.join(".");
    // Every bound present must reduce to a date, or the whole range widens.
    // Both `$gt` and `$gte` keep the bound's own partition (inclusive at the
    // date level); when both are present, the tighter (later) one wins —
    // likewise the earlier of `$lt` / `$lte`.
    let mut lo: Option<NaiveDate> = None;
    let mut hi: Option<NaiveDate> = None;
    for (op, value) in ops {
        let date = value_to_bucket_date(value, &name).ok()?;
        match op.as_str() {
            "$gt" | "$gte" => lo = Some(lo.map_or(date, |d| d.max(date))),
            _ => hi = Some(hi.map_or(date, |d| d.min(date))),
        }
    }
    Some(Bounds {
        lo: lo.map(|d| render_bucket_unit(&d, *unit)),
        hi: hi.map(|d| render_bucket_unit(&d, *unit)),
        token: *token,
    })
}

/// A TOML datetime as a UTC-normalized naive datetime — the comparison key
/// for chronological ordering (spec: `Sheet.query` "Range filter entries").
/// An offset datetime converts to UTC; offset-less kinds are taken at face
/// value; a local-date is its midnight; a local-time has no date and is
/// incomparable (`None`).
pub(crate) fn datetime_instant(dt: &Datetime) -> Option<chrono::NaiveDateTime> {
    let Datetime(inner) = dt;
    let date = inner.date?;
    let date = NaiveDate::from_ymd_opt(date.year as i32, date.month as u32, date.day as u32)?;
    let naive = match inner.time {
        Some(t) => date.and_hms_nano_opt(
            t.hour as u32,
            t.minute as u32,
            t.second as u32,
            t.nanosecond,
        )?,
        None => date.and_hms_opt(0, 0, 0)?,
    };
    let offset_minutes: i64 = match inner.offset {
        Some(toml::value::Offset::Z) | None => 0,
        Some(toml::value::Offset::Custom { minutes }) => minutes as i64,
    };
    Some(naive - chrono::Duration::minutes(offset_minutes))
}

/// An ISO 8601 string (the same accepted shapes as bucket rendering:
/// RFC 3339 with offset → UTC; offset-less datetime at face value; date-only
/// → midnight) as the chronological comparison key, or `None` if it isn't
/// one of those shapes.
pub(crate) fn iso_instant(s: &str) -> Option<chrono::NaiveDateTime> {
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
        return Some(dt.naive_utc());
    }
    if let Ok(dt) = s.parse::<chrono::NaiveDateTime>() {
        return Some(dt);
    }
    if let Ok(d) = s.parse::<NaiveDate>() {
        return d.and_hms_opt(0, 0, 0);
    }
    None
}

/// The UTC calendar date of a TOML datetime. **UTC always**: an offset
/// datetime is normalized to UTC before its date parts are read; offset-less
/// kinds (local datetime, local date) are taken at face value — bucket
/// rendering never consults a timezone.
fn date_from_toml_datetime(
    dt: &Datetime,
    name: &str,
) -> std::result::Result<NaiveDate, String> {
    let Datetime(inner) = dt;
    let Some(date) = inner.date else {
        return Err(format!(
            "field \"{name}\" is a TOML local-time, which has no date to bucket on"
        ));
    };
    let date = NaiveDate::from_ymd_opt(date.year as i32, date.month as u32, date.day as u32)
        .ok_or_else(|| format!("field \"{name}\" has an out-of-range date"))?;
    let (Some(time), Some(offset)) = (inner.time, inner.offset) else {
        return Ok(date);
    };
    // Wall-clock components at `offset` → the instant's UTC date.
    let offset_minutes: i64 = match offset {
        toml::value::Offset::Z => 0,
        toml::value::Offset::Custom { minutes } => minutes as i64,
    };
    let wall = date
        .and_hms_opt(time.hour as u32, time.minute as u32, time.second as u32)
        .ok_or_else(|| format!("field \"{name}\" has an out-of-range time"))?;
    let utc = wall - chrono::Duration::minutes(offset_minutes);
    Ok(utc.date())
}

/// The UTC calendar date of an ISO 8601 string: date-only (`2026-03-09`),
/// datetime without offset (taken at face value), or datetime with offset /
/// `Z` (normalized to UTC).
fn parse_iso_date(s: &str, name: &str) -> std::result::Result<NaiveDate, String> {
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
        return Ok(dt.to_utc().date_naive());
    }
    if let Ok(dt) = s.parse::<chrono::NaiveDateTime>() {
        return Ok(dt.date());
    }
    if let Ok(d) = s.parse::<NaiveDate>() {
        return Ok(d);
    }
    Err(format!(
        "field \"{name}\" value {s:?} is not an ISO 8601 date or datetime"
    ))
}

/// Render one bucket unit of `date`, zero-padded (`MM`/`DD`/`WW` two digits,
/// years four). `YYYY/WW` uses ISO-8601 week numbering, where the year is the
/// ISO **week-based** year — near January 1 / December 31 it can differ from
/// the calendar year (2027-01-01 is ISO 2026-W53).
fn render_bucket_unit(date: &NaiveDate, unit: BucketUnit) -> String {
    match unit {
        BucketUnit::CalendarYear => format!("{:04}", date.year()),
        BucketUnit::Month => format!("{:02}", date.month()),
        BucketUnit::Day => format!("{:02}", date.day()),
        BucketUnit::IsoWeekYear => format!("{:04}", date.iso_week().year()),
        BucketUnit::IsoWeek => format!("{:02}", date.iso_week().week()),
    }
}

// ── bucket segments back to dates (rollup partition keys) ─────────────────────

/// Parse one rendered bucket segment back to its numeric value, or `None`
/// when `segment` is not a rendering `unit` could have produced (four digits
/// for a year, two for a month `01`–`12`, a day `01`–`31`, an ISO week
/// `01`–`53`). Used by rollup partition enumeration to tell a partition from a
/// stray directory.
pub fn parse_bucket_segment(segment: &str, unit: BucketUnit) -> Option<u32> {
    let width = match unit {
        BucketUnit::CalendarYear | BucketUnit::IsoWeekYear => 4,
        BucketUnit::Month | BucketUnit::Day | BucketUnit::IsoWeek => 2,
    };
    if segment.len() != width || !segment.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n: u32 = segment.parse().ok()?;
    let ok = match unit {
        BucketUnit::CalendarYear | BucketUnit::IsoWeekYear => true,
        BucketUnit::Month => (1..=12).contains(&n),
        BucketUnit::Day => (1..=31).contains(&n),
        BucketUnit::IsoWeek => (1..=53).contains(&n),
    };
    ok.then_some(n)
}

/// The first day of the period one bucket token's rendered segments name —
/// `(unit, value)` pairs from the token's leading segments, in order: January
/// 1 for a bare year, the 1st for a year/month, the day itself for
/// year/month/day, and the Monday for an ISO year/week. `None` when the
/// segments name no real date (Feb 30, ISO week 53 of a 52-week year) or are
/// not a token's leading run.
pub fn period_start(segments: &[(BucketUnit, u32)]) -> Option<NaiveDate> {
    use BucketUnit::*;
    match segments {
        [(CalendarYear, y)] => NaiveDate::from_ymd_opt(*y as i32, 1, 1),
        [(CalendarYear, y), (Month, m)] => NaiveDate::from_ymd_opt(*y as i32, *m, 1),
        [(CalendarYear, y), (Month, m), (Day, d)] => NaiveDate::from_ymd_opt(*y as i32, *m, *d),
        [(IsoWeekYear, y), (IsoWeek, w)] => {
            NaiveDate::from_isoywd_opt(*y as i32, *w, chrono::Weekday::Mon)
        }
        _ => None,
    }
}

// ── invalid-character rejection ───────────────────────────────────────────────

/// Whether `c` is a filesystem-illegal character (Windows-invalid or a
/// control character). Shared with the contract-name path-segment rules
/// (`specs/behaviors/contracts.md` "Contract names and the derived path"),
/// which reuse this exact character set — see [`crate::contract`].
pub(crate) fn is_windows_invalid(c: char) -> bool {
    matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || (c as u32) < 0x20
}

fn reject_invalid_chars(
    rendered: &str,
    recursive: bool,
    source: &str,
    component_index: usize,
) -> Result<()> {
    for c in rendered.chars() {
        // Non-recursive components additionally forbid `/` (it would silently
        // expand the path structure); recursive `field/**` components allow it.
        let invalid = is_windows_invalid(c) || (!recursive && c == '/');
        if invalid {
            return Err(Error::PathInvalidChars {
                message: format!(
                    "component {component_index} of \"{source}\" rendered to {rendered:?}, which contains disallowed character {:?}",
                    c
                ),
            });
        }
    }
    Ok(())
}

// ── parser (port of parseTemplateString / buildComponent) ─────────────────────

/// A bare field reference: identifier chars optionally followed by the `/**`
/// recursive suffix. Anything else inside `${{ }}` is an expression.
fn is_field_name(s: &str) -> bool {
    let body = s.strip_suffix("/**").unwrap_or(s);
    !body.is_empty()
        && body
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Recognize a date-bucket *attempt*: `<field(.dotted)?> : <format>`. Returns
/// the dotted field segments and the raw format text. Format validation
/// against the closed enum happens at the call site, so an unknown format is
/// `config_invalid` rather than falling through to the expression compiler.
///
/// Recognizing this shape breaks no working template: `(field: ...)` is a JS
/// labeled statement inside the renderer's `return (...)` wrapper — a
/// guaranteed syntax error — so the colon-after-identifier space was dead.
fn split_bucket_attempt(expr: &str) -> Option<(Vec<String>, &str)> {
    let (head, tail) = expr.split_once(':')?;
    let head = head.trim();
    if head.is_empty() {
        return None;
    }
    let segments: Vec<&str> = head.split('.').collect();
    let is_ident = |s: &&str| {
        !s.is_empty()
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    };
    if !segments.iter().all(is_ident) {
        return None;
    }
    Some((
        segments.into_iter().map(str::to_string).collect(),
        tail.trim(),
    ))
}

fn parse_template(source: &str, engine: &mut Engine) -> Result<Vec<Component>> {
    let normalized = source.trim_matches('/');
    if normalized.is_empty() {
        return Err(Error::PathRenderFailed {
            message: "path template is empty".into(),
        });
    }

    let chars: Vec<char> = normalized.chars().collect();
    let mut segments: Vec<Vec<Part>> = vec![Vec::new()];
    // Bucket tokens numbered in source order — see `Part::Bucket::token`.
    let mut bucket_tokens: usize = 0;
    let mut pending_literal = String::new();
    let mut i = 0;

    let starts_with = |chars: &[char], idx: usize, pat: &str| -> bool {
        let pat: Vec<char> = pat.chars().collect();
        idx + pat.len() <= chars.len() && chars[idx..idx + pat.len()] == pat[..]
    };

    while i < chars.len() {
        if starts_with(&chars, i, "${{") {
            flush_literal(&mut pending_literal, &mut segments);
            i += 3;
            let mut expr = String::new();
            while !starts_with(&chars, i, "}}") {
                if i >= chars.len() {
                    return Err(Error::PathRenderFailed {
                        message: format!(
                            "expression \"${{{{{expr}\" in template \"{source}\" was not closed with }}}}"
                        ),
                    });
                }
                expr.push(chars[i]);
                i += 1;
            }
            let expr = expr.trim().to_string();
            i += 2;

            // Date-bucket reference — recognized BEFORE the expression
            // fallback (spec: "Date-bucket references § Grammar").
            if let Some((field, format_src)) = split_bucket_attempt(&expr) {
                let units = BUCKET_FORMATS
                    .iter()
                    .find(|(f, _)| *f == format_src)
                    .map(|(_, units)| *units);
                let Some(units) = units else {
                    return Err(Error::ConfigInvalid {
                        message: format!(
                            "invalid date-bucket format {format_src:?} in \"${{{{ {expr} }}}}\" — \
                             supported formats: YYYY, YYYY/MM, YYYY/MM/DD, YYYY/WW"
                        ),
                    });
                };
                // A bucket expands into multiple real segments, so it must
                // stand alone in its path segment: nothing already in the
                // segment (any pending literal was flushed above), and a `/`
                // or end-of-template after it.
                let standalone_before = segments.last().unwrap().is_empty();
                let standalone_after = i >= chars.len() || chars[i] == '/';
                if !standalone_before || !standalone_after {
                    return Err(Error::ConfigInvalid {
                        message: format!(
                            "date-bucket reference \"${{{{ {expr} }}}}\" must stand alone in its \
                             path segment — no literal prefix/suffix or adjacent references"
                        ),
                    });
                }
                let token = bucket_tokens;
                bucket_tokens += 1;
                for (idx, unit) in units.iter().enumerate() {
                    if idx > 0 {
                        segments.push(Vec::new());
                    }
                    segments.last_mut().unwrap().push(Part::Bucket {
                        field: field.clone(),
                        unit: *unit,
                        token,
                    });
                }
                continue;
            }

            if is_field_name(&expr) {
                let recursive = expr.ends_with("/**");
                let name = if recursive {
                    expr[..expr.len() - 3].to_string()
                } else {
                    expr.clone()
                };
                segments
                    .last_mut()
                    .unwrap()
                    .push(Part::Field { name, recursive });
            } else {
                let handle = engine.compile(&record_expression(&expr)).map_err(|e| Error::PathRenderFailed {
                    message: format!(
                        "expression {expr:?} failed to compile: {}",
                        e.message()
                    ),
                })?;
                segments
                    .last_mut()
                    .unwrap()
                    .push(Part::Expression { handle, source: expr });
            }
        } else if chars[i] == '/' {
            flush_literal(&mut pending_literal, &mut segments);
            segments.push(Vec::new());
            i += 1;
        } else {
            pending_literal.push(chars[i]);
            i += 1;
        }
    }
    flush_literal(&mut pending_literal, &mut segments);

    let mut components = Vec::with_capacity(segments.len());
    for (idx, parts) in segments.into_iter().enumerate() {
        components.push(build_component(parts, idx, source)?);
    }

    // Recursive (`/**`) must be the last component if present.
    for c in &components[..components.len().saturating_sub(1)] {
        if c.recursive {
            return Err(Error::PathRenderFailed {
                message: "recursive component (${{ ... /** }}) must be the final component of the template".into(),
            });
        }
    }

    Ok(components)
}

fn flush_literal(pending: &mut String, segments: &mut [Vec<Part>]) {
    if !pending.is_empty() {
        segments
            .last_mut()
            .unwrap()
            .push(Part::Literal(std::mem::take(pending)));
    }
}

fn build_component(parts: Vec<Part>, index: usize, source: &str) -> Result<Component> {
    if parts.is_empty() {
        return Err(Error::PathRenderFailed {
            message: format!(
                "empty component at index {index} of \"{source}\" — consecutive slashes are not allowed"
            ),
        });
    }

    let only_recursive = parts.len() == 1
        && matches!(&parts[0], Part::Field { recursive: true, .. });

    if !only_recursive {
        for part in &parts {
            if let Part::Field {
                recursive: true,
                name,
            } = part
            {
                return Err(Error::PathRenderFailed {
                    message: format!(
                        "recursive field reference (${{{{ {name}/** }}}}) must be the only part of its component"
                    ),
                });
            }
        }
    }

    Ok(Component {
        parts,
        recursive: only_recursive,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use indexmap::IndexMap;

    fn table(pairs: &[(&str, Value)]) -> Value {
        let mut m = IndexMap::new();
        for (k, v) in pairs {
            m.insert((*k).to_string(), v.clone());
        }
        Value::Table(m)
    }

    fn render(template: &str, record: &Value) -> Result<String> {
        let mut eng = Engine::new().unwrap();
        let t = Template::compile(template, &mut eng)?;
        t.render(record, &mut eng)
    }

    #[test]
    fn simple_field() {
        let r = table(&[("slug", Value::String("jane".into()))]);
        assert_eq!(render("${{ slug }}", &r).unwrap(), "jane");
    }

    #[test]
    fn composite_two_level() {
        let r = table(&[
            ("domain", Value::String("af.mil".into())),
            ("username", Value::String("grandma".into())),
        ]);
        assert_eq!(
            render("${{ domain }}/${{ username }}", &r).unwrap(),
            "af.mil/grandma"
        );
    }

    #[test]
    fn multi_variable_per_segment_issue_105() {
        let r = table(&[
            ("year", Value::Integer(2026)),
            ("status", Value::String("active".into())),
            ("id", Value::Integer(12345)),
        ]);
        assert_eq!(
            render("${{ year }}/${{ status }}--${{ id }}", &r).unwrap(),
            "2026/active--12345"
        );
    }

    #[test]
    fn expression_partition_by_date_parts() {
        let dt = Value::Datetime("2026-03-09T12:00:00Z".parse().unwrap());
        let r = table(&[("publishedAt", dt), ("slug", Value::String("hi".into()))]);
        let out = render(
            "${{ publishedAt.getUTCFullYear() }}/${{ publishedAt.getUTCMonth() }}/${{ slug }}",
            &r,
        )
        .unwrap();
        // getUTCMonth is 0-based, exactly like JS.
        assert_eq!(out, "2026/2/hi");
    }

    #[test]
    fn missing_field_fails_render() {
        let r = table(&[("other", Value::String("x".into()))]);
        let err = render("${{ slug }}", &r).unwrap_err();
        assert_eq!(err.code(), "path_render_failed");
    }

    #[test]
    fn invalid_char_is_rejected() {
        let r = table(&[("slug", Value::String("a:b".into()))]);
        let err = render("${{ slug }}", &r).unwrap_err();
        assert_eq!(err.code(), "path_invalid_chars");
    }

    #[test]
    fn slash_in_nonrecursive_segment_is_rejected() {
        let r = table(&[("slug", Value::String("a/b".into()))]);
        let err = render("${{ slug }}", &r).unwrap_err();
        assert_eq!(err.code(), "path_invalid_chars");
    }

    #[test]
    fn recursive_component_allows_slashes() {
        let r = table(&[("contentPath", Value::String("docs/guides/intro".into()))]);
        assert_eq!(
            render("${{ contentPath/** }}", &r).unwrap(),
            "docs/guides/intro"
        );
    }

    #[test]
    fn recursive_must_be_last() {
        let mut eng = Engine::new().unwrap();
        let err = Template::compile("${{ a/** }}/${{ b }}", &mut eng).unwrap_err();
        assert_eq!(err.code(), "path_render_failed");
    }

    #[test]
    fn empty_template_is_rejected() {
        let mut eng = Engine::new().unwrap();
        assert!(Template::compile("///", &mut eng).is_err());
    }

    #[test]
    fn consecutive_slashes_rejected() {
        let mut eng = Engine::new().unwrap();
        assert!(Template::compile("${{ a }}//${{ b }}", &mut eng).is_err());
    }

    #[test]
    fn expression_with_undefined_identifier_is_unrenderable() {
        // At full-record render time a missing identifier means the path can't
        // be produced → path_render_failed (the component is un-renderable).
        let r = table(&[("slug", Value::String("x".into()))]);
        let err = render("${{ missing.toLowerCase() }}", &r).unwrap_err();
        assert_eq!(err.code(), "path_render_failed");
    }

    #[test]
    fn integer_and_boolean_fields_stringify_like_js() {
        let r = table(&[("n", Value::Integer(42)), ("b", Value::Boolean(true))]);
        assert_eq!(render("${{ n }}/${{ b }}", &r).unwrap(), "42/true");
    }

    fn field_names(template: &str) -> Vec<String> {
        let mut eng = Engine::new().unwrap();
        Template::compile(template, &mut eng).unwrap().get_field_names()
    }

    #[test]
    fn get_field_names_collects_field_components() {
        assert_eq!(field_names("${{ slug }}"), vec!["slug"]);
        assert_eq!(field_names("${{ domain }}/${{ username }}"), vec!["domain", "username"]);
        assert_eq!(
            field_names("${{ year }}/${{ status }}--${{ id }}"),
            vec!["year", "status", "id"]
        );
        assert_eq!(field_names("${{ contentPath/** }}"), vec!["contentPath"]);
        // Literal-only template contributes no field names.
        assert!(field_names("users/all").is_empty());
    }

    #[test]
    fn get_field_names_scans_expression_identifiers_minus_members_and_keywords() {
        // Member access contributes only the object identifier.
        assert_eq!(
            field_names("${{ publishedAt.getUTCFullYear() }}/${{ slug }}"),
            vec!["publishedAt", "slug"]
        );
        // `||` expression: both operands; de-duped, insertion-ordered.
        assert_eq!(field_names("${{ (slug || legacyId) }}"), vec!["slug", "legacyId"]);
        // Reserved words / globals are excluded; `id` survives.
        assert_eq!(field_names("shard-${{ id % 4 }}/${{ id }}"), vec!["id"]);
    }

    // ── date-bucket references (spec: "Date-bucket references") ─────────────

    fn dt(s: &str) -> Value {
        Value::Datetime(s.parse().unwrap())
    }

    #[test]
    fn bucket_renders_each_format() {
        let r = table(&[("publishedAt", dt("2026-03-09T12:00:00Z")), ("slug", Value::String("hi".into()))]);
        assert_eq!(render("${{ publishedAt: YYYY }}/${{ slug }}", &r).unwrap(), "2026/hi");
        assert_eq!(render("${{ publishedAt: YYYY/MM }}/${{ slug }}", &r).unwrap(), "2026/03/hi");
        assert_eq!(
            render("${{ publishedAt: YYYY/MM/DD }}/${{ slug }}", &r).unwrap(),
            "2026/03/09/hi"
        );
        // 2026-03-09 is a Monday in ISO week 11 of week-year 2026.
        assert_eq!(render("${{ publishedAt: YYYY/WW }}/${{ slug }}", &r).unwrap(), "2026/11/hi");
    }

    #[test]
    fn bucket_zero_pads_two_digit_parts() {
        let r = table(&[("d", dt("2026-01-02"))]);
        assert_eq!(render("${{ d: YYYY/MM/DD }}", &r).unwrap(), "2026/01/02");
        // Week 1 pads too (2026-01-02 is ISO 2026-W01).
        assert_eq!(render("${{ d: YYYY/WW }}", &r).unwrap(), "2026/01");
    }

    #[test]
    fn iso_week_year_is_not_the_calendar_year_at_boundaries() {
        // January 1 belonging to week 53 of the PRIOR ISO year.
        let r = table(&[("d", dt("2027-01-01"))]);
        assert_eq!(render("${{ d: YYYY/WW }}", &r).unwrap(), "2026/53");
        // ...while the calendar-year formats keep the calendar year.
        assert_eq!(render("${{ d: YYYY }}", &r).unwrap(), "2027");

        // Late December belonging to week 1 of the NEXT ISO year.
        let r = table(&[("d", dt("2024-12-30"))]);
        assert_eq!(render("${{ d: YYYY/WW }}", &r).unwrap(), "2025/01");
        assert_eq!(render("${{ d: YYYY }}", &r).unwrap(), "2024");
    }

    #[test]
    fn bucket_normalizes_offset_datetimes_to_utc() {
        // 23:30 at -05:00 is 04:30 the NEXT day in UTC.
        let r = table(&[("d", dt("2025-12-31T23:30:00-05:00"))]);
        assert_eq!(render("${{ d: YYYY/MM/DD }}", &r).unwrap(), "2026/01/01");
        // And the other direction: 00:30+05:00 is the PREVIOUS day in UTC.
        let r = table(&[("d", dt("2026-01-01T00:30:00+05:00"))]);
        assert_eq!(render("${{ d: YYYY/MM/DD }}", &r).unwrap(), "2025/12/31");
    }

    #[test]
    fn bucket_takes_offsetless_values_at_face_value() {
        // TOML local-datetime and local-date have no offset: no TZ math.
        let r = table(&[("d", dt("2026-03-09T23:59:59"))]);
        assert_eq!(render("${{ d: YYYY/MM/DD }}", &r).unwrap(), "2026/03/09");
        let r = table(&[("d", dt("2026-03-09"))]);
        assert_eq!(render("${{ d: YYYY/MM/DD }}", &r).unwrap(), "2026/03/09");
    }

    #[test]
    fn bucket_accepts_iso_strings() {
        let r = table(&[("d", Value::String("2026-03-09".into()))]);
        assert_eq!(render("${{ d: YYYY/MM }}", &r).unwrap(), "2026/03");
        // Offset string normalizes to UTC.
        let r = table(&[("d", Value::String("2025-12-31T23:30:00-05:00".into()))]);
        assert_eq!(render("${{ d: YYYY/MM/DD }}", &r).unwrap(), "2026/01/01");
        // Offset-less datetime string reads at face value.
        let r = table(&[("d", Value::String("2026-03-09T23:59:59".into()))]);
        assert_eq!(render("${{ d: YYYY/MM/DD }}", &r).unwrap(), "2026/03/09");
    }

    #[test]
    fn bucket_may_be_the_entire_path() {
        // Daily-rollup identity: the bucket IS the record key.
        let r = table(&[("day", dt("2026-03-09"))]);
        assert_eq!(render("${{ day: YYYY/MM/DD }}", &r).unwrap(), "2026/03/09");
    }

    #[test]
    fn bucket_composes_anywhere_in_the_template() {
        let r = table(&[
            ("region", Value::String("us".into())),
            ("d", dt("2026-03-09")),
            ("slug", Value::String("x".into())),
        ]);
        assert_eq!(
            render("posts/${{ region }}/${{ d: YYYY/MM }}/${{ slug }}", &r).unwrap(),
            "posts/us/2026/03/x"
        );
    }

    #[test]
    fn bucket_dotted_field_reads_nested_tables() {
        let mut meta = IndexMap::new();
        meta.insert("publishedAt".to_string(), dt("2026-03-09"));
        let r = table(&[("meta", Value::Table(meta)), ("slug", Value::String("x".into()))]);
        assert_eq!(
            render("${{ meta.publishedAt: YYYY/MM }}/${{ slug }}", &r).unwrap(),
            "2026/03/x"
        );
    }

    #[test]
    fn bucket_missing_field_follows_the_missing_field_rule() {
        let r = table(&[("slug", Value::String("x".into()))]);
        let err = render("${{ d: YYYY/MM }}/${{ slug }}", &r).unwrap_err();
        assert_eq!(err.code(), "path_render_failed");
    }

    #[test]
    fn bucket_wrong_type_fails_render_with_a_naming_message() {
        for v in [Value::Integer(42), Value::Boolean(true), Value::Float(1.5)] {
            let r = table(&[("d", v), ("slug", Value::String("x".into()))]);
            let err = render("${{ d: YYYY/MM }}/${{ slug }}", &r).unwrap_err();
            assert_eq!(err.code(), "path_render_failed");
            assert!(err.message().contains("\"d\""), "message names the field: {}", err.message());
        }
    }

    #[test]
    fn bucket_unparseable_string_fails_render() {
        let r = table(&[("d", Value::String("not-a-date".into()))]);
        let err = render("${{ d: YYYY }}", &r).unwrap_err();
        assert_eq!(err.code(), "path_render_failed");
        assert!(err.message().contains("not-a-date"));
    }

    #[test]
    fn bucket_toml_local_time_fails_render() {
        let r = table(&[("d", dt("07:32:00"))]);
        let err = render("${{ d: YYYY }}", &r).unwrap_err();
        assert_eq!(err.code(), "path_render_failed");
        assert!(err.message().contains("local-time"));
    }

    #[test]
    fn bucket_invalid_format_is_config_invalid_at_compile() {
        let mut eng = Engine::new().unwrap();
        for bad in ["YYYY-MM", "MM/DD", "YYYY/MM/DD/HH", "yyyy", "WW", ""] {
            let src = format!("${{{{ d: {bad} }}}}/${{{{ slug }}}}");
            let err = Template::compile(&src, &mut eng).unwrap_err();
            assert_eq!(err.code(), "config_invalid", "format {bad:?}");
            assert!(err.message().contains("YYYY/MM/DD"), "message lists valid formats");
        }
    }

    #[test]
    fn bucket_must_stand_alone_in_its_segment() {
        let mut eng = Engine::new().unwrap();
        for bad in [
            "posts-${{ d: YYYY }}",             // literal prefix
            "${{ d: YYYY }}.draft",             // literal suffix
            "${{ d: YYYY }}${{ slug }}",        // adjacent reference
            "${{ slug }}-${{ d: YYYY/MM }}",    // reference prefix
        ] {
            let err = Template::compile(bad, &mut eng).unwrap_err();
            assert_eq!(err.code(), "config_invalid", "template {bad:?}");
        }
    }

    #[test]
    fn bucket_expands_component_count() {
        let mut eng = Engine::new().unwrap();
        let t = Template::compile("${{ d: YYYY/MM/DD }}/${{ slug }}", &mut eng).unwrap();
        assert_eq!(t.component_count(), 4);
        let t = Template::compile("${{ d: YYYY/WW }}", &mut eng).unwrap();
        assert_eq!(t.component_count(), 2);
    }

    #[test]
    fn get_field_names_includes_bucket_fields_once() {
        assert_eq!(
            field_names("${{ publishedAt: YYYY/MM/DD }}/${{ slug }}"),
            vec!["publishedAt", "slug"]
        );
        // Dotted bucket contributes its base field, like an expression scan.
        assert_eq!(
            field_names("${{ meta.publishedAt: YYYY/MM }}/${{ slug }}"),
            vec!["meta", "slug"]
        );
    }

    #[test]
    fn a_thrown_value_is_reported_on_one_line_without_frames() {
        let mut eng = Engine::new().unwrap();
        for (body, expected) in [
            (r#"throw "nope""#, r#"failed: "nope""#),
            ("throw { a: 1, b: [2] }", "failed: { a: 1, b: Array(1) }"),
            (r#"throw new Error("boom")"#, "failed: Error: boom"),
            (r#"throw new RangeError("")"#, "failed: RangeError"),
            ("return Date.now()", "failed: TypeError: Date.now() is not available"),
        ] {
            let t = Template::compile(&format!("${{{{ (() => {{ {body} }})() }}}}"), &mut eng).unwrap();
            let Err(Error::PathRenderFailed { message }) = t.render(&table(&[]), &mut eng) else {
                panic!("{body} rendered");
            };
            assert!(!message.contains('\n'), "{message:?}");
            assert!(!message.contains(" at "), "{message:?}");
            assert!(message.contains(expected), "{message:?} lacks {expected:?}");
        }
    }

    #[test]
    fn float_fields_render_as_ecmascript_number_to_string() {
        let cases: &[(f64, &str)] = &[
            (1.5, "1.5"),
            (9_007_199_254_740_992.0, "9007199254740992"), // 2^53
            (9_223_372_036_854_775_808.0, "9223372036854776000"), // 2^63
            (1e19, "10000000000000000000"),
            (1e20, "100000000000000000000"),
            (999_999_999_999_999_900_000.0, "999999999999999900000"), // just under 1e21
            (-1e20, "-100000000000000000000"),
            (-9_223_372_036_854_775_808.0, "-9223372036854776000"),
            (-0.0, "0"),
            (1e21, "1e+21"),
            (f64::MAX, "1.7976931348623157e+308"),
            (0.000001, "0.000001"),
            (1e-7, "1e-7"),
            (1.5e-7, "1.5e-7"),
            (5e-324, "5e-324"),
            (0.1 + 0.2, "0.30000000000000004"),
            (123.456, "123.456"),
            (f64::INFINITY, "Infinity"),
            (f64::NEG_INFINITY, "-Infinity"),
            (f64::NAN, "NaN"),
        ];
        let mut eng = Engine::new().unwrap();
        let field = Template::compile("${{ x }}", &mut eng).unwrap();
        let expr = Template::compile("${{ String(x) }}", &mut eng).unwrap();
        for (f, expected) in cases {
            let r = table(&[("x", Value::Float(*f))]);
            assert_eq!(field.render(&r, &mut eng).unwrap(), *expected, "{f:?}");
            // The engine's own ToString is the oracle.
            assert_eq!(expr.render(&r, &mut eng).unwrap(), *expected, "String({f:?})");
        }
        // Distinct floats in the old saturating range get distinct paths.
        let a = field.render(&table(&[("x", Value::Float(1e19))]), &mut eng).unwrap();
        let b = field.render(&table(&[("x", Value::Float(1e20))]), &mut eng).unwrap();
        assert_ne!(a, b);
    }

    #[test]
    fn render_component_partial_matches_plan_query_and_widens_on_absent_inputs() {
        let mut eng = Engine::new().unwrap();
        let t = Template::compile(
            "${{ d: YYYY/MM }}/${{ kind }}-${{ (slug || '').toUpperCase() }}/${{ rest/** }}",
            &mut eng,
        )
        .unwrap();
        assert_eq!(t.component_count(), 4);
        assert!(t.is_recursive_component(3));
        assert!(!t.is_recursive_component(0));
        assert!(!t.is_recursive_component(99));

        // Partial query: the bucket and the expression render, `kind` is
        // absent so component 2 is un-renderable, and so is `rest/**`.
        let q = table(&[("d", dt("2026-03-09T12:00:00Z")), ("slug", Value::String("ab".into()))]);
        let got: Vec<Option<String>> = (0..4)
            .map(|i| t.render_component_partial(i, &q, &mut eng).unwrap())
            .collect();
        assert_eq!(got, vec![Some("2026".into()), Some("03".into()), None, None]);
        let plan: Vec<Option<String>> =
            t.plan_query(&q, &mut eng).unwrap().into_iter().map(|p| p.rendered).collect();
        assert_eq!(got, plan);

        // A non-date bucket value degrades (non-strict), it does not throw.
        let q = table(&[("d", Value::Integer(5))]);
        assert_eq!(t.render_component_partial(0, &q, &mut eng).unwrap(), None);

        // An undefined identifier is un-renderable; any other throw is an error.
        let t = Template::compile("${{ missing.x }}/${{ Date.now() }}", &mut eng).unwrap();
        assert_eq!(t.render_component_partial(0, &table(&[]), &mut eng).unwrap(), None);
        let err = t.render_component_partial(1, &table(&[]), &mut eng).unwrap_err();
        assert!(matches!(err, Error::PathRenderFailed { .. }), "{err:?}");
        let err = t.render_component_partial(2, &table(&[]), &mut eng).unwrap_err();
        assert!(matches!(err, Error::PathRenderFailed { .. }), "{err:?}");
    }

    #[test]
    fn plan_query_renders_buckets_from_query_values_and_wildcards_otherwise() {
        let mut eng = Engine::new().unwrap();
        let t = Template::compile("${{ d: YYYY/MM }}/${{ slug }}", &mut eng).unwrap();

        // Datetime query value → both bucket segments render.
        let q = table(&[("d", dt("2026-03-09T12:00:00Z"))]);
        let plan = t.plan_query(&q, &mut eng).unwrap();
        let rendered: Vec<Option<&str>> = plan.iter().map(|p| p.rendered.as_deref()).collect();
        assert_eq!(rendered, vec![Some("2026"), Some("03"), None]);

        // ISO-string query value renders too.
        let q = table(&[("d", Value::String("2026-03-09".into()))]);
        let plan = t.plan_query(&q, &mut eng).unwrap();
        assert_eq!(plan[0].rendered.as_deref(), Some("2026"));
        assert_eq!(plan[1].rendered.as_deref(), Some("03"));

        // Absent field → wildcard (None), not an error.
        let q = table(&[("slug", Value::String("x".into()))]);
        let plan = t.plan_query(&q, &mut eng).unwrap();
        assert_eq!(plan[0].rendered, None);
        assert_eq!(plan[1].rendered, None);
        assert_eq!(plan[2].rendered.as_deref(), Some("x"));

        // Wrong-typed / unparseable query value degrades to wildcard — the
        // walk widens; the record-level filter still applies downstream.
        for v in [Value::Integer(42), Value::String("not-a-date".into())] {
            let q = table(&[("d", v)]);
            let plan = t.plan_query(&q, &mut eng).unwrap();
            assert_eq!(plan[0].rendered, None);
            assert_eq!(plan[1].rendered, None);
        }
    }

    #[test]
    fn template_compiles_once_renders_many() {
        let mut eng = Engine::new().unwrap();
        let t = Template::compile("${{ slug.toUpperCase() }}", &mut eng).unwrap();
        let r1 = table(&[("slug", Value::String("a".into()))]);
        let r2 = table(&[("slug", Value::String("b".into()))]);
        assert_eq!(t.render(&r1, &mut eng).unwrap(), "A");
        assert_eq!(t.render(&r2, &mut eng).unwrap(), "B");
    }

    // ── range-pruned traversal (spec: "Range-pruned traversal") ──────────────

    fn range(pairs: &[(&str, Value)]) -> Value {
        table(pairs)
    }

    #[test]
    fn plan_query_bounds_a_bucket_component_from_a_range_object() {
        let mut eng = Engine::new().unwrap();
        let t = Template::compile("${{ d: YYYY/MM/DD }}/${{ slug }}", &mut eng).unwrap();

        // Both bounds, year-spanning: each bucket segment renders its own
        // lo/hi; the walk tightens per prefix (see query.rs tests).
        let q = table(&[(
            "d",
            range(&[("$gte", dt("2025-11-20T00:00:00Z")), ("$lt", dt("2026-02-03T00:00:00Z"))]),
        )]);
        let plan = t.plan_query(&q, &mut eng).unwrap();
        assert!(plan.iter().take(3).all(|p| p.rendered.is_none()));
        let bounds: Vec<(Option<&str>, Option<&str>)> = plan
            .iter()
            .take(3)
            .map(|p| {
                let b = p.bounds.as_ref().unwrap();
                (b.lo.as_deref(), b.hi.as_deref())
            })
            .collect();
        assert_eq!(
            bounds,
            vec![
                (Some("2025"), Some("2026")),
                (Some("11"), Some("02")),
                (Some("20"), Some("03")),
            ]
        );
        assert!(plan.iter().take(3).all(|p| p.bounds.as_ref().unwrap().token == 0));
        assert!(plan[3].bounds.is_none());

        // One-sided: only that side is bounded.
        let q = table(&[("d", range(&[("$gt", Value::String("2026-03-09".into()))]))]);
        let plan = t.plan_query(&q, &mut eng).unwrap();
        let b = plan[0].bounds.as_ref().unwrap();
        assert_eq!((b.lo.as_deref(), b.hi.as_deref()), (Some("2026"), None));
        let b = plan[2].bounds.as_ref().unwrap();
        assert_eq!((b.lo.as_deref(), b.hi.as_deref()), (Some("09"), None));

        // `$gt` and `$lt` are inclusive at the date level — same bounds as
        // `$gte` / `$lte` (the superset rule).
        let q = table(&[(
            "d",
            range(&[("$gt", dt("2026-03-09T23:59:59Z")), ("$lt", dt("2026-03-10T00:00:00Z"))]),
        )]);
        let plan = t.plan_query(&q, &mut eng).unwrap();
        let b = plan[2].bounds.as_ref().unwrap();
        assert_eq!((b.lo.as_deref(), b.hi.as_deref()), (Some("09"), Some("10")));

        // Offset bounds normalize to UTC before bucketing.
        let q = table(&[("d", range(&[("$gte", Value::String("2025-12-31T23:30:00-05:00".into()))]))]);
        let plan = t.plan_query(&q, &mut eng).unwrap();
        assert_eq!(plan[0].bounds.as_ref().unwrap().lo.as_deref(), Some("2026"));
        assert_eq!(plan[2].bounds.as_ref().unwrap().lo.as_deref(), Some("01"));
    }

    #[test]
    fn plan_query_iso_week_bounds_use_the_week_based_year() {
        let mut eng = Engine::new().unwrap();
        let t = Template::compile("${{ d: YYYY/WW }}/${{ slug }}", &mut eng).unwrap();
        // 2027-01-01 is ISO 2026-W53; 2024-12-30 is ISO 2025-W01.
        let q = table(&[(
            "d",
            range(&[("$gte", Value::String("2024-12-30".into())), ("$lte", Value::String("2027-01-01".into()))]),
        )]);
        let plan = t.plan_query(&q, &mut eng).unwrap();
        let b0 = plan[0].bounds.as_ref().unwrap();
        let b1 = plan[1].bounds.as_ref().unwrap();
        assert_eq!((b0.lo.as_deref(), b0.hi.as_deref()), (Some("2025"), Some("2026")));
        assert_eq!((b1.lo.as_deref(), b1.hi.as_deref()), (Some("01"), Some("53")));
    }

    #[test]
    fn plan_query_range_widens_when_a_bound_is_not_a_date_or_the_component_is_not_a_bucket() {
        let mut eng = Engine::new().unwrap();
        let t = Template::compile("${{ d: YYYY/MM }}/${{ slug }}", &mut eng).unwrap();

        // A non-date bound → the whole range widens to wildcards.
        for bad in [Value::Integer(2026), Value::String("not-a-date".into())] {
            let q = table(&[("d", range(&[("$gte", bad), ("$lt", dt("2026-04-01T00:00:00Z"))]))]);
            let plan = t.plan_query(&q, &mut eng).unwrap();
            assert!(plan[0].bounds.is_none() && plan[0].rendered.is_none());
            assert!(plan[1].bounds.is_none() && plan[1].rendered.is_none());
        }

        // A range on a plain field component is opaque: wildcard, no bounds.
        let t2 = Template::compile("${{ year }}/${{ slug }}", &mut eng).unwrap();
        let q = table(&[("year", range(&[("$gte", Value::String("2025".into()))]))]);
        let plan = t2.plan_query(&q, &mut eng).unwrap();
        assert!(plan[0].bounds.is_none() && plan[0].rendered.is_none());

        // An equality value on the bucket field still plans to an exact
        // segment, not bounds.
        let q = table(&[("d", dt("2026-03-09T12:00:00Z"))]);
        let plan = t.plan_query(&q, &mut eng).unwrap();
        assert!(plan[0].bounds.is_none());
        assert_eq!(plan[0].rendered.as_deref(), Some("2026"));
    }

    #[test]
    fn distinct_bucket_tokens_get_distinct_token_ids() {
        let mut eng = Engine::new().unwrap();
        let t = Template::compile("${{ a: YYYY }}/${{ b: YYYY/MM }}/${{ slug }}", &mut eng).unwrap();
        let q = table(&[
            ("a", range(&[("$gte", Value::String("2020-01-01".into()))])),
            ("b", range(&[("$lt", Value::String("2026-06-01".into()))])),
        ]);
        let plan = t.plan_query(&q, &mut eng).unwrap();
        assert_eq!(plan[0].bounds.as_ref().unwrap().token, 0);
        assert_eq!(plan[1].bounds.as_ref().unwrap().token, 1);
        assert_eq!(plan[2].bounds.as_ref().unwrap().token, 1);
    }

    #[test]
    fn instants_normalize_offsets_and_dates_to_utc_midnight() {
        let a = datetime_instant(&"2025-12-31T23:30:00-05:00".parse::<Datetime>().unwrap()).unwrap();
        assert_eq!(a.to_string(), "2026-01-01 04:30:00");
        let d = datetime_instant(&"2026-03-09".parse::<Datetime>().unwrap()).unwrap();
        assert_eq!(d.to_string(), "2026-03-09 00:00:00");
        assert!(datetime_instant(&"07:32:00".parse::<Datetime>().unwrap()).is_none());
        assert_eq!(iso_instant("2026-03-09").unwrap().to_string(), "2026-03-09 00:00:00");
        assert_eq!(iso_instant("2026-03-09T01:00:00+01:00").unwrap().to_string(), "2026-03-09 00:00:00");
        assert!(iso_instant("yesterday").is_none());
    }

    // ── determinism rule (rust-core.md "Determinism rule for definition
    //    snippets"; #362) ──────────────────────────────────────────────────

    #[test]
    fn an_expression_reading_the_clock_or_entropy_fails_the_render() {
        let r = table(&[("slug", Value::String("x".into()))]);
        for (expr, named) in [
            ("Date.now()", "Date.now()"),
            ("Math.random()", "Math.random()"),
            ("new Date().getUTCFullYear()", "new Date() with no arguments"),
        ] {
            let template = format!("${{{{ {expr} }}}}/${{{{ slug }}}}");
            let err = render(&template, &r).unwrap_err();
            assert_eq!(err.code(), "path_render_failed", "{expr}");
            let msg = err.message();
            assert!(msg.contains(&format!("${{{{ {expr} }}}}")), "names the expression: {msg}");
            assert!(msg.contains(named), "names the forbidden call: {msg}");
            assert!(msg.contains("not available in a gitsheets snippet"), "{msg}");

            // Query planning surfaces it too — a throw is never "un-renderable".
            let mut eng = Engine::new().unwrap();
            let t = Template::compile(&template, &mut eng).unwrap();
            let err = t.plan_query(&r, &mut eng).unwrap_err();
            assert_eq!(err.code(), "path_render_failed", "plan {expr}");
        }
    }

    #[test]
    fn a_local_time_expression_renders_at_utc_whatever_the_host_zone() {
        crate::engine::tz_test::run_under_zones(
            "path_template::tests::a_local_time_expression_renders_at_utc_inner",
        );
    }

    #[test]
    #[ignore = "run under a non-UTC TZ by a_local_time_expression_renders_at_utc_whatever_the_host_zone"]
    fn a_local_time_expression_renders_at_utc_inner() {
        let at: Value = Value::Datetime("2026-03-04T02:06:07Z".parse().unwrap());
        let r = table(&[("at", at), ("slug", Value::String("x".into()))]);
        // New York local time would be 21:06 on Mar 03.
        assert_eq!(
            render("${{ at.getFullYear() }}/${{ at.getDate() }}/${{ at.getHours() }}/${{ slug }}", &r).unwrap(),
            "2026/4/2/x"
        );
        assert_eq!(
            render("${{ new Date(at.getTime() + 86400000).getUTCDate() }}", &r).unwrap(),
            "5",
            "argument-taking Date forms still work"
        );
        assert_eq!(render("${{ Date.UTC(2026, 0, 1) }}", &r).unwrap(), "1767225600000");
    }
}
