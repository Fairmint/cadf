/** One archive: its revision chain, correction chain and each snapshot's root. */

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

/** Times one archive is read again for snapshots published while the run read it. */
const MAX_READS = 3;

/**
 * Reads the archive of `asOf` and, when the two do not show the same moment,
 * the log or the archive again: a snapshot published during the run is no
 * failure of the feed (VERIFY "Check a snapshot" step 6).
 */
async function readArchive(
  s: Session,
  feed: DiscoveryFeed,
  asOf: string,
): Promise<ArchiveDocument | null> {
  const url = archiveUrl(feed, asOf);
  const reads = s.archiveReads.get(feed.feed_id) ?? new Map<string, number>();
  s.archiveReads.set(feed.feed_id, reads);
  for (let read = 1; ; read++) {
    const size = s.logs.get(feed.feed_id)?.size ?? 0;
    reads.set(asOf, size);
    const got = await s.getJson("archive", url);
    const a = got && s.parsed("archive", url, parseDocument("archive", got.value));
    let log = s.logs.get(feed.feed_id);
    if (!a || !log) return a;
    const isNewer = (x: FeedLog) => a.snapshots.some((y) => servedWithNewerHead(y, x));
    while (isNewer(log) && (await refreshLog(s, feed))) log = s.logs.get(feed.feed_id) ?? log;
    if (read >= MAX_READS || !missesNewEntry(log, size, asOf, a.snapshots)) return a;
  }
}

/** Checks again each archive that the log gained a revision of after it was read. */
export async function recheckMoved(s: Session, feed: DiscoveryFeed): Promise<void> {
  for (let round = 0; round < MAX_READS; round++) {
    const log = s.logs.get(feed.feed_id);
    if (!log) return;
    const archives = s.archives.get(feed.feed_id);
    const moved = [...(s.archiveReads.get(feed.feed_id) ?? [])].filter(([asOf, size]) =>
      missesNewEntry(log, size, asOf, archives?.get(asOf) ?? []),
    );
    if (moved.length === 0) return;
    for (const [asOf] of moved) await checkArchive(s, feed, asOf);
  }
}

export async function checkArchive(s: Session, feed: DiscoveryFeed, asOf: string): Promise<void> {
  const url = archiveUrl(feed, asOf);
  const a = await readArchive(s, feed, asOf);
  const byAsOf = s.archives.get(feed.feed_id) ?? new Map<string, readonly ArchiveSnapshot[]>();
  const again = byAsOf.has(asOf);
  s.archives.set(feed.feed_id, byAsOf.set(asOf, a ? a.snapshots : []));
  if (!a) {
    checkLogEntriesServed(s, feed, asOf, url, []);
    return;
  }
  if (!again) s.stats.archives++;
  if (a.feed_id !== feed.feed_id)
    s.r.fail("archive", url, `feed_id ${a.feed_id} is not ${feed.feed_id}`);
  if (a.as_of !== asOf) s.r.fail("archive", url, `as_of ${a.as_of} is not the requested ${asOf}`);
  const previous: ArchiveSnapshot[] = [];
  for (const [i, snapshot] of a.snapshots.entries()) {
    const subject = `${url} r${snapshot.revision}`;
    const errors = snapshotChainErrors(asOf, snapshot, i, previous[previous.length - 1] ?? null);
    // The root commits to every item it holds: one of another feed breaks the snapshot.
    for (const item of snapshot.items)
      if (item.feed_id !== feed.feed_id)
        errors.push(`${item.item_id} has feed_id ${item.feed_id}, not ${feed.feed_id}`);
    const cid = snapshot.declaration.contract_id;
    const other = s.declaration(feed.feed_id, cid);
    if (!other) s.stats.snapshots++;
    else if (other.asOf !== asOf || other.snapshot.revision !== snapshot.revision) {
      errors.push(
        `declaration ${cid} is also listed for ${other.asOf} r${other.snapshot.revision}`,
      );
    }
    const inLog = await checkSnapshotLog(s, feed, snapshot, subject);
    s.setDeclaration({ feedId: feed.feed_id, asOf, snapshot, inLog });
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
    // Every copy is checked with the feed's items (`checkItem`), one with
    // other bytes than a copy served before included.
    for (const [i, item] of snapshot.items.entries()) s.addItem(item, feed.feed_id, subject, i);
    previous.push(snapshot);
  }
  checkLogEntriesServed(s, feed, asOf, url, a.snapshots);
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

/** VERIFY "Check the log" step 3: every log entry of a snapshot checked is served by its archive. */
function checkLogEntriesServed(
  s: Session,
  feed: DiscoveryFeed,
  asOf: string,
  url: string,
  snapshots: readonly ArchiveSnapshot[],
): void {
  const log = s.logs.get(feed.feed_id);
  if (!log) return;
  for (const e of unservedEntryErrors(log, asOf, snapshots)) s.r.fail("log", url, e);
}
