/** One archive date: its revision chain, correction chain and each snapshot's root. */

import { archiveUrl } from "../consumer/discovery.js";
import type { ArchiveSnapshot, DiscoveryFeed } from "../core/types.js";
import { snapshotChainErrors, snapshotCorrectionErrors, snapshotRootErrors } from "./checks.js";
import {
  entryHasHistory,
  type FeedLog,
  logProofErrors,
  previousEntryToJudge,
  snapshotLogErrors,
} from "./log.js";
import { parseDocument } from "./schemas.js";
import type { Session } from "./session.js";

export async function checkArchive(s: Session, feed: DiscoveryFeed, date: string): Promise<void> {
  const url = archiveUrl(feed, date);
  const got = await s.getJson("archive", url);
  if (!got) return;
  const a = s.parsed("archive", url, parseDocument("archive", got.value));
  if (!a) return;
  s.stats.archive_dates++;
  if (a.feed_id !== feed.feed_id)
    s.r.fail("archive", url, `feed_id ${a.feed_id} is not ${feed.feed_id}`);
  if (a.date !== date) s.r.fail("archive", url, `date ${a.date} is not the requested ${date}`);
  const previous: ArchiveSnapshot[] = [];
  for (const [i, snapshot] of a.snapshots.entries()) {
    const subject = `${url} r${snapshot.revision}`;
    const errors = snapshotChainErrors(date, snapshot, i, previous[previous.length - 1] ?? null);
    const cid = snapshot.declaration.contract_id;
    const other = s.declarations.get(cid);
    if (!other) s.stats.snapshots++;
    else if (other.date !== date || other.snapshot.revision !== snapshot.revision) {
      errors.push(
        `declaration ${cid} is also listed for ${other.date} r${other.snapshot.revision}`,
      );
    }
    const inLog = await checkSnapshotLog(s, feed, snapshot, subject);
    s.declarations.set(cid, { feedId: feed.feed_id, date, snapshot, inLog });
    s.r.expect("archive", subject, errors, "revision chain");
    if (previous.length > 0)
      s.r.expect(
        "correction",
        subject,
        snapshotCorrectionErrors(snapshot, previous),
        "correction chain",
      );
    s.r.expect(
      "declaration",
      subject,
      snapshotRootErrors(snapshot),
      "root rebuilt from the archive",
    );
    for (const item of snapshot.items) s.addItem(item, subject);
    previous.push(snapshot);
  }
  checkLogEntriesServed(s, feed, date, url, a.snapshots);
}

/** VERIFY "Check a snapshot" step 6; true when the snapshot is in the feed's verified log. */
async function checkSnapshotLog(
  s: Session,
  feed: DiscoveryFeed,
  snapshot: ArchiveSnapshot,
  subject: string,
): Promise<boolean> {
  if (feed.history !== "log") {
    if (snapshot.declaration.log_index !== undefined)
      s.r.fail("log", subject, "a feed that keeps every declaration active serves no log_index");
    return false;
  }
  const log = s.logs.get(feed.feed_id);
  if (!log) {
    // Without a verified log document only the served proof can be folded.
    s.r.expect("log", subject, logProofErrors(snapshot, feed.feed_id), "log_proof folds");
    return false;
  }
  const previous = await previousHasHistory(s, feed, snapshot, log);
  return s.r.expect(
    "log",
    subject,
    previous.error ? [previous.error] : snapshotLogErrors(snapshot, log, previous.known),
    "entry, history and proofs match the log",
  );
}

/**
 * Whether the declaration before a snapshot that serves a null
 * `consistency_proof` has a history, from its snapshot: one this run saw, or
 * else the archive of its date, read for it.
 */
async function previousHasHistory(
  s: Session,
  feed: DiscoveryFeed,
  snapshot: ArchiveSnapshot,
  log: FeedLog,
): Promise<{ known?: boolean; error?: string }> {
  const entry = previousEntryToJudge(snapshot, log);
  if (!entry) return {};
  const seen = s.declarations.get(entry.contract_id);
  if (seen) return { known: (seen.snapshot.declaration.history ?? null) !== null };
  const url = archiveUrl(feed, entry.as_of.slice(0, 10));
  const got = await s.getJson("archive", url);
  const doc = got && s.parsed("archive", url, parseDocument("archive", got.value));
  const known = doc ? entryHasHistory(entry, doc.snapshots) : null;
  return known === null
    ? {
        error: `consistency_proof is null and the previous entry's snapshot is not served at ${url}`,
      }
    : { known };
}

/** VERIFY "Check the log" step 3: every log entry of a date checked is served by its archive. */
function checkLogEntriesServed(
  s: Session,
  feed: DiscoveryFeed,
  date: string,
  url: string,
  snapshots: readonly ArchiveSnapshot[],
): void {
  const log = s.logs.get(feed.feed_id);
  if (!log) return;
  const served = new Set(snapshots.map((x) => x.declaration.contract_id));
  for (const e of log.entries)
    if (e.as_of.slice(0, 10) === date && !served.has(e.contract_id))
      s.r.fail("log", url, `log entry ${e.log_index} (${e.contract_id}) is not in the archive`);
}
