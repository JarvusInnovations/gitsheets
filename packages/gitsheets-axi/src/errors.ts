import { AxiError } from 'axi-sdk-js';
import {
  ConfigError,
  ContractError,
  GitsheetsError,
  IndexError,
  NotFoundError,
  PathTemplateError,
  RefError,
  TransactionError,
  ValidationError,
  type ValidationIssue,
} from 'gitsheets';

import { keyWithTitle } from './util/title.js';

/**
 * Translate a thrown gitsheets error into an AxiError. Centralizes the
 * error→AXI code map so individual commands can `try { ... } catch (e)
 * { throw translateError(e); }` once.
 *
 * The library throws structured `GitsheetsError` subclasses with stable
 * codes. We map each to an AxiError code that aligns with AXI conventions
 * + add tailored next-step suggestions so agents see actionable hints
 * rather than bare error messages.
 */
export function translateError(error: unknown): AxiError {
  if (error instanceof AxiError) return error;

  if (error instanceof ValidationError && error.code === 'attachment_malformed') {
    // The policy strips metadata and the file's structure cannot be walked
    // (specs/behaviors/attachments.md "Malformed files"); nothing was committed.
    return new AxiError(error.message, 'ATTACHMENT_MALFORMED', [
      'The file is truncated or not a well-formed image of its type: re-export it, or set `metadata = "keep"` in the sheet\'s [gitsheet.attachments] to store bytes as given',
    ]);
  }

  if (
    error instanceof ValidationError &&
    (error.code === 'attachment_type_refused' || error.code === 'attachment_too_large' || error.code === 'attachment_count_exceeded')
  ) {
    // A sheet's attachment policy (specs/behaviors/attachments.md): the
    // message names the attachment and the limit; nothing was committed.
    return new AxiError(error.message, error.code.toUpperCase(), [
      "The sheet's [gitsheet.attachments] policy refused it: check maxSize, types and maxCount in `.gitsheets/<sheet>.toml`",
    ]);
  }

  if (error instanceof ValidationError) {
    const issues = formatValidationIssues(error.issues);
    return new AxiError(
      `Record failed validation: ${issues[0] ?? 'unknown issue'}`,
      'VALIDATION_FAILED',
      issues.slice(1).length > 0 ? issues.slice(1) : [],
    );
  }

  if (error instanceof NotFoundError) {
    return new AxiError(error.message, 'NOT_FOUND', []);
  }

  if (error instanceof ContractError) {
    // error.code is 'contract_missing' | 'contract_invalid' | 'contract_unsatisfied'
    // — the CONTRACT_* code vocabulary `contracts verify`/`test` document.
    // `issues` (present on contract_unsatisfied) carry the same
    // path/message/contract/record shape ValidationError.issues do; fold the
    // first into the message and the rest into hints, same as below.
    const issues = formatContractIssues(error.issues);
    const hasIssues = error.issues !== undefined && error.issues.length > 0;
    return new AxiError(
      hasIssues ? `${error.message}: ${issues[0]}` : error.message,
      error.code.toUpperCase(),
      hasIssues ? issues.slice(1) : [],
    );
  }

  if (error instanceof ConfigError && error.code === 'geometry_undeclared') {
    return new AxiError(error.message, 'GEOMETRY_UNDECLARED', [
      'Mark the geometry on a top-level property of the sheet\'s [gitsheet.schema] or a contract: x-ogc-role = \'primary-geometry\' on a GeoJSON field, or x-gitsheets-role = \'latitude\' / \'longitude\' on two number fields',
    ]);
  }

  if (error instanceof ConfigError) {
    return new AxiError(error.message, 'CONFIG_INVALID', [
      'Inspect `.gitsheets/<sheet>.toml` — the sheet config is malformed or missing.',
    ]);
  }

  if (error instanceof IndexError) {
    return new AxiError(error.message, 'INDEX_CONFLICT', []);
  }

  if (error instanceof PathTemplateError) {
    return new AxiError(error.message, 'PATH_TEMPLATE_ERROR', [
      'Check the sheet config\'s `path` template against the record fields.',
    ]);
  }

  if (error instanceof RefError && error.code === 'parent_not_found') {
    return new AxiError(error.message, 'PARENT_NOT_FOUND', ['--also-parent must name a commit in this repository']);
  }

  if (error instanceof RefError && error.code === 'source_history_incomplete') {
    return new AxiError(error.message, 'SOURCE_HISTORY_INCOMPLETE', [
      'Deepen the clone (git fetch --deepen=<n>, or --unshallow) so the nearest reconcile of the source is in the repository',
    ]);
  }

  if (error instanceof RefError && error.code === 'source_objects_missing') {
    return new AxiError(error.message, 'SOURCE_OBJECTS_MISSING', [
      'Fetch the source commit the error names (git fetch <remote> <commit>), or the source\'s branch',
    ]);
  }

  if (error instanceof RefError) {
    return new AxiError(error.message, 'REF_ERROR', []);
  }

  if (error instanceof TransactionError && error.code === 'trailer_invalid') {
    return new AxiError(error.message, 'TRAILER_INVALID', ["Trailers are 'Key: value' with an HTTP-header-style key and a one-line value"]);
  }

  if (error instanceof TransactionError && error.code === 'reconcile_invalid') {
    return new AxiError(error.message, 'RECONCILE_INVALID', [
      'Reconcile with `gitsheets-axi reconcile <source>` (its declared ref) or `<source>=<commit-ish>` (a commit that ref reaches, or the full ref that declares a new source); Reconciled trailers are never written by hand',
    ]);
  }

  if (error instanceof TransactionError && error.code === 'tip_mismatch') {
    return new AxiError(
      `${error.message} (expected ${error.expected ?? '?'}, actual ${error.actual ?? 'none'})`,
      'TIP_MISMATCH',
      ['Run `gitsheets-axi head` to see the current tip; nothing was changed'],
    );
  }

  if (error instanceof TransactionError && error.code === 'tip_published') {
    return new AxiError(error.message, 'TIP_PUBLISHED', [
      'A remote already has this commit; commit on top of it instead (gitsheets never force-pushes)',
    ]);
  }

  if (error instanceof TransactionError && error.code === 'sheet_derived') {
    return new AxiError(error.message, 'SHEET_DERIVED', [
      'Rollup records are regenerated from their source sheet — write the source, or run `gitsheets-axi rollup <sheet>` to repair stale ones',
    ]);
  }

  if (error instanceof TransactionError && error.code === 'id_generation_failed') {
    return new AxiError(error.message, 'ID_GENERATION_FAILED', [
      'Nothing was committed: run the same command again to draw another id, in a later minute if many records were created in this one',
    ]);
  }

  if (error instanceof TransactionError) {
    return new AxiError(error.message, 'TRANSACTION_ERROR', []);
  }

  if (error instanceof GitsheetsError) {
    return new AxiError(error.message, error.code.toUpperCase(), []);
  }

  if (error instanceof Error) {
    return new AxiError(error.message, 'UNKNOWN_ERROR', []);
  }

  return new AxiError(String(error), 'UNKNOWN_ERROR', []);
}

function formatValidationIssues(
  issues: readonly ValidationIssue[] | undefined,
): string[] {
  if (!issues || issues.length === 0) return ['(no issue details)'];
  return issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
    // A reference issue (behaviors/references.md) names the referring record.
    const where = issue.source === 'reference' ? ` [${issue.sheet}/${keyWithTitle(issue.record ?? '', issue.title)}]` : '';
    return `${path}: ${issue.message}${where}`;
  });
}

/** Like {@link formatValidationIssues}, plus the `record`/`contract` tags a conformance report's issues carry. */
function formatContractIssues(
  issues: readonly ValidationIssue[] | undefined,
): string[] {
  if (!issues || issues.length === 0) return ['(no issue details)'];
  return issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
    const record = issue.record ? `${keyWithTitle(issue.record, issue.title)} ` : '';
    const contract = issue.contract ? ` [${issue.contract}]` : '';
    return `${record}${path}: ${issue.message}${contract}`;
  });
}
