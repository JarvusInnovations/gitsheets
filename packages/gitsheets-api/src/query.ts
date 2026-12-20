// The records route's filter, sort and paging.
// See specs/api/http.md § GET /v0/sheets/{sheet}/records.

import type { QueryFilter } from 'gitsheets';

import { ApiError } from './errors.js';
import type { ScalarType } from './schema.js';

/** The fields a sheet declares: `null` when it has no schema (every field accepted). */
export interface KnownFields {
  declared: Map<string, ScalarType> | null;
  template: readonly string[];
}

const RANGE_OPS: Record<string, '$gt' | '$gte' | '$lt' | '$lte'> = {
  '>=': '$gte',
  '<=': '$lte',
  '>': '$gt',
  '<': '$lt',
};

function checkKnown(field: string, known: KnownFields, what: 'filter' | 'sort'): void {
  if (known.declared === null) return;
  if (known.declared.has(field) || known.template.includes(field)) return;
  throw new ApiError('filter_unknown', `The sheet has no field ${JSON.stringify(field)} to ${what} on.`, {
    extra: { field },
  });
}

/** Read a filter value as the schema's scalar type for the field. */
function typed(field: string, raw: string, type: ScalarType, clause: string): unknown {
  const bad = (what: string): never => {
    throw new ApiError('request_invalid', `filter ${JSON.stringify(clause)}: ${field} is ${what}`);
  };
  switch (type) {
    case 'integer': {
      if (!/^-?\d+$/.test(raw)) return bad('an integer');
      const n = Number(raw);
      return Number.isSafeInteger(n) ? n : BigInt(raw);
    }
    case 'number': {
      if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) return bad('a number');
      return Number(raw);
    }
    case 'boolean':
      if (raw === 'true') return true;
      if (raw === 'false') return false;
      return bad('true or false');
    default:
      return raw;
  }
}

/**
 * Parse repeatable `filter` clauses, in the grammar of the CLI's `--filter`
 * (`field=value`, `field>=value`, `field<=value`, `field>value`,
 * `field<value`; the first operator in the clause decides, matched
 * longest-first), into a `Sheet.query` filter. Values are typed by the
 * schema. A field takes one equality, or at most one bound on each side.
 */
export function parseFilters(clauses: readonly string[], known: KnownFields): QueryFilter {
  const out: Record<string, unknown> = {};
  for (const clause of clauses) {
    const idx = clause.search(/[<>=]/);
    if (idx <= 0) {
      throw new ApiError('request_invalid', `filter ${JSON.stringify(clause)}: expected field=value or field>=value / <= / > / <`);
    }
    const two = clause.slice(idx, idx + 2);
    const op = two === '>=' || two === '<=' ? two : clause[idx]!;
    const field = clause.slice(0, idx);
    const raw = clause.slice(idx + op.length);
    checkKnown(field, known, 'filter');
    const value = typed(field, raw, known.declared?.get(field) ?? null, clause);
    const existing = out[field];
    if (op === '=') {
      if (existing !== undefined) {
        throw new ApiError('request_invalid', `filter on ${field}: a field takes one equality, or at most one bound on each side`);
      }
      out[field] = value;
      continue;
    }
    const rangeOp = RANGE_OPS[op]!;
    if (existing !== undefined && !(existing !== null && typeof existing === 'object' && !(existing instanceof Date))) {
      throw new ApiError('request_invalid', `filter on ${field}: a field takes one equality, or at most one bound on each side`);
    }
    const range = (existing ?? {}) as Record<string, unknown>;
    const side = rangeOp.startsWith('$g') ? ['$gt', '$gte'] : ['$lt', '$lte'];
    if (side.some((k) => k in range)) {
      throw new ApiError('request_invalid', `filter on ${field}: a field takes one equality, or at most one bound on each side`);
    }
    range[rangeOp] = value;
    out[field] = range;
  }
  return out as QueryFilter;
}

export interface SortSpec {
  field: string;
  descending: boolean;
}

export function parseSort(sort: string | undefined, known: KnownFields): SortSpec | null {
  if (sort === undefined) return null;
  const descending = sort.startsWith('-');
  const field = descending ? sort.slice(1) : sort;
  if (field === '') throw new ApiError('request_invalid', 'sort: expected <field> or -<field>');
  checkKnown(field, known, 'sort');
  return { field, descending };
}

/** Compare two strings by Unicode code point (not UTF-16 code unit). */
export function compareCodePoints(a: string, b: string): number {
  if (a === b) return 0;
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done) return y.done ? 0 : -1;
    if (y.done) return 1;
    const cx = x.value.codePointAt(0)!;
    const cy = y.value.codePointAt(0)!;
    if (cx !== cy) return cx < cy ? -1 : 1;
  }
}

function kindRank(v: unknown): number {
  if (typeof v === 'boolean') return 0;
  if (typeof v === 'number' || typeof v === 'bigint') return 1;
  if (typeof v === 'string') return 2;
  if (v instanceof Date) return 3;
  return 4;
}

function jsonText(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x)) ?? '';
}

/** Compare two present values by kind, then within the kind. */
export function compareValues(a: unknown, b: unknown): number {
  const ra = kindRank(a);
  const rb = kindRank(b);
  if (ra !== rb) return ra - rb;
  switch (ra) {
    case 0:
      return Number(a) - Number(b);
    case 1:
      return (a as number) < (b as number) ? -1 : (a as number) > (b as number) ? 1 : 0;
    case 2:
      return compareCodePoints(a as string, b as string);
    case 3: {
      const d = (a as Date).getTime() - (b as Date).getTime();
      return d < 0 ? -1 : d > 0 ? 1 : 0;
    }
    default:
      return compareCodePoints(jsonText(a), jsonText(b));
  }
}

/** Sort entries in place: by `sort` (missing values last either way), ties and no sort by path. */
export function sortEntries<T extends { path: string; record: Record<string, unknown> }>(entries: T[], sort: SortSpec | null): T[] {
  return entries.sort((x, y) => {
    if (sort !== null) {
      const a = x.record[sort.field];
      const b = y.record[sort.field];
      const missA = a === undefined || a === null;
      const missB = b === undefined || b === null;
      if (missA !== missB) return missA ? 1 : -1;
      if (!missA) {
        const c = compareValues(a, b);
        if (c !== 0) return sort.descending ? -c : c;
      }
    }
    return compareCodePoints(x.path, y.path);
  });
}
