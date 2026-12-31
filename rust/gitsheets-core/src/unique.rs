//! Unique fields (`specs/behaviors/unique-fields.md`): the declaration's
//! rules, and the duplicates the whole-sheet check reports. A write never
//! comes here: a duplicate is refused only by an index an application built.

use indexmap::IndexMap;

use crate::config::SheetConfig;
use crate::error::{Error, IssueSource, Result, UniqueIssue, ValidationIssue};
use crate::value::Value;

/// Check a config's `unique` declarations against the rest of its sheet
/// (`unique-fields.md` "Declaration").
pub fn validate_declarations(config: &SheetConfig, config_path: &str) -> Result<()> {
    for (field, fcfg) in &config.fields {
        if !fcfg.unique {
            continue;
        }
        let invalid = |why: &str| Error::ConfigInvalid {
            message: format!("{config_path}: gitsheet.fields.{field}.unique {why}"),
        };
        if config.rollup.is_some() {
            return Err(invalid("is not allowed on a rollup sheet: its records are derived, never written"));
        }
        if config.format.body.as_deref() == Some(field.as_str()) {
            return Err(invalid("names the body field"));
        }
    }
    Ok(())
}

/// A value a unique field can hold. The two kinds never compare equal.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum UniqueValue {
    String(String),
    Integer(i64),
}

/// Collects one sheet's unique-field values, record by record.
pub(crate) struct Collector {
    fields: IndexMap<String, IndexMap<UniqueValue, Vec<String>>>,
}

impl Collector {
    pub(crate) fn new(config: &SheetConfig) -> Self {
        let declared = config.fields.iter().filter(|(_, f)| f.unique);
        Collector { fields: declared.map(|(name, _)| (name.clone(), IndexMap::new())).collect() }
    }

    /// Note `record`'s values. A value that cannot be compared is returned as
    /// an issue of its own; an absent field is not counted.
    pub(crate) fn add(&mut self, path: &str, record: &Value) -> Vec<ValidationIssue> {
        let Value::Table(table) = record else { return Vec::new() };
        let mut issues = Vec::new();
        for (field, seen) in &mut self.fields {
            let value = match table.get(field) {
                None => continue,
                Some(Value::String(s)) => UniqueValue::String(s.clone()),
                Some(Value::Integer(i)) => UniqueValue::Integer(*i),
                Some(other) => {
                    let message = format!(
                        "a unique field holds a string or an integer; this is of type {}",
                        other.type_name()
                    );
                    issues.push(issue(field, path, message, None));
                    continue;
                }
            };
            seen.entry(value).or_default().push(path.to_string());
        }
        issues
    }

    /// One issue per value more than one record holds, by field in declared
    /// order, then by the first record's place in the walk.
    pub(crate) fn duplicates(self) -> Vec<ValidationIssue> {
        let mut issues = Vec::new();
        for (field, seen) in self.fields {
            for (value, records) in seen {
                if records.len() < 2 {
                    continue;
                }
                let (shown, value) = match value {
                    UniqueValue::String(s) => (format!("{s:?}"), s),
                    UniqueValue::Integer(i) => (i.to_string(), i.to_string()),
                };
                let message = format!("{shown} is held by {} records: {}", records.len(), records.join(", "));
                let first = records[0].clone();
                issues.push(issue(&field, &first, message, Some(UniqueIssue { value, records })));
            }
        }
        issues
    }
}

fn issue(field: &str, record: &str, message: String, unique: Option<UniqueIssue>) -> ValidationIssue {
    ValidationIssue {
        path: vec![field.to_string()],
        message,
        source: IssueSource::Unique,
        schema_path: None,
        code: Some("unique".into()),
        contract: None,
        record: Some(record.to_string()),
        reference: None,
        unique,
    }
}
