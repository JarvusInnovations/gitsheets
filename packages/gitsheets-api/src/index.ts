// Public exports of gitsheets-api. See specs/api/http.md § Exports.

export { gitsheetsApi } from './plugin.js';
export { localBackend } from './backend/local.js';
export { isLocalRequest, isLoopbackAddress, isLoopbackHost, isSameOrigin, localAuthorize, parseHost, type RequestFacts } from './auth.js';
export type {
  Action,
  Actor,
  Attachment,
  AttachmentInfo,
  Authorize,
  AuthorizeTarget,
  Backend,
  BeforeWrite,
  Change,
  ChangeFacts,
  ChangeTarget,
  CommitMeta,
  GitsheetsApiOptions,
  LocalBackendOptions,
  MergeConflict,
  Problem,
  ProblemDocument,
  RecordEntry,
  SheetError,
  SheetInfo,
  SheetListing,
  SheetGeometry,
  SheetPolicy,
  Submission,
  SubmissionDetail,
  ValidationIssue,
  WriteBody,
  WriteDraft,
  WriteInput,
} from './types.js';
