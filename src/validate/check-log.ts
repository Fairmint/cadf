/**
 * VERIFY.md "Check the log" for one feed: the log document, every page of it,
 * rebuilt and checked against the recorded heads, each of which the
 * consistency route must also prove a prefix of the head. The head is
 * recorded only once its feed passed (`recordVerifiedHeads`).
 */
import type { DiscoveryFeed } from "../core/types.js";
import {
  type FeedLog,
  logConsistencyErrors,
  logConsistencyUrl,
  readLogPages,
  recordedHeadErrors,
  verifyLogDocument,
  withRecordedHead,
} from "./log.js";
import { parseDocument } from "./schemas.js";
import type { Session } from "./session.js";

/**
 * Reads every page of the feed's log document and rebuilds it; reports each
 * problem and returns the log, or null. `etag` checks the first page's ETag.
 */
export async function readLog(
  s: Session,
  feed: DiscoveryFeed,
  etag: boolean,
): Promise<FeedLog | null> {
  const url = feed.log_url;
  if (feed.history !== "log" || url === undefined) return null;
  let first = true;
  const { doc, errors } = await readLogPages(url, async (page) => {
    const got = await s.getJson("log", page, etag && first ? { etag: "log" } : {});
    first = false;
    return got ? s.parsed("log", page, parseDocument("log", got.value)) : null;
  });
  for (const e of errors) s.r.fail("log", url, e);
  if (!doc) return null;
  const { log, errors: rebuild } = verifyLogDocument(doc, feed.feed_id, s.discovery ?? undefined);
  s.r.expect("log", url, rebuild, `${doc.entries.length} entries rebuild to the head's root`);
  return log;
}

export async function checkLog(s: Session, feed: DiscoveryFeed): Promise<void> {
  const recorded = s.heads.filter((h) => h.feed_id === feed.feed_id);
  if (feed.history !== "log" && recorded.length > 0) {
    // Recorded heads prove the feed had a log; without this, dropping it would skip step 4.
    const newest = recorded.reduce((m, h) => Math.max(m, Number(h.size)), 0);
    s.r.fail(
      "log",
      feed.feed_url,
      `discovery says keep-active, but ${recorded.length} head(s) of this feed were recorded (newest of size ${newest}): a feed moves from keep active to a log once and never back`,
    );
    // No log is read, so no head of this feed is recorded this run.
    return;
  }
  const log = await readLog(s, feed, true);
  if (!log || feed.log_url === undefined) return;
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
  // Without recorded heads, the route is still checked from the log's first entry.
  const froms = recorded.length > 0 ? recorded : [{ size: "1", root: log.rootAt(1) }];
  for (const h of froms) if (!(await checkConsistencyRoute(s, url, log, h))) consistent = false;
  if (!consistent)
    s.withholdHead(feed.feed_id, "the log is not consistent with the recorded heads");
}

/**
 * VERIFY "Check the log" step 4 through `/log/consistency`, for a head of at
 * most the log's size; false when the route failed.
 */
async function checkConsistencyRoute(
  s: Session,
  logUrl: string,
  log: FeedLog,
  from: { size: string; root: string },
): Promise<boolean> {
  const m = Number(from.size);
  if (!Number.isSafeInteger(m) || m < 1 || m > log.size) return true;
  const url = logConsistencyUrl(logUrl, m);
  const got = await s.getJson("log", url);
  const doc = got && s.parsed("log", url, parseDocument("logConsistency", got.value));
  if (!doc) return false;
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
 * served-item schema) and failures in other feeds do not withhold it.
 */
export function recordVerifiedHeads(s: Session): void {
  for (const [feedId, log] of s.logs)
    if (!s.headWithheld.has(feedId))
      s.heads = withRecordedHead(s.heads, log.recorded(new Date().toISOString()));
}
