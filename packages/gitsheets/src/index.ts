// Public exports for gitsheets.
// See specs/api/ for the full contract.

export * from './errors.js';

export { Repository, openRepo } from './repository.js';
export type {
  OpenRepoOptions,
  OpenSheetOptions,
  OpenSheetsOptions,
  SyncOptions,
  SyncResult,
  MergeOptions,
  MergeConflict,
  MergeResult,
  FetchOptions,
  FetchResult,
  PushOptions,
  PushResult,
  CommitInfo,
  TreeEntry,
  SourceInfo,
  SourceProblem,
  SourceReport,
  ReferenceTarget,
  ReadReferenceResult,
  ReferenceHolder,
  ReferenceUsage,
} from './repository.js';

export { Sheet, RECORD_PATH_KEY, RECORD_SHEET_KEY } from './sheet.js';
export type {
  SheetConfig,
  SheetFieldConfig,
  SortRule,
  UpsertResult,
  GeneratedFields,
  CheckRecordsOptions,
  UpsertOptions,
  WillChangeResult,
  SheetConstructorOptions,
  IndexKeyFn,
  DefineIndexOptions,
  QueryFilter,
  RangeFilter,
  QueryOptions,
  AggregateModifiers,
  AggregateSpec,
  AggregatesSpec,
  AggregateOptions,
  RollupConfig,
  AttachmentPolicy,
  MaterializeResult,
  RollupStatusEntry,
  DiffStatus,
  DiffOptions,
  DiffChange,
  AttachmentBlobHandle,
  AttachmentContent,
  AttachmentEntry,
  GeoJSONQueryOptions,
  FollowedReference,
} from './sheet.js';

export {
  GITSHEETS_ROLE_KEYWORD,
  OGC_ROLE_KEYWORD,
  PRIMARY_GEOMETRY,
  encodeGeoJSON,
  geometryOf,
  noGeometryMessage,
  readGeometryDeclaration,
  toGeoJSONFeature,
} from './geometry.js';
export type {
  EncodeGeoJSONOptions,
  GeoJSONFeature,
  GeoJSONFeatureOptions,
  GeoJSONGeometry,
  GeoJSONPosition,
  FieldGeometryDeclaration,
  GeometryDeclaration,
  PairGeometryDeclaration,
} from './geometry.js';

export {
  getFormat,
  hasFormat,
  registerFormat,
  resolveFormatConfig,
} from './format/index.js';
export type { Format, FormatConfig } from './format/index.js';

export type { RecordTitle } from './title/types.js';

export { mergePatch } from './patch.js';

export type { BlobHandle } from './working-tree.js';

export { openStore } from './store.js';
export type {
  OpenStoreOptions,
  Store,
  StoreTx,
  StoreTransactFn,
  ValidatorMap,
  InferRecord,
} from './store.js';

export { PushDaemon } from './push-daemon.js';
export type {
  PushDaemonOptions,
  PushDaemonStatus,
  PushFailureReason,
  BackoffConfig,
} from './push-daemon.js';

export { Transaction } from './transaction.js';
export type {
  Author,
  Trailer,
  Trailers,
  TransactionOptions,
  TransactionResult,
  TransactionHandler,
} from './transaction.js';

export { parseToml, parseConfigToml, stringifyRecord } from './toml.js';

export { Template } from './path-template/index.js';
export type {
  RecordLike,
  PathTemplateBlob,
  PathTemplateTree,
  PathTemplateQueryResult,
} from './path-template/index.js';

export { canonicalContractHash } from './contracts.js';
export type {
  CanonicalContractHashOptions,
  ConformanceReport,
  ContractDocumentFormat,
  ContractVerificationMode,
  OpenSheetContractOptions,
} from './contracts.js';

export { validateRecord } from './validation.js';
export type {
  JSONSchema,
  RecordCheck,
  SchemaSource,
  StandardSchemaV1,
  StandardSchemaProps,
  StandardSchemaTypes,
  StandardSchemaIssue,
  StandardSchemaResult,
  StandardSchemaFailure,
  StandardSchemaSuccess,
  StandardSchemaPathSegment,
} from './validation.js';
