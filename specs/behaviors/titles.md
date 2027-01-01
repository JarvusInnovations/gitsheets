# Behavior: Record Titles

## Rule

Every record has a **title**: what to call it when showing it to a person. A sheet may say how to make one with a `title` template beside `path`; a record it gives no title is called by its heading, and failing that by its key.

A title is a **label, never a key**. Two records may share one, no lookup takes one, and nothing finds a record by it.

## Applies To

- `.gitsheets/<sheet>.toml`: `[gitsheet].title`
- [api/sheet.md](../api/sheet.md): `titleOf`, `titleFields`, `titles`
- [api/errors.md](../api/errors.md): `ValidationIssue.title`, and messages that name a record
- [api/cli.md](../api/cli.md) and [api/axi.md](../api/axi.md)
- the `gitsheets/title` entry of the npm package

## Declaration

```toml
[gitsheet]
root = "staff"
path = "${{ slug }}"
title = "${{ last_name }}, ${{ first_name }}"
```

`title` has the grammar of `path` ([path-templates.md § Syntax](path-templates.md#syntax)): the same parser compiles it, and the same evaluator, in the same deterministic realm, renders its field references, date buckets and expressions. Whatever renders in one renders to the same text in the other. That includes the rules that come from a path: a `/` separates components, so the template may not hold two in a row or be only slashes, slashes at either end are dropped, and a date bucket stands alone between slashes.

It is not [`[gitsheet.format].title`](content-types.md#title-from-h1), which names the record *field* a markdown body's first heading is copied to. A sheet may have both.

### Config errors

Each is `ConfigError` (`config_invalid`) when the sheet is opened, naming the config file and `gitsheet.title`:

- a `title` that is not a string, or is empty;
- a template that does not parse: an unclosed `${{`, an expression that is not JavaScript, an unknown date-bucket format;
- a *static* field the sheet's schema does not declare. As for `path` ([§ Template fields must be schema-required](path-templates.md#template-fields-must-be-schema-required)), static fields are plain and recursive references and a bucket's base field, expressions are exempt, and a sheet with no schema and no contracts is not checked. The bar is lower, since a record without the field still has a title: the field must be *known*, which is to be in a top-level `properties` or `required` of the local schema or of a declared contract, or to be the sheet's body field or `[gitsheet.format].title` field.

## Which title a record has

The first of these that gives text:

1. **`template`**: the `title` template, when the sheet declares one.
2. **`heading`**: on a [content-typed](content-types.md) sheet, the level-one heading the body *opens* with: its first line that is not blank, when that is `# <text>`. A heading further down is a section, not the record's name.
3. **`key`**: the record's key, which is its path as `path` renders it.

A title always says which of the three gave it.

**The template gives no text** when it renders to nothing but white space, or does not render at all: a field it names is absent or has no text form, or an expression throws. All of these fall to the next source, where `path` would fail the write. A title must never be the reason a record cannot be read or listed. One missing field is enough: `${{ last_name }}, ${{ first_name }}` on a record with no `first_name` gives no title, rather than one that ends in a comma. A template that should cope says so in an expression: `${{ typeof first_name === 'string' ? last_name + ', ' + first_name : last_name }}`.

**The text** is trimmed, and a line break inside it, with the blanks around it, becomes one space: a title is one line. No character is refused. A title may hold the `:` or `?` that [no path may](path-templates.md#invalid-characters), and a field whose value holds a `/` is fine.

A title is a **pure function of the record and the sheet's config**. It consults no other record, and the same inputs give the same title on every host and in every binding.

## The fields a title names

The library lists the record fields the `title` template names, in template order and without repeats, so that an editor can keep those columns in view. It is empty for a sheet with no `title`.

Field and bucket references are exact. Inside an expression the list is a scan for identifiers, as it is for `path`, except that words inside quoted strings are left out, since titles are where expressions quote text. It may still list a name that is no field, such as an arrow function's parameter; a consumer keeps the ones that are columns it has.

## The title index

`sheet.titles()` gives every record's title by key. It is kept as the sheet's [other indexes](indexing.md) are: in the process's memory, per `Sheet` handle, built at first use.

- **Valid for** the read tree it was built from and the config it was built with. Asking again with neither changed does no work.
- **When the tree moves** (the handle's own commit, or a [refresh](freshness.md)), the next call lists the sheet again, but reads only the record blobs it has not seen. Titles are kept by **blob hash**, so a commit that changes one record costs one record read. This is the one respect in which it does better than a `defineIndex` index, whose opaque key function forces a full rebuild.
- **When the config changes**, everything is made again. The config's own blob hash decides this, so a change to any part of it counts.
- **On a transaction-bound sheet** the tree moves with every write, so every call lists the sheet again, and blobs already seen are still not read.
- **On a rollup sheet** records are read through their source and may be no stored blob, so nothing is kept.
- A sheet with neither a `title` nor a body can only have keys for titles, and no record is read.

It is not stored in the repository, for the reasons [no index is](indexing.md#persisted-indices). Since a title depends only on two blobs, a stored one would be simple: a map from record blob hash to title under the config's blob hash, where nothing is ever invalid and only what the sheet no longer holds needs dropping. It would need a place that is not the data tree, such as a file under the git directory, and a rule for pruning.

## In messages

A message that names a record gives its title after its key, when the title is not just the key again: `staff/ihollow (Hollowbrook, Ines): phone: must match pattern`. The key always comes first and as before, so what took the key from a message still can.

- **Validation issues** carry it as data: `title` beside `record` ([api/errors.md](../api/errors.md#validationissue)), absent when the key is all there is. This covers `checkRecords`, unresolved references, refused attachments and contract conformance reports.
- **Merge conflicts** in a record carry `title` too: our version's, or theirs where ours is deleted.
- **A unique-index conflict** names the record that holds the key with its title. `conflictingPaths` stays paths.

An issue from a single write names no record, since the caller holds it, and so has no title.

Making a title for a message never replaces the error: if it cannot be made, the message has the key alone.

## Where titles show

Output that a program reads gains a field or needs a flag; no existing field changes.

- **`git sheet`**: `query --title` and `read --title` add `_title` to each record. It is a flag because their output feeds back into `upsert`.
- **`gitsheets-axi`**: `query` adds a `_title` column, `read` a `_title` field, `diff` a `title` column, and the single-record results of `upsert`, `patch` and `delete` a `title`, each only where some record shown has a title besides its key. Exports stay verbatim. `sheets view` shows the template and its fields.

## In a browser

An editor titles a record that is not committed yet with the library's own code, from an entry that needs no Node:

```typescript
import { createTitler } from 'gitsheets/title';

const titler = await createTitler({ path: '${{ slug }}', title: '${{ last_name }}, ${{ first_name }}' });
titler.fields;                                             // ['last_name', 'first_name']
titler.titleOf({ slug: 'ihollow', last_name: 'Hollowbrook', first_name: 'Ines' });
// { title: 'Hollowbrook, Ines', source: 'template' }
```

- `createTitler(config, { wasm? })` takes the parts of a [`SheetConfig`](../api/conventions.md) a title comes from: `path`, `title`, and `format.body`. It throws the `ConfigError` and `PathTemplateError` opening the sheet would for a template that does not parse. It has no schema, so it cannot check field names.
- `titleOf(record, key?)` is synchronous. `key` is where the record is stored; without it, a title that falls to the key renders `path`, and throws `PathTemplateError` as `pathForRecord` does when that cannot render.
- The record crosses under the [marshalling rules](normalization.md#null--undefined-handling) of a write.

The evaluator is the core itself, compiled to WebAssembly from `gitsheets-core` without its repository half (the `gitsheets-wasm` crate), so there is no second implementation of the template language to drift from the first. The price is the size of a JavaScript engine: about 3 MB, or under 1 MB compressed. The module asks nothing of the page, neither clock nor randomness. By default it is fetched from beside the entry's own file with `new URL('./gitsheets-title.wasm', import.meta.url)`, which bundlers recognise. `wasm` passes the bytes or a compiled module instead, for a host that loads it another way, and for Node, whose `fetch` reads no files.

The npm package's `.` entry still needs Node.

## Not here

- Column order, widths, pinned columns and any other layout. Those are presentation, and if they are ever shared they belong in a file the library ignores.
- **A reference field shown by the referenced record's title.** A later consumer of this behavior: a [reference](references.md) already resolves to a record, and that record has a title. Nothing reads titles through references yet.

## Principles

**Inherited:**

- [Records carry their own path](../principles.md#records-carry-their-own-path): a title, like a path, is a function of the stored record alone.

**Local:**

- **A label never fails a read.** `path` decides where bytes go, so it must refuse what it cannot render. A title only names a record to a person, so it always has something to fall back on.

## Coordinates with

- [path-templates.md](path-templates.md): the grammar and the evaluator
- [content-types.md](content-types.md): bodies, and `[gitsheet.format].title`
- [indexing.md](indexing.md), [freshness.md](freshness.md)
- [distribution.md](distribution.md): how the WebAssembly module ships
- [GitHub #446](https://github.com/JarvusInnovations/gitsheets/issues/446)
