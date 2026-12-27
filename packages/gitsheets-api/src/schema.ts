// A sheet's JSON Schema as the API reports and reads it: schema files
// (`$ref` to a JSON file in the same tree, specs/behaviors/validation.md
// § Schema files) bundled into one self-contained document, and the fields
// and scalar types the records route reads from it.

import { posix } from 'node:path';

type Json = unknown;
type ReadFile = (treePath: string) => Promise<string | null>;

const DEFS = 'definitions';

function escapePointer(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

function unescapePointer(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function bundleKey(treePath: string): string {
  return `gitsheets:${treePath}`;
}

/**
 * Bundle a `[gitsheet.schema]` table and every schema file it reaches into
 * one document: each file is placed under `definitions["gitsheets:<tree
 * path>"]` and every file `$ref` is rewritten to point there. A schema with
 * no file refs is returned unchanged (a deep copy). `configPath` is the
 * config's tree path, against which the table's own file refs resolve.
 */
export async function bundleSchema(schema: Json, configPath: string, readFile: ReadFile): Promise<Json> {
  const files = new Map<string, Json>();
  const queue: Array<{ path: string; doc: Json }> = [];

  const rewrite = (node: Json, basePath: string, docKey: string | null): Json => {
    if (Array.isArray(node)) return node.map((n) => rewrite(n, basePath, docKey));
    if (node === null || typeof node !== 'object' || node instanceof Date) return node;
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(node as Record<string, Json>)) {
      if (k === '$ref' && typeof v === 'string') {
        out[k] = rewriteRef(v, basePath, docKey);
      } else {
        out[k] = rewrite(v, basePath, docKey);
      }
    }
    return out;
  };

  const rewriteRef = (ref: string, basePath: string, docKey: string | null): string => {
    if (ref.startsWith('#')) {
      if (docKey === null) return ref;
      const pointer = ref.slice(1);
      return `#/${DEFS}/${escapePointer(docKey)}${pointer}`;
    }
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(ref) || ref.startsWith('/')) return ref; // refused at sheet open
    const hash = ref.indexOf('#');
    const filePart = hash === -1 ? ref : ref.slice(0, hash);
    const fragment = hash === -1 ? '' : ref.slice(hash + 1);
    const resolved = posix.normalize(posix.join(posix.dirname(basePath), filePart));
    if (resolved.startsWith('../') || resolved === '..') return ref;
    if (!files.has(resolved)) {
      files.set(resolved, null);
      queue.push({ path: resolved, doc: null });
    }
    return `#/${DEFS}/${escapePointer(bundleKey(resolved))}${fragment}`;
  };

  const root = rewrite(schema, configPath, null);
  while (queue.length > 0) {
    const item = queue.shift()!;
    const text = await readFile(item.path);
    if (text === null) continue; // refused at sheet open; nothing to bundle
    let parsed: Json;
    try {
      parsed = JSON.parse(text) as Json;
    } catch {
      continue;
    }
    files.set(item.path, rewrite(parsed, item.path, bundleKey(item.path)));
  }
  if (files.size === 0 || root === null || typeof root !== 'object' || Array.isArray(root)) return root;
  const rootObj = root as Record<string, Json>;
  const defs: Record<string, Json> = { ...((rootObj[DEFS] as Record<string, Json> | undefined) ?? {}) };
  for (const [path, doc] of files) {
    if (doc !== null) defs[bundleKey(path)] = doc;
  }
  return { ...rootObj, [DEFS]: defs };
}

/** Resolve a local JSON pointer (`#/a/b`) in `doc`. */
function resolvePointer(doc: Json, ref: string): Json {
  if (!ref.startsWith('#')) return undefined;
  const pointer = ref.slice(1);
  if (pointer === '') return doc;
  let node: Json = doc;
  for (const raw of pointer.split('/').slice(1)) {
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string, Json>)[unescapePointer(decodeURIComponent(raw))];
  }
  return node;
}

/** Follow a chain of local `$ref`s from `node` (Draft 7: `$ref` replaces its siblings). */
function deref(doc: Json, node: Json): Json {
  let current = node;
  for (let i = 0; i < 32; i++) {
    if (current === null || typeof current !== 'object') return current;
    const ref = (current as Record<string, Json>)['$ref'];
    if (typeof ref !== 'string') return current;
    current = resolvePointer(doc, ref);
  }
  return current;
}

export type ScalarType = 'integer' | 'number' | 'boolean' | 'string' | null;

/** Rewrite every local `$ref` (`#...`) in `node` to point under `definitions[key]`. */
function rehome(node: Json, key: string): Json {
  if (Array.isArray(node)) return node.map((n) => rehome(n, key));
  if (node === null || typeof node !== 'object' || node instanceof Date) return node;
  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(node as Record<string, Json>)) {
    out[k] = k === '$ref' && typeof v === 'string' && v.startsWith('#') ? `#/${DEFS}/${escapePointer(key)}${v.slice(1)}` : rehome(v, key);
  }
  return out;
}

/**
 * A sheet's effective schema (specs/behaviors/contracts.md § Composition:
 * `allOf: [contract 1, …, contract N, [gitsheet.schema]]`) as one
 * self-contained document. Each contract document is placed under
 * `definitions["gitsheets:contract:<name>"]` with its own `$id` and
 * `$schema` dropped (so its local `$ref`s resolve against the bundle), its
 * [checks](specs/behaviors/contracts.md § Checks) taken out, since they are no
 * JSON Schema keyword, and its local `$ref`s rewritten to point there. `own` is the sheet's bundled
 * `[gitsheet.schema]`, or `null`. With no contracts, `own` is returned as is.
 */
export function composeSchema(own: Json, contracts: ReadonlyArray<{ name: string; doc: Json }>): Json {
  if (contracts.length === 0) return own ?? null;
  const defs: Record<string, Json> = {};
  const refs: Json[] = [];
  for (const { name, doc } of contracts) {
    const key = `gitsheets:contract:${name}`;
    let body = doc;
    if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
      const { $id: _id, $schema: _schema, checks: _checks, ...rest } = body as Record<string, Json>;
      body = rest;
    }
    defs[key] = rehome(body, key);
    refs.push({ $ref: `#/${DEFS}/${escapePointer(key)}` });
  }
  if (own === null || own === undefined || typeof own !== 'object' || Array.isArray(own)) {
    return { allOf: own === null || own === undefined ? refs : [...refs, own], [DEFS]: defs };
  }
  const { [DEFS]: ownDefs, $schema, ...ownRest } = own as Record<string, Json>;
  const mergedDefs = { ...((ownDefs as Record<string, Json> | undefined) ?? {}), ...defs };
  const head = typeof $schema === 'string' ? { $schema } : {};
  // Under Draft 7 a `$ref` replaces its siblings, so a sheet schema that is a
  // `$ref` (the schema-file escape hatch) joins the `allOf` as a branch.
  if ('$ref' in ownRest) {
    return { ...head, allOf: [...refs, ownRest], [DEFS]: mergedDefs };
  }
  const ownAllOf = Array.isArray(ownRest['allOf']) ? (ownRest['allOf'] as Json[]) : [];
  return { ...head, ...ownRest, allOf: [...refs, ...ownAllOf], [DEFS]: mergedDefs };
}

/**
 * The top-level fields a (bundled, composed) schema declares, with the
 * scalar type it gives each, or `null` when there is no schema (every field
 * is accepted). Fields come from the root's `properties` and, recursively,
 * from every `allOf` branch, following local `$ref`s. A field typed
 * differently by two branches has no scalar type; an untyped branch defers to a
 * typed one, since every `allOf` branch holds.
 */
export function schemaFields(schema: Json): Map<string, ScalarType> | null {
  if (schema === null || schema === undefined) return null;
  const types = new Map<string, Set<ScalarType>>();
  const seen = new Set<Json>();
  const visit = (node: Json, depth: number): void => {
    const top = deref(schema, node);
    if (top === null || typeof top !== 'object' || seen.has(top) || depth > 32) return;
    seen.add(top);
    const props = (top as Record<string, Json>)['properties'];
    if (props !== null && typeof props === 'object' && !Array.isArray(props)) {
      for (const [name, sub] of Object.entries(props as Record<string, Json>)) {
        let set = types.get(name);
        if (set === undefined) types.set(name, (set = new Set()));
        set.add(scalarType(deref(schema, sub)));
      }
    }
    const allOf = (top as Record<string, Json>)['allOf'];
    if (Array.isArray(allOf)) for (const branch of allOf) visit(branch, depth + 1);
  };
  visit(schema, 0);
  const out = new Map<string, ScalarType>();
  for (const [name, set] of types) {
    const typed = [...set].filter((t) => t !== null);
    // allOf: every branch holds, so an untyped branch defers to a typed one.
    out.set(name, typed.length === 1 ? typed[0]! : null);
  }
  return out;
}

function scalarType(sub: Json): ScalarType {
  if (sub === null || typeof sub !== 'object') return null;
  const t = (sub as Record<string, Json>)['type'];
  const types = (Array.isArray(t) ? t : [t]).filter((x): x is string => typeof x === 'string' && x !== 'null');
  if (types.length !== 1) return null;
  const only = types[0]!;
  return only === 'integer' || only === 'number' || only === 'boolean' || only === 'string' ? only : null;
}
