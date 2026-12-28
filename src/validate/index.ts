/**
 * `@fairmint/cadf/validate`: VERIFY.md as code. `validateFeed` checks a
 * served feed end to end (what `cadf validate` runs); the pure check
 * functions, the JSON Schemas and the profiles serve a verifier that keeps
 * its own loop; the ledger fetchers confirm declarations on Canton, and
 * the log functions check a feed's history log.
 *
 * @module @fairmint/cadf/validate
 */
export {
  correctionErrors,
  correctionKeepErrors,
  itemDeclarationErrors,
  itemIdErrors,
  itemPeriodErrors,
  itemSignatureErrors,
  type MethodologyDocumentOptions,
  methodologyDocumentErrors,
  methodologyErrors,
  methodologyHashErrors,
  methodologyRuleErrors,
  releaseErrors,
  snapshotChainErrors,
  snapshotCorrectionErrors,
  snapshotRootErrors,
} from "./checks.js";
export {
  type DisclosureDeclarationFetcherOptions,
  disclosureDeclarationFetcher,
} from "./disclosure-fetcher.js";
export type { ExpectedPublisher } from "./expect.js";
export { confirmHead, forkErrors, type HeadCheck } from "./head.js";
export {
  type FetchHttpClientOptions,
  fetchHttpClient,
  type HttpClient,
  type HttpResponse,
  type ValidateFetch,
} from "./http.js";
export {
  type JsonApiDeclarationFetcherOptions,
  jsonApiDeclarationFetcher,
} from "./json-api-fetcher.js";
export type { SchemaError } from "./json-schema.js";
export type { RecordedKey } from "./keys.js";
export {
  type ActiveDeclaration,
  type CreatedIn,
  type DeclarationContext,
  type DeclarationFetcher,
  type DeclarationLookup,
  type DisclosureReference,
  declarationMatchErrors,
  type FoundDeclaration,
  headMatchErrors,
  type LedgerDeclaration,
  LedgerError,
  type ListedDeclaration,
  parseDeclarationArgument,
} from "./ledger.js";
export {
  advanceRecordedHead,
  FeedLog,
  itemLogErrors,
  type LogDocumentCheck,
  type LogPageReader,
  logConsistencyErrors,
  logConsistencyUrl,
  logPageUrl,
  logProofErrors,
  type RecordedHead,
  readLogPages,
  recordedHeadErrors,
  snapshotLogErrors,
  verifyLogDocument,
  withRecordedHead,
} from "./log.js";
export { clientCredentialsToken } from "./oauth.js";
export {
  CADF_CHECK_CHOICE,
  CADF_CHECK_PACKAGE_ID,
  CADF_CHECK_PACKAGES,
  KNOWN_DECLARATION_PACKAGES,
} from "./packages.js";
export {
  type PqsDeclarationFetcherOptions,
  type PqsQuery,
  pqsDeclarationFetcher,
} from "./pqs-fetcher.js";
export {
  bundledProfiles,
  checkItemProfile,
  type ProfileCheck,
  type ProfileDefinition,
  type ProfileMetric,
  parseProfile,
  profileRef,
} from "./profiles.js";
export {
  type AnchorStatus,
  CHECKS,
  type CheckCounts,
  type CheckId,
  type FeedCoverage,
  type Finding,
  type FindingStatus,
  formatReport,
  type SnapshotAnchor,
  type ValidationReport,
} from "./report.js";
export {
  type DocumentKind,
  type Parsed,
  parseDocument,
  readDocument,
  unknownMembers,
  unknownValues,
  validateDocument,
} from "./schemas.js";
export {
  type SeriesFinding,
  type SeriesInput,
  type SeriesProblems,
  type SeriesSnapshot,
  seriesProblems,
} from "./series.js";
export { type ValidateOptions, validateFeed } from "./validator.js";
