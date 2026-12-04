/**
 * `@fairmint/cadf/consumer`: read and verify a CADF feed anywhere, a browser
 * included. It imports no Node.js built-in: hashing and Ed25519 are
 * `@noble`, randomness is not needed, and the network is an injectable
 * `fetch` (default `globalThis.fetch`).
 *
 * 1. `discover(baseUrl)`: the publisher's discovery document, which lists
 *    every feed and signing key. Take every other URL from it.
 * 2. `pollFeed(feed, state)`: the items published since the stored cursor
 *    (`start` the first time), following `next` while `has_more`, with
 *    `If-None-Match` on a repeat poll.
 * 3. `verifyItem(raw, context)` and `verifyArchive(feed, date, context)`:
 *    VERIFY.md's item and snapshot checks, the same functions `cadf validate`
 *    runs.
 * 4. `ItemStore`: deduplicates on `item_id` (replays skipped, conflicts
 *    flagged and never replaced) and applies corrections.
 *
 * `syncFeed` does steps 2 to 4 in one call.
 */

export type {
  ArchiveDocument,
  CadfItem,
  DiscoveryDocument,
  DiscoveryFeed,
  FeedDocument,
  SigningKey,
  Supersession,
} from "../core/types.js";
export {
  archiveUrl,
  DISCOVERY_PATH,
  type Discovery,
  discover,
  discoveryUrl,
  selectFeed,
} from "./discovery.js";
export {
  ConsumerError,
  type FetchLike,
  type FetchOptions,
  type FetchResponse,
  isJsonObject,
  type JsonObject,
} from "./http.js";
export {
  type FeedPoll,
  initialPollState,
  type PollOptions,
  type PollState,
  pollFeed,
  START,
} from "./poll.js";
export {
  type AddOutcome,
  type AddResult,
  ItemStore,
  type ItemStoreState,
  type StoredItem,
} from "./store.js";
export { type SyncedItem, type SyncOptions, type SyncResult, syncFeed } from "./sync.js";
export {
  type ArchiveVerification,
  type Check,
  type ItemBinding,
  type ItemVerification,
  MethodologyCache,
  type MethodologyFetch,
  type SnapshotVerification,
  type VerifyContext,
  verifyArchive,
  verifyItem,
} from "./verify.js";
