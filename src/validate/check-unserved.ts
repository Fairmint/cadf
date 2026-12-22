/**
 * Whether the feed's pages serve every snapshot its log lists. A page is not
 * signed as a whole, so a host can leave an item or a correction out of it
 * and every item it does serve still verifies; SPEC.md 9.2 has the walk from
 * `start` return all of them.
 */
import type { DiscoveryFeed } from "../core/types.js";
import type { Walked } from "./check-feed.js";
import type { FeedLog } from "./log.js";
import type { DeclarationEntry, Session } from "./session.js";

/**
 * A server holds new snapshots back from its pages for a moment
 * (`settleSeconds`, 120 by default), so that a cursor never passes one.
 */
const SETTLED_MS = 60 * 60 * 1000;

/** True for a time within the last hour (or the next, for a clock that is off). */
function isRecent(recordTime: string): boolean {
  return Math.abs(Date.now() - Date.parse(recordTime)) < SETTLED_MS;
}

/** The log index of each entry, by the entry's own declaration. */
function indexOf(log: FeedLog): Map<string, number> {
  return new Map(log.entries.map((e, i) => [e.contract_id, i]));
}

/** The log index of the newest snapshot in `contracts`, or -1. */
function newestOf(log: FeedLog, contracts: Iterable<string>): number {
  const index = indexOf(log);
  let newest = -1;
  for (const cid of contracts) newest = Math.max(newest, index.get(cid) ?? -1);
  return newest;
}

/** The declarations the feed's pages name: the walk's, and the newest page's, which may show more. */
function pageContracts({ walkOrder, newest }: Walked): string[] {
  const named = (newest?.items ?? []).flatMap((i) => i.evidence.anchor?.contract_id ?? []);
  return [...walkOrder, ...named];
}

/**
 * The dates of the log's snapshots that a whole walk from `start` served
 * nothing of, though the pages serve it or a newer one. Their archives are read too, to
 * name what is missing.
 */
export function unservedDates(s: Session, feed: DiscoveryFeed, walked: Walked): string[] {
  const log = s.logs.get(feed.feed_id);
  if (!log || !walked.allIds) return [];
  const served = new Set(walked.walkOrder);
  return log.entries
    .slice(0, newestOf(log, pageContracts(walked)) + 1)
    .filter((e) => !served.has(e.contract_id))
    .map((e) => e.as_of.slice(0, 10));
}

/**
 * After a whole walk from `start`, fails for each archived item that it did
 * not serve, up to the newest snapshot the pages serve. A newer one may
 * be waiting for the pages; when the pages are behind the log for over an
 * hour, that is a warning.
 */
export function checkUnserved(s: Session, feed: DiscoveryFeed, walked: Walked): void {
  const log = s.logs.get(feed.feed_id);
  if (!log || !walked.newest) return;
  const { allIds, newestIds } = walked;
  const newest = newestOf(log, pageContracts(walked));
  if (allIds) {
    let complete = true;
    for (const entry of s.declarations.values()) {
      if (entry.feedId !== feed.feed_id || !entry.inLog) continue;
      if (Number(entry.snapshot.declaration.log_index) > newest) continue;
      if (!reportUnserved(s, feed, entry, allIds)) complete = false;
    }
    if (complete) s.r.pass("feed.paging", feed.feed_url, "the walk serves every logged snapshot");
  }
  // An invalid item (reported) does not say which snapshot it is of.
  if (walked.newest.items.length < newestIds.size) return;
  const behind = log.size - 1 - newest;
  if (behind > 0 && !isRecent(log.head.record_time))
    s.r.warn(
      "feed.paging",
      feed.feed_url,
      `the log lists ${behind} snapshot(s) newer than any the pages serve`,
    );
}

/** Reports the items of `entry` that are not in `servedIds`; true when there are none. */
function reportUnserved(
  s: Session,
  feed: DiscoveryFeed,
  entry: DeclarationEntry,
  servedIds: ReadonlySet<string>,
): boolean {
  const missing = entry.snapshot.items.filter((i) => !servedIds.has(i.item_id));
  if (missing.length === 0) return true;
  const which = `${entry.date} r${entry.snapshot.revision}`;
  const message = `the walk from start leaves out ${missing.length} item(s) of the snapshot ${which} (${missing[0]?.item_id}), though the log lists it and the pages serve it or a newer one`;
  // Two publishers' clocks may disagree by a moment about which of two new snapshots came first.
  if (isRecent(entry.snapshot.declaration.record_time))
    s.r.warn("feed.paging", feed.feed_url, message);
  else s.r.fail("feed.paging", feed.feed_url, message);
  return false;
}
