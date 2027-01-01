//! Record titles: what to call a record when showing it to a person.
//!
//! Per [`specs/behaviors/titles.md`](../../../specs/behaviors/titles.md). A
//! title is a label, never a key: it is not unique and nothing locates a
//! record by it. It comes from the first source that gives text:
//!
//! 1. the sheet's `title` template, a path [`Template`] rendered as a label
//!    ([`Template::render_label`]);
//! 2. for a content-typed record, the level-one heading its body opens with;
//! 3. the record's key.
//!
//! A pure function of the record and the sheet config. The npm package's
//! `gitsheets/title` entry mirrors this rule in JavaScript for browsers
//! (`packages/gitsheets/src/title/`): a change here needs its twin there, and
//! the parity table in `test-helpers/title-parity.ts` holds the two together.

use crate::engine::Engine;
use crate::error::{Error, Result};
use crate::path_template::Template;
use crate::value::Value;

/// Which source a title came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TitleSource {
    Template,
    Heading,
    Key,
}

impl TitleSource {
    /// The wire string every binding uses.
    pub fn as_str(self) -> &'static str {
        match self {
            TitleSource::Template => "template",
            TitleSource::Heading => "heading",
            TitleSource::Key => "key",
        }
    }
}

/// A record's title and where it came from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Title {
    pub text: String,
    pub source: TitleSource,
}

/// Compile a sheet's `title` template. It has `path`'s grammar; every failure
/// is a config error, since a title is only ever read from the config.
pub fn compile_title(source: &str, engine: &mut Engine) -> Result<Template> {
    Template::compile(source, engine).map_err(|e| Error::ConfigInvalid {
        message: format!("gitsheet.title: {}", e.message()),
    })
}

/// The title the record's own content gives: the template's, else the
/// heading's. `None` when it gives neither, and the key stands in.
pub fn content_title(
    template: Option<&Template>,
    body_field: Option<&str>,
    record: &Value,
    engine: &mut Engine,
) -> Option<Title> {
    if let Some(text) = template.and_then(|t| t.render_label(record, engine)).and_then(|t| one_line(&t)) {
        return Some(Title { text, source: TitleSource::Template });
    }
    let Value::Table(fields) = record else { return None };
    let Some(Value::String(body)) = body_field.and_then(|f| fields.get(f)) else { return None };
    let text = opening_heading(body).and_then(one_line)?;
    Some(Title { text, source: TitleSource::Heading })
}

/// The title to give beside `key` where the key is already shown: `None` when
/// the content gives none, or one that only repeats the key.
pub fn title_beside(
    template: Option<&Template>,
    body_field: Option<&str>,
    record: &Value,
    key: &str,
    engine: &mut Engine,
) -> Option<String> {
    content_title(template, body_field, record, engine)
        .map(|t| t.text)
        .filter(|text| text != key)
}

/// The title of `record`, which is stored (or would be) at `key`.
pub fn title_of(
    template: Option<&Template>,
    body_field: Option<&str>,
    record: &Value,
    key: &str,
    engine: &mut Engine,
) -> Title {
    content_title(template, body_field, record, engine).unwrap_or_else(|| Title {
        text: key.to_string(),
        source: TitleSource::Key,
    })
}

/// The level-one heading `body` opens with: its first non-blank line, when
/// that is `# <text>` from the first column, less a closing run of `#`. The
/// same heading form the codec reads (`codec::extract_first_h1`), which finds
/// one anywhere in the body. Any other opening line, whatever a Markdown
/// renderer makes of it, is no heading here.
pub fn opening_heading(body: &str) -> Option<&str> {
    let line = body.lines().find(|l| !l.trim().is_empty())?;
    let text = line.strip_prefix("# ")?.trim();
    // `# Title ##` is closed; the `#` of `# C#` is text.
    let open = text.trim_end_matches('#');
    let text = if open.is_empty() || open.ends_with([' ', '\t']) { open.trim_end() } else { text };
    (!text.is_empty()).then_some(text)
}

/// `text` as one line that is safe to print: each control character, line
/// breaks and terminal escapes among them, and the blanks around it become one
/// space, and the ends are trimmed. `None` when nothing is left.
fn one_line(text: &str) -> Option<String> {
    let parts: Vec<&str> = text
        .split(|c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    (!parts.is_empty()).then(|| parts.join(" "))
}

/// A sheet's title rule on its own, without the sheet: what titles a record
/// that is in no repository.
pub struct Titler {
    engine: Engine,
    path: Template,
    title: Option<Template>,
    body_field: Option<String>,
}

impl Titler {
    pub fn compile(path: &str, title: Option<&str>, body_field: Option<&str>) -> Result<Self> {
        let mut engine = Engine::new()?;
        let path = Template::compile(path, &mut engine)?;
        let title = title.map(|t| compile_title(t, &mut engine)).transpose()?;
        Ok(Titler {
            engine,
            path,
            title,
            body_field: body_field.map(str::to_string),
        })
    }

    /// The fields the title template names ([`Template::label_field_names`]);
    /// empty without a template.
    pub fn field_names(&self) -> Vec<String> {
        self.title.as_ref().map(Template::label_field_names).unwrap_or_default()
    }

    /// The title the record's content gives ([`content_title`]).
    pub fn content_title(&mut self, record: &Value) -> Option<Title> {
        content_title(self.title.as_ref(), self.body_field.as_deref(), record, &mut self.engine)
    }

    /// The title to give beside `key` ([`title_beside`]).
    pub fn title_beside(&mut self, record: &Value, key: &str) -> Option<String> {
        title_beside(self.title.as_ref(), self.body_field.as_deref(), record, key, &mut self.engine)
    }

    /// The record's title. `key` is where it is stored; without one the key
    /// is rendered by `path`, and a record that needs its key and cannot
    /// render it fails as `path` does.
    pub fn title_of(&mut self, record: &Value, key: Option<&str>) -> Result<Title> {
        if let Some(title) = self.content_title(record) {
            return Ok(title);
        }
        let text = match key {
            Some(k) => k.to_string(),
            None => self.path.render(record, &mut self.engine)?,
        };
        Ok(Title { text, source: TitleSource::Key })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use indexmap::IndexMap;

    fn rec(pairs: &[(&str, &str)]) -> Value {
        Value::Table(pairs.iter().map(|(k, v)| (k.to_string(), Value::String(v.to_string()))).collect::<IndexMap<_, _>>())
    }

    fn title(template: Option<&str>, body: Option<&str>, record: &Value) -> (String, TitleSource) {
        let t = Titler::compile("${{ slug }}", template, body).unwrap().title_of(record, None).unwrap();
        (t.text, t.source)
    }

    #[test]
    fn the_template_is_first() {
        let r = rec(&[("slug", "ihollow"), ("last", "Hollowbrook"), ("first", "Ines"), ("body", "# Heading\n")]);
        assert_eq!(
            title(Some("${{ last }}, ${{ first }}"), Some("body"), &r),
            ("Hollowbrook, Ines".into(), TitleSource::Template)
        );
    }

    #[test]
    fn a_template_that_gives_no_text_falls_back() {
        let r = rec(&[("slug", "a"), ("name", "  "), ("n", "x"), ("body", "\n\n# The heading  \n\ntext")]);
        for template in ["${{ name }}", "${{ missing }}", "${{ n }} ${{ missing }}", "${{ n.nope.deeper }}", "${{ Date.now() }}"] {
            assert_eq!(title(Some(template), Some("body"), &r), ("The heading".into(), TitleSource::Heading), "{template}");
            assert_eq!(title(Some(template), None, &r), ("a".into(), TitleSource::Key), "{template}");
        }
    }

    #[test]
    fn only_an_opening_level_one_heading_counts() {
        for body in ["Intro\n\n# Later", "## Two", "#NoSpace", "# ", "", "  \n"] {
            assert_eq!(title(None, Some("body"), &rec(&[("slug", "a"), ("body", body)])).1, TitleSource::Key, "{body:?}");
        }
        for body in [" # Indented", "#\tTab", "<!-- note -->\n# After", "import X from 'x'\n\n# After", "Setext\n===", "# ##"] {
            assert_eq!(opening_heading(body), None, "{body:?}");
        }
        assert_eq!(opening_heading("# A\r\n\r\ntext"), Some("A"));
    }

    #[test]
    fn a_heading_loses_its_closing_hashes_and_keeps_its_markup() {
        for (body, text) in [("# A ##", "A"), ("# A #  ", "A"), ("# C#", "C#"), ("# *A* `b`", "*A* `b`"), ("# #1 fan", "#1 fan")] {
            assert_eq!(opening_heading(body), Some(text), "{body:?}");
        }
    }

    #[test]
    fn a_title_may_hold_what_a_path_may_not() {
        let r = rec(&[("slug", "a"), ("q", "Who? What: <where> a/b")]);
        assert_eq!(title(Some("${{ q }} / ${{ slug }}"), None, &r).0, "Who? What: <where> a/b / a");
    }

    #[test]
    fn a_title_is_one_trimmed_line() {
        let r = rec(&[("slug", "a"), ("t", "  one \r\n\n two\n")]);
        assert_eq!(title(Some("${{ t }}"), None, &r).0, "one two");
    }

    #[test]
    fn expressions_and_buckets_are_paths_own() {
        let mut r = rec(&[("slug", "a"), ("t", "loud")]);
        if let Value::Table(m) = &mut r {
            m.insert("day".into(), Value::Datetime("2026-03-09".parse().unwrap()));
        }
        assert_eq!(title(Some("${{ t.toUpperCase() }}!"), None, &r).0, "LOUD!");
        assert_eq!(title(Some("${{ day: YYYY/MM/DD }}"), None, &r).0, "2026/03/09");
        // A bare datetime field renders in neither.
        assert_eq!(title(Some("${{ day }}"), None, &r).1, TitleSource::Key);
    }

    #[test]
    fn the_key_is_given_or_rendered() {
        let mut t = Titler::compile("${{ slug }}", None, None).unwrap();
        assert_eq!(t.title_of(&rec(&[("slug", "a")]), Some("stored/at")).unwrap().text, "stored/at");
        assert_eq!(t.title_of(&rec(&[("slug", "a")]), None).unwrap().text, "a");
        assert_eq!(t.title_of(&rec(&[]), None).unwrap_err().code(), "path_render_failed");
    }

    #[test]
    fn field_names_are_in_template_order_without_string_contents() {
        let t = Titler::compile("${{ slug }}", Some("${{ last }}, ${{ 'Dr. ' + first.trim() }} ${{ last }} ${{ day: YYYY }}"), None);
        // A bucket stands alone in its segment, in a title too.
        assert_eq!(t.err().unwrap().code(), "config_invalid");
        let t = Titler::compile("${{ slug }}", Some("${{ last }}, ${{ 'Dr. ' + first.trim() }} ${{ last }}/${{ day: YYYY }}"), None).unwrap();
        assert_eq!(t.field_names(), ["last", "first", "day"]);
        assert!(Titler::compile("${{ slug }}", None, None).unwrap().field_names().is_empty());
    }

    #[test]
    fn a_title_beside_its_key_must_say_more() {
        let mut t = Titler::compile("${{ slug }}", Some("${{ slug }}"), None).unwrap();
        assert_eq!(t.title_beside(&rec(&[("slug", "a")]), "a"), None);
        assert_eq!(t.title_beside(&rec(&[("slug", "a")]), "b"), Some("a".into()));
    }

    #[test]
    fn control_characters_become_spaces() {
        let r = rec(&[("slug", "a"), ("t", "a\u{1b}[31mb\u{85}c\u{2028}d\u{2029} e\u{b}f\tg\u{7f}")]);
        assert_eq!(title(Some("${{ t }}"), None, &r).0, "a [31mb c d e f g");
        assert_eq!(title(None, Some("t"), &rec(&[("slug", "a"), ("t", "# A\u{1b}]0;x\u{7}B")])).0, "A ]0;x B");
    }

    #[test]
    fn a_blank_field_is_a_missing_one() {
        for first in ["", "  ", "\n", "\u{1b}"] {
            let r = rec(&[("slug", "a"), ("last", "Marsh"), ("first", first)]);
            assert_eq!(title(Some("${{ last }}, ${{ first }}"), None, &r), ("a".into(), TitleSource::Key), "{first:?}");
            // An expression speaks for itself.
            assert_eq!(title(Some("${{ last + first.trim() + '.' }}"), None, &r).1, TitleSource::Template);
        }
    }

    #[test]
    fn field_names_skip_the_text_of_template_literals() {
        for (template, names) in [
            ("${{ `Dr. ${n} of Foo` }}", &["n"][..]),
            ("${{ `a ${ on ? `b ${deep.x}` : 'c' } d` + last }}", &["on", "deep", "last"]),
            ("${{ `${ ({ k: v }).k } words` }}", &["k", "v"]),
            ("${{ name.replace(/'/g, '') + last }}", &["name", "last"]),
            ("${{ name.replace(/`/g, '') + last }}", &["name", "g", "last"]),
        ] {
            assert_eq!(Titler::compile("${{ slug }}", Some(template), None).unwrap().field_names(), names, "{template}");
        }
    }
}
