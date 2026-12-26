---
status: accepted
date: 2026-12-20
supersedes: []
superseded_by:
governs:
  - specs/behaviors/attachments.md
---

# 0003: Determine an attachment's type by its extension, checked against its leading bytes

## Question

When a sheet's attachment policy limits types, how does the library decide what type an attachment is?

## Constraints

- The served `Content-Type` comes from the name's extension, as the attachments spec already infers `mimeType`.
- The policy table is shared with the HTTP API, so one table must mean the same to both.

## Options

### A: The extension decides; the leading bytes are a check

- **Buys:** The type the library enforces is the type that will be served. A PNG named `.jpg` is refused, never re-typed.
- **Costs:** A file must be named correctly to be accepted.

### B: Sniff the bytes and ignore the extension

- **Buys:** The type follows the content whatever the name says.
- **Costs:** The enforced type could disagree with the `Content-Type` served from the extension.

## Choice

A. The served `Content-Type` comes from the extension, so the extension and the enforced type must agree; the signature check catches a file whose bytes contradict its name.

- B lost because the served type comes from the extension, so the two must agree.

Consequence: the core carries its own three-row type table with signatures, separate from the TypeScript `MIME_BY_EXT` map, which stays iterator sugar. A sniffing type detector stays out of scope.

Decided by the project owner. This record was written after the fact, on 2026-12-25, from `plans/attachment-policy-core.md` (Approach, "Type determination (decision)") and pull request #407.

## Revisit if

- The served `Content-Type` stops being derived from the extension.
