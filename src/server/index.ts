/**
 * `@fairmint/cadf/server`: the public feed routes (SPEC.md 9) as plain
 * functions over a `FeedHost` (one or more `FeedServerContext`s under one
 * base URL), with no web framework and no storage.
 * A host supplies a `PublicFeedReader` over its storage and serves
 * `createFeedHandler(host)`, or routes requests to the handlers itself; every
 * document is canonical JSON with a strong `ETag`.
 *
 * @module @fairmint/cadf/server
 */
export {
  DEFAULT_PAGE_SIZE,
  DEFAULT_SETTLE_SECONDS,
  feedUrls,
  MAX_LOG_PAGE_SIZE,
  MAX_PAGE_SIZE,
  parseSigningKeys,
  publisherUrls,
  RESERVED_FEED_IDS,
  type ServingConfig,
} from "./config.js";
export {
  type FeedHost,
  FeedHttpError,
  type FeedHttpStatus,
  type FeedServerContext,
} from "./context.js";
export { CursorError, decodeCursor, encodeCursor, START_CURSOR } from "./cursor.js";
export {
  buildArchive,
  buildAtom,
  buildDiscovery,
  buildFeedPage,
  DECLARATION_PACKAGE_ID,
  DECLARATION_PACKAGE_NAME,
  DECLARATION_TEMPLATE,
  type DiscoveryFeedInput,
  EMPTY_FEED_GENERATED_AT,
  type PublisherIdentity,
  toJsonText,
} from "./documents.js";
export {
  archiveResponse,
  discoveryResponse,
  feedAtomResponse,
  feedContext,
  feedJsonResponse,
  feedPage,
  hostFeeds,
  keyResponse,
  logConsistencyResponse,
  logResponse,
  methodologyResponse,
} from "./handlers.js";
export {
  CACHE_CONTROL,
  CONTENT_TYPE,
  documentResponse,
  ifNoneMatchHits,
  strongEtag,
} from "./http.js";
export {
  buildLog,
  buildLogConsistency,
  type LogPage,
  logMembersFinder,
  type ServedLog,
  servedLog,
} from "./log.js";
export {
  comparePositions,
  type LogLister,
  MemoryFeedReader,
  publishedLogOf,
  publishedSnapshotOf,
  type SnapshotLister,
} from "./memory.js";
export type {
  FeedPosition,
  PublicFeedReader,
  PublishedItem,
  PublishedLog,
  PublishedLogEntry,
  PublishedLogHead,
  PublishedSnapshot,
} from "./reader.js";
export {
  createFeedHandler,
  type FeedHandlerOptions,
  type FeedRequest,
  feedErrorResponse,
  parseFeedQuery,
  parseLogQuery,
  routeFeedRequest,
} from "./router.js";
export {
  type ActiveKey,
  type ArchiveReader,
  activeKeyFor,
  type BundledMethodology,
  bundledMethodologyFrom,
  isMethodologyName,
  methodologyText,
  signingKeys,
} from "./sources.js";
export { compareUtcTimestamps, isCalendarDate, isUtcTimestamp } from "./time.js";
