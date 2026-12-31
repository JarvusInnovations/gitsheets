'use strict';

// Thin JS surface over the napi addon. The addon (./index.js) marshals records
// with full type fidelity and throws *structured* errors (own `code`, `status`,
// `gitsheetsClass`, and `issues`/`conflictingPaths` payloads). This wrapper owns
// the one genuinely host-specific concern the Rust side can't: constructing real
// instances of the typed `GitsheetsError` subclasses from `specs/api/errors.md`
// so consumers can `instanceof` and switch on `err.code`.

const addon = require('./index.js');

class GitsheetsError extends Error {
  constructor(message, { code, status, cause } = {}) {
    super(message);
    this.name = 'GitsheetsError';
    this.code = code;
    this.status = status;
    if (cause !== undefined) this.cause = cause;
  }
}

class ConfigError extends GitsheetsError {
  constructor(message, opts) {
    super(message, opts);
    this.name = 'ConfigError';
  }
}

class ValidationError extends GitsheetsError {
  constructor(message, opts = {}) {
    super(message, opts);
    this.name = 'ValidationError';
    this.issues = opts.issues ?? [];
  }
}

class TransactionError extends GitsheetsError {
  constructor(message, opts) {
    super(message, opts);
    this.name = 'TransactionError';
  }
}

class IndexError extends GitsheetsError {
  constructor(message, opts = {}) {
    super(message, opts);
    this.name = 'IndexError';
    if (opts.conflictingPaths !== undefined) this.conflictingPaths = opts.conflictingPaths;
  }
}

class RefError extends GitsheetsError {
  constructor(message, opts) {
    super(message, opts);
    this.name = 'RefError';
  }
}

class PathTemplateError extends GitsheetsError {
  constructor(message, opts) {
    super(message, opts);
    this.name = 'PathTemplateError';
  }
}

class NotFoundError extends GitsheetsError {
  constructor(message, opts) {
    super(message, opts);
    this.name = 'NotFoundError';
  }
}

class ContractError extends GitsheetsError {
  constructor(message, opts = {}) {
    super(message, opts);
    this.name = 'ContractError';
    if (opts.contract !== undefined) this.contract = opts.contract;
    if (opts.issues !== undefined) this.issues = opts.issues;
  }
}

class AggregationError extends GitsheetsError {
  constructor(message, opts = {}) {
    super(message, opts);
    this.name = 'AggregationError';
    if (opts.sheet !== undefined) this.sheet = opts.sheet;
    if (opts.aggregate !== undefined) this.aggregate = opts.aggregate;
    if (opts.partition !== undefined) this.partition = opts.partition;
  }
}

const CLASS_BY_NAME = {
  ConfigError,
  ValidationError,
  TransactionError,
  IndexError,
  RefError,
  PathTemplateError,
  NotFoundError,
  ContractError,
  AggregationError,
};

// Map a structured error raised by the addon onto its typed class. The mapping
// keys off the `gitsheetsClass` discriminant the core sets — never the message.
function mapCoreError(raw) {
  const Cls = CLASS_BY_NAME[raw && raw.gitsheetsClass] ?? GitsheetsError;
  const opts = { code: raw.code, status: raw.status, cause: raw };
  if (raw.issues !== undefined) opts.issues = raw.issues;
  if (raw.conflictingPaths !== undefined) opts.conflictingPaths = raw.conflictingPaths;
  if (raw.contract !== undefined) opts.contract = raw.contract;
  if (raw.sheet !== undefined) opts.sheet = raw.sheet;
  if (raw.aggregate !== undefined) opts.aggregate = raw.aggregate;
  if (raw.partition !== undefined) opts.partition = raw.partition;
  return new Cls(raw.message, opts);
}

// Wrap an addon call so any structured core error surfaces as its typed class.
function wrap(fn) {
  return (...args) => {
    try {
      return fn(...args);
    } catch (raw) {
      if (raw && typeof raw.gitsheetsClass === 'string') throw mapCoreError(raw);
      throw raw;
    }
  };
}

module.exports = {
  // Marshalling entry points (batch-first).
  roundtrip: addon.roundtrip,
  // Canonical TOML bytes-authority (batch-first). Parse/serialize can raise a
  // structured core error (`config_invalid`), surfaced as its typed class.
  parseRecords: wrap(addon.parseRecords),
  serializeRecords: wrap(addon.serializeRecords),
  // Definition logic (batch-first). Path rendering raises a typed
  // PathTemplateError; schema compilation raises a typed ConfigError.
  renderPathsBatch: wrap(addon.renderPathsBatch),
  validateBatch: wrap(addon.validateBatch),
  validateContractBatch: wrap(addon.validateContractBatch),
  validateSheetRecords: wrap(addon.validateSheetRecords),
  contractAdoptionIssues: wrap(addon.contractAdoptionIssues),
  generateFields: wrap(addon.generateFields),
  // The contract identity primitive (specs/behaviors/contracts.md "Canonical
  // form" / "Contract identity"): canonicalize → SHA-256 hex. A string input
  // with no/invalid `format` raises a typed ConfigError.
  canonicalContractHash: wrap(addon.canonicalContractHash),
  runComparator: wrap(addon.runComparator),
  // Native locale array sort (declarative `sort = true`) — the ICU collator
  // matching V8 `localeCompare`. Pure (no structured errors), so unwrapped.
  collatorSort: addon.collatorSort,
  // Stateful compiled definition (compile-once / reuse). Raw class — its
  // structured errors carry `gitsheetsClass`; map with `mapCoreError` if needed.
  CompiledDefinition: addon.CompiledDefinition,
  // A sheet config's compiled sort plan — the core's normalization
  // (`normalize(record)`). Raw class, like CompiledDefinition.
  CompiledSortPlan: addon.CompiledSortPlan,
  // Record CRUD over the holo-tree substrate (batch-first). Substrate / record
  // parse failures surface as typed core errors.
  recordRead: wrap(addon.recordRead),
  recordWrite: wrap(addon.recordWrite),
  recordDelete: wrap(addon.recordDelete),
  recordList: wrap(addon.recordList),
  diffRecords: wrap(addon.diffRecords),
  // Blob-write primitive: hash raw attachment bytes into the ODB. A substrate
  // failure surfaces as a typed core error.
  writeBlob: wrap(addon.writeBlob),
  // Query traversal + filtering (batch-first): the template prunes the walk and
  // the filter (equality / nested / `$pred` engine snippets) runs in the core.
  recordQuery: wrap(addon.recordQuery),
  // The same records by partition, skipping the partitions the caller already
  // holds (behaviors/indexing.md "Refreshing by partition").
  recordQueryPartitions: wrap(addon.recordQueryPartitions),
  recordQueryCandidates: wrap(addon.recordQueryCandidates),
  // Ad-hoc aggregation (behaviors/aggregation.md): a malformed spec throws a
  // plain TypeError; a data-dependent failure an AggregationError.
  recordAggregate: wrap(addon.recordAggregate),
  // Rollup sheets (behaviors/rollups.md): the stamped read-through and the
  // non-fresh survey, opening the rollup sheet from the tree each call.
  rollupQuery: wrap(addon.rollupQuery),
  rollupGet: wrap(addon.rollupGet),
  rollupStatus: wrap(addon.rollupStatus),
  // The whole-sheet check (behaviors/references.md): schema + references
  // over every record at a tree, writing nothing.
  checkRecords: wrap(addon.checkRecords),
  sheetGeometry: wrap(addon.sheetGeometry),
  rollupAggregate: wrap(addon.rollupAggregate),
  treeReadBlob: wrap(addon.treeReadBlob),
  treeEntryHash: wrap(addon.treeEntryHash),
  blobRead: wrap(addon.blobRead),
  treeList: wrap(addon.treeList),
  tagSet: wrap(addon.tagSet),
  blobHeader: wrap(addon.blobHeader),
  templateFieldNames: wrap(addon.templateFieldNames),
  // Secondary indexing (lazy, in-memory). A unique conflict surfaces as a typed
  // IndexError(index_unique_conflict).
  recordIndexUnique: wrap(addon.recordIndexUnique),
  recordIndexMulti: wrap(addon.recordIndexMulti),
  // Substrate (holo-tree) read/write counters — bulk benchmark instrumentation.
  substrateStats: addon.substrateStats,
  substrateReset: addon.substrateReset,
  // Diff / patch primitives (RFC 6902 createPatch, RFC 7396 mergePatch).
  createPatch: wrap(addon.createPatch),
  applyMergePatch: wrap(addon.applyMergePatch),
  // Orchestration: Sheet / Transaction / Store state machine (sheet-store-core).
  // CoreTransaction is the stateful two-phase-protocol driver. Raw class — its
  // methods throw structured errors carrying `gitsheetsClass`/`code`; map with
  // `mapCoreError` where a typed instance is wanted.
  CoreTransaction: addon.CoreTransaction,
  coreDiscoverSheets: wrap(addon.coreDiscoverSheets),
  syncBranch: wrap(addon.syncBranch),
  isAncestor: wrap(addon.isAncestor),
  mergeSheets: wrap(addon.mergeSheets),
  mergeRecordTexts: wrap(addon.mergeRecordTexts),
  coreCheckValidators: wrap(addon.coreCheckValidators),
  sheetConfigCheck: wrap(addon.sheetConfigCheck),
  // Consumer-side contract verification — the two-rung ladder behind
  // `openSheet(name, { contract })` (specs/behaviors/contracts.md "Consumer
  // verification"). A verification failure raises a typed
  // ContractError(contract_unsatisfied) carrying the conformance report.
  verifySheetContract: wrap(addon.verifySheetContract),
  // Markdown / mdx content-type codec. serialize/parse can raise a typed
  // ValidationError/ConfigError; the H1 + normalize helpers are pure. Body
  // NORMALIZATION is native — `markdownSerialize` runs the embedded
  // `dprint-plugin-markdown` formatter (unless `normalize: false` is passed), and
  // `markdownNormalizeBody` exposes it directly (see gitsheets_core::codec docs).
  markdownSerialize: wrap(addon.markdownSerialize),
  markdownParse: wrap(addon.markdownParse),
  markdownParseHeaderOnly: wrap(addon.markdownParseHeaderOnly),
  markdownExtractH1: addon.markdownExtractH1,
  markdownRewriteH1: addon.markdownRewriteH1,
  markdownNormalizeBody: addon.markdownNormalizeBody,
  // Boundary-test entry: throws the typed class for a given stable code.
  simulateCoreError: wrap(addon.simulateCoreError),
  // Error machinery.
  mapCoreError,
  GitsheetsError,
  ConfigError,
  ValidationError,
  TransactionError,
  IndexError,
  RefError,
  PathTemplateError,
  NotFoundError,
  ContractError,
  AggregationError,
};
