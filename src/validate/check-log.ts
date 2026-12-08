/**
 * VERIFY.md "Check the log" for one feed: the log document, every page of it,
 * rebuilt and checked against the recorded heads, each of which the
 * consistency route must also prove a prefix of the head. The head is
 * recorded only once the whole run passed (`recordVerifiedHeads`).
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
  const log = await readLog(s, feed, true);
  if (!log || feed.log_url === undefined) return;
  const url = feed.log_url;
  s.logs.set(feed.feed_id, log);
  const recorded = s.heads.filter((h) => h.feed_id === feed.feed_id);
  if (recorded.length === 0)
    s.r.skip("log", url, "no head of this feed was recorded before (--state)");
  else
    s.r.expect(
      "log",
      url,
      recordedHeadErrors(log, recorded),
      `extends every recorded head (${recorded.length})`,
    );
  // Without recorded heads, the route is still checked from the log's first entry.
  const froms = recorded.length > 0 ? recorded : [{ size: "1", root: log.rootAt(1) }];
  for (const h of froms) await checkConsistencyRoute(s, url, log, h);
}

/** VERIFY "Check the log" step 4 through `/log/consistency`, for a head of at most the log's size. */
async function checkConsistencyRoute(
  s: Session,
  logUrl: string,
  log: FeedLog,
  from: { size: string; root: string },
): Promise<void> {
  const m = Number(from.size);
  if (!Number.isSafeInteger(m) || m < 1 || m > log.size) return;
  const url = logConsistencyUrl(logUrl, m);
  const got = await s.getJson("log", url);
  const doc = got && s.parsed("log", url, parseDocument("logConsistency", got.value));
  if (!doc) return;
  s.r.expect(
    "log",
    url,
    logConsistencyErrors(doc, from, log.head.history),
    `proves the log of ${m} entries is a prefix of the head's`,
  );
}

/**
 * Records each feed's head (`--state`) only when the whole run passed: a head
 * the ledger refused, that forks, whose log rebuilt a recorded history or
 * whose snapshots failed must not bind later runs.
 */
export function recordVerifiedHeads(s: Session): void {
  if (s.r.failed) return;
  for (const log of s.logs.values())
    s.heads = withRecordedHead(s.heads, log.recorded(new Date().toISOString()));
}
