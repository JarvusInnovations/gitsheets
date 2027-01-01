# Record titles

`path` says where a record lives. `title` says what to call it when a person is looking: in a list, a diff, an error message, an editor.

```toml
[gitsheet]
root = "staff"
path = "${{ slug }}"
title = "${{ last_name }}, ${{ first_name }}"
```

It takes the same syntax as [`path`](path-templates.md): field references, [date buckets](path-templates.md#date-buckets) and expressions. A title is only a label. It need not be unique, and nothing looks a record up by it.

## Which title a record gets

The first of these that gives some text:

1. The `title` template. It gives none when it renders blank or cannot render, for example when a record lacks a field it names or has an empty string there.
2. On a [markdown sheet](recipes/markdown-cms.md), the `# heading` the body opens with, on its first line of text.
3. The record's key.

So `title` is optional, and a markdown sheet often needs none. A record that is missing a name still has a title, and is never refused for it. To cope with an optional field instead of falling back, use an expression:

```toml
title = "${{ typeof first_name === 'string' ? last_name + ', ' + first_name : last_name }}"
```

A title is always one line: line breaks and other control characters become spaces. The syntax is `path`'s throughout, so a `/` separates parts and a template may not hold `//`.

A bare date field has no text form, in a title as in a path: use a bucket (`${{ day: YYYY/MM/DD }}`) or an expression (`${{ day.toISOString().slice(0, 10) }}`).

If the sheet has a schema, a plain field the template names must be one the schema declares, so a misspelled name fails when the sheet opens. Unlike a `path` field it need not be `required`.

Before titles existed, a `title` key under `[gitsheet]` was ignored. If a config of yours has one from then, it is now read as a template: a sheet does not open when it does not parse or names an unknown field, so check for it when you upgrade.

`[gitsheet.format].title` is something else: the field a markdown body's first heading is [copied into](recipes/markdown-cms.md).

## Reading titles

```typescript
await staff.titleOf(record);      // { title: 'Hollowbrook, Ines', source: 'template' }
await staff.titleFields();        // ['last_name', 'first_name']
const titles = await staff.titles();   // every record's title, by key
titles.get('ihollow')?.title;
```

`source` is `template`, `heading` or `key`. `titles()` is an index like the ones you [define](recipes/secondary-indices.md): built on first use, kept in memory, and brought up to date after a commit by reading only the records that changed.

On the command line:

```bash
git sheet query staff --title        # adds _title to each record
git sheet read staff ihollow --title
```

Titles show only when you ask. Every `git sheet` command that names a record in a line of text takes `--title` too, and gives the title after the key:

```console
$ git sheet check staff --title
ihollow (Hollowbrook, Ines): phone: "555" does not match "^[0-9]{4}$"
```

`gitsheets-axi` has the same flag on `query`, `read`, `diff`, `check`, `contracts verify`, `reconcile`, `upsert`, `patch` and `delete`. A record with a field of its own named `_title` keeps it.

In code, a `ValidationIssue` that has a `record` may have a `title` beside it, and so may a merge conflict. The `message` never holds a title: show the field, or leave it out where a reader may not see the record.

## In a browser

An editor can title a record before it is saved, with the same code a commit uses:

```typescript
import { createTitler } from 'gitsheets/title';

const titler = await createTitler(config);   // { path, title?, format?: { body? } }
titler.fields;                               // columns worth keeping in view
titler.titleOf(draft);                       // synchronous
```

This entry needs nothing from Node. It loads the library's template engine as a WebAssembly file of about 3 MB (under 1 MB compressed), so load it when the editor opens, not on every page. Bundlers such as Vite pick the file up by themselves. Anywhere else, and in Node, pass it:

```typescript
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const file = new URL('./gitsheets-title.wasm', import.meta.resolve('gitsheets/title'));
const titler = await createTitler(config, { wasm: await readFile(fileURLToPath(file)) });
```

Full rules: [`specs/behaviors/titles.md`](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/behaviors/titles.md).
