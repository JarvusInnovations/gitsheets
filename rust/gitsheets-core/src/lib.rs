//! `gitsheets-core` — the pure-Rust core for gitsheets.
//!
//! **Status: foundation + bytes-authority.** This crate owns:
//!
//! - [`Value`] — the TOML-faithful core value type every binding marshals to
//!   and from (see [`value`]).
//! - [`Error`] — the typed, matchable error surface a binding maps onto its
//!   host's idiomatic exception classes (see [`error`]).
//! - **The bytes-authority** — TOML [`parse`]/[`serialize`] and canonical
//!   [`normalize`] (deep key sort → byte-stable canonical form), plus their
//!   batch variants (see [`canonical`]). This is what makes the on-disk form a
//!   contract every binding agrees on byte-for-byte.
//! - Batch-first API shape — every entry point takes and returns a `Vec`, so
//!   bulk paths never bake in per-record FFI crossings.
//!
//! The rest of the engine — path-template rendering, validation, query, and the
//! `Sheet`/`Transaction`/`Store` state machine — lands in downstream plans on
//! top of this substrate. See [`specs/rust-core.md`](../../../specs/rust-core.md).
//!
//! ## Features
//!
//! `repo` (on by default) is everything that reads or writes a repository.
//! Without it the crate is the path-template evaluator and record titles over
//! [`Value`], which compiles to WebAssembly (`gitsheets-wasm`).

// The evaluator has parts only the repository half calls.
#![cfg_attr(not(feature = "repo"), allow(dead_code))]

#[cfg(feature = "repo")]
pub mod aggregate;
#[cfg(feature = "repo")]
pub mod attachment_strip;
#[cfg(feature = "repo")]
pub mod canonical;
#[cfg(feature = "repo")]
pub mod checks;
#[cfg(feature = "repo")]
pub mod codec;
#[cfg(feature = "repo")]
pub mod collator;
#[cfg(feature = "repo")]
pub mod config;
#[cfg(feature = "repo")]
pub mod contract;
#[cfg(feature = "repo")]
pub mod diff;
pub mod engine;
pub mod error;
#[cfg(feature = "repo")]
pub mod generate;
#[cfg(feature = "repo")]
pub mod geometry;
#[cfg(feature = "repo")]
pub mod history;
#[cfg(feature = "repo")]
pub mod index;
#[cfg(feature = "repo")]
pub mod merge;
pub mod path_template;
#[cfg(feature = "repo")]
pub mod query;
#[cfg(feature = "repo")]
pub mod record;
#[cfg(feature = "repo")]
pub mod reference;
#[cfg(feature = "repo")]
pub mod rollup;
#[cfg(feature = "repo")]
pub mod schema_refs;
#[cfg(feature = "repo")]
pub mod sheet;
#[cfg(feature = "repo")]
pub mod source;
#[cfg(feature = "repo")]
pub mod store;
#[cfg(feature = "repo")]
pub mod sync;
pub mod title;
#[cfg(feature = "repo")]
pub mod transaction;
#[cfg(feature = "repo")]
pub mod validation;
pub mod value;

#[cfg(feature = "repo")]
pub use aggregate::{Aggregates, AggregateSpec, Form};
#[cfg(feature = "repo")]
pub use canonical::{normalize, parse, parse_batch, serialize, serialize_batch};
#[cfg(feature = "repo")]
pub use codec::{extract_first_h1, normalize_body, rewrite_leading_h1};
#[cfg(feature = "repo")]
pub use config::{
    AttachmentMetadata, AttachmentPolicy, AttachmentType, FieldConfig, FormatConfig, FormatKind,
    valid_source_name, ReferenceConfig, SheetConfig, SortDir, SortRule, TargetPattern,
};
#[cfg(feature = "repo")]
pub use contract::{
    canonical_contract_hash, contract_path, validate_name as validate_contract_name,
    verify_sheet_contract, ConformanceReport, ContractHashInput, Rung, VerifyMode,
};
#[cfg(feature = "repo")]
pub use diff::{apply_merge_patch, create_patch, MergePatch, PatchOp, PatchOpKind, PatchValue};
pub use error::{Error, ErrorClass, IssueSource, ReferenceIssue, Result, ValidationIssue};
#[cfg(feature = "repo")]
pub use generate::{GenerateKind, IdSource};
#[cfg(feature = "repo")]
pub use index::{MultiIndex, UniqueIndex};
#[cfg(feature = "repo")]
pub use merge::{merge_record_texts, merge_sheets, merge_values, MergeConflict, MergeOptions, MergeOutcome, MergeResult, Prefer, RecordMergeOutcome};
#[cfg(feature = "repo")]
pub use query::{record_titles, TitleEntry, matches as query_matches, query_candidate_paths, query_records, Filter, FilterPred};
#[cfg(feature = "repo")]
pub use record::{
    list_tree, set_tag, TreeListEntry,
    write_blob, write_blob_at_dir, DeleteOutcome, RecordChange, RecordDiff, RecordStatus,
    WriteOutcome, EMPTY_TREE_HASH, TOML_EXTENSION,
};
#[cfg(feature = "repo")]
pub use sheet::{Sheet, SortPlan, StageOutcome, StoredAttachment, UpsertCandidate, WillChange};
#[cfg(feature = "repo")]
pub use sync::{is_ancestor, sync_branch, ConflictPolicy, SyncOptions, SyncOutcome, SyncResult};
#[cfg(feature = "repo")]
pub use transaction::{Author, Transaction, TransactionOptions, TransactionResult};
pub use title::{opening_heading, record_label, Title, TitleSource, Titler};
pub use value::{null_array_element_msg, null_value_msg, Datetime, DatetimeKind, Value};

/// Identity over a batch of records — the minimal exercise of the value type
/// across a bulk boundary. Bindings call this to prove a whole array of records
/// crosses the FFI in a single call with full type fidelity preserved. Later
/// plans replace this skeleton with real engine entry points (`upsertMany`,
/// `queryAll`, …) that keep the same batch-first signature.
pub fn echo_batch(records: Vec<Value>) -> Vec<Value> {
    records
}

/// Construct a representative [`Error`] for a given stable `code`. Bindings use
/// this to exercise error-variant → typed-class mapping across the boundary
/// without standing up real engine code paths. Returns `None` for an unknown
/// code.
pub fn example_error(code: &str) -> Option<Error> {
    let msg = format!("example {code} error");
    Some(match code {
        "config_missing" => Error::ConfigMissing { message: msg },
        "config_invalid" => Error::ConfigInvalid { message: msg },
        "validation_failed" => Error::ValidationFailed {
            message: msg,
            issues: vec![ValidationIssue {
                path: vec!["email".into()],
                message: "must match pattern".into(),
                source: IssueSource::JsonSchema,
                schema_path: Some("#/properties/email/pattern".into()),
                code: Some("pattern".into()),
                contract: None,
                record: None,
                title: None,
                reference: None,
            }],
        },
        "reference_unresolved" => Error::ReferenceUnresolved {
            message: msg,
            issues: vec![ValidationIssue {
                path: vec!["organization".into()],
                message: "organization: \"Nobody\" matches no organizations record (by title)".into(),
                source: IssueSource::Reference,
                schema_path: None,
                code: Some("reference".into()),
                contract: None,
                record: Some("zip-codes".into()),
                title: None,
                reference: Some(ReferenceIssue {
                    sheet: "datasets".into(),
                    target: "organizations".into(),
                    target_source: None,
                    value: "Nobody".into(),
                }),
            }],
        },
        "attachment_type_refused"
        | "attachment_too_large"
        | "attachment_malformed"
        | "attachment_count_exceeded" => {
            let issue = ValidationIssue {
                path: vec!["photo.gif".into()],
                message: "photo.gif: type image/gif is not allowed (allowed: image/png)".into(),
                source: IssueSource::Attachment,
                schema_path: None,
                code: Some("types".into()),
                contract: None,
                record: Some("jane".into()),
                title: None,
                reference: None,
            };
            match code {
                "attachment_type_refused" => Error::AttachmentTypeRefused {
                    message: msg,
                    issues: vec![issue],
                },
                "attachment_too_large" => Error::AttachmentTooLarge {
                    message: msg,
                    issues: vec![issue],
                },
                "attachment_malformed" => Error::AttachmentMalformed {
                    message: msg,
                    issues: vec![issue],
                },
                _ => Error::AttachmentCountExceeded {
                    message: msg,
                    issues: vec![issue],
                },
            }
        }
        "transaction_in_progress" => Error::TransactionInProgress { message: msg },
        "transaction_required" => Error::TransactionRequired { message: msg },
        "parent_moved" => Error::ParentMoved { message: msg },
        "commit_failed" => Error::CommitFailed { message: msg },
        "push_daemon_running" => Error::PushDaemonRunning { message: msg },
        "transaction_closed" => Error::TransactionClosed { message: msg },
        "sheet_derived" => Error::SheetDerived { message: msg },
        "id_generation_failed" => Error::IdGenerationFailed { message: msg },
        "trailer_invalid" => Error::TrailerInvalid { message: msg },
        "reconcile_invalid" => Error::ReconcileInvalid { message: msg },
        "source_history_incomplete" => Error::SourceHistoryIncomplete { message: msg },
        "source_objects_missing" => Error::SourceObjectsMissing { message: msg },
        "tip_mismatch" => Error::TipMismatch {
            message: msg,
            expected: "0000000000000000000000000000000000000001".into(),
            actual: None,
        },
        "tip_published" => Error::TipPublished { message: msg },
        "replace_daemon_running" => Error::ReplaceDaemonRunning { message: msg },
        "parent_not_found" => Error::ParentNotFound { message: msg },
        "index_unique_conflict" => Error::IndexUniqueConflict {
            message: msg,
            conflicting_paths: vec!["people/by-email/a@b.com".into()],
        },
        "index_not_defined" => Error::IndexNotDefined { message: msg },
        "ref_not_found" => Error::RefNotFound { message: msg },
        "not_an_ancestor" => Error::NotAnAncestor { message: msg },
        "path_render_failed" => Error::PathRenderFailed { message: msg },
        "path_invalid_chars" => Error::PathInvalidChars { message: msg },
        "record_not_found" => Error::RecordNotFound { message: msg },
        "contract_missing" => Error::ContractMissing {
            message: msg,
            contract: "example.com/contracts/v1".into(),
        },
        "contract_invalid" => Error::ContractInvalid {
            message: msg,
            contract: "example.com/contracts/v1".into(),
        },
        "contract_unsatisfied" => Error::ContractUnsatisfied {
            message: msg,
            contract: "example.com/contracts/v1".into(),
            issues: vec![ValidationIssue {
                path: vec!["email".into()],
                message: "must match pattern".into(),
                source: IssueSource::JsonSchema,
                schema_path: Some("#/properties/email/pattern".into()),
                code: Some("pattern".into()),
                contract: Some("example.com/contracts/v1".into()),
                record: Some("people/jane".into()),
                title: None,
                reference: None,
            }],
        },
        "aggregation_failed" => Error::AggregationFailed {
            message: msg,
            sheet: "transactions".into(),
            aggregate: "total".into(),
            partition: None,
        },
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use indexmap::IndexMap;

    #[test]
    fn echo_batch_preserves_a_batch_of_records() {
        let mut record = IndexMap::new();
        record.insert("id".to_string(), Value::Integer(7));
        record.insert("ratio".to_string(), Value::Float(1.5));
        let batch = vec![Value::Table(record), Value::String("two".into())];
        assert_eq!(echo_batch(batch.clone()), batch);
    }

    #[test]
    fn example_error_covers_every_code_and_is_none_for_unknown() {
        for code in [
            "config_missing",
            "config_invalid",
            "validation_failed",
            "reference_unresolved",
            "transaction_in_progress",
            "transaction_required",
            "parent_moved",
            "commit_failed",
            "push_daemon_running",
            "transaction_closed",
            "sheet_derived",
            "id_generation_failed",
            "index_unique_conflict",
            "index_not_defined",
            "ref_not_found",
            "not_an_ancestor",
            "path_render_failed",
            "path_invalid_chars",
            "record_not_found",
            "contract_missing",
            "contract_invalid",
            "contract_unsatisfied",
            "aggregation_failed",
            "reconcile_invalid",
            "source_history_incomplete",
            "source_objects_missing",
        ] {
            let err = example_error(code).expect("known code");
            assert_eq!(err.code(), code);
        }
        assert!(example_error("nope").is_none());
    }
}

#[cfg(test)]
mod commit_shape_tests;

#[cfg(test)]
mod schema_refs_tests;

#[cfg(test)]
mod geometry_tests;

#[cfg(test)]
mod checks_and_ids_tests;

#[cfg(all(test, feature = "repo"))]
mod title_tests;
