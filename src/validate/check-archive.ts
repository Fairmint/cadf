/** One archive date: its revision chain, correction chain and each snapshot's root. */

import { archiveUrl } from "../consumer/discovery.js";
import type { ArchiveDocument, ArchiveSnapshot, DiscoveryFeed } from "../core/types.js";
import { refreshLog } from "./check-log.js";
import { snapshotChainErrors, snapshotCorrectionErrors, snapshotRootErrors } from "./checks.js";
import {
  type FeedLog,
  logProofErrors,
  missesNewEntry,
  servedWithNewerHead,
  snapshotLogErrors,
  unservedEntryErrors,
} from "./log.js";
import { parseDocument } from "./schemas.js";
import type { Session } from "./session.js";

/** Times one archive date is read again for snapshots published while the run read it. */
const MAX_READS = 3;

/**
 * Reads the archive of `date` and, when the two do not show the same moment,
 * the log or the archive again: a snapshot published during the run is no
 * failure of the feed (VERIFY "Check a snapshot" step 6).
 */
async function readArchive(
  s: Session,
  feed: DiscoveryFeed,
  date: string,
): Promise<ArchiveDocument | null> {
  const url = archiveUrl(feed, date);
  const reads = s.archiveReads.get(feed.feed_id) ?? new Map<string, number>();
  s.archiveReads.set(feed.feed_id, reads);
  for (let read = 1; ; read++) {
    const size = s.logs.get(feed.feed_id)?.size ?? 0;
    reads.set(date, size);
    const got = await s.getJson("archive", url);
    const a = got && s.parsed("archive", url, parseDocument("archive", got.value));
    let log = s.logs.get(feed.feed_id);
    if (!a || !log) return a;
    const isNewer = (x: FeedLog) => a.snapshots.some((y) => servedWithNewerHead(y, x));
    while (isNewer(log) && (await refreshLog(s, feed))) log = s.logs.get(feed.feed_id) ?? log;
    if (read >= MAX_READS || !missesNewEntry(log, size, date, a.snapshots)) return a;
  }
}

/** Checks again each date the log gained a snapshot of after its archive was read. */
export async function recheckMovedDates(s: Session, feed: DiscoveryFeed): Promise<void> {
  for (let round = 0; round < MAX_READS; round++) {
    const log = s.logs.get(feed.feed_id);
    if (!log) return;
    const archives = s.archives.get(feed.feed_id);
    const moved = [...(s.archiveReads.get(feed.feed_id) ?? [])].filter(([date, size]) =>
      missesNewEntry(log, size, date, archives?.get(date) ?? []),
    );
    if (moved.length === 0) return;
    for (const [date] of moved) await checkArchive(s, feed, date);
  }
}

export async function checkArchive(s: Session, feed: DiscoveryFeed, date: string): Promise<void> {
  const url = archiveUrl(feed, date);
  const failed = () => s.withholdHead(feed.feed_id, `archive ${date} failed`);
  const a = await readArchive(s, feed, date);
  const byDate = s.archives.get(feed.feed_id) ?? new Map<string, readonly ArchiveSnapshot[]>();
  const again = byDate.has(date);
  s.archives.set(feed.feed_id, byDate.set(date, a ? a.snapshots : []));
  if (!a) {
    // An archive that cannot be read serves none of the log's entries of its
    // date. One read only for an item with a made-up date (no log entry)
    // withholds nothing here, so an item failing its own checks cannot hold
    // the head back; one the operator asked for (`dates`) does.
    const asked = s.opts.dates?.includes(date) ?? false;
    if (!checkLogEntriesServed(s, feed, date, url, []) || asked) failed();
    return;
  }
  if (!again) s.stats.archive_dates++;
  if (a.feed_id !== feed.feed_id) {
    s.r.fail("archive", url, `feed_id ${a.feed_id} is not ${feed.feed_id}`);
    failed();
  }
  if (a.date !== date) {
    s.r.fail("archive", url, `date ${a.date} is not the requested ${date}`);
    failed();
  }
  const previous: ArchiveSnapshot[] = [];
  for (const [i, snapshot] of a.snapshots.entries()) {
    const subject = `${url} r${snapshot.revision}`;
    const before = s.r.failures;
    const errors = snapshotChainErrors(date, snapshot, i, previous[previous.length - 1] ?? null);
    // The root commits to every item it holds: one of another feed breaks the snapshot.
    for (const item of snapshot.items)
      if (item.feed_id !== feed.feed_id)
        errors.push(`${item.item_id} has feed_id ${item.feed_id}, not ${feed.feed_id}`);
    const cid = snapshot.declaration.contract_id;
    const other = s.declaration(feed.feed_id, cid);
    if (!other) s.stats.snapshots++;
    else if (other.date !== date || other.snapshot.revision !== snapshot.revision) {
      errors.push(
        `declaration ${cid} is also listed for ${other.date} r${other.snapshot.revision}`,
      );
    }
    const inLog = await checkSnapshotLog(s, feed, snapshot, subject);
    s.setDeclaration({ feedId: feed.feed_id, date, snapshot, inLog });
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
    if (s.r.failures > before)
      s.withholdHead(feed.feed_id, `snapshot ${date} r${snapshot.revision} failed`);
    // Every copy is checked with the feed's items (`checkItem`), one with
    // other bytes than a copy served before included.
    for (const [i, item] of snapshot.items.entries()) s.addItem(item, feed.feed_id, subject, i);
    previous.push(snapshot);
  }
  if (!checkLogEntriesServed(s, feed, date, url, a.snapshots)) failed();
}

/** VERIFY "Check a snapshot" step 6; true when the snapshot is in the feed's verified log. */
async function checkSnapshotLog(
  s: Session,
  feed: DiscoveryFeed,
  snapshot: ArchiveSnapshot,
  subject: string,
): Promise<boolean> {
  const log = s.logs.get(feed.feed_id);
  if (!log) {
    // Without a verified log document only the served proof can be folded.
    s.r.expect("log", subject, logProofErrors(snapshot, feed.feed_id), "log_proof folds");
    return false;
  }
  return s.r.expect(
    "log",
    subject,
    snapshotLogErrors(snapshot, log),
    "entry, history and proofs match the log",
  );
}

/** VERIFY "Check the log" step 3: every log entry of a date checked is served by its archive; false when one is not. */
function checkLogEntriesServed(
  s: Session,
  feed: DiscoveryFeed,
  date: string,
  url: string,
  snapshots: readonly ArchiveSnapshot[],
): boolean {
  const log = s.logs.get(feed.feed_id);
  if (!log) return true;
  const errors = unservedEntryErrors(log, date, snapshots);
  for (const e of errors) s.r.fail("log", url, e);
  return errors.length === 0;
}
