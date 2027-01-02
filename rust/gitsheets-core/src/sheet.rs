//! The `Sheet` half of the orchestration state machine.
//!
//! A [`Sheet`] is a compiled sheet definition: the parsed [`SheetConfig`] plus
//! the path [`Template`], the [`CompiledSchema`], the array-field sort
//! comparators, and the secondary-index registry — **compiled once on open** and
//! reused across every operation (the persistent-handle contract from
//! [`specs/rust-core.md`](../../../specs/rust-core.md)). It composes the lower
//! primitives ([`crate::canonical`], [`crate::path_template`],
//! [`crate::validation`], [`crate::record`], [`crate::index`]) into the
//! upsert / willChange / delete / clear pipeline of
//! [`specs/api/sheet.md`](../../../specs/api/sheet.md), behavior-preserving
//! against `packages/gitsheets/src/sheet.ts`.
//!
//! ## The two-phase consumer-validator protocol
//!
//! The consumer's runtime validator (Standard Schema / Zod / Pydantic) runs
//! **host-side** and stays in the binding — the core never calls back into the
//! host mid-operation (re-entrancy hazard). The write is therefore split into:
//!
//! 1. **[`Sheet::prepare_upsert`]** *(non-mutating)* — body guard, generated
//!    ids, JSON-Schema shape validation, record checks, canonical normalization, path render, unique-index
//!    conflict check, and canonical serialization, returning an
//!    [`UpsertCandidate`]. No tree mutation.
//! 2. **host gate** — the binding runs the consumer validator on the candidate's
//!    normalized record; a rejection throws *before* phase 3, so no bytes are
//!    written.
//! 3. **[`Sheet::stage_upsert`]** *(mutating)* — rename-delete + blob write into
//!    the transaction tree.
//!
//! Because phases 1 and 3 are separate calls with **no core lock held between
//! them**, the host callback never re-enters the core while it holds state. A
//! transforming validator is supported by re-invoking `prepare_upsert` on the
//! transformed record before `stage_upsert` (prepare is idempotent and cheap).

use std::collections::{HashMap, HashSet};

use holo_tree::{Context, MutableTree};

use crate::attachment_strip;
use crate::canonical;
use crate::checks::{self, CompiledChecks};
use crate::codec;
use crate::collator;
use crate::config::{
    self, AttachmentMetadata, AttachmentPolicy, AttachmentType, SheetConfig, SortRule,
};
use crate::contract;
use crate::engine::{Engine, SnippetError, SnippetHandle};
use crate::error::{Error, IssueSource, Result, ValidationIssue};
use crate::generate::{self, IdSource, MAX_DRAWS};
use crate::index::{MultiIndex, UniqueIndex};
use crate::path_template::Template;
use crate::query::{self, Filter, TitleEntry};
use crate::record::{self};
use crate::rollup::{RollupDef, Stale};
use crate::title::{self, Title};
use crate::validation::CompiledSchema;
use crate::value::Value;

/// A secondary-index definition (`defineIndex`).
struct IndexDef {
    name: String,
    unique: bool,
    key_handle: SnippetHandle,
}

/// Built indexes cached against a single tree hash. Invalidated (dropped) when
/// the sheet's data tree moves — the `#ensureIndexBuilt` state machine from
/// `sheet.ts`, now keyed by the data subtree's hash.
struct IndexCache {
    tree_hash: String,
    unique: HashMap<String, UniqueIndex>,
    multi: HashMap<String, MultiIndex>,
}

/// The candidate an upsert would write — the output of phase 1 of the two-phase
/// protocol. Carries everything `stage_upsert` needs plus the willChange info.
#[derive(Clone, Debug)]
pub struct UpsertCandidate {
    /// The sheet-relative path the record renders to (no extension).
    pub record_path: String,
    /// The path the record was previously stored at (rename source), if any.
    pub previous_path: Option<String>,
    /// The canonical bytes that would be written.
    pub next_text: String,
    /// The normalized record (post shape-validation + canonical normalization).
    pub normalized: Value,
    /// The generated ids this preparation filled, by field; empty when none.
    pub generated: Vec<(String, String)>,
}

/// How [`Sheet::prepare_upsert_with`] treats a record.
#[derive(Clone, Debug, Default)]
pub struct PrepareOptions {
    /// The record's prior storage path (rename source).
    pub previous_path: Option<String>,
    /// Opt a markdown sheet out of the body-presence guard.
    pub allow_missing_body: bool,
    /// Take the record as given: fill no generated id (`willChange`).
    pub no_generate: bool,
    /// The record is a create whose ids were filled earlier: refuse a path
    /// that holds a record (`id_generation_failed`) rather than replace it.
    pub must_create: bool,
}

/// One record as [`Sheet::fill_generated`] returns it.
#[derive(Clone, Debug, PartialEq)]
pub struct Filled {
    pub record: Value,
    /// The values made, by field; empty when the record was left alone.
    pub generated: Vec<(String, String)>,
}

/// The result of [`Sheet::will_change`] — pre-flight idempotency for upsert.
#[derive(Clone, Debug)]
pub struct WillChange {
    pub changed: bool,
    pub path: String,
    pub current_blob_hash: Option<String>,
    pub next_text: String,
}

/// The result of [`Sheet::stage_upsert`].
#[derive(Clone, Debug)]
pub struct StageOutcome {
    pub blob_hash: String,
    pub path: String,
}

/// How a field's array-sort rule is evaluated.
enum SortKind {
    /// Declarative `sort = true` — native ICU collation matching V8's
    /// `localeCompare(b, undefined, { sensitivity: 'base', ignorePunctuation:
    /// true, numeric: true })`. Evaluated in [`crate::collator`], NOT the engine.
    Locale,
    /// A raw-JS comparator string or a `{field: dir}` / `[field]` relational
    /// directive, compiled to a boa snippet. The escape hatch genuinely needs the
    /// engine; relational directives use JS `<`/`>` (code-unit, deterministic
    /// across boa and V8) rather than locale collation.
    Engine(SnippetHandle),
}

/// One attachment as [`Sheet::set_attachments`] stored it: the blob placed
/// (the stripped bytes when a policy stripped them, otherwise the given
/// blob) and its size in bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredAttachment {
    pub name: String,
    pub hash: String,
    pub size: u64,
}

/// A compiled sheet handle.
///
/// Holds a `!Send` boa [`Engine`] (path/sort/index snippets), so it is
/// constructed and used on its owning thread — the thread-confinement the spec
/// requires. The data tree it operates on is passed in per call (owned by the
/// [`Transaction`](crate::transaction::Transaction)); the Sheet itself never
/// owns a tree.
pub struct Sheet {
    pub(crate) name: String,
    pub(crate) config: SheetConfig,
    /// Effective data base: `join(open_root, config.root, prefix)`.
    pub(crate) base: String,
    pub(crate) template: Template,
    /// The `title` template, when declared (`specs/behaviors/titles.md`).
    title: Option<Template>,
    pub(crate) schema: Option<CompiledSchema>,
    /// The effective record checks, compiled into `engine`: each contract's,
    /// then the sheet's own (`specs/behaviors/checks.md`).
    checks: CompiledChecks,
    /// The clock and randomness generated ids are made from.
    id_source: IdSource,
    /// The geometry the effective schema marks (`specs/behaviors/geometry.md`).
    geometry: Option<crate::geometry::Declaration>,
    /// The array-field sort plan, compiled into `engine` — see [`SortPlan`].
    sort_plan: SortPlan,
    indexes: Vec<IndexDef>,
    index_cache: Option<IndexCache>,
    pub(crate) engine: Engine,
    /// The resolved `[gitsheet.rollup]`, for a rollup sheet
    /// (`specs/behaviors/rollups.md`).
    pub(crate) rollup: Option<RollupDef>,
}

impl Sheet {
    /// Open a sheet by reading + parsing its `.gitsheets/<name>.toml` config from
    /// `tree`, then compiling the template, schema, and sort comparators once.
    ///
    /// `config_blob_path` is the full tree path to the config blob
    /// (`<open_root>/.gitsheets/<name>.toml`). `open_root` is the
    /// `Repository.openSheet({ root })` scoping (default `"."`); `prefix` is the
    /// optional sub-prefix under `config.root`. A missing config is
    /// [`Error::ConfigMissing`].
    pub fn open(
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        name: &str,
        config_blob_path: &str,
        open_root: &str,
        prefix: &str,
    ) -> Result<Self> {
        let bytes = tree
            .read_blob(ctx, config_blob_path)
            .map_err(record::map_ht)?
            .ok_or_else(|| Error::ConfigMissing {
                message: format!("sheet config not found at {config_blob_path}"),
            })?;
        let text = String::from_utf8(bytes).map_err(|e| Error::ConfigInvalid {
            message: format!("{config_blob_path}: config is not valid UTF-8: {e}"),
        })?;
        let raw = canonical::parse(&text)?;
        let config = config::parse_config(&raw, config_blob_path)?;

        // Reference declarations: targets present, no body fields, not on a
        // rollup sheet (specs/behaviors/references.md "Config rules").
        crate::reference::validate_declarations(ctx, tree, config_blob_path, &config)?;

        let base = join_path(&[open_root, &config.root, prefix]);

        let mut engine = Engine::new()?;
        let template = Template::compile(&config.path, &mut engine)?;

        // Body↔template collision: the body field must not also identify the
        // record. Checked here (not in `parse_config`) because it needs the
        // compiled template's field names — matching the JS guard against
        // `Template.getFieldNames()`.
        if let Some(body) = &config.format.body {
            if template.get_field_names().iter().any(|f| f == body) {
                return Err(Error::ConfigInvalid {
                    message: format!(
                        "{config_blob_path}: [gitsheet.format].body = {body:?} collides with the path template — the body field cannot also identify the record"
                    ),
                });
            }
        }

        // Effective schema: bare `[gitsheet.schema]` when the sheet declares no
        // contracts (byte/behavior-identical to a pre-contracts sheet), or
        // `allOf: [<each declared contract>, [gitsheet.schema]]` when
        // `implements` is non-empty (specs/behaviors/contracts.md
        // "Composition and enforcement"). A declared contract that's missing
        // or invalid surfaces here as `ContractError`, at sheet-open.
        let effective = contract::compile_effective_schema(
            ctx,
            tree,
            open_root,
            config_blob_path,
            &config.implements,
            &config.schema,
            &mut engine,
        )?;

        // `generate` declarations against the rest of the sheet
        // (specs/behaviors/generated-ids.md "Config errors").
        generate::validate_declarations(
            &config,
            config_blob_path,
            effective.as_ref().map_or(&[], |e| e.documents.as_slice()),
        )?;

        // Template coherence: a record the template cannot render against
        // cannot be stored, so every static template field must be required
        // by the persisted schema (local or a declared contract) — no
        // exemptions (specs/principles.md "Records carry their own path";
        // specs/behaviors/path-templates.md "Template fields must be
        // schema-required"). Unchecked without any schema.
        if let Some(eff) = &effective {
            for field in template.static_field_names() {
                if !eff.required.iter().any(|r| r == &field) {
                    return Err(Error::ConfigInvalid {
                        message: format!(
                            "{config_blob_path}: gitsheet.path references field {field:?}, which the sheet's schema does not require — a record missing it cannot be stored (path_render_failed). A record carries every field its path renders: add {field:?} to the schema's `required` list."
                        ),
                    });
                }
            }
        }

        // The title template has path's grammar and a softer rule about its
        // fields: a record without one falls back to another title, so the
        // schema need not require them, but it must know them.
        let in_config = |e: Error| match e {
            Error::ConfigInvalid { message } => Error::ConfigInvalid {
                message: format!("{config_blob_path}: {message}"),
            },
            other => other,
        };
        let title = config
            .title
            .as_deref()
            .map(|t| crate::title::compile_title(t, &mut engine))
            .transpose()
            .map_err(in_config)?;
        if let (Some(title), Some(eff)) = (&title, &effective) {
            for field in title.static_field_names() {
                let known = eff.required.contains(&field)
                    || config.format.body.as_ref() == Some(&field)
                    || config.format.title.as_ref() == Some(&field)
                    || eff
                        .documents
                        .iter()
                        .any(|(_, doc)| doc.get("properties").is_some_and(|p| p.get(&field).is_some()));
                if !known {
                    return Err(Error::ConfigInvalid {
                        message: format!(
                            "{config_blob_path}: gitsheet.title references field {field:?}, which the sheet's schema does not declare. Add {field:?} to the schema's `properties`, or correct the name."
                        ),
                    });
                }
            }
        }

        let (schema, geometry, mut checks) = match effective {
            Some(e) => (Some(e.compiled), e.geometry, e.checks),
            None => (None, None, CompiledChecks::default()),
        };
        checks
            .add(&config.checks, None, &mut engine)
            .map_err(|why| Error::ConfigInvalid {
                message: format!("{config_blob_path}: gitsheet.checks: {why}"),
            })?;

        // A rollup sheet resolves its source here, so every rollup config
        // problem is reported at open (specs/behaviors/rollups.md).
        let rollup = match &config.rollup {
            Some(_) => Some(RollupDef::resolve(
                ctx,
                tree,
                config_blob_path,
                &config,
                &template,
                open_root,
                prefix,
                &mut engine,
            )?),
            None => None,
        };

        // Build the array-field sort plan once, in config-field order.
        let sort_plan = SortPlan::compile(&config, &mut engine)?;

        Ok(Sheet {
            name: name.to_string(),
            config,
            base,
            template,
            title,
            schema,
            checks,
            id_source: IdSource::System,
            geometry,
            sort_plan,
            indexes: Vec::new(),
            index_cache: None,
            engine,
            rollup,
        })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// The persisted validation layers — the sheet's effective schema
    /// (declared contracts composed with `[gitsheet.schema]`, its schema files
    /// resolved from the tree the sheet was opened on), then, when that
    /// passes, its effective record checks — returning every issue of the
    /// first layer to fail (empty ⇒ valid). For a host that runs its consumer
    /// validator between these layers and the write pipeline
    /// (`specs/behaviors/validation.md` "Order").
    pub fn validate_record(&mut self, record: &Value) -> Vec<ValidationIssue> {
        let mut record = crate::reference::normalize_references(&self.config, record);
        self.fill_empty_body(&mut record);
        self.issues_of(&record)
    }

    /// On a content-typed sheet, a record with no body is written with an
    /// empty one and reads back as `''`. Put that in the record before it is
    /// validated, so the layers that accept a write accept what it stored
    /// (`specs/behaviors/content-types.md` "Upsert with a body-less record").
    fn fill_empty_body(&self, record: &mut Value) {
        if let (Some(field), Value::Table(t)) = (&self.config.format.body, record) {
            if !t.contains_key(field) {
                t.insert(field.clone(), Value::String(String::new()));
            }
        }
    }

    /// [`Self::validate_record`] for a record whose references are already in
    /// their stored form.
    pub(crate) fn issues_of(&mut self, record: &Value) -> Vec<ValidationIssue> {
        let issues = match &self.schema {
            Some(schema) => schema.validate(record),
            None => Vec::new(),
        };
        if !issues.is_empty() {
            return issues;
        }
        self.checks.run(record, &mut self.engine)
    }

    /// How many snippets this sheet's engine holds. Set at open; it must not
    /// grow as records are written, checked or read.
    pub fn snippet_count(&self) -> usize {
        self.engine.snippet_count()
    }

    /// Replace the clock and randomness generated ids are made from — for
    /// tests.
    pub fn set_id_source(&mut self, source: IdSource) {
        self.id_source = source;
    }

    pub fn config(&self) -> &SheetConfig {
        &self.config
    }

    /// The sheet's effective geometry declaration — the one its
    /// `[gitsheet.schema]` and implemented contracts carry, which composition
    /// has already checked agree (`specs/behaviors/geometry.md` "Effective
    /// geometry"). `None` when none marks one.
    pub fn geometry(&self) -> Option<&crate::geometry::Declaration> {
        self.geometry.as_ref()
    }

    /// The effective data base where this sheet's records live.
    pub fn base(&self) -> &str {
        &self.base
    }

    fn extension(&self) -> &'static str {
        self.config.format.extension()
    }

    /// Read every record under the sheet's base, decoding each through the
    /// format codec ([`crate::codec`]). `with_body` is the lazy-body switch: a
    /// markdown record read with `with_body = false` omits the (potentially
    /// large) body field, matching `Format.parseHeaderOnly`. No-op distinction
    /// for TOML sheets. Returns sheet-relative paths in sorted order.
    fn read_all(
        &self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        with_body: bool,
    ) -> Result<Vec<(String, Value)>> {
        let texts = record::list_record_texts(ctx, tree, &self.base, self.extension())?;
        let mut out = Vec::with_capacity(texts.len());
        for (path, text) in texts {
            let record = if with_body {
                codec::parse(&text, &self.config.format)?
            } else {
                codec::parse_header_only(&text, &self.config.format)?
            };
            out.push((path, record));
        }
        Ok(out)
    }

    /// The title of `record`, stored at `key` (`specs/behaviors/titles.md`).
    pub fn title_of(&mut self, record: &Value, key: &str) -> Title {
        title::title_of(
            self.title.as_ref(),
            self.config.format.body.as_deref(),
            record,
            key,
            &mut self.engine,
        )
    }

    /// The title to give beside `key` ([`title::title_beside`]).
    pub(crate) fn title_beside(&mut self, record: &Value, key: &str) -> Option<String> {
        title::title_beside(
            self.title.as_ref(),
            self.config.format.body.as_deref(),
            record,
            key,
            &mut self.engine,
        )
    }

    /// Every record's title, read from `tree` — see
    /// [`query::record_titles`]. A rollup sheet's records are read through
    /// its source and may be no stored blob, so they have no blob id.
    pub fn titles(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        known: &HashSet<String>,
    ) -> Result<Vec<TitleEntry>> {
        if self.rollup.is_some() {
            let records = self.list_records(ctx, tree, true)?;
            return Ok(records
                .into_iter()
                .map(|(path, record)| {
                    let title = Some(self.title_of(&record, &path));
                    TitleEntry { path, blob: String::new(), title }
                })
                .collect());
        }
        query::record_titles(
            ctx,
            tree,
            &self.base,
            &self.template,
            self.title.as_ref(),
            &self.config.format,
            known,
            &mut self.engine,
        )
    }

    /// Render the path a record maps to (raw record, not normalized) — matches
    /// `Sheet.pathForRecord`. Used to resolve a record's path for delete.
    pub fn path_for_record(&mut self, record: &Value) -> Result<String> {
        self.template.render(record, &mut self.engine)
    }

    /// Apply canonical normalization — array-field sorts then deep key sort —
    /// without validating or writing. Matches `Sheet.normalizeRecord`.
    pub fn normalize_record(&mut self, record: &Value) -> Result<Value> {
        // Reference values drop the parts the field's declaration fixes
        // (specs/behaviors/references.md "One canonical form").
        let record = crate::reference::normalize_references(&self.config, record);
        self.sort_plan.apply(&record, &mut self.engine)
    }

    // ── generated ids ────────────────────────────────────────────────────────

    /// Whether a record lives at the sheet-relative `path` in `tree`.
    fn holds_record(&self, ctx: &Context<'_>, tree: &mut MutableTree, path: &str) -> Result<bool> {
        let full = join_record_path(&self.base, path, self.extension());
        Ok(matches!(
            tree.get_child(ctx, &full).map_err(record::map_ht)?,
            Some(holo_tree::Child::Blob { .. })
        ))
    }

    /// The path a write of `record` would render, or `None` when it renders
    /// none — a defect the write itself reports, with its reason.
    fn would_render(&mut self, record: &Value) -> Option<String> {
        let normalized = self.normalize_record(record).ok()?;
        self.template
            .render(&normalized, &mut self.engine)
            .ok()
            .filter(|p| !p.is_empty())
    }

    /// The `generate` fields `record` lacks: absent, or the empty string.
    fn missing_generated(&self, record: &Value) -> Vec<(String, generate::GenerateKind)> {
        let Value::Table(given) = record else {
            return Vec::new();
        };
        self.config
            .fields
            .iter()
            .filter_map(|(field, f)| f.generate.map(|kind| (field.clone(), kind)))
            .filter(|(field, _)| match given.get(field) {
                None => true,
                Some(Value::String(s)) => s.is_empty(),
                Some(_) => false,
            })
            .collect()
    }

    /// Fill `record`'s missing generated fields if writing it creates a record
    /// *(non-mutating)* — `specs/behaviors/generated-ids.md` "When a value is
    /// generated" and "Clashes". `taken` holds paths to avoid besides those in
    /// `tree`.
    fn fill_generated(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        record: &Value,
        previous_path: Option<&str>,
        taken: &HashSet<String>,
    ) -> Result<Filled> {
        let unchanged = || Filled { record: record.clone(), generated: Vec::new() };
        let missing = self.missing_generated(record);
        let (Value::Table(given), false) = (record, missing.is_empty()) else {
            return Ok(unchanged());
        };

        // Not a create: loaded from a record that is still there, or already
        // rendering to one's path without the generated fields.
        if let Some(previous) = previous_path {
            if self.holds_record(ctx, tree, previous)? {
                return Ok(unchanged());
            }
        }
        let mut bare = given.clone();
        for (field, _) in &missing {
            bare.shift_remove(field);
        }
        if let Some(path) = self.would_render(&Value::Table(bare.clone())) {
            if taken.contains(&path) || self.holds_record(ctx, tree, &path)? {
                return Ok(unchanged());
            }
        }

        for _ in 0..MAX_DRAWS {
            let now = self.id_source.now_ms()?;
            let mut generated = Vec::with_capacity(missing.len());
            let mut filled = bare.clone();
            for (field, kind) in &missing {
                let value = kind.make(now, &mut self.id_source)?;
                filled.insert(field.clone(), Value::String(value.clone()));
                generated.push((field.clone(), value));
            }
            let filled = Value::Table(filled);
            let clashes = match self.would_render(&filled) {
                Some(path) => taken.contains(&path) || self.holds_record(ctx, tree, &path)?,
                None => false,
            };
            if !clashes {
                return Ok(Filled { record: filled, generated });
            }
        }
        let fields: Vec<&str> = missing.iter().map(|(f, _)| f.as_str()).collect();
        Err(Error::IdGenerationFailed {
            message: format!(
                "sheet {:?}: no free path after {MAX_DRAWS} generated values of {} — a microid minute has 32768 values; retry in a later minute",
                self.name,
                fields.join(", ")
            ),
        })
    }

    /// The generated ids a create of each record would get *(non-mutating)*,
    /// their paths clear of `tree` and of each other — the primitive behind
    /// `sheet.generateFields`. `previous_paths` aligns with `records`.
    pub fn generate_fields(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        records: &[Value],
        previous_paths: &[Option<String>],
    ) -> Result<Vec<Filled>> {
        self.ensure_writable()?;
        let mut taken = HashSet::new();
        if self.config.fields.values().any(|f| f.generate.is_some()) {
            // A record that brings its own id keeps its path from the others.
            for record in records {
                if self.missing_generated(record).is_empty() {
                    taken.extend(self.would_render(record));
                }
            }
        }
        let mut out = Vec::with_capacity(records.len());
        for (i, record) in records.iter().enumerate() {
            let previous = previous_paths.get(i).and_then(Option::as_deref);
            let filled = self.fill_generated(ctx, tree, record, previous, &taken)?;
            if !filled.generated.is_empty() {
                taken.extend(self.would_render(&filled.record));
            }
            out.push(filled);
        }
        Ok(out)
    }

    // ── two-phase upsert ────────────────────────────────────────────────────

    /// Phase 1 of the upsert protocol *(non-mutating)*: body guard, generated
    /// ids, JSON-Schema shape validation, record checks, canonical normalization, path render, unique-index
    /// conflict check, and canonical serialization. Returns the candidate the
    /// binding hands to the consumer validator before phase 3.
    ///
    /// `previous_path` is the record's prior storage path (rename source) — the
    /// host's `RECORD_PATH_KEY` annotation, passed explicitly since symbols are
    /// a host concern. `allow_missing_body` opts a markdown sheet out of the
    /// body-presence guard.
    pub fn prepare_upsert(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        record: &Value,
        previous_path: Option<String>,
        allow_missing_body: bool,
    ) -> Result<UpsertCandidate> {
        let opts = PrepareOptions {
            previous_path,
            allow_missing_body,
            ..Default::default()
        };
        self.prepare_upsert_with(ctx, tree, record, opts)
    }

    /// [`Self::prepare_upsert`] with every option.
    pub fn prepare_upsert_with(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        record: &Value,
        opts: PrepareOptions,
    ) -> Result<UpsertCandidate> {
        let PrepareOptions { previous_path, allow_missing_body, no_generate, must_create } = opts;
        self.ensure_writable()?;
        // Body-presence guard (markdown/mdx only): an upsert is a full-record
        // replace, so a record that omits the body field would silently erase
        // the on-disk body. Require explicit opt-in. Mirrors `Sheet.#prepareUpsert`
        // (the JS guard throws `TypeError`; the core surfaces it through the
        // typed taxonomy as `validation_failed` — see the plan Notes).
        if let Some(body_field) = &self.config.format.body {
            let present = matches!(record, Value::Table(t) if t.get(body_field).is_some());
            if !present && !allow_missing_body {
                return Err(Error::ValidationFailed {
                    message: format!(
                        "upsert: record is missing the body field {body_field:?}. Pass allowMissingBody: true to opt in, or use Sheet.patch for body-preserving frontmatter updates."
                    ),
                    issues: Vec::new(),
                });
            }
        }

        let Filled { record, generated } = if no_generate {
            Filled { record: record.clone(), generated: Vec::new() }
        } else {
            self.fill_generated(ctx, tree, record, previous_path.as_deref(), &HashSet::new())?
        };

        // The persisted layers: JSON-Schema shape validation, then the record
        // checks. The consumer Standard Schema validator runs host-side
        // between phases. References are brought to their canonical form
        // first, so the schema sees the stored shape.
        let mut record = crate::reference::normalize_references(&self.config, &record);
        self.fill_empty_body(&mut record);
        let record = &record;
        let issues = self.issues_of(record);
        if !issues.is_empty() {
            return Err(checks::validation_error(issues));
        }

        let normalized = self.normalize_record(record)?;
        let record_path = self.template.render(&normalized, &mut self.engine)?;
        if record_path.is_empty() {
            return Err(Error::PathRenderFailed {
                message: format!(
                    "could not generate any path for record in sheet \"{}\"",
                    self.name
                ),
            });
        }

        if must_create && self.holds_record(ctx, tree, &record_path)? {
            return Err(Error::IdGenerationFailed {
                message: format!(
                    "sheet {:?}: the record's id was generated for a new record, but {record_path} now holds one — write it again to draw another id",
                    self.name
                ),
            });
        }

        // Pre-write unique-index conflict check (against the built index for the
        // current tree) — throws before any mutation.
        self.check_unique_conflicts(ctx, tree, &normalized, &record_path)?;

        // Serialize through the format codec: TOML records → canonical TOML;
        // markdown/mdx → frontmatter + body (with title-from-H1 enforcement).
        let next_text = codec::serialize(&normalized, &self.config.format)?;

        Ok(UpsertCandidate {
            record_path,
            previous_path,
            next_text,
            normalized,
            generated,
        })
    }

    /// Phase 3 *(mutating)*: rename-delete the old path (if the record moved) and
    /// write the candidate's bytes into `tree`. Returns the blob hash + path.
    /// Invalidates the index cache (the tree just changed).
    pub fn stage_upsert(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        candidate: &UpsertCandidate,
    ) -> Result<StageOutcome> {
        self.ensure_writable()?;
        if let Some(prev) = &candidate.previous_path {
            if prev != &candidate.record_path {
                // Rename: the attachment directory moves with the record
                // (specs/behaviors/attachments.md "Move on record rename"),
                // then the old record file goes. Best effort on the file —
                // the old path may not exist.
                self.move_attachment_dir(ctx, tree, prev, &candidate.record_path)?;
                let old_full = join_record_path(&self.base, prev, self.extension());
                let _ = tree.delete_child_deep(ctx, &old_full).map_err(record::map_ht);
            }
        }
        let full = join_record_path(&self.base, &candidate.record_path, self.extension());
        let blob_id = tree
            .write_child(ctx, &full, &candidate.next_text)
            .map_err(record::map_ht)?;
        self.index_cache = None;
        Ok(StageOutcome {
            blob_hash: blob_id.to_string(),
            path: candidate.record_path.clone(),
        })
    }

    /// Pre-flight idempotency check for upsert *(non-mutating)*. Runs the same
    /// phase-1 pipeline, except that it fills no generated id, then compares the
    /// resulting bytes to the existing blob. Matches `Sheet.willChange`.
    pub fn will_change(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        record: &Value,
        previous_path: Option<String>,
        allow_missing_body: bool,
    ) -> Result<WillChange> {
        let opts = PrepareOptions {
            previous_path,
            allow_missing_body,
            no_generate: true,
            ..Default::default()
        };
        let candidate = self.prepare_upsert_with(ctx, tree, record, opts)?;
        let full = join_record_path(&self.base, &candidate.record_path, self.extension());
        match read_blob_text(ctx, tree, &full)? {
            None => Ok(WillChange {
                changed: true,
                path: candidate.record_path,
                current_blob_hash: None,
                next_text: candidate.next_text,
            }),
            Some((hash, current_text)) => Ok(WillChange {
                changed: current_text != candidate.next_text,
                path: candidate.record_path,
                current_blob_hash: Some(hash),
                next_text: candidate.next_text,
            }),
        }
    }

    /// Delete a record by its already-resolved sheet-relative path *(mutating)*.
    /// Throws [`Error::RecordNotFound`] when the path doesn't exist. Cascade-
    /// deletes the record's attachment directory. Matches `Sheet.delete`.
    pub fn delete_at_path(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        record_path: &str,
    ) -> Result<()> {
        self.ensure_writable()?;
        let full = join_record_path(&self.base, record_path, self.extension());
        let existed = tree
            .read_blob(ctx, &full)
            .map_err(record::map_ht)?
            .is_some();
        if !existed {
            return Err(Error::RecordNotFound {
                message: format!("{}: no record at {record_path}", self.name),
            });
        }
        tree.delete_child_deep(ctx, &full).map_err(record::map_ht)?;
        // Cascade-delete the attachment directory at `<recordPath>/`, if any.
        let attach_dir = join_path(&[&self.base, record_path]);
        let _ = tree.delete_child_deep(ctx, &attach_dir).map_err(record::map_ht);
        self.index_cache = None;
        Ok(())
    }

    /// `O(1)` clear of the sheet's data subtree *(mutating)*. Matches
    /// `Sheet.clear`.
    pub fn clear(&mut self, ctx: &Context<'_>, tree: &mut MutableTree) -> Result<()> {
        self.ensure_writable()?;
        let base_arg = if self.base.is_empty() { "." } else { &self.base };
        tree.clear_children(ctx, base_arg).map_err(record::map_ht)?;
        self.index_cache = None;
        Ok(())
    }

    // ── attachments ──────────────────────────────────────────────────────────
    //
    // Attachments are arbitrary blobs colocated with a record: for a record at
    // `<base>/<recordPath>.toml`, they live in the sibling directory
    // `<base>/<recordPath>/<name>`. They stage into the SAME `MutableTree` this
    // sheet's records write into — so a record upsert + its attachments commit
    // atomically in one transaction (specs/behaviors/attachments.md). Reads and
    // deletes scope to the `<recordPath>/` subtree; the record's own
    // `<recordPath>.toml` is a sibling, never inside it, so it's never touched.

    /// Full tree path of a record's attachment directory (`<base>/<recordPath>`).
    fn attachment_dir(&self, record_path: &str) -> String {
        join_path(&[&self.base, record_path])
    }

    /// Full tree path of a single attachment (`<base>/<recordPath>/<name>`).
    fn attachment_path(&self, record_path: &str, name: &str) -> String {
        join_path(&[&self.base, record_path, name])
    }

    /// Re-parent a record's attachment directory from `old_path` to `new_path`
    /// *(mutating)* — the rename half of `stage_upsert`. The subtree is
    /// detached from its parent and attached under the new name as a whole
    /// (O(1); a clean subtree keeps its hash), so nested entries move too.
    /// When the destination directory already exists, the source entries are
    /// merged into it, overwriting same-named entries. A record with no
    /// attachment directory is a no-op.
    fn move_attachment_dir(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        old_path: &str,
        new_path: &str,
    ) -> Result<()> {
        use holo_tree::Child;
        let old_dir = self.attachment_dir(old_path);
        let new_dir = self.attachment_dir(new_path);
        if old_dir == new_dir {
            return Ok(());
        }
        let (old_parent, old_name) = split_dir(&old_dir);
        let moved = {
            // `get_subtree` (not `get_or_create`) so a missing old directory
            // leaves the tree untouched.
            let Some(parent) = tree.get_subtree(ctx, old_parent).map_err(record::map_ht)? else {
                return Ok(());
            };
            parent.ensure_children(ctx).map_err(record::map_ht)?;
            let Some(children) = parent.children.as_mut() else {
                return Ok(());
            };
            match children.get(old_name) {
                Some(Child::Tree(_)) => {}
                _ => return Ok(()),
            }
            parent.dirty = true;
            children.remove(old_name)
        };
        let Some(Child::Tree(mut src)) = moved else {
            return Ok(());
        };
        let (new_parent, new_name) = split_dir(&new_dir);
        let parent = tree.get_or_create_subtree(ctx, new_parent).map_err(record::map_ht)?;
        let children = parent.children.as_mut().expect("get_or_create_subtree loads children");
        match children.get_mut(new_name) {
            Some(Child::Tree(dst)) => {
                // Merge into the existing destination directory.
                src.ensure_children(ctx).map_err(record::map_ht)?;
                dst.ensure_children(ctx).map_err(record::map_ht)?;
                let dst_children = dst.children.as_mut().expect("ensured");
                if let Some(src_children) = src.children.take() {
                    for (name, child) in src_children {
                        dst_children.insert(name, child);
                    }
                }
                dst.dirty = true;
            }
            Some(_) => {
                return Err(Error::CommitFailed {
                    message: format!(
                        "{}: cannot move attachments to {new_dir}: a blob already exists there",
                        self.name
                    ),
                });
            }
            None => {
                children.insert(new_name.to_string(), Child::Tree(src));
            }
        }
        parent.dirty = true;
        self.index_cache = None;
        Ok(())
    }

    /// Stage attachments for a record *(mutating)*: place each `(name, blobHash)`
    /// at `<base>/<recordPath>/<name>` in the transaction's live tree. The blob
    /// must already exist in the ODB (write it with
    /// [`crate::record::write_blob`]). An existing attachment of the same name
    /// is overwritten. Matches `Sheet.setAttachments`.
    ///
    /// On a sheet with an attachment policy the whole call is checked first
    /// and refused before anything is staged
    /// (`specs/behaviors/attachments.md` "Attachment policy"); under
    /// `metadata = "strip"` an attachment whose stripped bytes differ is
    /// written as a new blob and that blob is placed ("Metadata stripping").
    /// Returns what was stored, per name, in call order.
    pub fn set_attachments(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        record_path: &str,
        attachments: &[(String, String)],
    ) -> Result<Vec<StoredAttachment>> {
        self.ensure_writable()?;
        let mut placed: Vec<(String, String)> = attachments.to_vec();
        if let Some(policy) = self.config.attachments.clone() {
            let stripped =
                self.check_attachment_policy(ctx, tree, record_path, attachments, &policy)?;
            // Written only once the whole call passed, so a refused call
            // leaves no stripped blob behind.
            for (slot, bytes) in placed.iter_mut().zip(stripped) {
                if let Some(bytes) = bytes {
                    slot.1 = record::write_blob(ctx.repo, &bytes)?;
                }
            }
        }
        for (name, blob_hash) in &placed {
            let full = self.attachment_path(record_path, name);
            // Place the already-written blob at `full` by hash — holo-tree's
            // `write_child_hash` validates existence + blob-kind from the object
            // header (no byte read + re-hash), so a large attachment isn't read
            // back just to re-place it (hologit#477). 0o100644 = regular file.
            let oid = record::parse_oid(blob_hash)?;
            tree.write_child_hash(ctx, &full, oid, 0o100644)
                .map_err(record::map_ht)?;
        }
        self.index_cache = None;
        let mut stored = Vec::with_capacity(placed.len());
        for (name, hash) in placed {
            let size = record::blob_header(ctx.repo, &hash)?.map_or(0, |(_, size)| size);
            stored.push(StoredAttachment { name, hash, size });
        }
        Ok(stored)
    }

    /// Check one `set_attachments` call against the sheet's policy, in the
    /// order given: type by extension, size from the object header, the
    /// type's leading bytes, and (under `metadata = "strip"`) the strip; then
    /// the count for the whole call. The first failure is the error
    /// (`ValidationError`, one issue). Returns, per attachment, the stripped
    /// bytes when stripping changed them.
    fn check_attachment_policy(
        &self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        record_path: &str,
        attachments: &[(String, String)],
        policy: &AttachmentPolicy,
    ) -> Result<Vec<Option<Vec<u8>>>> {
        let result = self.attachment_policy_verdict(ctx, tree, record_path, attachments, policy);
        // A refusal names the record, so its issues carry the title too.
        result.map_err(|e| {
            let title = self
                .read_one(ctx, tree, record_path, true)
                .ok()
                .flatten()
                .and_then(|record| self.config.title_beside(&record, record_path));
            let Some(title) = title else { return e };
            e.with_record_title(&title)
        })
    }

    fn attachment_policy_verdict(
        &self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        record_path: &str,
        attachments: &[(String, String)],
        policy: &AttachmentPolicy,
    ) -> Result<Vec<Option<Vec<u8>>>> {
        let refuse = |name: &str, key: &str, message: String| -> (String, Vec<ValidationIssue>) {
            let full = format!("{}/{record_path}: {message}", self.name);
            let issue = ValidationIssue {
                path: vec![name.to_string()],
                message,
                source: IssueSource::Attachment,
                schema_path: None,
                code: Some(key.to_string()),
                contract: None,
                record: Some(record_path.to_string()),
                title: None,
                reference: None,
            };
            (full, vec![issue])
        };
        let allowed = policy
            .types
            .iter()
            .map(|t| t.mime())
            .collect::<Vec<_>>()
            .join(", ");
        let mut stripped = Vec::with_capacity(attachments.len());
        for (name, blob_hash) in attachments {
            let typed = AttachmentType::from_name(name);
            let Some(kind) = typed.filter(|t| policy.types.contains(t)) else {
                let why = match typed {
                    Some(t) => format!("type {} is not allowed", t.mime()),
                    None => "its extension gives no allowed type".to_string(),
                };
                let (message, issues) =
                    refuse(name, "types", format!("{name}: {why} (allowed: {allowed})"));
                return Err(Error::AttachmentTypeRefused { message, issues });
            };
            // A hash with no blob behind it is left to staging, which refuses it.
            let Some((_, size)) = record::blob_header(ctx.repo, blob_hash)? else {
                stripped.push(None);
                continue;
            };
            if size > policy.max_size {
                let (message, issues) = refuse(
                    name,
                    "maxSize",
                    format!("{name}: {size} bytes is over maxSize {}", policy.max_size),
                );
                return Err(Error::AttachmentTooLarge { message, issues });
            }
            let bytes = record::read_blob_bytes(ctx.repo, record::parse_oid(blob_hash)?)?;
            if !kind.signature_matches(&bytes) {
                let (message, issues) = refuse(
                    name,
                    "types",
                    format!("{name}: does not begin with the {} signature", kind.mime()),
                );
                return Err(Error::AttachmentTypeRefused { message, issues });
            }
            stripped.push(match policy.metadata {
                AttachmentMetadata::Keep => None,
                AttachmentMetadata::Strip => match attachment_strip::strip(kind, &bytes) {
                    Ok(out) => (out != bytes).then_some(out),
                    Err(malformed) => {
                        let (message, issues) = refuse(
                            name,
                            "metadata",
                            format!("{name}: cannot strip metadata: {malformed}"),
                        );
                        return Err(Error::AttachmentMalformed { message, issues });
                    }
                },
            });
        }
        let existing: Vec<String> = self
            .get_attachments(ctx, tree, record_path)?
            .unwrap_or_default()
            .into_iter()
            .map(|(n, _)| n)
            .collect();
        let mut added: Vec<&str> = Vec::new();
        for (name, _) in attachments {
            if !existing.iter().any(|n| n == name) && !added.contains(&name.as_str()) {
                added.push(name);
            }
        }
        let after = (existing.len() + added.len()) as u64;
        if let Some(first) = added.first() {
            if after > policy.max_count {
                let (message, issues) = refuse(
                    first,
                    "maxCount",
                    format!(
                        "record would hold {after} attachments, over maxCount {}",
                        policy.max_count
                    ),
                );
                return Err(Error::AttachmentCountExceeded { message, issues });
            }
        }
        Ok(stripped)
    }

    /// The blob-hash map of a record's attachments (`name → hash`), sorted by
    /// name; `None` when the record has no attachment directory. Matches
    /// `Sheet.getAttachments` (returns `null` for no dir).
    pub fn get_attachments(
        &self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        record_path: &str,
    ) -> Result<Option<Vec<(String, String)>>> {
        let dir = self.attachment_dir(record_path);
        let barg = if dir.is_empty() { ".".to_string() } else { dir };
        match tree.get_subtree(ctx, &barg).map_err(record::map_ht)? {
            Some(sub) => {
                let blob_map = sub.get_blob_map(ctx).map_err(record::map_ht)?;
                Ok(Some(
                    blob_map
                        .into_iter()
                        .map(|(name, info)| (name, info.hash.to_string()))
                        .collect(),
                ))
            }
            None => Ok(None),
        }
    }

    /// The blob hash of a single named attachment, or `None` if absent. Matches
    /// `Sheet.getAttachment`.
    pub fn get_attachment(
        &self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        record_path: &str,
        name: &str,
    ) -> Result<Option<String>> {
        let full = self.attachment_path(record_path, name);
        match tree.get_child(ctx, &full).map_err(record::map_ht)? {
            Some(holo_tree::Child::Blob { hash, .. }) => Ok(Some(hash.to_string())),
            _ => Ok(None),
        }
    }

    /// Remove a single named attachment *(mutating)*. Strict:
    /// [`Error::RecordNotFound`] when the named attachment doesn't exist, so
    /// callers can't silently miss bugs. Sibling attachments are left intact.
    /// Matches `Sheet.deleteAttachment`.
    pub fn delete_attachment(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        record_path: &str,
        name: &str,
    ) -> Result<()> {
        self.ensure_writable()?;
        let full = self.attachment_path(record_path, name);
        let is_blob = matches!(
            tree.get_child(ctx, &full).map_err(record::map_ht)?,
            Some(holo_tree::Child::Blob { .. })
        );
        if !is_blob {
            return Err(Error::RecordNotFound {
                message: format!(
                    "{}: no attachment at {}",
                    self.name,
                    join_path(&[record_path, name])
                ),
            });
        }
        tree.delete_child_deep(ctx, &full).map_err(record::map_ht)?;
        self.index_cache = None;
        Ok(())
    }

    /// Remove all attachments for a record (drops the entire attachment
    /// directory) *(mutating)*. Returns whether anything was removed — `false`
    /// is the idempotent no-op when the record has no attachment directory (the
    /// caller then leaves the transaction unmutated). Matches
    /// `Sheet.deleteAttachments`.
    pub fn delete_attachments(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        record_path: &str,
    ) -> Result<bool> {
        self.ensure_writable()?;
        let full = self.attachment_dir(record_path);
        let is_tree = matches!(
            tree.get_child(ctx, &full).map_err(record::map_ht)?,
            Some(holo_tree::Child::Tree(_))
        );
        if !is_tree {
            return Ok(false);
        }
        tree.delete_child_deep(ctx, &full).map_err(record::map_ht)?;
        self.index_cache = None;
        Ok(true)
    }

    /// List every record under the sheet's base, in sorted path order, decoded
    /// through the format codec. `with_body` is the lazy-body switch for
    /// markdown sheets (`false` omits the body field — the `withBody: false`
    /// path); it is a no-op for TOML sheets.
    pub fn list(
        &self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        with_body: bool,
    ) -> Result<Vec<(String, Value)>> {
        self.read_all(ctx, tree, with_body)
    }

    /// Query the sheet's records in `tree` — the transaction-bound read (spec:
    /// `api/transaction.md` "Read isolation"): the walk is pruned by the path
    /// template exactly like a committed-ref query, candidates are decoded
    /// through the format codec, and `with_body` is the lazy-body switch. The
    /// filter's predicate snippets must have been compiled into this sheet's
    /// engine (see [`Sheet::engine_mut`]). Read-only.
    pub fn query(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        filter: &Filter,
        with_body: bool,
    ) -> Result<Vec<(String, Value)>> {
        self.query_stale(ctx, tree, filter, with_body, Stale::Recompute)
    }

    /// [`Sheet::query`] with the rollup read mode (`opts.stale`): a rollup
    /// sheet reads through its source ([`Sheet::rollup_query`]); `stale` is
    /// ignored on any other sheet.
    pub fn query_stale(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        filter: &Filter,
        with_body: bool,
        stale: Stale,
    ) -> Result<Vec<(String, Value)>> {
        if self.rollup.is_some() {
            return self.rollup_query(ctx, tree, filter, stale);
        }
        let extension = self.extension();
        query::query_records_format(
            ctx,
            tree,
            &self.base,
            &self.template,
            filter,
            &mut self.engine,
            extension,
            &self.config.format,
            with_body,
        )
    }

    /// Read the one record at `record_path` (relative to the sheet's base, no
    /// extension) in `tree`, decoded through the format codec — the by-path
    /// read behind `Sheet.get` (spec: `api/sheet.md`). `None` when nothing, or
    /// a subtree, lives there; `with_body` is the lazy-body switch.
    pub fn read_one(
        &self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        record_path: &str,
        with_body: bool,
    ) -> Result<Option<Value>> {
        let full = format!("{}/{}{}", self.base, record_path, self.extension());
        let Some((_, bytes)) = record::read_blob_entry(ctx, tree, &full)? else {
            return Ok(None);
        };
        let text = String::from_utf8(bytes).map_err(|e| Error::ConfigInvalid {
            message: format!("record at {full} is not valid UTF-8: {e}"),
        })?;
        let record = if with_body {
            codec::parse(&text, &self.config.format)?
        } else {
            codec::parse_header_only(&text, &self.config.format)?
        };
        Ok(Some(record))
    }

    /// [`Sheet::read_one`] for every sheet kind: a rollup sheet's record is
    /// read through its source ([`Sheet::rollup_get`], honoring `stale`).
    pub fn read_record(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        record_path: &str,
        with_body: bool,
        stale: Stale,
    ) -> Result<Option<Value>> {
        if self.rollup.is_some() {
            return self.rollup_get(ctx, tree, record_path, stale);
        }
        self.read_one(ctx, tree, record_path, with_body)
    }

    /// [`Sheet::list`] for every sheet kind: a rollup sheet lists through its
    /// source ([`Sheet::rollup_query`]).
    pub fn list_records(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        with_body: bool,
    ) -> Result<Vec<(String, Value)>> {
        if self.rollup.is_some() {
            return self.rollup_query(ctx, tree, &Filter::new(), Stale::Recompute);
        }
        self.list(ctx, tree, with_body)
    }

    /// The sheet's embedded engine — bindings parse a [`Sheet::query`] filter
    /// against it so predicate snippets compile into the engine that evaluates
    /// them.
    pub fn engine_mut(&mut self) -> &mut Engine {
        &mut self.engine
    }

    // ── indexing ─────────────────────────────────────────────────────────────

    /// Declare a secondary index. `key_snippet` is the full keyFn source
    /// (e.g. `(r) => r.email.toLowerCase()`), compiled once into the engine.
    pub fn define_index(&mut self, name: &str, unique: bool, key_snippet: &str) -> Result<()> {
        let key_handle = self.engine.compile_query(key_snippet)?;
        self.indexes.push(IndexDef {
            name: name.to_string(),
            unique,
            key_handle,
        });
        self.index_cache = None;
        Ok(())
    }

    /// Look up a record by a unique index. Builds the index against the current
    /// tree on demand (cached). [`Error::IndexNotDefined`] if undeclared.
    pub fn find_by_unique_index(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        name: &str,
        key: &str,
    ) -> Result<Option<Value>> {
        self.ensure_indexes_built(ctx, tree)?;
        let cache = self.index_cache.as_ref().expect("built");
        let idx = cache.unique.get(name).ok_or_else(|| Error::IndexNotDefined {
            message: format!("index {name:?} is not defined on sheet {:?}", self.name),
        })?;
        Ok(idx.lookup(key).cloned())
    }

    /// Look up records by a non-unique index. Builds on demand (cached).
    pub fn find_by_multi_index(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        name: &str,
        key: &str,
    ) -> Result<Vec<Value>> {
        self.ensure_indexes_built(ctx, tree)?;
        let cache = self.index_cache.as_ref().expect("built");
        let idx = cache.multi.get(name).ok_or_else(|| Error::IndexNotDefined {
            message: format!("index {name:?} is not defined on sheet {:?}", self.name),
        })?;
        Ok(idx.lookup(key).iter().map(|(_, r)| r.clone()).collect())
    }

    /// The `#ensureIndexBuilt` state machine: build every declared index against
    /// the current data-tree hash once, and rebuild only when the hash moves.
    fn ensure_indexes_built(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
    ) -> Result<()> {
        let tree_hash = self.data_tree_hash(ctx, tree)?;
        if let Some(cache) = &self.index_cache {
            if cache.tree_hash == tree_hash {
                return Ok(());
            }
        }
        // Index builds always use body-less reads (the body isn't a record
        // identifier): a keyFn referencing the body field sees it absent and the
        // record degenerates out of the index. Matches the JS contract in
        // specs/behaviors/content-types.md#indexes.
        let records = if self.rollup.is_some() {
            self.rollup_query(ctx, tree, &Filter::new(), Stale::Recompute)?
        } else {
            self.read_all(ctx, tree, false)?
        };
        let mut unique = HashMap::new();
        let mut multi = HashMap::new();
        for def in &self.indexes {
            if def.unique {
                unique.insert(
                    def.name.clone(),
                    UniqueIndex::build(&records, def.key_handle, &mut self.engine)?,
                );
            } else {
                multi.insert(
                    def.name.clone(),
                    MultiIndex::build(&records, def.key_handle, &mut self.engine)?,
                );
            }
        }
        self.index_cache = Some(IndexCache {
            tree_hash,
            unique,
            multi,
        });
        Ok(())
    }

    /// The hash of the sheet's data subtree (the cache key). Falls back to the
    /// empty-tree hash when the subtree doesn't exist yet.
    fn data_tree_hash(&self, ctx: &Context<'_>, tree: &mut MutableTree) -> Result<String> {
        let base_arg = if self.base.is_empty() { "." } else { &self.base };
        match tree.get_subtree(ctx, base_arg).map_err(record::map_ht)? {
            Some(sub) => Ok(sub.write(ctx).map_err(record::map_ht)?.to_string()),
            None => Ok(record::EMPTY_TREE_HASH.to_string()),
        }
    }

    /// Pre-write unique-index conflict check against the built indexes for the
    /// current tree. Only declared **unique** indexes are checked. A key already
    /// owned by a *different* path is [`Error::IndexUniqueConflict`].
    fn check_unique_conflicts(
        &mut self,
        ctx: &Context<'_>,
        tree: &mut MutableTree,
        normalized: &Value,
        record_path: &str,
    ) -> Result<()> {
        if !self.indexes.iter().any(|d| d.unique) {
            return Ok(());
        }
        self.ensure_indexes_built(ctx, tree)?;
        // Collect conflicts first to release the immutable cache borrow before
        // re-borrowing the engine for key computation.
        let defs: Vec<(String, SnippetHandle)> = self
            .indexes
            .iter()
            .filter(|d| d.unique)
            .map(|d| (d.name.clone(), d.key_handle))
            .collect();
        for (name, handle) in defs {
            let key = match self.engine.call_index_key(handle, normalized) {
                Ok(Some(k)) => k,
                Ok(None) => continue,
                Err(SnippetError::UndefinedReference(m) | SnippetError::Other(m)) => {
                    return Err(Error::ConfigInvalid {
                        message: format!("index keyFn failed: {m}"),
                    })
                }
            };
            let owner_path = self
                .index_cache
                .as_ref()
                .and_then(|c| c.unique.get(&name))
                .and_then(|idx| idx.lookup_path(&key));
            if let Some(owner) = owner_path {
                if owner != record_path {
                    return Err(Error::IndexUniqueConflict {
                        message: format!(
                            "unique index \"{name}\" on sheet \"{}\": key {key:?} is already used by {owner}",
                            self.name
                        ),
                        conflicting_paths: vec![owner.to_string(), record_path.to_string()],
                    });
                }
            }
        }
        Ok(())
    }
}

// ── the array-field sort plan ────────────────────────────────────────────────

/// A sheet definition's array-field sort plan, compiled once from its
/// [`SheetConfig`] into an [`Engine`] and applied by [`SortPlan::apply`] — the
/// whole of canonical record normalization (array-field sorts, then the deep
/// key sort). [`Sheet`] holds one; a binding that needs `normalizeRecord`
/// without opening a sheet against a tree (the Node `Sheet.normalizeRecord`)
/// compiles one from the same config, so both run exactly this code.
pub struct SortPlan {
    /// Per-field rules in config-field order. `All(false)` rules have no
    /// entry (a no-op). Declarative `sort = true` ([`SortKind::Locale`]) is
    /// the **native ICU collator** ([`crate::collator`]) — it does NOT route
    /// through the boa engine; only raw-JS / relational-directive comparators
    /// ([`SortKind::Engine`]) do.
    entries: Vec<(String, SortKind)>,
}

impl SortPlan {
    /// Compile `config`'s `[gitsheet.fields.<f>] sort` rules: `sort = true` is
    /// native ICU collation (no engine snippet); raw-JS and relational
    /// directives compile to boa comparators in `engine`; `sort = false` is a
    /// no-op. A comparator that does not compile is [`Error::ConfigInvalid`]
    /// naming the field.
    pub fn compile(config: &SheetConfig, engine: &mut Engine) -> Result<Self> {
        let mut entries: Vec<(String, SortKind)> = Vec::new();
        for (field, fcfg) in &config.fields {
            match &fcfg.sort {
                Some(SortRule::All(true)) => {
                    entries.push((field.clone(), SortKind::Locale));
                }
                Some(SortRule::All(false)) | None => {}
                Some(rule) => {
                    if let Some(src) = comparator_source(rule) {
                        let handle = engine.compile(&src).map_err(|e| Error::ConfigInvalid {
                            message: format!(
                                "array-field sort comparator for field {field:?} {}",
                                e.message().trim_start_matches("embedded snippet ")
                            ),
                        })?;
                        entries.push((field.clone(), SortKind::Engine(handle)));
                    }
                }
            }
        }
        Ok(SortPlan { entries })
    }

    /// Canonical normalization of `record`: each declared array-field sort
    /// (top-level array fields), then the deep key sort — without validating
    /// or writing. `engine` must be the engine the plan was compiled into. A
    /// comparator that throws is [`Error::ConfigInvalid`] naming the field.
    pub fn apply(&self, record: &Value, engine: &mut Engine) -> Result<Value> {
        let mut out = record.clone();
        if let Value::Table(map) = &mut out {
            for (field, kind) in &self.entries {
                if let Some(Value::Array(items)) = map.get_mut(field) {
                    match kind {
                        SortKind::Locale => collator::sort_array(items),
                        SortKind::Engine(handle) => sort_array(engine, *handle, field, items)?,
                    }
                }
            }
        }
        Ok(canonical::normalize(&out))
    }
}

// ── comparator source generation ─────────────────────────────────────────────

/// Generate the comparator JS source for an **engine** sort rule (raw JS or a
/// relational `{field: dir}` / `[field]` directive), or `None` for the rules that
/// never reach the engine. `All(true)` (declarative locale sort) is native ICU
/// collation ([`crate::collator`]), so it returns `None` here and must not be
/// engine-compiled; `All(false)` is a no-op. The only comparator source
/// generator: every binding normalizes through [`SortPlan`].
fn comparator_source(rule: &SortRule) -> Option<String> {
    match rule {
        // Locale sort is native (handled in `Sheet::open` → `SortKind::Locale`);
        // it must NOT route through boa, whose `Intl`-less `localeCompare`
        // diverges from V8 on non-ASCII input.
        SortRule::All(true) => None,
        SortRule::All(false) => None,
        SortRule::Raw(rule) => Some(format!("(a, b) => {{ {rule} }}")),
        SortRule::Fields(fields) => {
            let directives: Vec<(&str, i32)> = fields.iter().map(|f| (f.as_str(), 1)).collect();
            Some(directive_comparator(&directives))
        }
        SortRule::Directives(dirs) => {
            let directives: Vec<(&str, i32)> = dirs
                .iter()
                .map(|(f, d)| (f.as_str(), if *d == config::SortDir::Asc { 1 } else { -1 }))
                .collect();
            Some(directive_comparator(&directives))
        }
    }
}

fn directive_comparator(directives: &[(&str, i32)]) -> String {
    let mut lines = String::new();
    for (field, sign) in directives {
        let key = json_string(field);
        lines.push_str(&format!(
            "if ((a[{key}]) < (b[{key}])) return {}; if ((a[{key}]) > (b[{key}])) return {}; ",
            -sign, sign
        ));
    }
    lines.push_str("return 0;");
    format!("(a, b) => {{ {lines} }}")
}

/// JSON-encode a string for embedding as a JS object key literal.
fn json_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Stable in-place sort of an array via an engine comparator. Insertion sort —
/// stable and fine for the small arrays sheet fields hold; each comparison runs
/// the compiled JS comparator (`< 0` ⇒ a before b, matching `Array.sort`).
fn sort_array(
    engine: &mut Engine,
    handle: SnippetHandle,
    field: &str,
    items: &mut [Value],
) -> Result<()> {
    let n = items.len();
    for i in 1..n {
        let mut j = i;
        while j > 0 {
            let cmp = compare_via(engine, handle, field, &items[j - 1], &items[j])?;
            if cmp > 0.0 {
                items.swap(j - 1, j);
                j -= 1;
            } else {
                break;
            }
        }
    }
    Ok(())
}

/// A comparator that throws — including the deterministic realm's denial of
/// the clock / entropy / host locale (spec: rust-core.md "Embedded code
/// execution") — fails the normalization as `ConfigError` (`config_invalid`)
/// naming the field: the rule is a definition defect, not a record defect.
fn compare_via(
    engine: &mut Engine,
    handle: SnippetHandle,
    field: &str,
    a: &Value,
    b: &Value,
) -> Result<f64> {
    let result = engine
        .call(handle, &[a.clone(), b.clone()])
        .map_err(|e| match e {
            SnippetError::UndefinedReference(m) | SnippetError::Other(m) => Error::ConfigInvalid {
                message: format!("array-field sort comparator for field {field:?} failed: {m}"),
            },
        })?;
    engine.to_number(&result)
}

// ── path helpers ──────────────────────────────────────────────────────────────

/// Join tree-path segments, dropping empties / `.` / stray slashes. Matches the
/// JS `joinTreePath`.
pub fn join_path(parts: &[&str]) -> String {
    let mut out: Vec<&str> = Vec::new();
    for seg in parts {
        for p in seg.split('/') {
            let p = p.trim_matches('/');
            if !p.is_empty() && p != "." {
                out.push(p);
            }
        }
    }
    out.join("/")
}

/// Split a deep tree path into `(parent, name)`; a top-level name has parent `.`.
fn split_dir(path: &str) -> (&str, &str) {
    match path.rsplit_once('/') {
        Some((d, f)) => (d, f),
        None => (".", path),
    }
}

/// Join `base` + `record_path` + `extension` into a full tree path.
fn join_record_path(base: &str, record_path: &str, extension: &str) -> String {
    format!("{}{}", join_path(&[base, record_path]), extension)
}

/// Read a blob's hash + UTF-8 text at a full tree path. `None` when absent.
fn read_blob_text(
    ctx: &Context<'_>,
    tree: &mut MutableTree,
    full: &str,
) -> Result<Option<(String, String)>> {
    let hash = match tree.get_child(ctx, full).map_err(record::map_ht)? {
        Some(holo_tree::Child::Blob { hash, .. }) => *hash,
        _ => return Ok(None),
    };
    let bytes = tree
        .read_blob(ctx, full)
        .map_err(record::map_ht)?
        .ok_or_else(|| Error::RecordNotFound {
            message: format!("blob vanished at {full}"),
        })?;
    let text = String::from_utf8(bytes).map_err(|e| Error::ConfigInvalid {
        message: format!("record at {full} is not valid UTF-8: {e}"),
    })?;
    Ok(Some((hash.to_string(), text)))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tree-op context over a test-lifetime cache (holo-tree 0.5).
    fn tctx(repo: &gix::Repository) -> holo_tree::Context<'_> {
        holo_tree::Context::new(repo, Box::leak(Box::new(holo_tree::TreeCache::new())))
    }
    use crate::record::{write_records, TOML_EXTENSION};
    use indexmap::IndexMap;

    fn temp_repo() -> (tempfile::TempDir, gix::Repository) {
        let dir = tempfile::tempdir().unwrap();
        let repo = gix::init(dir.path()).unwrap();
        (dir, repo)
    }

    fn rec(pairs: &[(&str, Value)]) -> Value {
        let mut m = IndexMap::new();
        for (k, v) in pairs {
            m.insert((*k).to_string(), v.clone());
        }
        Value::Table(m)
    }
    fn s(v: &str) -> Value {
        Value::String(v.to_string())
    }

    /// A tree pre-loaded with a `.gitsheets/people.toml` config blob.
    fn tree_with_config(ctx: &Context<'_>, config: Value) -> MutableTree {
        let mut tree = MutableTree::empty();
        write_records(ctx, &mut tree, ".gitsheets", &[("people".into(), config)], TOML_EXTENSION)
            .unwrap();
        tree.write(ctx).unwrap();
        tree
    }

    fn config(path: &str, root: &str) -> Value {
        let mut gs = IndexMap::new();
        gs.insert("path".to_string(), s(path));
        gs.insert("root".to_string(), s(root));
        let mut top = IndexMap::new();
        top.insert("gitsheet".to_string(), Value::Table(gs));
        Value::Table(top)
    }

    fn open(ctx: &Context<'_>, tree: &mut MutableTree) -> Sheet {
        Sheet::open(ctx, tree, "people", ".gitsheets/people.toml", ".", "").unwrap()
    }

    #[test]
    fn open_resolves_config_and_base() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let sheet = open(&tctx(&repo), &mut tree);
        assert_eq!(sheet.name(), "people");
        assert_eq!(sheet.base(), "people");
    }

    #[test]
    fn missing_config_is_config_missing() {
        let (_d, repo) = temp_repo();
        let mut tree = MutableTree::empty();
        let err = Sheet::open(&tctx(&repo), &mut tree, "ghost", ".gitsheets/ghost.toml", ".", "")
            .err()
            .unwrap();
        assert_eq!(err.code(), "config_missing");
    }

    #[test]
    fn prepare_renders_normalizes_and_serializes() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        let r = rec(&[("slug", s("jane")), ("email", s("jane@x.org"))]);
        let cand = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).unwrap();
        assert_eq!(cand.record_path, "jane");
        // canonical bytes: keys sorted.
        assert_eq!(cand.next_text, "email = \"jane@x.org\"\nslug = \"jane\"\n");
    }

    #[test]
    fn will_change_true_then_false_after_stage() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        let r = rec(&[("slug", s("jane")), ("email", s("jane@x.org"))]);

        let wc = sheet.will_change(&tctx(&repo), &mut tree, &r, None, false).unwrap();
        assert!(wc.changed);
        assert_eq!(wc.current_blob_hash, None);

        let cand = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &cand).unwrap();

        let wc2 = sheet.will_change(&tctx(&repo), &mut tree, &r, None, false).unwrap();
        assert!(!wc2.changed, "byte-identical re-upsert is a no-op");
        assert!(wc2.current_blob_hash.is_some());
    }

    #[test]
    fn stage_rename_deletes_old_path() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        // Write at slug=jane.
        let r1 = rec(&[("slug", s("jane"))]);
        let c1 = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r1, None, false).unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &c1).unwrap();
        // Re-upsert with new slug, carrying previous_path=jane → old deleted.
        let r2 = rec(&[("slug", s("jane-doe"))]);
        let c2 = sheet
            .prepare_upsert(&tctx(&repo), &mut tree, &r2, Some("jane".into()), false)
            .unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &c2).unwrap();
        let listed = sheet.list(&tctx(&repo), &mut tree, true).unwrap();
        let paths: Vec<&str> = listed.iter().map(|(p, _)| p.as_str()).collect();
        assert_eq!(paths, vec!["jane-doe"]);
    }

    #[test]
    fn stage_rename_moves_the_attachment_dir() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        let r1 = rec(&[("slug", s("jane"))]);
        let c1 = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r1, None, false).unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &c1).unwrap();
        let avatar = crate::record::write_blob(&repo, b"AVATAR").unwrap();
        sheet
            .set_attachments(&tctx(&repo), &mut tree, "jane", &[("avatar.jpg".into(), avatar.clone())])
            .unwrap();
        // A nested entry moves with the subtree too.
        tree.write_child(&tctx(&repo), "people/jane/thumbs/small.jpg", "SMALL").unwrap();
        tree.write(&tctx(&repo)).unwrap();

        let r2 = rec(&[("slug", s("jane-doe"))]);
        let c2 = sheet
            .prepare_upsert(&tctx(&repo), &mut tree, &r2, Some("jane".into()), false)
            .unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &c2).unwrap();
        tree.write(&tctx(&repo)).unwrap();

        assert_eq!(sheet.get_attachments(&tctx(&repo), &mut tree, "jane").unwrap(), None);
        // The blob map lists nested entries too, so the moved subtree shows whole.
        let moved = sheet.get_attachments(&tctx(&repo), &mut tree, "jane-doe").unwrap().unwrap();
        let names: Vec<&str> = moved.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(names, vec!["avatar.jpg", "thumbs/small.jpg"]);
        assert_eq!(moved[0].1, avatar);
        assert_eq!(
            tree.read_blob(&tctx(&repo), "people/jane-doe/thumbs/small.jpg").unwrap().unwrap(),
            b"SMALL"
        );
        assert!(tree.get_child(&tctx(&repo), "people/jane").unwrap().is_none());
        assert!(tree.get_child(&tctx(&repo), "people/jane.toml").unwrap().is_none());
    }

    #[test]
    fn stage_rename_merges_into_an_existing_attachment_dir() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        for slug in ["jane", "jane-doe"] {
            let r = rec(&[("slug", s(slug))]);
            let c = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).unwrap();
            sheet.stage_upsert(&tctx(&repo), &mut tree, &c).unwrap();
        }
        let a = crate::record::write_blob(&repo, b"A").unwrap();
        let b = crate::record::write_blob(&repo, b"B").unwrap();
        let c = crate::record::write_blob(&repo, b"C").unwrap();
        sheet
            .set_attachments(&tctx(&repo), &mut tree, "jane", &[("avatar.jpg".into(), a.clone()), ("cv.pdf".into(), b.clone())])
            .unwrap();
        sheet
            .set_attachments(&tctx(&repo), &mut tree, "jane-doe", &[("avatar.jpg".into(), c), ("cover.png".into(), b.clone())])
            .unwrap();

        let r2 = rec(&[("slug", s("jane-doe"))]);
        let c2 = sheet
            .prepare_upsert(&tctx(&repo), &mut tree, &r2, Some("jane".into()), false)
            .unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &c2).unwrap();
        tree.write(&tctx(&repo)).unwrap();

        // Source wins on a name clash; the destination's other entries stay.
        let merged = sheet.get_attachments(&tctx(&repo), &mut tree, "jane-doe").unwrap().unwrap();
        assert_eq!(
            merged,
            vec![("avatar.jpg".to_string(), a), ("cover.png".to_string(), b.clone()), ("cv.pdf".to_string(), b)]
        );
        assert_eq!(sheet.get_attachments(&tctx(&repo), &mut tree, "jane").unwrap(), None);
    }

    #[test]
    fn stage_rename_without_attachments_is_unaffected() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        let r1 = rec(&[("slug", s("jane"))]);
        let c1 = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r1, None, false).unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &c1).unwrap();
        let r2 = rec(&[("slug", s("jane-doe"))]);
        let c2 = sheet
            .prepare_upsert(&tctx(&repo), &mut tree, &r2, Some("jane".into()), false)
            .unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &c2).unwrap();
        tree.write(&tctx(&repo)).unwrap();
        assert!(tree.get_child(&tctx(&repo), "people/jane-doe").unwrap().is_none());
        assert_eq!(sheet.get_attachments(&tctx(&repo), &mut tree, "jane-doe").unwrap(), None);
    }

    #[test]
    fn delete_missing_is_record_not_found() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        let err = sheet.delete_at_path(&tctx(&repo), &mut tree, "ghost").err().unwrap();
        assert_eq!(err.code(), "record_not_found");
    }

    #[test]
    fn delete_removes_existing_record() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        let r = rec(&[("slug", s("jane"))]);
        let c = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &c).unwrap();
        sheet.delete_at_path(&tctx(&repo), &mut tree, "jane").unwrap();
        assert!(sheet.list(&tctx(&repo), &mut tree, true).unwrap().is_empty());
    }

    #[test]
    fn clear_empties_the_subtree() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        for slug in ["a", "b", "c"] {
            let r = rec(&[("slug", s(slug))]);
            let c = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).unwrap();
            sheet.stage_upsert(&tctx(&repo), &mut tree, &c).unwrap();
        }
        assert_eq!(sheet.list(&tctx(&repo), &mut tree, true).unwrap().len(), 3);
        sheet.clear(&tctx(&repo), &mut tree).unwrap();
        assert!(sheet.list(&tctx(&repo), &mut tree, true).unwrap().is_empty());
    }

    #[test]
    fn normalize_applies_array_field_sort() {
        // Field `tags` sorts ascending (declarative `true`).
        let mut gs = IndexMap::new();
        gs.insert("path".to_string(), s("${{ slug }}"));
        gs.insert("root".to_string(), s("people"));
        let mut fields = IndexMap::new();
        let mut tags = IndexMap::new();
        tags.insert("sort".to_string(), Value::Boolean(true));
        fields.insert("tags".to_string(), Value::Table(tags));
        gs.insert("fields".to_string(), Value::Table(fields));
        let mut top = IndexMap::new();
        top.insert("gitsheet".to_string(), Value::Table(gs));

        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), Value::Table(top));
        let mut sheet = open(&tctx(&repo), &mut tree);
        let r = rec(&[
            ("slug", s("jane")),
            ("tags", Value::Array(vec![s("charlie"), s("alpha"), s("bravo")])),
        ]);
        let norm = sheet.normalize_record(&r).unwrap();
        let Value::Table(m) = norm else { panic!() };
        let Value::Array(items) = &m["tags"] else { panic!() };
        let got: Vec<&str> = items
            .iter()
            .map(|v| match v {
                Value::String(s) => s.as_str(),
                _ => "?",
            })
            .collect();
        assert_eq!(got, vec!["alpha", "bravo", "charlie"]);
    }

    #[test]
    fn standalone_sort_plan_normalizes_exactly_like_the_open_sheet() {
        // A binding compiles a SortPlan from the config text alone (no tree);
        // it must produce the same value the opened Sheet does.
        let text = r#"
[gitsheet]
root = "people"
path = "${{ slug }}"

[gitsheet.fields.tags]
sort = true

[gitsheet.fields.roles]
sort = { rank = "DESC", name = "ASC" }

[gitsheet.fields.nums]
sort = "return b - a;"

[gitsheet.fields.kept]
sort = false
"#;
        let raw = canonical::parse(text).unwrap();
        let cfg = config::parse_config(&raw, "people.toml").unwrap();
        let mut eng = Engine::new().unwrap();
        let plan = SortPlan::compile(&cfg, &mut eng).unwrap();

        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), raw.clone());
        let mut sheet = open(&tctx(&repo), &mut tree);

        let role = |rank: i64, name: &str| rec(&[("rank", Value::Integer(rank)), ("name", s(name))]);
        let r = rec(&[
            ("slug", s("jane")),
            ("tags", Value::Array(vec![s("b"), s("É"), s("a10"), s("a9"), s("e")])),
            ("roles", Value::Array(vec![role(1, "z"), role(2, "b"), role(2, "a")])),
            ("nums", Value::Array(vec![Value::Integer(1), Value::Integer(3), Value::Integer(2)])),
            ("kept", Value::Array(vec![s("z"), s("a")])),
            ("nested", rec(&[("z", Value::Integer(1)), ("a", Value::Integer(2))])),
        ]);
        let standalone = plan.apply(&r, &mut eng).unwrap();
        assert_eq!(standalone, sheet.normalize_record(&r).unwrap());
        let Value::Table(m) = &standalone else { panic!() };
        assert_eq!(
            m.keys().map(String::as_str).collect::<Vec<_>>(),
            vec!["kept", "nested", "nums", "roles", "slug", "tags"]
        );
        assert_eq!(m["tags"], Value::Array(vec![s("a9"), s("a10"), s("b"), s("É"), s("e")]));
        assert_eq!(m["kept"], Value::Array(vec![s("z"), s("a")]));
        assert_eq!(
            m["nums"],
            Value::Array(vec![Value::Integer(3), Value::Integer(2), Value::Integer(1)])
        );
        assert_eq!(
            m["roles"],
            Value::Array([role(2, "a"), role(2, "b"), role(1, "z")].iter().map(canonical::normalize).collect())
        );
    }

    #[test]
    fn unique_index_conflict_blocks_upsert() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        sheet
            .define_index("byEmail", true, "(r) => ( r.email )")
            .unwrap();

        // Stage jane@x.org as slug=jane.
        let r1 = rec(&[("slug", s("jane")), ("email", s("dup@x.org"))]);
        let c1 = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r1, None, false).unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &c1).unwrap();

        // A different slug claiming the same email → conflict.
        let r2 = rec(&[("slug", s("bob")), ("email", s("dup@x.org"))]);
        let err = sheet
            .prepare_upsert(&tctx(&repo), &mut tree, &r2, None, false)
            .err()
            .unwrap();
        assert_eq!(err.code(), "index_unique_conflict");
        assert_eq!(err.conflicting_paths(), &["jane".to_string(), "bob".to_string()]);

        // The same slug re-claiming its own email is fine (no conflict).
        let r3 = rec(&[("slug", s("jane")), ("email", s("dup@x.org"))]);
        assert!(sheet.prepare_upsert(&tctx(&repo), &mut tree, &r3, None, false).is_ok());
    }

    #[test]
    fn find_by_index_lookup() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        sheet.define_index("byTeam", false, "(r) => ( r.team )").unwrap();
        for (slug, team) in [("a", "eng"), ("b", "eng"), ("c", "design")] {
            let r = rec(&[("slug", s(slug)), ("team", s(team))]);
            let c = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).unwrap();
            sheet.stage_upsert(&tctx(&repo), &mut tree, &c).unwrap();
        }
        assert_eq!(sheet.find_by_multi_index(&tctx(&repo), &mut tree, "byTeam", "eng").unwrap().len(), 2);
        assert_eq!(sheet.find_by_multi_index(&tctx(&repo), &mut tree, "byTeam", "design").unwrap().len(), 1);
        let err = sheet
            .find_by_multi_index(&tctx(&repo), &mut tree, "nope", "x")
            .err()
            .unwrap();
        assert_eq!(err.code(), "index_not_defined");
    }

    // ── markdown / content-typed sheets ──────────────────────────────────────

    /// A tree pre-loaded with a markdown `posts` sheet config.
    fn markdown_tree(ctx: &Context<'_>, title: bool) -> MutableTree {
        let mut gs = IndexMap::new();
        gs.insert("path".to_string(), s("${{ slug }}"));
        gs.insert("root".to_string(), s("posts"));
        let mut fmt = IndexMap::new();
        fmt.insert("type".to_string(), s("markdown"));
        fmt.insert("body".to_string(), s("body"));
        if title {
            fmt.insert("title".to_string(), s("title"));
        }
        gs.insert("format".to_string(), Value::Table(fmt));
        let mut top = IndexMap::new();
        top.insert("gitsheet".to_string(), Value::Table(gs));
        let mut tree = MutableTree::empty();
        write_records(ctx, &mut tree, ".gitsheets", &[("people".into(), Value::Table(top))], TOML_EXTENSION).unwrap();
        tree.write(ctx).unwrap();
        tree
    }

    #[test]
    fn markdown_upsert_writes_md_and_round_trips() {
        let (_d, repo) = temp_repo();
        let mut tree = markdown_tree(&tctx(&repo), false);
        let mut sheet = open(&tctx(&repo), &mut tree);
        let r = rec(&[("slug", s("hello")), ("title", s("Hello")), ("body", s("# Hello\n\nFirst post.\n"))]);
        let cand = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).unwrap();
        assert_eq!(cand.record_path, "hello");
        assert!(cand.next_text.starts_with("+++\n"));
        assert!(cand.next_text.contains("+++\n\n# Hello\n\nFirst post.\n"));
        sheet.stage_upsert(&tctx(&repo), &mut tree, &cand).unwrap();

        // Stored at posts/hello.md (not .toml).
        let listed = sheet.list(&tctx(&repo), &mut tree, true).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].0, "hello");
        let Value::Table(m) = &listed[0].1 else { panic!() };
        assert_eq!(m.get("body"), Some(&s("# Hello\n\nFirst post.")));
        assert_eq!(m.get("title"), Some(&s("Hello")));
    }

    #[test]
    fn markdown_list_without_body_omits_body() {
        let (_d, repo) = temp_repo();
        let mut tree = markdown_tree(&tctx(&repo), false);
        let mut sheet = open(&tctx(&repo), &mut tree);
        let r = rec(&[("slug", s("a")), ("title", s("A")), ("body", s("HUGE BODY"))]);
        let cand = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &cand).unwrap();

        let with = sheet.list(&tctx(&repo), &mut tree, true).unwrap();
        assert_eq!(with[0].1.type_name(), "table");
        let Value::Table(m) = &with[0].1 else { panic!() };
        assert_eq!(m.get("body"), Some(&s("HUGE BODY")));

        let without = sheet.list(&tctx(&repo), &mut tree, false).unwrap();
        let Value::Table(m2) = &without[0].1 else { panic!() };
        assert_eq!(m2.get("body"), None);
        assert_eq!(m2.get("title"), Some(&s("A")));
    }

    #[test]
    fn markdown_missing_body_guard_and_opt_in() {
        let (_d, repo) = temp_repo();
        let mut tree = markdown_tree(&tctx(&repo), false);
        let mut sheet = open(&tctx(&repo), &mut tree);

        // Missing body without opt-in → validation_failed.
        let r = rec(&[("slug", s("a")), ("title", s("A"))]);
        let err = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).err().unwrap();
        assert_eq!(err.code(), "validation_failed");
        assert!(err.message().contains("missing the body field"));

        // With allow_missing_body → writes an empty body.
        let cand = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, true).unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &cand).unwrap();
        let listed = sheet.list(&tctx(&repo), &mut tree, true).unwrap();
        let Value::Table(m) = &listed[0].1 else { panic!() };
        assert_eq!(m.get("body"), Some(&s("")));
    }

    /// A body-less write validates as the record will read back: body `''`
    /// (specs/behaviors/content-types.md "Upsert with a body-less record", #427).
    #[test]
    fn markdown_missing_body_validates_as_the_empty_string() {
        let with_schema = |schema: &str| {
            let (d, repo) = temp_repo();
            let config = format!(
                "[gitsheet]\npath = '${{{{ slug }}}}'\nroot = 'posts'\n[gitsheet.format]\ntype = 'markdown'\nbody = 'body'\n[gitsheet.schema]\ntype = 'object'\n{schema}"
            );
            let mut tree = MutableTree::empty();
            tree.write_child(&tctx(&repo), ".gitsheets/people.toml", &config).unwrap();
            tree.write(&tctx(&repo)).unwrap();
            (d, repo, tree)
        };
        let r = rec(&[("slug", s("a"))]);

        // A rule the empty string breaks refuses the write, on every path.
        let (_d, repo, mut tree) = with_schema("required = ['slug']\n[gitsheet.schema.properties.body]\ntype = 'string'\nminLength = 1\n");
        let mut sheet = open(&tctx(&repo), &mut tree);
        let err = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, true).err().unwrap();
        assert_eq!(err.code(), "validation_failed");
        let Error::ValidationFailed { issues, .. } = &err else { panic!("{err}") };
        assert_eq!(issues[0].path, vec!["body".to_string()]);
        assert!(sheet.will_change(&tctx(&repo), &mut tree, &r, None, true).is_err());
        assert_eq!(sheet.validate_record(&r).len(), 1);

        // Rules it satisfies accept the write, `required` included, and the
        // stored record passes the same rules.
        let (_d, repo, mut tree) = with_schema("required = ['slug', 'body']\n[gitsheet.schema.properties.body]\ntype = 'string'\n");
        let mut sheet = open(&tctx(&repo), &mut tree);
        let cand = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, true).unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &cand).unwrap();
        let stored = sheet.list(&tctx(&repo), &mut tree, true).unwrap()[0].1.clone();
        assert_eq!(stored, cand.normalized, "the candidate is the record as it reads back");
        assert!(sheet.validate_record(&stored).is_empty());
        // Without the opt-in a missing body is still a forgotten field.
        assert!(sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).is_err());
    }

    #[test]
    fn markdown_title_from_h1_derivation_and_disagreement() {
        let (_d, repo) = temp_repo();
        let mut tree = markdown_tree(&tctx(&repo), true);
        let mut sheet = open(&tctx(&repo), &mut tree);

        // Derives title from the body H1 when omitted.
        let r = rec(&[("slug", s("hello")), ("body", s("# Hello, world\n\nA post."))]);
        let cand = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &cand).unwrap();
        let listed = sheet.list(&tctx(&repo), &mut tree, false).unwrap(); // body-less still has title
        let Value::Table(m) = &listed[0].1 else { panic!() };
        assert_eq!(m.get("title"), Some(&s("Hello, world")));
        assert_eq!(m.get("body"), None);

        // Disagreeing supplied title throws.
        let bad = rec(&[("slug", s("x")), ("title", s("X")), ("body", s("# Y\n\nbody"))]);
        let err = sheet.prepare_upsert(&tctx(&repo), &mut tree, &bad, None, false).err().unwrap();
        assert_eq!(err.code(), "validation_failed");
    }

    #[test]
    fn markdown_reupsert_is_idempotent() {
        let (_d, repo) = temp_repo();
        let mut tree = markdown_tree(&tctx(&repo), false);
        let mut sheet = open(&tctx(&repo), &mut tree);
        let r = rec(&[("slug", s("a")), ("title", s("A")), ("body", s("body bytes"))]);
        let cand = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).unwrap();
        sheet.stage_upsert(&tctx(&repo), &mut tree, &cand).unwrap();

        // Read back the full record and re-upsert it → no byte change.
        let listed = sheet.list(&tctx(&repo), &mut tree, true).unwrap();
        let wc = sheet.will_change(&tctx(&repo), &mut tree, &listed[0].1, None, false).unwrap();
        assert!(!wc.changed, "byte-identical markdown re-upsert is a no-op");
    }

    // ── attachments ──────────────────────────────────────────────────────────

    /// Stage a record at `record_path` in `tree`.
    fn stage_record(sheet: &mut Sheet, ctx: &Context<'_>, tree: &mut MutableTree, slug: &str) {
        let r = rec(&[("slug", s(slug))]);
        let c = sheet.prepare_upsert(ctx, tree, &r, None, false).unwrap();
        sheet.stage_upsert(ctx, tree, &c).unwrap();
    }

    /// Write `bytes` to the ODB and place it as attachment `name` on `record_path`.
    fn attach(sheet: &mut Sheet, ctx: &Context<'_>, tree: &mut MutableTree, record_path: &str, name: &str, bytes: &[u8]) {
        let hash = crate::record::write_blob(ctx.repo, bytes).unwrap();
        sheet.set_attachments(ctx, tree, record_path, &[(name.to_string(), hash)]).unwrap();
    }

    // ── attachment policy (specs/behaviors/attachments.md "Attachment policy")

    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, b'J', b'F', b'I', b'F'];
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";

    /// A people sheet with `[gitsheet.attachments]` (maxSize 16, png + jpeg,
    /// maxCount 2, metadata kept: these fixtures are signatures, not files)
    /// and the record jane staged.
    fn policy_sheet(repo: &gix::Repository) -> (MutableTree, Sheet) {
        policy_sheet_with(repo, 16, Some("keep"))
    }

    /// [`policy_sheet`] with its own `maxSize` and `metadata` (`None`: the
    /// key is absent).
    fn policy_sheet_with(
        repo: &gix::Repository,
        max_size: i64,
        metadata: Option<&str>,
    ) -> (MutableTree, Sheet) {
        let mut cfg = config("${{ slug }}", "people");
        let Value::Table(top) = &mut cfg else {
            unreachable!()
        };
        let Some(Value::Table(gs)) = top.get_mut("gitsheet") else {
            unreachable!()
        };
        let mut pol = IndexMap::new();
        pol.insert("maxSize".to_string(), Value::Integer(max_size));
        pol.insert(
            "types".to_string(),
            Value::Array(vec![s("image/png"), s("image/jpeg")]),
        );
        pol.insert("maxCount".to_string(), Value::Integer(2));
        if let Some(m) = metadata {
            pol.insert("metadata".to_string(), s(m));
        }
        gs.insert("attachments".to_string(), Value::Table(pol));
        let mut tree = tree_with_config(&tctx(repo), cfg);
        let mut sheet = open(&tctx(repo), &mut tree);
        stage_record(&mut sheet, &tctx(repo), &mut tree, "jane");
        (tree, sheet)
    }

    fn try_attach(
        sheet: &mut Sheet,
        repo: &gix::Repository,
        tree: &mut MutableTree,
        items: &[(&str, &[u8])],
    ) -> Result<()> {
        let items: Vec<(String, String)> = items
            .iter()
            .map(|(n, b)| (n.to_string(), crate::record::write_blob(repo, b).unwrap()))
            .collect();
        sheet
            .set_attachments(&tctx(repo), tree, "jane", &items)
            .map(|_| ())
    }

    fn names(sheet: &Sheet, repo: &gix::Repository, tree: &mut MutableTree) -> Vec<String> {
        sheet
            .get_attachments(&tctx(repo), tree, "jane")
            .unwrap()
            .unwrap_or_default()
            .into_iter()
            .map(|(n, _)| n)
            .collect()
    }

    #[test]
    fn policy_allows_a_conforming_attachment() {
        let (_d, repo) = temp_repo();
        let (mut tree, mut sheet) = policy_sheet(&repo);
        try_attach(
            &mut sheet,
            &repo,
            &mut tree,
            &[("a.png", PNG), ("b.JPG", JPEG)],
        )
        .unwrap();
        assert_eq!(names(&sheet, &repo, &mut tree), vec!["a.png", "b.JPG"]);
    }

    #[test]
    fn policy_refuses_a_type_by_extension_or_signature() {
        let (_d, repo) = temp_repo();
        let (mut tree, mut sheet) = policy_sheet(&repo);
        for (name, bytes, want) in [
            (
                "a.gif",
                PNG,
                "a.gif: its extension gives no allowed type (allowed: image/png, image/jpeg)",
            ),
            (
                "a.webp",
                b"RIFF\0\0\0\0WEBPVP8 ".as_slice(),
                "a.webp: type image/webp is not allowed (allowed: image/png, image/jpeg)",
            ),
            ("noext", PNG, "noext: its extension gives no allowed type"),
            (
                "a.jpg",
                PNG,
                "a.jpg: does not begin with the image/jpeg signature",
            ),
        ] {
            let err = try_attach(&mut sheet, &repo, &mut tree, &[(name, bytes)]).unwrap_err();
            assert_eq!(err.code(), "attachment_type_refused", "{name}");
            assert_eq!(err.status(), 415);
            assert_eq!(err.class().as_str(), "ValidationError");
            let issue = &err.issues()[0];
            assert!(issue.message.starts_with(want), "{}", issue.message);
            assert_eq!(issue.path, vec![name.to_string()]);
            assert_eq!(issue.source, IssueSource::Attachment);
            assert_eq!(issue.code.as_deref(), Some("types"));
            assert_eq!(issue.record.as_deref(), Some("jane"));
            assert_eq!(err.message(), format!("people/jane: {}", issue.message));
        }
        assert!(names(&sheet, &repo, &mut tree).is_empty());
    }

    #[test]
    fn policy_refuses_an_oversized_attachment() {
        let (_d, repo) = temp_repo();
        let (mut tree, mut sheet) = policy_sheet(&repo);
        let mut big = PNG.to_vec();
        big.resize(17, 0);
        let err = try_attach(&mut sheet, &repo, &mut tree, &[("big.png", &big)]).unwrap_err();
        assert_eq!((err.code(), err.status()), ("attachment_too_large", 413));
        assert_eq!(
            err.issues()[0].message,
            "big.png: 17 bytes is over maxSize 16"
        );
        assert_eq!(err.issues()[0].code.as_deref(), Some("maxSize"));
        big.truncate(16);
        try_attach(&mut sheet, &repo, &mut tree, &[("ok.png", &big)]).unwrap();
    }

    #[test]
    fn policy_refuses_the_whole_call_on_any_failure() {
        let (_d, repo) = temp_repo();
        let (mut tree, mut sheet) = policy_sheet(&repo);
        let err = try_attach(
            &mut sheet,
            &repo,
            &mut tree,
            &[("a.png", PNG), ("b.gif", PNG)],
        )
        .unwrap_err();
        assert_eq!(err.code(), "attachment_type_refused");
        assert!(
            names(&sheet, &repo, &mut tree).is_empty(),
            "nothing from the call is staged"
        );
    }

    #[test]
    fn policy_count_refuses_adding_past_max_but_allows_replacing() {
        let (_d, repo) = temp_repo();
        let (mut tree, mut sheet) = policy_sheet(&repo);
        try_attach(
            &mut sheet,
            &repo,
            &mut tree,
            &[("a.png", PNG), ("b.png", PNG)],
        )
        .unwrap();
        let err = try_attach(
            &mut sheet,
            &repo,
            &mut tree,
            &[("a.png", JPEG), ("c.png", PNG)],
        )
        .unwrap_err();
        // a.png is a jpeg's bytes under a png name: the type check comes first.
        assert_eq!(err.code(), "attachment_type_refused");
        let err = try_attach(
            &mut sheet,
            &repo,
            &mut tree,
            &[("a.png", PNG), ("c.png", PNG)],
        )
        .unwrap_err();
        assert_eq!(
            (err.code(), err.status()),
            ("attachment_count_exceeded", 422)
        );
        assert_eq!(err.issues()[0].path, vec!["c.png".to_string()]);
        assert_eq!(
            err.issues()[0].message,
            "record would hold 3 attachments, over maxCount 2"
        );
        // Replacing existing names never fails the count.
        let mut other = PNG.to_vec();
        other[15] = b'!';
        try_attach(
            &mut sheet,
            &repo,
            &mut tree,
            &[("a.png", &other), ("b.png", &other)],
        )
        .unwrap();
        assert_eq!(names(&sheet, &repo, &mut tree), vec!["a.png", "b.png"]);
    }

    // ── metadata stripping (specs/behaviors/attachments.md "Metadata stripping")

    /// A JPEG with a comment, an Exif block holding orientation 6, and
    /// trailing bytes; and the bytes it strips to.
    fn jpeg_with_metadata() -> (Vec<u8>, Vec<u8>) {
        let exif = [
            &[0xFF, 0xE1, 0x00, 0x22][..],
            b"Exif\0\0",
            &crate::attachment_strip::minimal_exif(6),
        ]
        .concat();
        let input = [
            &[0xFF, 0xD8, 0xFF, 0xFE, 0x00, 0x0E][..],
            b"secret place",
            &exif,
            &[0xFF, 0xD9],
            b"secret place",
        ]
        .concat();
        let stripped = [&[0xFF, 0xD8][..], &exif, &[0xFF, 0xD9]].concat();
        (input, stripped)
    }

    fn blob_bytes(repo: &gix::Repository, hash: &str) -> Vec<u8> {
        crate::record::read_blob_bytes(repo, crate::record::parse_oid(hash).unwrap()).unwrap()
    }

    #[test]
    fn policy_strips_metadata_by_default_and_reports_the_stored_blob() {
        let (_d, repo) = temp_repo();
        let (mut tree, mut sheet) = policy_sheet_with(&repo, 4096, None);
        let (input, stripped) = jpeg_with_metadata();
        let given = crate::record::write_blob(&repo, &input).unwrap();
        let stored = sheet
            .set_attachments(
                &tctx(&repo),
                &mut tree,
                "jane",
                &[("a.jpg".into(), given.clone())],
            )
            .unwrap();
        let want = crate::record::write_blob(&repo, &stripped).unwrap();
        assert_ne!(want, given);
        assert_eq!(
            stored,
            vec![StoredAttachment {
                name: "a.jpg".into(),
                hash: want.clone(),
                size: stripped.len() as u64
            }]
        );
        let placed = sheet
            .get_attachment(&tctx(&repo), &mut tree, "jane", "a.jpg")
            .unwrap();
        assert_eq!(placed.as_deref(), Some(want.as_str()));
        assert_eq!(blob_bytes(&repo, &want), stripped);
        // The given blob is left as it was.
        assert_eq!(blob_bytes(&repo, &given), input);
        // Writing the original again, or the stripped bytes, stores the same blob.
        for bytes in [&input, &stripped] {
            let h = crate::record::write_blob(&repo, bytes).unwrap();
            let again = sheet
                .set_attachments(&tctx(&repo), &mut tree, "jane", &[("a.jpg".into(), h)])
                .unwrap();
            assert_eq!(again[0].hash, want);
        }
    }

    #[test]
    fn policy_keep_and_no_policy_store_the_given_bytes() {
        let (_d, repo) = temp_repo();
        let (input, _) = jpeg_with_metadata();
        let truncated = &input[..5];
        let (mut tree, mut sheet) = policy_sheet_with(&repo, 4096, Some("keep"));
        for bytes in [&input[..], truncated] {
            let given = crate::record::write_blob(&repo, bytes).unwrap();
            let stored = sheet
                .set_attachments(
                    &tctx(&repo),
                    &mut tree,
                    "jane",
                    &[("a.jpg".into(), given.clone())],
                )
                .unwrap();
            assert_eq!(
                stored[0].hash, given,
                "keep stores verbatim, malformed or not"
            );
            assert_eq!(stored[0].size, bytes.len() as u64);
        }
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut plain = open(&tctx(&repo), &mut tree);
        stage_record(&mut plain, &tctx(&repo), &mut tree, "jane");
        let given = crate::record::write_blob(&repo, &input).unwrap();
        let stored = plain
            .set_attachments(
                &tctx(&repo),
                &mut tree,
                "jane",
                &[("a.jpg".into(), given.clone())],
            )
            .unwrap();
        assert_eq!(stored[0].hash, given, "no table stores verbatim");
    }

    #[test]
    fn policy_refuses_a_file_it_cannot_strip_before_the_next_attachments_checks() {
        let (_d, repo) = temp_repo();
        let (mut tree, mut sheet) = policy_sheet_with(&repo, 4096, None);
        let (input, _) = jpeg_with_metadata();
        let truncated = &input[..10];
        let err = try_attach(
            &mut sheet,
            &repo,
            &mut tree,
            &[("ok.jpg", &input), ("bad.jpg", truncated), ("c.gif", PNG)],
        )
        .unwrap_err();
        assert_eq!((err.code(), err.status()), ("attachment_malformed", 422));
        assert_eq!(err.class().as_str(), "ValidationError");
        let issue = &err.issues()[0];
        assert_eq!(issue.path, vec!["bad.jpg".to_string()]);
        assert_eq!(issue.code.as_deref(), Some("metadata"));
        assert_eq!(issue.source, IssueSource::Attachment);
        assert_eq!(
            issue.message,
            "bad.jpg: cannot strip metadata: segment at byte 2 runs past the end of the file"
        );
        assert_eq!(err.message(), format!("people/jane: {}", issue.message));
        assert!(names(&sheet, &repo, &mut tree).is_empty(), "nothing staged");
    }

    #[test]
    fn policy_max_size_is_measured_on_the_given_bytes() {
        let (_d, repo) = temp_repo();
        let (input, stripped) = jpeg_with_metadata();
        let (mut tree, mut sheet) = policy_sheet_with(&repo, stripped.len() as i64, None);
        let err = try_attach(&mut sheet, &repo, &mut tree, &[("a.jpg", &input)]).unwrap_err();
        assert_eq!(err.code(), "attachment_too_large");
        try_attach(&mut sheet, &repo, &mut tree, &[("a.jpg", &stripped)]).unwrap();
    }

    #[test]
    fn existing_attachments_past_a_policy_stay_and_can_be_replaced() {
        // Three attachments written with no policy; then a policy of two.
        let (_d, repo) = temp_repo();
        let ctx = tctx(&repo);
        let mut tree = tree_with_config(&ctx, config("${{ slug }}", "people"));
        let mut plain = open(&ctx, &mut tree);
        stage_record(&mut plain, &ctx, &mut tree, "jane");
        for n in ["a.gif", "b.png", "c.png"] {
            attach(&mut plain, &ctx, &mut tree, "jane", n, b"not checked");
        }
        let (mut ptree, mut policed) = policy_sheet(&repo);
        for n in ["a.gif", "b.png", "c.png"] {
            let h = crate::record::write_blob(&repo, b"not checked").unwrap();
            ptree
                .write_child_hash(
                    &ctx,
                    &format!("people/jane/{n}"),
                    crate::record::parse_oid(&h).unwrap(),
                    0o100644,
                )
                .unwrap();
        }
        assert_eq!(
            names(&policed, &repo, &mut ptree),
            vec!["a.gif", "b.png", "c.png"]
        );
        try_attach(&mut policed, &repo, &mut ptree, &[("b.png", PNG)]).unwrap();
        assert_eq!(
            try_attach(&mut policed, &repo, &mut ptree, &[("d.png", PNG)])
                .unwrap_err()
                .code(),
            "attachment_count_exceeded"
        );
        policed
            .delete_attachment(&ctx, &mut ptree, "jane", "a.gif")
            .unwrap();
    }

    #[test]
    fn set_get_attachments_round_trips_by_hash() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        stage_record(&mut sheet, &tctx(&repo), &mut tree, "jane");

        let avatar_hash = crate::record::write_blob(&repo, b"AVATAR-BYTES").unwrap();
        let cover_hash = crate::record::write_blob(&repo, b"COVER-BYTES").unwrap();
        let stored = sheet
            .set_attachments(&tctx(&repo), &mut tree, "jane", &[
                ("avatar.jpg".into(), avatar_hash.clone()),
                ("cover.png".into(), cover_hash.clone()),
            ])
            .unwrap();
        // No policy: what was stored is what was given.
        assert_eq!(
            stored,
            vec![
                StoredAttachment {
                    name: "avatar.jpg".into(),
                    hash: avatar_hash.clone(),
                    size: 12
                },
                StoredAttachment {
                    name: "cover.png".into(),
                    hash: cover_hash.clone(),
                    size: 11
                },
            ]
        );

        let got = sheet.get_attachments(&tctx(&repo), &mut tree, "jane").unwrap().unwrap();
        assert_eq!(
            got,
            vec![
                ("avatar.jpg".to_string(), avatar_hash.clone()),
                ("cover.png".to_string(), cover_hash),
            ]
        );
        // Single lookup + absent name.
        assert_eq!(sheet.get_attachment(&tctx(&repo), &mut tree, "jane", "avatar.jpg").unwrap(), Some(avatar_hash));
        assert_eq!(sheet.get_attachment(&tctx(&repo), &mut tree, "jane", "nope.png").unwrap(), None);

        // The record file is NOT reported as an attachment (it's a sibling).
        let names: Vec<&str> = got.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(names, vec!["avatar.jpg", "cover.png"]);
    }

    #[test]
    fn set_attachments_rejects_missing_and_non_blob_hashes() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        stage_record(&mut sheet, &tctx(&repo), &mut tree, "jane");

        // A well-formed but absent hash is rejected — the placement is validated
        // (via write_child_hash's header lookup) before any tree mutation.
        let absent = "0".repeat(40);
        assert!(sheet
            .set_attachments(&tctx(&repo), &mut tree, "jane", &[("x.bin".into(), absent)])
            .is_err());

        // A tree hash (not a blob) is rejected with a clear message.
        let tree_hash = tree.write(&tctx(&repo)).unwrap().to_string();
        let err = sheet
            .set_attachments(&tctx(&repo), &mut tree, "jane", &[("x.bin".into(), tree_hash)])
            .err()
            .unwrap();
        assert!(err.to_string().contains("not a blob"), "got: {err}");

        // The rejections left no stray attachment behind.
        assert_eq!(sheet.get_attachments(&tctx(&repo), &mut tree, "jane").unwrap(), None);
    }

    #[test]
    fn get_attachments_is_none_without_a_dir() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        stage_record(&mut sheet, &tctx(&repo), &mut tree, "jane");
        assert_eq!(sheet.get_attachments(&tctx(&repo), &mut tree, "jane").unwrap(), None);
    }

    #[test]
    fn overwrite_attachment_replaces_the_blob() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        stage_record(&mut sheet, &tctx(&repo), &mut tree, "jane");
        attach(&mut sheet, &tctx(&repo), &mut tree, "jane", "avatar.jpg", b"V1");
        attach(&mut sheet, &tctx(&repo), &mut tree, "jane", "avatar.jpg", b"V2");
        let got = sheet.get_attachments(&tctx(&repo), &mut tree, "jane").unwrap().unwrap();
        assert_eq!(got.len(), 1);
        let expected = crate::record::write_blob(&repo, b"V2").unwrap();
        assert_eq!(got[0].1, expected);
    }

    #[test]
    fn delete_attachment_is_strict_and_leaves_siblings() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        stage_record(&mut sheet, &tctx(&repo), &mut tree, "jane");
        attach(&mut sheet, &tctx(&repo), &mut tree, "jane", "avatar.jpg", b"A");
        attach(&mut sheet, &tctx(&repo), &mut tree, "jane", "cover.png", b"C");

        // Missing → RecordNotFound.
        let err = sheet.delete_attachment(&tctx(&repo), &mut tree, "jane", "nope.png").err().unwrap();
        assert_eq!(err.code(), "record_not_found");

        // Existing → removed, sibling intact.
        sheet.delete_attachment(&tctx(&repo), &mut tree, "jane", "avatar.jpg").unwrap();
        let got = sheet.get_attachments(&tctx(&repo), &mut tree, "jane").unwrap().unwrap();
        let names: Vec<&str> = got.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(names, vec!["cover.png"]);
    }

    #[test]
    fn delete_attachments_removes_dir_and_no_ops_when_absent() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        stage_record(&mut sheet, &tctx(&repo), &mut tree, "jane");

        // No attachment dir → no-op (returns false, caller leaves tx unmutated).
        assert!(!sheet.delete_attachments(&tctx(&repo), &mut tree, "jane").unwrap());

        attach(&mut sheet, &tctx(&repo), &mut tree, "jane", "a.bin", b"a");
        attach(&mut sheet, &tctx(&repo), &mut tree, "jane", "b.bin", b"b");
        assert!(sheet.delete_attachments(&tctx(&repo), &mut tree, "jane").unwrap());
        assert_eq!(sheet.get_attachments(&tctx(&repo), &mut tree, "jane").unwrap(), None);
        // The record itself is intact.
        assert_eq!(sheet.list(&tctx(&repo), &mut tree, true).unwrap().len(), 1);
    }

    #[test]
    fn deleting_the_record_cascades_its_attachments() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), config("${{ slug }}", "people"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        stage_record(&mut sheet, &tctx(&repo), &mut tree, "jane");
        attach(&mut sheet, &tctx(&repo), &mut tree, "jane", "avatar.jpg", b"A");
        sheet.delete_at_path(&tctx(&repo), &mut tree, "jane").unwrap();
        assert_eq!(sheet.get_attachments(&tctx(&repo), &mut tree, "jane").unwrap(), None);
        assert!(sheet.list(&tctx(&repo), &mut tree, true).unwrap().is_empty());
    }

    // ── schema contracts (specs/behaviors/contracts.md) ──────────────────────

    fn config_with_implements(path: &str, root: &str, implements: &[&str], schema: Option<Value>) -> Value {
        let mut gs = IndexMap::new();
        gs.insert("path".to_string(), s(path));
        gs.insert("root".to_string(), s(root));
        gs.insert(
            "implements".to_string(),
            Value::Array(implements.iter().map(|n| s(n)).collect()),
        );
        // The fixtures template on `slug`, which the fixture contracts do not
        // require — the local schema requires it, as the template-coherence
        // check demands (specs/principles.md "Records carry their own path").
        let schema = match schema {
            Some(Value::Table(mut t)) => {
                let req = t.entry("required".to_string()).or_insert_with(|| Value::Array(Vec::new()));
                if let Value::Array(items) = req {
                    if !items.iter().any(|v| v == &s("slug")) {
                        items.push(s("slug"));
                    }
                }
                Value::Table(t)
            }
            Some(other) => other,
            None => {
                let mut t = IndexMap::new();
                t.insert("type".to_string(), s("object"));
                t.insert("required".to_string(), Value::Array(vec![s("slug")]));
                Value::Table(t)
            }
        };
        gs.insert("schema".to_string(), schema);
        let mut top = IndexMap::new();
        top.insert("gitsheet".to_string(), Value::Table(gs));
        Value::Table(top)
    }

    /// Vendor a contract document at its derived path, through the canonical
    /// encoder (so it's canonical bytes — matching how `contracts adopt`
    /// would commit it).
    fn write_contract(ctx: &Context<'_>, tree: &mut MutableTree, name: &str, doc: Value) {
        let text = canonical::serialize(&doc).unwrap();
        let full = format!(".gitsheets/contracts/{name}.toml");
        tree.write_child(ctx, &full, &text).unwrap();
    }

    fn contract_doc(id: &str, required: &[&str], properties: Value) -> Value {
        let mut m = IndexMap::new();
        m.insert("$id".to_string(), s(id));
        m.insert("type".to_string(), s("object"));
        m.insert(
            "required".to_string(),
            Value::Array(required.iter().map(|f| s(f)).collect()),
        );
        m.insert("properties".to_string(), properties);
        Value::Table(m)
    }

    fn string_properties(fields: &[&str]) -> Value {
        let mut m = IndexMap::new();
        for name in fields {
            let mut p = IndexMap::new();
            p.insert("type".to_string(), s("string"));
            m.insert((*name).to_string(), Value::Table(p));
        }
        Value::Table(m)
    }

    // ── template coherence (specs/behaviors/path-templates.md) ──────────────

    /// A config with a local `[gitsheet.schema]` requiring `required`.
    fn config_with_schema(path: &str, required: &[&str]) -> Value {
        let mut gs = IndexMap::new();
        gs.insert("path".to_string(), s(path));
        gs.insert("root".to_string(), s("people"));
        let mut schema = IndexMap::new();
        schema.insert("type".to_string(), s("object"));
        schema.insert(
            "required".to_string(),
            Value::Array(required.iter().map(|f| s(f)).collect()),
        );
        gs.insert("schema".to_string(), Value::Table(schema));
        let mut top = IndexMap::new();
        top.insert("gitsheet".to_string(), Value::Table(gs));
        Value::Table(top)
    }

    fn open_err(repo: &gix::Repository, config: Value) -> Option<Error> {
        let mut tree = tree_with_config(&tctx(repo), config);
        Sheet::open(&tctx(repo), &mut tree, "people", ".gitsheets/people.toml", ".", "").err()
    }

    #[test]
    fn template_field_not_required_by_local_schema_fails_open() {
        let (_d, repo) = temp_repo();
        let err = open_err(&repo, config_with_schema("${{ org }}/${{ slug }}", &["slug"])).unwrap();
        assert_eq!(err.code(), "config_invalid");
        assert!(err.message().contains("\"org\""), "{}", err.message());
        assert!(err.message().contains("`required`"));
    }

    #[test]
    fn injected_fields_key_is_rejected_at_open() {
        let (_d, repo) = temp_repo();
        let mut cfg = config_with_schema("${{ org }}/${{ slug }}", &["slug"]);
        if let Value::Table(top) = &mut cfg {
            if let Some(Value::Table(gs)) = top.get_mut("gitsheet") {
                gs.insert("injectedFields".to_string(), Value::Array(vec![s("org")]));
            }
        }
        let err = open_err(&repo, cfg).unwrap();
        assert_eq!(err.code(), "config_invalid");
        assert!(err.message().contains("injectedFields was removed"));
    }

    #[test]
    fn template_field_required_locally_opens() {
        let (_d, repo) = temp_repo();
        assert!(open_err(&repo, config_with_schema("${{ org }}/${{ slug }}", &["org", "slug"])).is_none());
        // Recursive and dotted references contribute their top-level field.
        assert!(open_err(&repo, config_with_schema("${{ path/** }}", &["path"])).is_none());
        // A dotted reference parses as an expression (member access) and is
        // therefore exempt.
        assert!(open_err(&repo, config_with_schema("${{ meta.slug }}", &[])).is_none());
    }

    #[test]
    fn bucket_base_field_must_be_required() {
        let (_d, repo) = temp_repo();
        let err = open_err(&repo, config_with_schema("${{ publishedAt: YYYY/MM }}/${{ slug }}", &["slug"]))
            .unwrap();
        assert_eq!(err.code(), "config_invalid");
        assert!(err.message().contains("\"publishedAt\""));
        assert!(open_err(&repo, config_with_schema("${{ publishedAt: YYYY/MM }}/${{ slug }}", &["slug", "publishedAt"])).is_none());
    }

    #[test]
    fn expression_components_and_schemaless_sheets_are_not_checked() {
        let (_d, repo) = temp_repo();
        // Expression: which fields it needs is not statically decidable.
        assert!(open_err(&repo, config_with_schema("${{ slug || legacyId }}", &[])).is_none());
        // No schema, no contracts: nothing to check against.
        assert!(open_err(&repo, config("${{ org }}/${{ slug }}", "people")).is_none());
    }

    #[test]
    fn template_field_required_by_a_contract_opens() {
        let (_d, repo) = temp_repo();
        let name = "example.com/orgs/v1";
        // The contract's `required` must carry the field.
        let mut gs = IndexMap::new();
        gs.insert("path".to_string(), s("${{ org }}"));
        gs.insert("root".to_string(), s("people"));
        gs.insert("implements".to_string(), Value::Array(vec![s(name)]));
        let mut top = IndexMap::new();
        top.insert("gitsheet".to_string(), Value::Table(gs));
        let cfg = Value::Table(top);

        let mut tree = tree_with_config(&tctx(&repo), cfg.clone());
        write_contract(
            &tctx(&repo),
            &mut tree,
            name,
            contract_doc(&format!("https://{name}"), &["org"], string_properties(&["org"])),
        );
        assert!(Sheet::open(&tctx(&repo), &mut tree, "people", ".gitsheets/people.toml", ".", "").is_ok());

        let mut tree = tree_with_config(&tctx(&repo), cfg);
        write_contract(
            &tctx(&repo),
            &mut tree,
            name,
            contract_doc(&format!("https://{name}"), &["email"], string_properties(&["email", "org"])),
        );
        let err = Sheet::open(&tctx(&repo), &mut tree, "people", ".gitsheets/people.toml", ".", "")
            .err()
            .unwrap();
        assert_eq!(err.code(), "config_invalid");
        assert!(err.message().contains("\"org\""));
    }

    #[test]
    fn implements_naming_an_absent_contract_fails_sheet_open() {
        let (_d, repo) = temp_repo();
        let name = "example.com/ghost/v1";
        let mut tree =
            tree_with_config(&tctx(&repo), config_with_implements("${{ slug }}", "people", &[name], None));
        let err = Sheet::open(&tctx(&repo), &mut tree, "people", ".gitsheets/people.toml", ".", "")
            .err()
            .unwrap();
        assert_eq!(err.code(), "contract_missing");
        assert_eq!(err.contract(), Some(name));
    }

    #[test]
    fn contract_document_requirement_violation_fails_sheet_open() {
        let (_d, repo) = temp_repo();
        let name = "example.com/bad/v1";
        let mut tree =
            tree_with_config(&tctx(&repo), config_with_implements("${{ slug }}", "people", &[name], None));
        // $id mismatched against the derived path — a document-requirement
        // violation, checked at sheet-open (re-check-on-compile).
        let mut m = IndexMap::new();
        m.insert("$id".to_string(), s("https://example.com/bad/v2"));
        m.insert("type".to_string(), s("object"));
        write_contract(&tctx(&repo), &mut tree, name, Value::Table(m));
        let err = Sheet::open(&tctx(&repo), &mut tree, "people", ".gitsheets/people.toml", ".", "")
            .err()
            .unwrap();
        assert_eq!(err.code(), "contract_invalid");
    }

    #[test]
    fn contract_required_field_missing_names_the_contract() {
        let (_d, repo) = temp_repo();
        let name = "example.com/people/v1";
        let mut tree =
            tree_with_config(&tctx(&repo), config_with_implements("${{ slug }}", "people", &[name], None));
        write_contract(
            &tctx(&repo),
            &mut tree,
            name,
            contract_doc(&format!("https://{name}"), &["email"], string_properties(&["email"])),
        );
        let mut sheet = open(&tctx(&repo), &mut tree);

        let r = rec(&[("slug", s("jane"))]); // missing the contract-required `email`
        let err = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).err().unwrap();
        assert_eq!(err.code(), "validation_failed");
        let issue = err
            .issues()
            .iter()
            .find(|i| i.code.as_deref() == Some("required"))
            .expect("a required-keyword issue");
        assert_eq!(issue.contract.as_deref(), Some(name));

        // A conforming write (with an extra LOCAL field the contract never
        // mentions — no local schema declared here, so anything else is
        // allowed) succeeds.
        let ok = rec(&[("slug", s("jane")), ("email", s("jane@x.org")), ("extra", s("z"))]);
        sheet.prepare_upsert(&tctx(&repo), &mut tree, &ok, None, false).unwrap();
    }

    #[test]
    fn contract_and_local_schema_both_failing_report_both_issues() {
        let (_d, repo) = temp_repo();
        let name = "example.com/people/v1";
        let mut local_schema_fields = IndexMap::new();
        local_schema_fields.insert("type".to_string(), s("object"));
        local_schema_fields.insert("required".to_string(), Value::Array(vec![s("fullName")]));
        let mut tree = tree_with_config(
            &tctx(&repo),
            config_with_implements(
                "${{ slug }}",
                "people",
                &[name],
                Some(Value::Table(local_schema_fields)),
            ),
        );
        write_contract(
            &tctx(&repo),
            &mut tree,
            name,
            contract_doc(&format!("https://{name}"), &["email"], string_properties(&["email"])),
        );
        let mut sheet = open(&tctx(&repo), &mut tree);

        // Missing both the contract-required `email` AND the local-required
        // `fullName`.
        let r = rec(&[("slug", s("jane"))]);
        let err = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).err().unwrap();
        let issues = err.issues();
        assert!(
            issues.iter().any(|i| i.contract.as_deref() == Some(name)),
            "a contract-attributed issue: {issues:?}"
        );
        assert!(
            issues.iter().any(|i| i.contract.is_none()),
            "a local-schema issue with no contract attribution: {issues:?}"
        );
    }

    #[test]
    fn multi_contract_composition_enforces_every_declared_contract() {
        let (_d, repo) = temp_repo();
        let name1 = "example.com/a/v1";
        let name2 = "example.com/b/v1";
        let mut tree = tree_with_config(
            &tctx(&repo),
            config_with_implements("${{ slug }}", "people", &[name1, name2], None),
        );
        write_contract(
            &tctx(&repo),
            &mut tree,
            name1,
            contract_doc(&format!("https://{name1}"), &["a"], string_properties(&["a"])),
        );
        write_contract(
            &tctx(&repo),
            &mut tree,
            name2,
            contract_doc(&format!("https://{name2}"), &["b"], string_properties(&["b"])),
        );
        let mut sheet = open(&tctx(&repo), &mut tree);

        // Missing both declared contracts' required fields → both attributed.
        let r = rec(&[("slug", s("jane"))]);
        let err = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).err().unwrap();
        let issues = err.issues();
        assert!(issues.iter().any(|i| i.contract.as_deref() == Some(name1)));
        assert!(issues.iter().any(|i| i.contract.as_deref() == Some(name2)));

        // Conforming write, with an extra field neither contract mentions,
        // succeeds — contracts stay open by construction.
        let ok = rec(&[("slug", s("jane")), ("a", s("x")), ("b", s("y")), ("extra", s("z"))]);
        sheet.prepare_upsert(&tctx(&repo), &mut tree, &ok, None, false).unwrap();
    }

    #[test]
    fn contract_default_keyword_is_annotation_only_like_local_schema() {
        // `default` is a pass-through JSON-Schema annotation (Draft-07 never
        // mutates the instance) — a contract's `default` must behave exactly
        // like a `[gitsheet.schema]` default does today: present in the
        // compiled schema, never injected into the written record.
        let (_d, repo) = temp_repo();
        let name = "example.com/people/v1";
        let mut role_schema = IndexMap::new();
        role_schema.insert("type".to_string(), s("string"));
        role_schema.insert("default".to_string(), s("member"));
        let mut props = IndexMap::new();
        props.insert("role".to_string(), Value::Table(role_schema));
        let doc = contract_doc(&format!("https://{name}"), &[], Value::Table(props));

        let mut tree =
            tree_with_config(&tctx(&repo), config_with_implements("${{ slug }}", "people", &[name], None));
        write_contract(&tctx(&repo), &mut tree, name, doc);
        let mut sheet = open(&tctx(&repo), &mut tree);

        let r = rec(&[("slug", s("jane"))]); // omits `role` entirely
        let cand = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).unwrap();
        assert!(
            !cand.next_text.contains("role"),
            "a contract default must not get injected into the written record: {}",
            cand.next_text
        );
    }

    #[test]
    fn two_sheets_declaring_the_same_contract_both_enforce_it() {
        let (_d, repo) = temp_repo();
        let name = "example.com/shared/v1";
        let mut tree = MutableTree::empty();
        write_records(
            &tctx(&repo),
            &mut tree,
            ".gitsheets",
            &[
                (
                    "people".into(),
                    config_with_implements("${{ slug }}", "people", &[name], None),
                ),
                (
                    "projects".into(),
                    config_with_implements("${{ slug }}", "projects", &[name], None),
                ),
            ],
            TOML_EXTENSION,
        )
        .unwrap();
        tree.write(&tctx(&repo)).unwrap();
        write_contract(
            &tctx(&repo),
            &mut tree,
            name,
            contract_doc(&format!("https://{name}"), &["tag"], string_properties(&["tag"])),
        );

        let mut people = Sheet::open(&tctx(&repo), &mut tree, "people", ".gitsheets/people.toml", ".", "").unwrap();
        let mut projects =
            Sheet::open(&tctx(&repo), &mut tree, "projects", ".gitsheets/projects.toml", ".", "").unwrap();

        let bad = rec(&[("slug", s("x"))]); // missing the shared contract's `tag`
        let err1 = people.prepare_upsert(&tctx(&repo), &mut tree, &bad, None, false).err().unwrap();
        let err2 = projects.prepare_upsert(&tctx(&repo), &mut tree, &bad, None, false).err().unwrap();
        assert_eq!(err1.issues()[0].contract.as_deref(), Some(name));
        assert_eq!(err2.issues()[0].contract.as_deref(), Some(name));
    }

    // ── transaction-tree query (spec: api/transaction.md "Read isolation") ────

    fn md_config(path: &str, root: &str) -> Value {
        let mut gs = IndexMap::new();
        gs.insert("path".to_string(), s(path));
        gs.insert("root".to_string(), s(root));
        let mut fmt = IndexMap::new();
        fmt.insert("type".to_string(), s("markdown"));
        fmt.insert("body".to_string(), s("body"));
        gs.insert("format".to_string(), Value::Table(fmt));
        let mut top = IndexMap::new();
        top.insert("gitsheet".to_string(), Value::Table(gs));
        Value::Table(top)
    }

    #[test]
    fn sheet_query_prunes_and_decodes_on_the_live_tree() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), md_config("${{ ring }}/${{ slug }}", "posts"));
        let mut sheet = open(&tctx(&repo), &mut tree);
        let fmt = sheet.config().format.clone();
        // Stage markdown records straight into the (uncommitted) tree — the
        // query must see them without any ref/commit in between.
        for (ring, slug) in [("a", "one"), ("a", "two"), ("b", "three")] {
            let record = rec(&[("ring", s(ring)), ("slug", s(slug)), ("body", s("# Hi\n"))]);
            let text = codec::serialize(&record, &fmt).unwrap();
            tree.write_child_bytes(&tctx(&repo), &format!("posts/{ring}/{slug}.md"), text.as_bytes()).unwrap();
        }

        let mut filter = crate::query::Filter::new();
        filter.push("ring", crate::query::FilterPred::Equals(s("b")));
        let out = sheet.query(&tctx(&repo), &mut tree, &filter, false).unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].0, "b/three");
        let Value::Table(r) = &out[0].1 else { panic!() };
        assert!(!r.contains_key("body"), "with_body=false omits the body");

        // A predicate snippet compiles into the sheet's own engine.
        let handle = sheet.engine_mut().compile("(value, record) => ( value.startsWith('t') )").unwrap();
        let mut filter = crate::query::Filter::new();
        filter.push("slug", crate::query::FilterPred::Predicate(handle));
        let out = sheet.query(&tctx(&repo), &mut tree, &filter, true).unwrap();
        let paths: Vec<&str> = out.iter().map(|(p, _)| p.as_str()).collect();
        assert_eq!(paths, vec!["a/two", "b/three"]);
        let Value::Table(r) = &out[0].1 else { panic!() };
        assert_eq!(r.get("body"), Some(&s("# Hi")));
    }

    #[test]
    fn read_one_decodes_by_path_on_the_live_tree() {
        let (_d, repo) = temp_repo();
        let mut tree = tree_with_config(&tctx(&repo), md_config("${{ ring }}/${{ slug }}", "posts"));
        let sheet = open(&tctx(&repo), &mut tree);
        let fmt = sheet.config().format.clone();
        let record = rec(&[("ring", s("a")), ("slug", s("one")), ("body", s("# One\n"))]);
        let text = codec::serialize(&record, &fmt).unwrap();
        tree.write_child_bytes(&tctx(&repo), "posts/a/one.md", text.as_bytes()).unwrap();

        let full = sheet.read_one(&tctx(&repo), &mut tree, "a/one", true).unwrap().unwrap();
        let Value::Table(r) = &full else { panic!() };
        assert_eq!(r.get("body"), Some(&s("# One")));
        let lazy = sheet.read_one(&tctx(&repo), &mut tree, "a/one", false).unwrap().unwrap();
        let Value::Table(r) = &lazy else { panic!() };
        assert!(!r.contains_key("body"));
        assert_eq!(r.get("slug"), Some(&s("one")));
        // Absent path and a subtree are None, not errors.
        assert!(sheet.read_one(&tctx(&repo), &mut tree, "a/two", true).unwrap().is_none());
        assert!(sheet.read_one(&tctx(&repo), &mut tree, "a", true).unwrap().is_none());
    }

    // ── determinism rule for raw-JS comparators (#362) ────────────────────

    fn config_with_sort(field: &str, rule: &str) -> Value {
        let mut sort = IndexMap::new();
        sort.insert("sort".to_string(), s(rule));
        let mut fields = IndexMap::new();
        fields.insert(field.to_string(), Value::Table(sort));
        let Value::Table(mut top) = config("${{ slug }}", "people") else { unreachable!() };
        let Some(Value::Table(gs)) = top.get_mut("gitsheet") else { unreachable!() };
        gs.insert("fields".to_string(), Value::Table(fields));
        Value::Table(top)
    }

    #[test]
    fn a_comparator_reading_the_clock_or_entropy_is_config_invalid_naming_the_field() {
        let (_d, repo) = temp_repo();
        for (rule, named) in [
            ("return Math.random() - 0.5;", "Math.random()"),
            ("return Date.now() - a;", "Date.now()"),
            ("return new Date() - a;", "new Date() with no arguments"),
        ] {
            let mut tree = tree_with_config(&tctx(&repo), config_with_sort("tags", rule));
            let mut sheet = open(&tctx(&repo), &mut tree);
            let r = rec(&[("slug", s("x")), ("tags", Value::Array(vec![Value::Integer(2), Value::Integer(1)]))]);
            let err = sheet.normalize_record(&r).unwrap_err();
            assert_eq!(err.code(), "config_invalid", "{rule}");
            let msg = err.message();
            assert!(msg.contains("\"tags\""), "names the field: {msg}");
            assert!(msg.contains(named), "names the forbidden call: {msg}");
            // The write path fails the same way.
            let err = sheet.prepare_upsert(&tctx(&repo), &mut tree, &r, None, false).err().unwrap();
            assert_eq!(err.code(), "config_invalid", "upsert {rule}");
        }
    }

    #[test]
    fn a_local_time_comparator_reads_utc_whatever_the_host_zone() {
        crate::engine::tz_test::run_under_zones(
            "sheet::tests::a_local_time_comparator_reads_utc_inner",
        );
    }

    #[test]
    #[ignore = "run under a non-UTC TZ by a_local_time_comparator_reads_utc_whatever_the_host_zone"]
    fn a_local_time_comparator_reads_utc_inner() {
        let (_d, repo) = temp_repo();
        // Sort by local hour-of-day. At UTC: 23:00 → 23, 01:00 → 1, so the
        // 01:00 entry sorts first; in New York they'd be 18 and 20, reversed.
        let mut tree = tree_with_config(
            &tctx(&repo),
            config_with_sort("times", "return a.getHours() - b.getHours();"),
        );
        let mut sheet = open(&tctx(&repo), &mut tree);
        let late: Value = Value::Datetime("2026-03-04T23:00:00Z".parse().unwrap());
        let early: Value = Value::Datetime("2026-03-05T01:00:00Z".parse().unwrap());
        let r = rec(&[("slug", s("x")), ("times", Value::Array(vec![late.clone(), early.clone()]))]);
        let out = sheet.normalize_record(&r).unwrap();
        let Value::Table(m) = out else { unreachable!() };
        assert_eq!(m.get("times"), Some(&Value::Array(vec![early, late])));
    }
}
