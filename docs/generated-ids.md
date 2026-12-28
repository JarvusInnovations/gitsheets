# Generated ids

Declare `generate` on a field and gitsheets fills it when you create a record without one:

```toml
# .gitsheets/notes.toml
[gitsheet]
root = 'notes'
path = '${{ id }}'

[gitsheet.fields.id]
generate = "microid"          # or "ulid"

[gitsheet.schema]
type = 'object'
required = ['id', 'title']

[gitsheet.schema.properties.id]
type = 'string'
```

```typescript
const { path, record } = await notes.upsert({ title: 'Buy paint' });
// path   → '3g1rkm8f'
// record → { id: '3g1rkm8f', title: 'Buy paint' }

await notes.upsert({ ...record, title: 'Buy primer' }); // an update: same id
```

The id is stored in the record like any other value, and nothing recomputes it.

## Which kind

| Kind | Looks like | Use it for |
| --- | --- | --- |
| `ulid` | 26 characters: milliseconds, then 80 random bits | Records created independently on many branches or machines, or in volume |
| `microid` | 8 characters: the minute, then 15 random bits | Short ids people read and type, in a sheet that gains a few records a minute |

Both are lowercase and sort by creation time. A `microid` has 32,768 values per minute.

## When a value is made

Only when the write **creates** a record and the field is **missing**: absent, `null`, `undefined`, or `""`. A value you supply is kept. An update never generates, so a full-replace `upsert` that leaves the id out of an existing record does not get a new one.

The field is filled first, before validation and path rendering. Keep it in `required`: your schema, [checks](checks.md) and Standard Schema validator all see the finished record. With a TypeScript validator, make the field optional on the input type and required on the output type.

The field must be able to hold a string. An unknown kind, or a schema that gives the field another type, is `ConfigError(config_invalid)` when the sheet opens.

## Clashes

In one tree, a new record never overwrites another: if the path is taken, gitsheets draws again. After 128 tries it throws `TransactionError(id_generation_failed)` and writes nothing. For a `microid` that means the minute is almost used up; try again in the next one.

Two branches can still pick the same `microid`. That is a merge conflict on the record, not a lost one. Choose `ulid` where branches create records independently.

## Knowing the id before writing

`willChange`, `pathForRecord` and `normalizeRecord` never generate: they answer for the record you pass. To get ids without writing, ask for them:

```typescript
const filled = await notes.generateFields([{ title: 'A' }, { title: 'B' }]);
// [{ record: { id: '…', title: 'A' }, generated: { id: '…' } }, …]

await repo.transact({ message: 'import' }, async (tx) => {
  for (const { record } of filled) await tx.sheet('notes').upsert(record);
});
```

If another write takes one of those paths first, `upsert` throws `id_generation_failed` instead of replacing it.

## Retrying

A create without an id is not idempotent: sending it twice makes two records. If a retry must be safe, supply the id yourself, or call `generateFields` once and retry the filled record.

## From the CLIs, HTTP and Python

- `gitsheets upsert notes '{"title":"Buy paint"}'` prints the new path.
- `gitsheets-axi upsert` adds `generated` to its output.
- The [HTTP API](https://github.com/JarvusInnovations/gitsheets/blob/develop/packages/gitsheets-api/README.md) returns `generated` on each change that was given an id.
- In Python, `tx.upsert(...)` returns `{"path", "blob_hash", "record"}`.

## See also

- [`specs/behaviors/generated-ids.md`](https://github.com/JarvusInnovations/gitsheets/blob/develop/specs/behaviors/generated-ids.md) — authoritative spec
- [Path templates](path-templates.md)
