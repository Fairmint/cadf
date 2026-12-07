/**
 * `@fairmint/cadf/validate`: VERIFY.md as code. `validateFeed` checks a
 * served feed end to end (what `cadf validate` runs); the pure check
 * functions, the JSON Schemas and the profiles serve a verifier that keeps
 * its own loop; the ledger fetchers confirm declarations on Canton.
 */
export {
  correctionErrors,
  itemDeclarationErrors,
  itemIdErrors,
  itemSignatureErrors,
  methodologyDocumentErrors,
  methodologyErrors,
  methodologyHashErrors,
  releaseProblems,
  snapshotChainErrors,
  snapshotCorrectionErrors,
  snapshotRootErrors,
} from "./checks.js";
export {
  type DisclosureDeclarationFetcherOptions,
  disclosureDeclarationFetcher,
} from "./disclosure-fetcher.js";
export {
  type FetchHttpClientOptions,
  fetchHttpClient,
  type HttpClient,
  type HttpResponse,
} from "./http.js";
export {
  type JsonApiDeclarationFetcherOptions,
  jsonApiDeclarationFetcher,
} from "./json-api-fetcher.js";
export type { SchemaError } from "./json-schema.js";
export {
  type ActiveDeclaration,
  type DeclarationContext,
  type DeclarationFetcher,
  type DeclarationLookup,
  declarationMatchErrors,
  type LedgerDeclaration,
  LedgerError,
  parseDeclarationArgument,
} from "./ledger.js";
export { clientCredentialsToken } from "./oauth.js";
export {
  CADF_CHECK_CHOICE,
  CADF_CHECK_PACKAGE_ID,
  CADF_CHECK_PACKAGES,
  KNOWN_DECLARATION_PACKAGES,
} from "./packages.js";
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
  CHECKS,
  type CheckCounts,
  type CheckId,
  type Finding,
  type FindingStatus,
  formatReport,
  type ValidationReport,
} from "./report.js";
export { type DocumentKind, type Parsed, parseDocument, validateDocument } from "./schemas.js";
export { type ValidateOptions, validateFeed } from "./validator.js";
