/** One archive date: its revision chain, correction chain and each snapshot's root. */

import { archiveUrl } from "../consumer/discovery.js";
import type { ArchiveSnapshot, DiscoveryFeed } from "../core/types.js";
import { snapshotChainErrors, snapshotCorrectionErrors, snapshotRootErrors } from "./checks.js";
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
    s.declarations.set(cid, { date, snapshot });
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
}
