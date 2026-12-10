/**
 * Optional: the declarations on Canton (VERIFY "Check a declaration on
 * Canton"). A feed with a log is confirmed through its head, once; each
 * snapshot whose own declaration was archived passes when its entry is in the
 * head's log. A fetcher that reads archived declarations (route A) also
 * checks each archived declaration, and the head's `previous`, against the
 * log and the archive while the participant still holds them. A feed that
 * keeps every declaration active has each one looked up and matched.
 */
import { archiveUrl } from "../consumer/discovery.js";
import type { DiscoveryDocument, DiscoveryFeed } from "../core/types.js";
import { errorText } from "../internal/util.js";
import { readLog } from "./check-log.js";
import {
  confirmHead,
  forkErrors,
  type HeadCheck,
  notReadable,
  prefixErrors,
  previousCheck,
} from "./head.js";
import {
  type DeclarationFetcher,
  type DeclarationLookup,
  declarationMatchErrors,
} from "./ledger.js";
import {
  type FeedLog,
  newestDeclarationOf,
  recordedHeadErrors,
  unservedEntryErrors,
} from "./log.js";
import type { DeclarationEntry, Session } from "./session.js";

export async function checkLedger(s: Session, fetcher: DeclarationFetcher): Promise<void> {
  const d = s.discovery;
  if (!d) return;
  const heads = new Map<string, HeadCheck>();
  for (const feedId of [...s.logs.keys()]) {
    const before = s.r.failures;
    heads.set(feedId, await checkHead(s, fetcher, feedId, d));
    if (s.r.failures > before)
      s.withholdHead(feedId, "the ledger check did not confirm the head, or found a fork");
  }
  for (const entry of s.declarations.values()) {
    const cid = entry.snapshot.declaration.contract_id;
    const log = s.logs.get(entry.feedId);
    const head = heads.get(entry.feedId);
    if (log && head) {
      const before = s.r.failures;
      await checkLoggedDeclaration(s, fetcher, cid, entry, d, log, head);
      if (s.r.failures > before)
        s.withholdHead(entry.feedId, `the ledger check of ${which(entry)} failed`);
    } else await checkOwnDeclaration(s, fetcher, cid, entry, d);
  }
}

/**
 * Confirms the feed's head. A head archived or refused since the log was read
 * (the publisher advanced during a long run; route B cannot tell the two
 * apart) has the log read again once: when the
 * new log extends the old one, its head is confirmed instead, and every
 * archive date already checked must serve each of its entries of that date.
 */
async function confirmLatestHead(
  s: Session,
  fetcher: DeclarationFetcher,
  feedId: string,
  d: DiscoveryDocument,
): Promise<{ log: FeedLog; head: HeadCheck }> {
  const log = s.logs.get(feedId) as FeedLog;
  const head = await confirmHead(fetcher, log, d);
  const feed = d.feeds.find((f) => f.feed_id === feedId);
  if (head.status !== "failed" || !head.maybeMoved || !feed) return { log, head };
  const again = await readLog(s, feed, false);
  if (!again || again.head.contract_id === log.head.contract_id) return { log, head };
  const before = log.recorded(new Date().toISOString());
  if (!s.r.expect("log", feed.log_url ?? feedId, recordedHeadErrors(again, [before]), reread(feed)))
    return { log, head };
  s.logs.set(feedId, again);
  // VERIFY "Check the log" step 3 again, for the log whose head may be recorded.
  for (const [date, snapshots] of s.archives.get(feedId) ?? []) {
    // A failure here withholds the head as a failure of the ledger check (`checkLedger`).
    for (const e of unservedEntryErrors(again, date, snapshots))
      s.r.fail("log", archiveUrl(feed, date), e);
  }
  return { log: again, head: await confirmHead(fetcher, again, d) };
}

function reread(feed: DiscoveryFeed): string {
  return `read again after its head moved, the log of ${feed.feed_id} extends the one read first`;
}

async function checkHead(
  s: Session,
  fetcher: DeclarationFetcher,
  feedId: string,
  d: DiscoveryDocument,
): Promise<HeadCheck> {
  const { log, head } = await confirmLatestHead(s, fetcher, feedId, d);
  const cid = log.head.contract_id;
  if (head.status === "confirmed") {
    for (const w of head.warnings) s.r.warn("ledger", cid, w);
    s.r.pass("ledger", cid, `the head of ${feedId} is active and holds the log's root and size`);
    await checkPrevious(s, fetcher, log, d);
  } else if (head.status === "failed") {
    for (const p of head.problems) s.r.fail("ledger", cid, p);
  } else {
    s.r.skip("ledger", cid, `the head of ${feedId}: ${head.reason}`);
  }
  if (!fetcher.listActiveDeclarations) {
    s.r.skip("ledger", feedId, "fork check not run: it lists active declarations (route A)");
    return head;
  }
  try {
    const listed = await fetcher.listActiveDeclarations({
      publisher_party: d.publisher.party_id,
      feed_id: feedId,
    });
    s.r.expect("ledger", feedId, forkErrors(log, listed), "no active declaration forks the log");
  } catch (e) {
    s.r.fail("ledger", feedId, `listing the active declarations failed: ${errorText(e)}`);
  }
  return head;
}

/**
 * The head's `previous`, read through route A while the participant holds
 * it: before pruning, its on-ledger history is Canton's own evidence that the
 * head's log extends the one it replaced (Advance does not check the root).
 * A previous whose snapshot this run checks is read there instead.
 */
async function checkPrevious(
  s: Session,
  fetcher: DeclarationFetcher,
  log: FeedLog,
  d: DiscoveryDocument,
): Promise<void> {
  const previous = log.head.history.previous;
  if (previous === null || s.declaration(log.feedId, previous) !== undefined) return;
  const name = `the head's previous declaration ${previous}`;
  const { problems, skipped } = await previousCheck(fetcher, log, d);
  if (skipped !== undefined) s.r.skip("ledger", previous, `${name} is not confirmable: ${skipped}`);
  else if (fetcher.readsArchived)
    s.r.expect("ledger", previous, problems, `${name} holds a prefix of the head's log`);
}

async function lookUp(
  s: Session,
  fetcher: DeclarationFetcher,
  cid: string,
  d: DiscoveryDocument,
  entry?: DeclarationEntry,
): Promise<DeclarationLookup | null> {
  try {
    return await fetcher.fetchDeclaration(cid, {
      publisher_party: d.publisher.party_id,
      ...(entry ? { declaration: entry.snapshot.declaration } : {}),
    });
  } catch (e) {
    s.r.fail("ledger", cid, `ledger lookup failed: ${errorText(e)}`);
    return null;
  }
}

/**
 * A snapshot of a feed with a log. The head's own snapshot is matched to the
 * head. Another is looked up when the log lists its declaration as active, or
 * when the fetcher reads archived declarations; otherwise (route B, which
 * refuses an archived declaration) it is covered by the head alone.
 */
async function checkLoggedDeclaration(
  s: Session,
  fetcher: DeclarationFetcher,
  cid: string,
  entry: DeclarationEntry,
  d: DiscoveryDocument,
  log: FeedLog,
  head: HeadCheck,
): Promise<void> {
  if (head.status === "confirmed" && cid === log.head.contract_id) {
    const errors = declarationMatchErrors(head.found, entry.snapshot, d);
    s.r.expect("ledger", cid, errors, "the head matches its snapshot");
    if (errors.length === 0)
      s.anchor(entry, "anchored", "it is the head, active on the ledger", "declaration");
    else s.anchor(entry, "not_anchored", `the head does not match it: ${errors.join("; ")}`);
    return;
  }
  // An observer change replaced the declaration of an entry that lists one: it is not active.
  const logged = log.entries.find((e) => e.contract_id === cid);
  const listedActive = logged?.active === true && newestDeclarationOf(logged) === cid;
  if (!listedActive && !fetcher.readsArchived) {
    reportCovered(s, cid, entry, head);
    return;
  }
  const lookup = await lookUp(s, fetcher, cid, d, entry);
  if (!lookup) {
    // The failure is recorded; a confirmed head whose log holds the entry still anchors it, as
    // after a `not_found`.
    if (head.status === "confirmed" && entry.inLog) reportCovered(s, cid, entry, head);
    else s.anchor(entry, "unchecked", "the ledger lookup failed");
    return;
  }
  if (lookup.status === "uncheckable") {
    s.r.skip("ledger", cid, `${which(entry)}: ${lookup.reason}`);
    s.anchor(entry, "unchecked", lookup.reason);
    return;
  }
  for (const w of "warnings" in lookup ? (lookup.warnings ?? []) : []) s.r.warn("ledger", cid, w);
  if (lookup.status === "active") {
    const errors = [
      ...declarationMatchErrors(lookup, entry.snapshot, d),
      ...prefixErrors(log, cid, lookup.declaration, "it"),
    ];
    s.r.expect("ledger", cid, errors, "active and matches the feed and the head's log");
    if (errors.length === 0)
      s.anchor(entry, "anchored", "its declaration is active on the ledger", "declaration");
    else s.anchor(entry, "not_anchored", errors.join("; "));
    return;
  }
  // Not active (the head may also have moved on since the log was read): the log commits to it, so
  // the snapshot is covered. A declaration the log lists as active but the ledger reports archived
  // (one from before the log, archived since) is allowed, but the log document then misstates the
  // ledger. `not_found` may be pruning or visibility, so only an archived or rejected lookup is
  // reported; a rejection also covers a mismatch, so it leaves the state unconfirmable rather than
  // archived.
  if (listedActive && lookup.status === "archived")
    s.r.warn(
      "ledger",
      cid,
      `${which(entry)}: the log lists it as active, but the ledger reports it archived`,
    );
  else if (listedActive && lookup.status === "rejected")
    s.r.warn(
      "ledger",
      cid,
      `${which(entry)}: the log lists it as active, but the ledger check rejected it: ${lookup.reason}`,
    );
  reportCovered(s, cid, entry, head);
  if (!fetcher.readsArchived) return;
  if (lookup.status === "archived" && lookup.declaration) {
    const found = { ...lookup, declaration: lookup.declaration };
    const errors = [
      ...declarationMatchErrors(found, entry.snapshot, d),
      ...prefixErrors(log, cid, lookup.declaration, "its history"),
    ];
    s.r.expect(
      "ledger",
      cid,
      errors,
      `${which(entry)}: its archived create matches the snapshot and the head's log`,
    );
    // The log entry confirmed it above; an archived create that contradicts it undoes that.
    if (errors.length > 0) s.anchor(entry, "not_anchored", errors.join("; "));
  } else {
    s.r.skip(
      "ledger",
      cid,
      `${which(entry)}: its create is not confirmable: ${notReadable(lookup)}`,
    );
  }
}

function which(entry: DeclarationEntry): string {
  return `declaration for ${entry.date} r${entry.snapshot.revision}`;
}

/** A snapshot of a feed with a log whose own declaration is not active: confirmed through the head. */
function reportCovered(s: Session, cid: string, entry: DeclarationEntry, head: HeadCheck): void {
  const w = which(entry);
  if (!entry.inLog) {
    s.r.fail("ledger", cid, `${w} is not active and its entry is not in the head's log`);
    s.anchor(
      entry,
      "not_anchored",
      "its declaration is not active and its entry is not in the head's log",
    );
  } else if (head.status === "confirmed") {
    s.r.pass("ledger", cid, `${w} is covered by the head`);
    s.anchor(entry, "anchored", "its entry is in the history log of the active head", "log");
  } else if (head.status === "uncheckable") {
    s.r.skip("ledger", cid, `${w} is in the head's log, but the head was not checked`);
    s.anchor(entry, "unchecked", `the head was not checkable: ${head.reason}`);
  } else if (head.lookupFailed) {
    // The head's own failure is already recorded; the ledger said nothing about this snapshot.
    s.r.skip("ledger", cid, `${w} is in the head's log, but the head lookup failed`);
    s.anchor(entry, "unchecked", `the head lookup failed: ${head.problems.join("; ")}`);
  } else {
    s.r.fail("ledger", cid, `${w} is in the head's log, but the head failed its check`);
    s.anchor(
      entry,
      "not_anchored",
      "its entry is in the head's log, but the head failed its check",
    );
  }
}

/** A feed that keeps every declaration active: each one is looked up and matched. */
async function checkOwnDeclaration(
  s: Session,
  fetcher: DeclarationFetcher,
  cid: string,
  entry: DeclarationEntry,
  d: DiscoveryDocument,
): Promise<void> {
  const w = which(entry);
  const lookup = await lookUp(s, fetcher, cid, d, entry);
  if (!lookup) {
    s.anchor(entry, "unchecked", "the ledger lookup failed");
    return;
  }
  const notAnchored = (message: string) => {
    s.r.fail("ledger", cid, message);
    s.anchor(entry, "not_anchored", message);
  };
  switch (lookup.status) {
    case "not_found":
      notAnchored("declaration not found on the ledger (or not visible to the reading party)");
      break;
    case "archived":
      notAnchored(`${w} is archived, and no active declaration's log commits to it`);
      break;
    case "rejected":
      notAnchored(`${w}: ${lookup.reason}`);
      break;
    case "uncheckable":
      s.r.skip("ledger", cid, `${w}: ${lookup.reason}`);
      s.anchor(entry, "unchecked", lookup.reason);
      break;
    case "active": {
      for (const warning of lookup.warnings ?? []) s.r.warn("ledger", cid, warning);
      const errors = declarationMatchErrors(lookup, entry.snapshot, d);
      s.r.expect("ledger", cid, errors, "active and matches the feed");
      if (errors.length === 0)
        s.anchor(entry, "anchored", "its declaration is active on the ledger", "declaration");
      else s.anchor(entry, "not_anchored", errors.join("; "));
      break;
    }
  }
}
