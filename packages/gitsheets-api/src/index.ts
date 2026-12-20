// Public exports of gitsheets-api. See specs/api/http.md § Exports.

export { gitsheetsApi } from './plugin.js';
export { localBackend } from './backend/local.js';
export type {
  Action,
  Actor,
  Attachment,
  AttachmentInfo,
  Authorize,
  Backend,
  Change,
  CommitMeta,
  GitsheetsApiOptions,
  LocalBackendOptions,
  Problem,
  RecordEntry,
  SheetError,
  SheetInfo,
  SheetListing,
  SheetGeometry,
  SheetPolicy,
  Submission,
  SubmissionDetail,
  WriteInput,
} from './types.js';
