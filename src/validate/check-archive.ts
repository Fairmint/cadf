/** One archive date: its revision chain, correction chain and each snapshot's root. */

import { archiveUrl } from "../consumer/discovery.js";
import { canonicalize } from "../core/canonical-json.js";
import { verifyItemAnchor } from "../core/item.js";
import type { ArchiveSnapshot, CadfItem, DiscoveryFeed } from "../core/types.js";
import {
  itemDeclarationErrors,
  itemIdErrors,
  itemSignatureErrors,
  snapshotChainErrors,
  snapshotCorrectionErrors,
  snapshotRootErrors,
} from "./checks.js";
import {
  entryHasHistory,
  type FeedLog,
  logProofErrors,
  previousEntryToJudge,
  snapshotLogErrors,
  unservedEntryErrors,
} from "./log.js";
import type { CheckId } from "./report.js";
import { parseDocument } from "./schemas.js";
import type { Session } from "./session.js";

export async function checkArchive(s: Session, feed: DiscoveryFeed, date: string): Promise<void> {
  const url = archiveUrl(feed, date);
  const failed = () => s.withholdHead(feed.feed_id, `archive ${date} failed`);
  // An unreadable archive read for items withholds the head through those it
  // fails to bind, not here: it may have been read only for an item that fails
  // its own checks. One the operator asked for (`dates`) withholds it here.
  const asked = s.opts.dates?.includes(date) ?? false;
  const got = await s.getJson("archive", url);
  const a = got && s.parsed("archive", url, parseDocument("archive", got.value));
  if (!a) {
    if (asked) failed();
    return;
  }
  s.stats.archive_dates++;
  const byDate = s.archives.get(feed.feed_id) ?? new Map<string, readonly ArchiveSnapshot[]>();
  s.archives.set(feed.feed_id, byDate.set(date, a.snapshots));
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
    // The archive's feed_id must be the feed's too (above), so this is the archive's.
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
    for (const item of snapshot.items)
      if (s.addItem(item, subject) === "conflict")
        checkArchivedCopy(s, feed, item, snapshot, date, subject);
    previous.push(snapshot);
  }
  if (!checkLogEntriesServed(s, feed, date, url, a.snapshots)) failed();
}

/**
 * VERIFY "Check a snapshot" step 2 for an archived copy of an item whose id
 * the run already holds with other bytes (`checkItem` checks only that one):
 * the copy is checked against the snapshot that contains it. When its own
 * checks pass and it does not bind, the head is withheld, as for any item.
 */
function checkArchivedCopy(
  s: Session,
  feed: DiscoveryFeed,
  item: CadfItem,
  snapshot: ArchiveSnapshot,
  date: string,
  subject: string,
): void {
  const id = `${item.item_id} (the copy at ${subject})`;
  const inclusion = verifyItemAnchor(item);
  const own: [CheckId, string[]][] = [
    ["item.id", itemIdErrors(item, feed.feed_id)],
    ["item.signature", itemSignatureErrors(item, s.publishedKeys)],
    ["item.anchor", inclusion.ok ? [] : [`wrong root: ${inclusion.reason}`]],
  ];
  for (const [check, errors] of own) s.r.expect(check, id, errors);
  const binding = itemDeclarationErrors(item, canonicalize(item), snapshot, date);
  s.r.expect("declaration", id, binding);
  if (binding.length > 0 && own.every(([, errors]) => errors.length === 0))
    s.withholdHead(feed.feed_id, `${id} did not bind to its snapshot`);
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
  const seen = s.declaration(feed.feed_id, entry.contract_id);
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
