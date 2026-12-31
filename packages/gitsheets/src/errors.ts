// Typed exception hierarchy with stable codes.
// See specs/api/errors.md for the contract.

export interface ValidationIssue {
  readonly path: string[];
  readonly message: string;
  /**
   * Which layer raised it: a per-write validation layer (`check` is a record
   * check, specs/behaviors/checks.md), the commit-time
   * reference pass, or a sheet's attachment policy
   * (specs/behaviors/attachments.md "Attachment policy"). `unique` is a field
   * declared unique (specs/behaviors/unique-fields.md), reported by
   * `sheet.checkRecords()` only.
   */
  readonly source: 'json-schema' | 'check' | 'standard-schema' | 'reference' | 'attachment' | 'unique';
  readonly schemaPath?: string;
  /** The failing schema keyword; the check's name when `source` is `'check'`. */
  readonly code?: string;
  /** The contract name, when the failing schema branch or check is a declared contract's. */
  readonly contract?: string;
  /**
   * The record's sheet-relative path, in a multi-record conformance report
   * (`ContractError.issues` from consumer-side contract verification — see
   * specs/behaviors/contracts.md "Consumer verification"), a reference
   * issue, or `sheet.checkRecords()`.
   */
  readonly record?: string;
  /** Reference issues: the referring sheet (specs/behaviors/references.md). */
  readonly sheet?: string;
  /** Reference issues: the target sheet. */
  readonly target?: string;
  /**
   * Reference issues: the target's source, for a reference into a named
   * source (specs/behaviors/sources.md); absent for a local target.
   */
  readonly targetSource?: string;
  /** Reference issues: the unresolved value, as a string. A duplicate: the shared value. */
  readonly value?: string;
  /** A duplicate in a unique field: the paths of every record that holds `value`. */
  readonly records?: readonly string[];
}

const STATUS_BY_CODE = {
  config_missing: 500,
  config_invalid: 500,
  geometry_undeclared: 400,
  validation_failed: 422,
  reference_unresolved: 422,
  attachment_type_refused: 415,
  attachment_too_large: 413,
  attachment_malformed: 422,
  attachment_count_exceeded: 422,
  transaction_in_progress: 409,
  transaction_required: 409,
  parent_moved: 409,
  commit_failed: 500,
  pointer_stage_failed: 500,
  index_unique_conflict: 409,
  index_not_defined: 500,
  push_daemon_running: 409,
  transaction_closed: 409,
  sheet_derived: 409,
  id_generation_failed: 409,
  lock_held: 409,
  trailer_invalid: 422,
  reconcile_invalid: 422,
  tip_mismatch: 409,
  tip_published: 409,
  replace_daemon_running: 409,
  ref_not_found: 404,
  not_an_ancestor: 409,
  parent_not_found: 404,
  source_history_incomplete: 409,
  source_objects_missing: 409,
  path_render_failed: 422,
  path_invalid_chars: 422,
  record_not_found: 404,
  contract_missing: 500,
  contract_invalid: 500,
  contract_unsatisfied: 422,
  aggregation_failed: 422,
} as const satisfies Record<string, number>;

export type GitsheetsErrorCode = keyof typeof STATUS_BY_CODE;

interface GitsheetsErrorOptions {
  readonly cause?: unknown;
}

export class GitsheetsError extends Error {
  readonly code: GitsheetsErrorCode;
  readonly status: number;

  constructor(code: GitsheetsErrorCode, message: string, options?: GitsheetsErrorOptions) {
    // Avoid passing { cause: undefined } when no cause was provided — keeps
    // err.cause unset for clean inspection, and satisfies exactOptionalPropertyTypes.
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.name = new.target.name;
  }
}

export type ConfigErrorCode = 'config_missing' | 'config_invalid' | 'geometry_undeclared';

export class ConfigError extends GitsheetsError {
  constructor(code: ConfigErrorCode, message: string, options?: GitsheetsErrorOptions) {
    super(code, message, options);
  }
}

export type ValidationErrorCode =
  | 'validation_failed'
  | 'reference_unresolved'
  | 'attachment_type_refused'
  | 'attachment_too_large'
  | 'attachment_malformed'
  | 'attachment_count_exceeded';

interface ValidationErrorOptions extends GitsheetsErrorOptions {
  readonly issues: readonly ValidationIssue[];
}

export class ValidationError extends GitsheetsError {
  readonly issues: readonly ValidationIssue[];

  constructor(code: ValidationErrorCode, message: string, options: ValidationErrorOptions) {
    super(code, message, options.cause === undefined ? undefined : { cause: options.cause });
    this.issues = options.issues;
  }
}

export type TransactionErrorCode =
  | 'transaction_in_progress'
  | 'transaction_required'
  | 'parent_moved'
  | 'commit_failed'
  | 'pointer_stage_failed'
  | 'push_daemon_running'
  | 'transaction_closed'
  | 'sheet_derived'
  | 'id_generation_failed'
  | 'lock_held'
  | 'trailer_invalid'
  | 'reconcile_invalid'
  | 'tip_mismatch'
  | 'tip_published'
  | 'replace_daemon_running';

interface TransactionErrorOptions extends GitsheetsErrorOptions {
  /** `pointer_stage_failed`: the data commit that landed. */
  readonly commitHash?: string;
  /** `tip_mismatch`: the tip the caller passed as `replace`. */
  readonly expected?: string;
  /** `tip_mismatch`: the tip found (`null` when the branch is unborn). */
  readonly actual?: string | null;
}

export class TransactionError extends GitsheetsError {
  /** `pointer_stage_failed`: the data commit that landed before staging failed. */
  readonly commitHash?: string;
  /** `tip_mismatch`: the tip the caller passed as `replace`. */
  readonly expected?: string;
  /** `tip_mismatch`: the tip found (`null` when the branch is unborn). */
  readonly actual?: string | null;

  constructor(code: TransactionErrorCode, message: string, options?: TransactionErrorOptions) {
    super(code, message, options?.cause === undefined ? undefined : { cause: options.cause });
    if (options?.commitHash !== undefined) this.commitHash = options.commitHash;
    if (options?.expected !== undefined) this.expected = options.expected;
    if (options?.actual !== undefined) this.actual = options.actual;
  }
}

export type IndexErrorCode = 'index_unique_conflict' | 'index_not_defined';

interface IndexErrorOptions extends GitsheetsErrorOptions {
  readonly conflictingPaths?: readonly string[];
}

export class IndexError extends GitsheetsError {
  readonly conflictingPaths?: readonly string[];

  constructor(code: IndexErrorCode, message: string, options?: IndexErrorOptions) {
    super(code, message, options?.cause === undefined ? undefined : { cause: options.cause });
    if (options?.conflictingPaths !== undefined) {
      this.conflictingPaths = options.conflictingPaths;
    }
  }
}

export type RefErrorCode =
  | 'ref_not_found'
  | 'not_an_ancestor'
  | 'parent_not_found'
  | 'source_history_incomplete'
  | 'source_objects_missing';

export class RefError extends GitsheetsError {
  constructor(code: RefErrorCode, message: string, options?: GitsheetsErrorOptions) {
    super(code, message, options);
  }
}

export type PathTemplateErrorCode = 'path_render_failed' | 'path_invalid_chars';

export class PathTemplateError extends GitsheetsError {
  constructor(code: PathTemplateErrorCode, message: string, options?: GitsheetsErrorOptions) {
    super(code, message, options);
  }
}

export type NotFoundErrorCode = 'record_not_found';

export class NotFoundError extends GitsheetsError {
  constructor(code: NotFoundErrorCode, message: string, options?: GitsheetsErrorOptions) {
    super(code, message, options);
  }
}

export type ContractErrorCode = 'contract_missing' | 'contract_invalid' | 'contract_unsatisfied';

interface ContractErrorOptions extends GitsheetsErrorOptions {
  /** The contract name in scope, when known. */
  readonly contract?: string;
  /** The conformance report, present on `contract_unsatisfied`. */
  readonly issues?: readonly ValidationIssue[];
}

export class ContractError extends GitsheetsError {
  readonly contract?: string;
  readonly issues?: readonly ValidationIssue[];

  constructor(code: ContractErrorCode, message: string, options?: ContractErrorOptions) {
    super(code, message, options?.cause === undefined ? undefined : { cause: options.cause });
    if (options?.contract !== undefined) this.contract = options.contract;
    if (options?.issues !== undefined) this.issues = options.issues;
  }
}

export type AggregationErrorCode = 'aggregation_failed';

interface AggregationErrorOptions extends GitsheetsErrorOptions {
  /** The sheet aggregated. */
  readonly sheet: string;
  /** The aggregate's name in the aggregates table. */
  readonly aggregate: string;
  /** The partition, when the aggregate is a persisted rollup. */
  readonly partition?: string;
}

/**
 * An aggregate could not be computed — mixed value kinds under
 * `min`/`max`/`distinct`, a `reduce` that threw or returned a non-TOML value,
 * an integer `sum` overflow. See specs/behaviors/aggregation.md.
 */
export class AggregationError extends GitsheetsError {
  readonly sheet: string;
  readonly aggregate: string;
  readonly partition?: string;

  constructor(code: AggregationErrorCode, message: string, options: AggregationErrorOptions) {
    super(code, message, options.cause === undefined ? undefined : { cause: options.cause });
    this.sheet = options.sheet;
    this.aggregate = options.aggregate;
    if (options.partition !== undefined) this.partition = options.partition;
  }
}
