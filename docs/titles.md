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

An editor can title a record before it is saved:

```typescript
import { createTitler } from 'gitsheets/title';

const titler = await createTitler(config);   // { path, title?, format?: { body? } }
titler.fields;                               // columns worth keeping in view
titler.titleOf(draft);                       // synchronous
```

It is plain JavaScript and needs nothing from Node. It gives the title the record will have once saved; the saved record's title, from the library, is the one that counts.

`createTitler` runs no code from the sheet. That covers fields, nested fields (`${{ address.city }}`) and date buckets. When the template has any other expression, `titler.needsSandbox` is `true`, and `titleOf` gives the heading or the key with `pending: true`. For those, use the sandboxed titler:

```typescript
import { createSandboxedTitler } from 'gitsheets/title';

const titler = await createSandboxedTitler(config, { timeoutMs: 250 });
await titler.titleOf(draft);
await titler.titlesOf(drafts.map((record) => ({ record, key: record.slug })));
titler.dispose();                            // when the editor closes
```

It runs the expressions in a worker inside a hidden frame that has no access to your page or to the network. An expression that runs longer than `timeoutMs` is stopped, and that record gets its heading or key with `reason: 'timeout'`.

**If your page has a content security policy**, `createTitler` needs nothing from it. For the sandboxed titler, serve its frame yourself, so that your own pages never have to allow `unsafe-eval`:

```typescript
import { SANDBOX_FRAME_HTML } from 'gitsheets/title';
// Serve SANDBOX_FRAME_HTML as text/html at /title-sandbox.html, without your
// page's policy on that response, and allow frame-src 'self' on the page.

await createSandboxedTitler(config, { frameUrl: '/title-sandbox.html' });
```

Without `frameUrl` the frame is made from a string and your page's policy applies to it: that takes `script-src` with the exported `FRAME_SCRIPT_HASH` and `'unsafe-eval'`, and `worker-src blob:`.

In Node the same import asks the library's own engine, so expressions need no sandbox and `needsSandbox` is always `false`.

The browser's engine is not the library's, so a rare expression can differ: one that uses a very new built-in, or a Unicode detail. [The known differences](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/behaviors/titles.md#parity) are in the spec.

Full rules: [`specs/behaviors/titles.md`](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/behaviors/titles.md).
