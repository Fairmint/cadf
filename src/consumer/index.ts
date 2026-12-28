/**
 * `@fairmint/cadf/consumer` (also the package root, `@fairmint/cadf`): read
 * and verify a CADF feed anywhere, a browser included. It imports no Node.js
 * built-in: hashing and Ed25519 are `@noble`, and the network is an
 * injectable `fetch` (default `globalThis.fetch`).
 *
 * The short way, `followFeed`, does everything below and keeps one state:
 *
 *     const feed = followFeed("https://publisher.example", { state: saved });
 *     const { newlyEffective } = await feed.sync();
 *     console.table(feed.latest());
 *     save(feed.toJSON());
 *
 * The parts, for a caller that keeps its own state:
 *
 * 1. `discover(baseUrl)`: the publisher's discovery document, which lists
 *    every feed and signing key. Take every other URL from it, and read it
 *    again before each sync.
 * 2. `pollFeed(feed, state, { discovery })`: the items published since the
 *    stored cursor (`start` the first time), following `next` while
 *    `has_more`, with `If-None-Match` on a repeat poll. Each page's envelope
 *    is checked against discovery, as `cadf validate` checks it; each item,
 *    one that is not an object included, is left to step 3.
 * 3. `verifyItem(raw, context)`, `verifyLog(feed, context)` and
 *    `verifyArchive(feed, date, context)`: VERIFY.md's item, log and snapshot
 *    checks, the same functions `cadf validate` runs. A past snapshot
 *    is committed by the head: `verifyLog` rebuilds the log,
 *    checks it extends every head recorded before and, given a ledger
 *    fetcher, confirms the head on Canton; `verifyArchive` checks each
 *    snapshot's entry and proofs against it.
 * 4. `ItemStore`: deduplicates on `item_id`, keeps each copy's status, flags
 *    conflicts between verified copies and applies corrections. `compact` keeps
 *    it small.
 *
 * `syncFeed` does steps 2 to 4 in one call, and says in its result what held
 * items back (`ok`, `blocked`). `ItemSink` and the CSV and JSONL
 * formats say how a verified item is written to a file or a warehouse load;
 * `@fairmint/cadf/sinks` appends them to files.
 *
 * @module @fairmint/cadf/consumer
 */

export type {
  ArchiveDocument,
  CadfItem,
  DiscoveryDocument,
  DiscoveryFeed,
  FeedDocument,
  LogDocument,
  SigningKey,
  ValueItem,
} from "../core/types.js";
export { START_CURSOR } from "../internal/protocol.js";
export type { Methodology, MethodologyMetric } from "../publisher/types.js";
export type { ExpectedPublisher } from "../validate/expect.js";
export type { HeadCheck } from "../validate/head.js";
export type { RecordedKey } from "../validate/keys.js";
export {
  advanceRecordedHead,
  type FeedLog,
  logConsistencyErrors,
  logConsistencyUrl,
  type RecordedHead,
} from "../validate/log.js";
export { type CnsEntry, type CnsOptions, discoverByCns, lookupCnsEntry } from "./cns.js";
export {
  archiveUrl,
  DISCOVERY_PATH,
  type Discovery,
  discover,
  discoveryUrl,
  selectFeed,
} from "./discovery.js";
export {
  type FollowEvent,
  type FollowedFeed,
  type FollowOptions,
  type FollowState,
  followFeed,
} from "./follow.js";
export {
  ConsumerError,
  DEFAULT_TIMEOUT_MS,
  type FetchLike,
  type FetchOptions,
  type FetchResponse,
  isJsonObject,
  type JsonObject,
} from "./http.js";
export { type LogContext, type LogVerification, verifyLog } from "./log.js";
export {
  type FailingEntry,
  type FeedPoll,
  initialPollState,
  type PollOptions,
  type PollState,
  pollFeed,
} from "./poll.js";
export {
  type FlowPeriod,
  flowPeriods,
  itemSeriesKey,
  latestBySeries,
  seriesOf,
  sumFlow,
  withoutWithdrawn,
} from "./series.js";
export {
  ITEM_CSV_COLUMNS,
  type ItemSink,
  itemCsvHeader,
  itemCsvRow,
  itemJsonlLine,
} from "./sink.js";
export {
  type AddOptions,
  type AddOutcome,
  type AddResult,
  type CompactedItem,
  type CompactOptions,
  type CopyStatus,
  ItemStore,
  type ItemStoreState,
  type StoredItem,
  UNKNOWN_KEY_GRACE_MS,
  type UnverifiedCopy,
  type VerifiedCopy,
} from "./store.js";
export {
  type SyncEvent,
  type SyncedItem,
  type SyncOptions,
  type SyncResult,
  syncFeed,
} from "./sync.js";
export {
  type ArchiveVerification,
  type Check,
  type ItemBinding,
  type ItemVerification,
  MethodologyCache,
  type MethodologyCacheOptions,
  type MethodologyFetch,
  problemsOf,
  type SnapshotVerification,
  type VerifyContext,
  verifyArchive,
  verifyItem,
} from "./verify.js";
