//! Record checks — named JS expressions that must hold for a record to be
//! written ([`specs/behaviors/checks.md`](../../../specs/behaviors/checks.md)).
//!
//! A check is a definition snippet: it runs in the deterministic realm of
//! [`crate::engine`], compiled once when its sheet opens, and is a predicate
//! on one record. A sheet's own `[[gitsheet.checks]]` and a contract
//! document's `checks` list have one form and one parser ([`parse_checks`]).

use serde_json::Value as Json;

use crate::engine::{record_expression, Engine, SnippetError, SnippetHandle};
use crate::error::{Error, IssueSource, Result, ValidationIssue};
use crate::value::Value;

/// One declared check, as written.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CheckDef {
    pub name: String,
    pub expr: String,
    pub message: Option<String>,
}

impl CheckDef {
    fn failure_message(&self) -> String {
        self.message
            .clone()
            .unwrap_or_else(|| format!("check {:?} failed", self.name))
    }
}

/// Whether `name` is a valid check name: a letter, then letters, digits, `_`
/// or `-`.
fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
}

/// Parse a `checks` list strictly (`checks.md` "Config errors"). `Err` is the
/// reason, worded to follow the caller's name for the list
/// (`<source>: gitsheet.checks`, `contract "…": checks`). Whether an
/// expression compiles is [`CompiledChecks::add`]'s to say.
pub fn parse_checks(raw: &Json) -> std::result::Result<Vec<CheckDef>, String> {
    let Json::Array(items) = raw else {
        return Err(" must be an array of tables with name, expr and optionally message".into());
    };
    let mut out: Vec<CheckDef> = Vec::with_capacity(items.len());
    for (i, item) in items.iter().enumerate() {
        let Json::Object(table) = item else {
            return Err(format!(
                "[{i}] must be a table with name, expr and optionally message"
            ));
        };
        let name = match table.get("name") {
            Some(Json::String(s)) if valid_name(s) => s.clone(),
            Some(Json::String(s)) => {
                return Err(format!(
                    "[{i}].name {s:?} is not a check name (a letter, then letters, digits, `_` or `-`)"
                ))
            }
            _ => return Err(format!("[{i}].name is required and must be a string")),
        };
        if out.iter().any(|c| c.name == name) {
            return Err(format!(" names {name:?} twice"));
        }
        for key in table.keys() {
            if !matches!(key.as_str(), "name" | "expr" | "message") {
                return Err(format!(
                    " {name:?} has unknown key {key:?} — expected name, expr and optionally message"
                ));
            }
        }
        let expr = match table.get("expr") {
            Some(Json::String(s)) if !s.trim().is_empty() => s.clone(),
            _ => return Err(format!(" {name:?} needs `expr`, a non-empty JS expression")),
        };
        let message = match table.get("message") {
            None => None,
            Some(Json::String(s)) if !s.trim().is_empty() => Some(s.clone()),
            Some(_) => return Err(format!(" {name:?}: `message` must be a non-empty string")),
        };
        out.push(CheckDef { name, expr, message });
    }
    Ok(out)
}

/// The key of a contract document that holds its checks — a sibling of the
/// schema's keywords, not one of them (`contracts.md` "Checks").
const CHECKS_KEY: &str = "checks";

/// Split a contract document into the JSON Schema it holds and its checks.
/// The document's `checks` key is taken out, so what is left is plain
/// Draft-07.
pub fn split_document(doc: &Json) -> std::result::Result<(Json, Vec<CheckDef>), String> {
    let mut schema = doc.clone();
    let checks = match schema.as_object_mut().and_then(|o| o.remove(CHECKS_KEY)) {
        None => Vec::new(),
        Some(raw) => parse_checks(&raw).map_err(|why| format!("checks{why}"))?,
    };
    Ok((schema, checks))
}

struct Compiled {
    contract: Option<String>,
    def: CheckDef,
    handle: SnippetHandle,
}

/// A list of checks compiled into one [`Engine`] — a sheet's effective checks,
/// or a consumer document's. Runs in the order added.
#[derive(Default)]
pub struct CompiledChecks {
    checks: Vec<Compiled>,
}

impl CompiledChecks {
    /// Compile `defs` into `engine`, attributed to `contract` when a contract
    /// carries them. `Err` is the reason, naming the check.
    pub fn add(
        &mut self,
        defs: &[CheckDef],
        contract: Option<&str>,
        engine: &mut Engine,
    ) -> std::result::Result<(), String> {
        for def in defs {
            let handle = engine.compile(&record_expression(&def.expr)).map_err(|e| {
                format!(
                    "check {:?} {}",
                    def.name,
                    e.message().trim_start_matches("embedded snippet ")
                )
            })?;
            self.checks.push(Compiled {
                contract: contract.map(str::to_string),
                def: def.clone(),
                handle,
            });
        }
        Ok(())
    }

    /// [`Self::add`] for checks standing alone (the standalone validate entry
    /// points): parsed from `raw`, any defect [`Error::ConfigInvalid`].
    pub fn from_list(raw: &Value, engine: &mut Engine) -> Result<Self> {
        let invalid = |why: String| Error::ConfigInvalid { message: why };
        let defs = parse_checks(&crate::validation::value_to_json(raw))
            .map_err(|why| invalid(format!("checks{why}")))?;
        let mut out = CompiledChecks::default();
        out.add(&defs, None, engine).map_err(invalid)?;
        Ok(out)
    }

    pub fn is_empty(&self) -> bool {
        self.checks.is_empty()
    }

    /// Run every check on `record` and return an issue per failure. `engine`
    /// must be the one the checks were compiled into. A result is read as a
    /// boolean the way a `$pred` filter's is (ECMAScript `ToBoolean`); a throw
    /// is a failure carrying the thrown message.
    pub fn run(&self, record: &Value, engine: &mut Engine) -> Vec<ValidationIssue> {
        let mut issues = Vec::new();
        for check in &self.checks {
            let message = match engine.call(check.handle, std::slice::from_ref(record)) {
                Ok(result) if result.to_boolean() => continue,
                Ok(_) => check.def.failure_message(),
                Err(SnippetError::UndefinedReference(m) | SnippetError::Other(m)) => {
                    format!("{} (the check threw {m})", check.def.failure_message())
                }
            };
            issues.push(ValidationIssue {
                path: Vec::new(),
                message,
                source: IssueSource::Check,
                schema_path: None,
                code: Some(check.def.name.clone()),
                contract: check.contract.clone(),
                record: None,
                reference: None,
                unique: None,
            });
        }
        issues
    }
}

/// The [`Error::ValidationFailed`] for a record's issues, all from one layer.
pub(crate) fn validation_error(issues: Vec<ValidationIssue>) -> Error {
    let message = if issues.iter().any(|i| i.source == IssueSource::Check) {
        "record failed its checks"
    } else {
        "record failed JSON Schema validation"
    };
    Error::ValidationFailed {
        message: message.into(),
        issues,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::canonical::parse;

    fn list(toml: &str) -> Value {
        let Value::Table(mut t) = parse(toml).unwrap() else {
            unreachable!()
        };
        t.shift_remove("checks").unwrap()
    }

    fn run(expr: &str, record: &str) -> Vec<ValidationIssue> {
        let mut engine = Engine::new().unwrap();
        let mut checks = CompiledChecks::default();
        let def = CheckDef {
            name: "c".into(),
            expr: expr.into(),
            message: Some("must hold".into()),
        };
        checks.add(&[def], None, &mut engine).unwrap();
        checks.run(&parse(record).unwrap(), &mut engine)
    }

    #[test]
    fn a_relation_between_fields_passes_and_fails() {
        let expr = "lines.reduce((s, l) => s + l.amount, 0) === 0";
        assert!(run(expr, "lines = [{ amount = 5 }, { amount = -5 }]\n").is_empty());
        let issues = run(expr, "lines = [{ amount = 5 }, { amount = -4 }]\n");
        assert_eq!(issues.len(), 1);
        let i = &issues[0];
        assert_eq!(i.source.as_str(), "check");
        assert_eq!(i.code.as_deref(), Some("c"));
        assert_eq!(i.message, "must hold");
        assert!(i.path.is_empty() && i.contract.is_none() && i.schema_path.is_none());
    }

    #[test]
    fn the_result_is_read_as_a_boolean() {
        for truthy in ["true", "1", "'x'", "[]", "record"] {
            assert!(run(truthy, "a = 1\n").is_empty(), "{truthy}");
        }
        for falsy in ["false", "0", "NaN", "''", "null", "undefined"] {
            assert_eq!(run(falsy, "a = 1\n").len(), 1, "{falsy}");
        }
    }

    #[test]
    fn a_throw_is_a_failure_with_the_thrown_message() {
        let i = &run("ends >= starts", "starts = 1\n")[0];
        assert_eq!(
            i.message,
            "must hold (the check threw ReferenceError: ends is not defined)"
        );
        assert!(run("typeof ends === 'undefined' || ends >= starts", "starts = 1\n").is_empty());
        assert!(run("record.ends === undefined", "starts = 1\n").is_empty());
        // The determinism rule: the clock is denied, so the check fails.
        let i = &run("at < Date.now()", "at = 1\n")[0];
        assert!(i.message.contains("Date.now() is not available"), "{}", i.message);
    }

    #[test]
    fn a_check_cannot_change_the_record_or_the_next_check() {
        let mut engine = Engine::new().unwrap();
        let mut checks = CompiledChecks::default();
        let def = |name: &str, expr: &str| CheckDef {
            name: name.into(),
            expr: expr.into(),
            message: None,
        };
        checks
            .add(&[def("mutates", "(record.a = 2)"), def("sees", "a === 1")], None, &mut engine)
            .unwrap();
        assert!(checks.run(&parse("a = 1\n").unwrap(), &mut engine).is_empty());
    }

    #[test]
    fn malformed_lists_name_the_problem() {
        for (toml, want) in [
            ("checks = 'x'\n", " must be an array of tables"),
            ("checks = ['x']\n", "[0] must be a table"),
            ("checks = [{ expr = 'true' }]\n", "[0].name is required"),
            ("checks = [{ name = '1a', expr = 'true' }]\n", "is not a check name"),
            ("checks = [{ name = 'a b', expr = 'true' }]\n", "is not a check name"),
            ("checks = [{ name = 'a' }]\n", "needs `expr`"),
            ("checks = [{ name = 'a', expr = ' ' }]\n", "needs `expr`"),
            ("checks = [{ name = 'a', expr = 1 }]\n", "needs `expr`"),
            ("checks = [{ name = 'a', expr = 'true', message = '' }]\n", "`message` must be"),
            ("checks = [{ name = 'a', expr = 'true', level = 'warn' }]\n", "unknown key \"level\""),
            (
                "checks = [{ name = 'a', expr = 'true' }, { name = 'a', expr = 'false' }]\n",
                "names \"a\" twice",
            ),
        ] {
            let mut engine = Engine::new().unwrap();
            let err = CompiledChecks::from_list(&list(toml), &mut engine).err().expect(toml);
            assert_eq!(err.code(), "config_invalid", "{toml}");
            assert!(err.message().contains(want), "{toml}: {}", err.message());
        }
    }

    #[test]
    fn an_expression_that_does_not_compile_names_its_check() {
        let mut engine = Engine::new().unwrap();
        for expr in ["a ===", "return true", "a; b"] {
            let raw = list(&format!("checks = [{{ name = 'broken', expr = '{expr}' }}]\n"));
            let err = CompiledChecks::from_list(&raw, &mut engine).err().expect(expr);
            assert!(
                err.message().starts_with("check \"broken\" failed to compile"),
                "{}",
                err.message()
            );
        }
    }

    #[test]
    fn a_document_splits_into_plain_schema_and_checks() {
        let doc = serde_json::json!({
            "$id": "https://example.com/c/v1", "type": "object",
            "checks": [{ "name": "a", "expr": "true" }],
            "properties": { "checks": { "type": "array" } }
        });
        let (schema, checks) = split_document(&doc).unwrap();
        assert!(schema.get("checks").is_none());
        assert!(schema["properties"].get("checks").is_some(), "a property of that name stays");
        assert_eq!(checks.len(), 1);
    }
}
