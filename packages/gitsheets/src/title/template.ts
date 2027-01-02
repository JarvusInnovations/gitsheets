// The path-template grammar in JavaScript, for the browser build of
// `gitsheets/title`: a twin of rust/gitsheets-core/src/path_template.rs, held
// to it by the parity table (../test-helpers/title-parity.ts). It renders every component but an
// expression, whose text it is given; it runs no code.

import { ConfigError, PathTemplateError } from '../errors.js';
import { BUCKET_FORMATS, bucketDay, bucketSegment, type BucketUnit } from './dates.js';
import { ENGINE_GLOBALS } from './frame.js';
import { isDate, type Fields } from './record.js';
import { isBlank, trim } from './text.js';

type Part =
  | { readonly kind: 'literal'; readonly text: string }
  | { readonly kind: 'field'; readonly name: string; readonly recursive: boolean }
  | { readonly kind: 'bucket'; readonly field: readonly string[]; readonly unit: BucketUnit }
  /** `${{ a.b }}`: an expression to the core, but one that only reads. */
  | { readonly kind: 'member'; readonly path: readonly string[]; readonly source: string }
  | { readonly kind: 'expression'; readonly index: number; readonly source: string };

/** What an expression gave: its text, or `null` when that cannot be rendered. */
export type ExpressionText = string | null;

const failed = (message: string): PathTemplateError => new PathTemplateError('path_render_failed', message);

/** Words that are never a field in the core's scan of an expression. */
const RESERVED = new Set(
  (
    'break case catch class const continue debugger default delete do else enum export extends false finally for ' +
    'function if import in instanceof new null return super switch this throw true try typeof undefined var void ' +
    'while with yield let static async await of Array Boolean Date Number Object String Math JSON RegExp Symbol ' +
    'Promise Map Set NaN Infinity globalThis'
  ).split(' '),
);
/** Names with a meaning in an expression even when the record lacks them. */
const IN_SCOPE = new Set([...RESERVED, ...ENGINE_GLOBALS, 'arguments']);
const INHERITED = new Set(Object.getOwnPropertyNames(Object.prototype));

export class Template {
  readonly #source: string;
  readonly #components: readonly (readonly Part[])[];
  /** The source of each expression, in the order {@link render} takes their texts. */
  readonly expressions: readonly string[];

  /** @throws PathTemplateError | ConfigError for a template that does not parse. */
  constructor(source: string) {
    const expressions: string[] = [];
    this.#source = source;
    this.#components = parse(source, expressions);
    this.expressions = expressions;
  }

  /** The record fields the template names, in order, once each. */
  fields(): string[] {
    const names = this.#components.flat().flatMap((part): string[] => {
      switch (part.kind) {
        case 'literal':
          return [];
        case 'field':
          return [part.name];
        case 'bucket':
          return [part.field[0]!];
        default:
          return identifiers(blankText(part.source));
      }
    });
    return [...new Set(names)];
  }

  /**
   * As a label: `undefined` when a component cannot render, or is a plain
   * field that is blank. `expressions` holds what each gave.
   */
  renderLabel(record: Fields, expressions: readonly ExpressionText[]): string | undefined {
    const segments: string[] = [];
    for (const parts of this.#components) {
      let segment = '';
      for (const part of parts) {
        const text = renderPart(part, record, expressions);
        if (text === undefined || (part.kind === 'field' && isBlank(text))) return undefined;
        segment += text;
      }
      segments.push(segment);
    }
    return segments.join('/');
  }

  /** As a path. @throws PathTemplateError when it cannot be one. */
  renderPath(record: Fields, expressions: readonly ExpressionText[]): string {
    return this.#components
      .map((parts, i) => {
        const texts = parts.map((part) => renderPart(part, record, expressions));
        if (texts.includes(undefined)) {
          throw failed(`cannot render component ${i} of "${this.#source}": a field or expression it needs gives no text`);
        }
        const segment = texts.join('');
        const recursive = parts[0]?.kind === 'field' && parts[0].recursive;
        const bad = (recursive ? /[<>:"|?*\0-\x1f]/ : /[<>:"|?*\0-\x1f/]/).exec(segment);
        if (bad) {
          throw new PathTemplateError(
            'path_invalid_chars',
            `component ${i} of "${this.#source}" rendered to ${JSON.stringify(segment)}, which contains disallowed character ${JSON.stringify(bad[0])}`,
          );
        }
        return segment;
      })
      .join('/');
  }
}

function renderPart(part: Part, record: Fields, expressions: readonly ExpressionText[]): string | undefined {
  switch (part.kind) {
    case 'literal':
      return part.text;
    case 'field':
      return primitiveText(own(record, part.name));
    case 'member':
      return memberText(record, part.path);
    case 'expression':
      return expressions[part.index] ?? undefined;
    case 'bucket': {
      let value: unknown = record;
      for (const name of part.field) value = own(value, name);
      const day = bucketDay(value);
      return day === undefined ? undefined : bucketSegment(day, part.unit);
    }
  }
}

/** A field of a table; `undefined` when `value` is no table or has no such field. */
function own(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isDate(value) && Object.hasOwn(value, name)
    ? (value as Fields)[name]
    : undefined;
}

/** A value as path text; a date, an array and a table have none. */
function primitiveText(value: unknown): string | undefined {
  return typeof value === 'object' || value === undefined ? undefined : String(value);
}

/** What the expression `a.b.c` gives, read as JavaScript reads it. */
function memberText(record: Fields, path: readonly string[]): string | undefined {
  // `record` is the whole record, unless it has a field of that name.
  const whole = path[0] === 'record' && !Object.hasOwn(record, 'record');
  let value: unknown = record;
  for (const name of whole ? path.slice(1) : path) {
    value = name === 'length' && (typeof value === 'string' || Array.isArray(value)) ? value.length : own(value, name);
  }
  // The engine has one kind of number.
  return primitiveText(typeof value === 'bigint' ? Number(value) : value);
}

function parse(source: string, expressions: string[]): Part[][] {
  const text = source.replace(/^\/+|\/+$/g, '');
  if (text === '') throw failed('path template is empty');
  const segments: Part[][] = [[]];
  const push = (part: Part): void => void segments.at(-1)!.push(part);
  let literal = '';
  const flush = (): void => {
    if (literal !== '') push({ kind: 'literal', text: literal });
    literal = '';
  };

  for (let i = 0; i < text.length; ) {
    if (!text.startsWith('${{', i)) {
      if (text[i] === '/') {
        flush();
        segments.push([]);
      } else {
        literal += text[i];
      }
      i++;
      continue;
    }
    flush();
    const end = text.indexOf('}}', i + 3);
    if (end === -1) throw failed(`expression "${text.slice(i)}" in template "${source}" was not closed with }}`);
    const inner = trim(text.slice(i + 3, end));
    i = end + 2;

    const bucket = bucketAttempt(inner);
    if (bucket) {
      const units = BUCKET_FORMATS.get(bucket.format);
      if (!units) {
        throw new ConfigError(
          'config_invalid',
          `invalid date-bucket format "${bucket.format}" in "\${{ ${inner} }}": supported formats: ${[...BUCKET_FORMATS.keys()].join(', ')}`,
        );
      }
      if (segments.at(-1)!.length > 0 || (i < text.length && text[i] !== '/')) {
        throw new ConfigError('config_invalid', `date-bucket reference "\${{ ${inner} }}" must stand alone in its path segment`);
      }
      units.forEach((unit, n) => {
        if (n > 0) segments.push([]);
        push({ kind: 'bucket', field: bucket.field, unit });
      });
    } else if (/^[\w-]+(?:\/\*\*)?$/.test(inner)) {
      const recursive = inner.endsWith('/**');
      push({ kind: 'field', name: recursive ? inner.slice(0, -3) : inner, recursive });
    } else if (isMember(inner)) {
      push({ kind: 'member', path: inner.split('.'), source: inner });
    } else {
      push({ kind: 'expression', index: expressions.push(inner) - 1, source: inner });
    }
  }
  flush();

  segments.forEach((parts, i) => {
    if (parts.length === 0) throw failed(`empty component at index ${i} of "${source}": consecutive slashes are not allowed`);
    const recursive = parts.some((part) => part.kind === 'field' && part.recursive);
    if (recursive && parts.length > 1) throw failed('a recursive field reference (`field/**`) must be the only part of its component');
    if (recursive && i < segments.length - 1) throw failed('a recursive component (`field/**`) must be the last of the template');
  });
  return segments;
}

function bucketAttempt(inner: string): { field: string[]; format: string } | undefined {
  const colon = inner.indexOf(':');
  if (colon === -1) return undefined;
  const field = trim(inner.slice(0, colon)).split('.');
  return field.every((name) => /^[\w-]+$/.test(name)) ? { field, format: trim(inner.slice(colon + 1)) } : undefined;
}

/**
 * Whether an expression is only `a.b.c` read from the record: a name the
 * language or its built-ins give a meaning makes it code.
 */
function isMember(inner: string): boolean {
  const path = inner.split('.');
  return (
    path.length > 1 &&
    path.every((name) => /^[A-Za-z_$][\w$]*$/.test(name) && !INHERITED.has(name)) &&
    !IN_SCOPE.has(path[0]!)
  );
}

// ── the scan of an expression for field names ────────────────────────────────

function identifiers(source: string): string[] {
  return [...source.matchAll(/(?<![.\w$])[A-Za-z_$][\w$]*/g)].map(([name]) => name).filter((name) => !RESERVED.has(name));
}

/** `source` with the text of its string and template literals blanked. */
function blankText(source: string): string {
  let out = '';
  for (let i = 0; i < source.length; ) {
    const literal = blankLiteral(source, i);
    out += literal ? literal.code : source[i];
    i = literal ? literal.next : i + 1;
  }
  return out;
}

interface Blanked {
  readonly code: string;
  readonly next: number;
}

/** The literal that opens at `start`, blanked; `undefined` when none does, or it never closes. */
function blankLiteral(source: string, start: number): Blanked | undefined {
  const quote = source[start]!;
  if (!`'"\``.includes(quote)) return undefined;
  let code = ' ';
  for (let i = start + 1; i < source.length; ) {
    if (source[i] === '\\') {
      i += 2;
    } else if (source[i] === quote) {
      return { code, next: i + 1 };
    } else if (quote === '`' && source.startsWith('${', i)) {
      const placeholder = blankPlaceholder(source, i + 2);
      if (!placeholder) return undefined;
      code += `${placeholder.code} `;
      i = placeholder.next;
    } else {
      i++;
    }
  }
  return undefined;
}

/** The code of a `${…}`, from just after its opening brace. */
function blankPlaceholder(source: string, start: number): Blanked | undefined {
  let code = '';
  let depth = 0;
  for (let i = start; i < source.length; ) {
    const literal = blankLiteral(source, i);
    if (literal) {
      code += literal.code;
      i = literal.next;
      continue;
    }
    if (source[i] === '}' && depth-- === 0) return { code, next: i + 1 };
    if (source[i] === '{') depth++;
    code += source[i++];
  }
  return undefined;
}
