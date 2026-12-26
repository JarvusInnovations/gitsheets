---
status: accepted
date: 2026-07-11
supersedes: []
superseded_by:
governs:
  - specs/behaviors/path-templates.md
---

# 0004: Declare date buckets inside the path template, not on the field

## Question

Where does a sheet say that records are partitioned into directories by a date field (`2026/03/09/my-post.toml`)?

## Constraints

- Before this, the only way was a JS expression in the template, a form that invited host-timezone-dependent paths (`getFullYear()`).
- One bucket expands into several directory levels.
- Inside `${{ }}`, content like `publishedAt: YYYY/MM` had never rendered for anyone, so that syntax space was free to claim.

## Options

### A: A bucket reference in the template, `${{ publishedAt: YYYY/MM/DD }}`

- **Buys:** The path template tells the whole story of the tree layout; a reader of `path` sees the shape of the tree. Claims only dead syntax, so no working config breaks.
- **Costs:** A new grammar form inside `${{ }}`, recognized before the expression fallback.

### B: A field-level declaration, `[gitsheet.fields.<name>] bucket = 'YYYY/MM/DD'`

- **Buys:** The template references the field plainly.
- **Costs:** One plain-looking reference silently expands to three directory levels through a side declaration, which hurts readability.

### C: Keep only the JS-expression form

- **Buys:** Nothing new to build.
- **Costs:** Hard to read and easy to get wrong, and open to the host-timezone bug class.

## Choice

A. The path template should tell the whole story of the tree layout.

- B lost because a side declaration that turns one plain reference into several levels hurts readability.
- C lost to the timezone bug class and its ergonomics; it stays as the escape hatch for needs beyond the closed set of formats.

Consequences: the format is a closed enum (`YYYY`, `YYYY/MM`, `YYYY/MM/DD`, `YYYY/WW`), anything else is `config_invalid` at sheet open; rendering is always UTC; a bucket must stand alone in its segment. The declarative form is what later made range-pruned queries possible. Why an enum rather than a format language: reason not recorded.

Decided by the project owner. This record was written after the fact, on 2026-12-25, from `specs/behaviors/path-templates.md` § Date-bucket references (including "Rejected alternative: a field-level `bucket` declaration"), `plans/date-bucket-path-keys.md` and pull request #253.

## Revisit if

- Partitioning needs a format the closed set cannot express often enough that the expression escape hatch becomes the common path.
