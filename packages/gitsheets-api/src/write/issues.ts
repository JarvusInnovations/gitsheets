// Validation issues that name their change and record, and a detail that
// names the first one. See specs/api/http.md § Validation issues.

import { ValidationError, type ValidationErrorCode } from 'gitsheets';

import type { Change, ValidationIssue } from '../wire.js';

function rebuild(err: ValidationError, issues: ValidationIssue[], message: string): ValidationError {
  return new ValidationError(err.code as ValidationErrorCode, message, { issues, cause: err });
}

/**
 * An issue as a response carries it: without the library's `title`. That is
 * text from the record, which may be one the caller cannot read (the referrer
 * a delete leaves dangling).
 */
export function wireIssue(issue: ValidationIssue): ValidationIssue {
  const { title: _, ...rest } = issue as ValidationIssue & { title?: string };
  return rest;
}

/** Mark each issue of a `ValidationError` raised while applying change `index` with `change`. */
export function withChange(err: unknown, index: number): unknown {
  if (!(err instanceof ValidationError)) return err;
  const issues = (err.issues as readonly ValidationIssue[]).map((i) => (i.change === undefined ? { ...i, change: index } : i));
  return rebuild(err, issues, err.message);
}

/** A 422's detail: the first issue, located, and how many more. */
export function issuesDetail(issues: readonly ValidationIssue[]): string | null {
  const first = issues[0];
  if (first === undefined) return null;
  let d = '';
  if (first.change !== undefined) d += `changes[${first.change}]: `;
  if (first.record !== undefined) d += first.sheet !== undefined ? `${first.sheet}/${first.record}: ` : `${first.record}: `;
  if (first.path.length > 0) d += `${first.path.join('.')}: `;
  d += first.message;
  if (issues.length > 1) d += ` (and ${issues.length - 1} more)`;
  return d;
}

/**
 * Name each issue's change, sheet and record where the write knows them:
 * an issue with `change` gets its change's sheet and record path; a
 * reference issue whose referring record is one the write wrote gets that
 * change's index. A 422's message becomes {@link issuesDetail}.
 */
export function explainIssues(err: unknown, changes: readonly Change[], paths: ReadonlyArray<string | undefined>): unknown {
  if (!(err instanceof ValidationError)) return err;
  const issues = (err.issues as readonly ValidationIssue[]).map((issue) => {
    const i: ValidationIssue = { ...issue };
    if (i.change === undefined && i.source === 'reference' && i.sheet !== undefined && i.record !== undefined) {
      const at = changes.findIndex((c, n) => c.sheet === i.sheet && paths[n] === i.record);
      if (at >= 0) i.change = at;
    }
    if (i.change !== undefined) {
      const c = changes[i.change];
      if (c !== undefined) {
        i.sheet ??= c.sheet;
        const path = paths[i.change];
        if (path !== undefined) i.record ??= path;
      }
    }
    return i;
  });
  const message = err.status === 422 ? (issuesDetail(issues) ?? err.message) : err.message;
  return rebuild(err, issues, message);
}
