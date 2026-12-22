/**
 * VERIFY.md "Check the log" for one feed: the log document, every page of it,
 * rebuilt and checked against the recorded heads, the largest of which the
 * consistency route must also prove a prefix of the head. The head is
 * recorded only once its feed passed (`recordVerifiedHeads`).
 */
import type { DiscoveryFeed } from "../core/types.js";
import { withRecordedKeys } from "./keys.js";
import {
  advanceRecordedHead,
  type FeedLog,
  largestRecordedHead,
  logConsistencyErrors,
  logConsistencyUrl,
  readLogPages,
  recordedHeadErrors,
  verifyLogDocument,
} from "./log.js";
import { parseDocument } from "./schemas.js";
import type { Session } from "./session.js";

/**
 * Reads every page of the feed's log document and rebuilds it; reports each
 * problem and returns the log, or null. `etag` checks the first page's ETag;
 * a 404 for that page is left to `onNotFound`, when given.
 */
export async function readLog(
  s: Session,
  feed: DiscoveryFeed,
  options: { etag?: boolean; onNotFound?: () => void } = {},
): Promise<FeedLog | null> {
  const url = feed.log_url;
  let first = true;
  const { onNotFound } = options;
  const read = async (page: string) => {
    const got = await s.getJson("log", page, {
      ...(options.etag && first ? { etag: "log" as const } : {}),
      ...(onNotFound && first ? { onNotFound } : {}),
    });
    first = false;
    return got ? s.parsed("log", page, parseDocument("log", got.value)) : null;
  };
  const { maxLogPages } = s.opts;
  const { doc, errors } = await readLogPages(
    url,
    read,
    maxLogPages !== undefined ? { maxPages: maxLogPages } : {},
  );
  for (const e of errors) s.r.fail("log", url, e);
  if (!doc) return null;
  const { log, errors: rebuild } = verifyLogDocument(doc, feed.feed_id, s.discovery ?? undefined);
  s.r.expect("log", url, rebuild, `${doc.entries.length} entries rebuild to the head's root`);
  return log;
}

/** Times a run reads a feed's log again for snapshots published while it ran, and once more per this many archive dates read. */
const MAX_REFRESHES = 3;
const DATES_PER_REFRESH = 10;

/**
 * Reads the feed's log again after something showed a newer head, and puts it
 * in place of the one read before, which it must extend. True when there is a
 * new head. The times are limited, so a host cannot keep a run going.
 */
export async function refreshLog(s: Session, feed: DiscoveryFeed): Promise<boolean> {
  const { feed_id: feedId, log_url: url } = feed;
  const log = s.logs.get(feedId);
  const refreshes = s.logRefreshes.get(feedId) ?? 0;
  const read = s.archiveReads.get(feedId)?.size ?? 0;
  if (!log || refreshes >= MAX_REFRESHES + read / DATES_PER_REFRESH) return false;
  s.logRefreshes.set(feedId, refreshes + 1);
  const again = await readLog(s, feed);
  if (!again) {
    s.withholdHead(feedId, "the log could not be read again after its head moved");
    return false;
  }
  if (again.head.contract_id === log.head.contract_id) return false;
  const errors = recordedHeadErrors(again, [log.recorded(new Date().toISOString())]);
  const extended = `read again after its head moved, the log of ${feedId} extends the one read first`;
  if (!s.r.expect("log", url, errors, extended)) {
    s.withholdHead(feedId, "the log read again does not extend the one read first");
    return false;
  }
  s.logs.set(feedId, again);
  return true;
}

/** Checks the feed's log; true when its route answered 404, which the caller reports (`reportNoLog`). */
export async function checkLog(s: Session, feed: DiscoveryFeed): Promise<boolean> {
  const recorded = s.heads.filter((h) => h.feed_id === feed.feed_id);
  let notFound = false;
  const log = await readLog(s, feed, {
    etag: true,
    onNotFound: () => {
      notFound = true;
    },
  });
  if (!log) return notFound;
  const url = feed.log_url;
  s.logs.set(feed.feed_id, log);
  let consistent = true;
  if (recorded.length === 0)
    s.r.skip("log", url, "no head of this feed was recorded before (--state)");
  else
    consistent = s.r.expect(
      "log",
      url,
      recordedHeadErrors(log, recorded),
      `extends every recorded head (${recorded.length})`,
    );
  // The rebuilt log was compared with every recorded head above. The route is asked once,
  // for the largest: each run records a head, and one request per head would only grow.
  // Without recorded heads, it is still checked from the log's first entry.
  const from = largestRecordedHead(recorded, feed.feed_id) ?? { size: "1", root: log.rootAt(1) };
  if (!(await checkConsistencyRoute(s, feed, log, from))) consistent = false;
  if (!consistent)
    s.withholdHead(feed.feed_id, "the log is not consistent with the recorded heads");
  return false;
}

/**
 * A log route that answers 404. A feed serves no log before its first
 * declaration, so that alone is no failure; with an item served, or a head
 * recorded before, a missing log is a log that is hidden.
 */
export function reportNoLog(s: Session, feed: DiscoveryFeed, nothingServed: boolean): void {
  const recorded = s.heads.some((h) => h.feed_id === feed.feed_id);
  if (nothingServed && !recorded)
    s.r.skip("log", feed.log_url, "HTTP 404: the feed has published nothing yet");
  else s.r.fail("log", feed.log_url, "HTTP 404, expected 200");
}

/**
 * VERIFY "Check the log" step 4 through `/log/consistency`, for a head of at
 * most the log's size; false when the route failed. A proof to a larger log
 * than the one read means a snapshot was published in between: both are read
 * again.
 */
async function checkConsistencyRoute(
  s: Session,
  feed: DiscoveryFeed,
  log: FeedLog,
  from: { size: string; root: string },
): Promise<boolean> {
  const m = Number(from.size);
  if (!Number.isSafeInteger(m) || m < 1 || m > log.size) return true;
  const url = logConsistencyUrl(feed.log_url, m);
  const got = await s.getJson("log", url);
  const doc = got && s.parsed("log", url, parseDocument("logConsistency", got.value));
  if (!doc) return false;
  if (Number(doc.to) > log.size && (await refreshLog(s, feed)))
    return checkConsistencyRoute(s, feed, s.logs.get(feed.feed_id) ?? log, from);
  return s.r.expect(
    "log",
    url,
    logConsistencyErrors(doc, from, log.head.history),
    `proves the log of ${m} entries is a prefix of the head's`,
  );
}

/**
 * Records each feed's head (`--state`) whose feed passed VERIFY "Check the
 * log" step 4: its log rebuilt and is consistent with the recorded heads, the
 * ledger (if checked) confirmed the head, found no fork and passed the ledger
 * and prefix check of each declaration looked up, every feed page walked
 * could be read, every archive read serves every log entry of its date, and
 * every snapshot checked passed, as did the binding of every item whose own
 * checks passed. An item failing only its own checks (a bad signature or the
 * served-item schema) and failures in other feeds do not withhold it. The new
 * head takes the place of the feed's earlier ones, which its log extends. The
 * keys of the feed's items that passed every check are recorded with it.
 */
export function recordVerifiedHeads(s: Session): void {
  for (const [feedId, log] of s.logs) {
    if (s.headWithheld.has(feedId)) continue;
    s.heads = advanceRecordedHead(s.heads, log.recorded(new Date().toISOString()));
    const ids = s.acceptedKeys.get(feedId) ?? [];
    s.recordedKeys = withRecordedKeys(s.recordedKeys, feedId, ids, s.publishedKeys);
  }
}
