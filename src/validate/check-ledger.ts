/**
 * Optional: the declarations on Canton (VERIFY "Check a declaration on
 * Canton"). A feed with a log is confirmed through its head, once; each
 * snapshot whose own declaration was archived passes when its entry is in the
 * head's log. A fetcher that reads archived declarations (route A) also
 * checks each archived declaration, and the head's `previous`, against the
 * log and the archive while the participant still holds them. The head is
 * the feed's one active declaration: any other found active fails. An observer
 * sees only the declarations that name it, so its fork check covers those.
 */
import type { DiscoveryDocument } from "../core/types.js";
import { errorText } from "../internal/util.js";
import { recheckMoved } from "./check-archive.js";
import { checkItems } from "./check-item.js";
import { refreshLog } from "./check-log.js";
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
import { type FeedLog, newestDeclarationOf } from "./log.js";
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
    } else {
      // The feed's log was not verified (that failure is reported): nothing confirms the head.
      s.r.skip("ledger", cid, `${which(entry)}: the feed's log was not verified`);
      s.anchor(entry, "unchecked", "the feed's log was not verified, so its head was not checked");
    }
  }
}

/**
 * Reads the feed's log again when the ledger shows it moved on (the publisher
 * advanced during the run), and checks again every archive that gained a
 * snapshot. True when there is a new head to confirm instead.
 */
async function moved(s: Session, feedId: string): Promise<boolean> {
  const feed = s.discovery?.feeds.find((f) => f.feed_id === feedId);
  if (!feed || !(await refreshLog(s, feed))) return false;
  await recheckMoved(s, feed);
  await checkItems(s, feed);
  return true;
}

/** The feed's active declarations that are not the head, or null when the fetcher does not list. */
async function listForks(
  s: Session,
  fetcher: DeclarationFetcher,
  log: FeedLog,
  d: DiscoveryDocument,
): Promise<{ errors: string[]; failed: string | null } | null> {
  if (!fetcher.listActiveDeclarations) return null;
  try {
    const listed = await fetcher.listActiveDeclarations({
      publisher_party: d.publisher.party_id,
      feed_id: log.feedId,
      ...signalOf(s),
    });
    return { errors: forkErrors(log, listed), failed: null };
  } catch (e) {
    s.throwIfAborted();
    return { errors: [], failed: errorText(e) };
  }
}

function signalOf(s: Session): { signal?: AbortSignal } {
  return s.opts.signal ? { signal: s.opts.signal } : {};
}

/**
 * Confirms the feed's head and, when the fetcher lists, that nothing else is
 * active. A head archived or refused since the log was read (route B cannot
 * tell the two apart), or another active declaration, has the log read again
 * (`moved`), and the new head is confirmed instead.
 */
async function checkHead(
  s: Session,
  fetcher: DeclarationFetcher,
  feedId: string,
  d: DiscoveryDocument,
): Promise<HeadCheck> {
  let log: FeedLog;
  let head: HeadCheck;
  let forks: Awaited<ReturnType<typeof listForks>>;
  for (;;) {
    log = s.logs.get(feedId) as FeedLog;
    head = await confirmHead(fetcher, log, d, s.opts.signal);
    s.throwIfAborted();
    if (head.status === "failed" && head.maybeMoved && (await moved(s, feedId))) continue;
    forks = await listForks(s, fetcher, log, d);
    if (forks && forks.errors.length > 0 && (await moved(s, feedId))) continue;
    break;
  }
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
  if (!forks)
    s.r.skip("ledger", feedId, "fork check not run: it lists active declarations (route A)");
  else if (forks.failed !== null)
    s.r.fail("ledger", feedId, `listing the active declarations failed: ${forks.failed}`);
  else
    s.r.expect(
      "ledger",
      feedId,
      forks.errors,
      "the head is the one active declaration of the feed that the reading party sees",
    );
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
  const { problems, skipped } = await previousCheck(fetcher, log, d, s.opts.signal);
  s.throwIfAborted();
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
      ...signalOf(s),
    });
  } catch (e) {
    s.throwIfAborted();
    s.r.fail("ledger", cid, `ledger lookup failed: ${errorText(e)}`);
    return null;
  }
}

/**
 * A snapshot of the feed. The head's own snapshot is matched to the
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
    const errors = declarationMatchErrors(head.found, entry.snapshot, d, methodologyOf(s, entry));
    s.r.expect("ledger", cid, errors, "the head matches its snapshot");
    s.ledgerItemsRead.add(cid);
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
    s.ledgerItemsRead.add(cid);
    // The head is the feed's one active declaration (SPEC 6). This contract is that head when
    // the ids match: a failed head check must not also call it "not the head".
    const isHead = cid === log.head.contract_id;
    const errors = [
      ...(isHead
        ? []
        : [
            `${which(entry)} is active, but it is not the head ${log.head.contract_id}; a feed has one active declaration`,
          ]),
      ...declarationMatchErrors(lookup, entry.snapshot, d, methodologyOf(s, entry)),
      ...prefixErrors(log, cid, lookup.declaration, "it"),
    ];
    if (errors.length > 0) {
      s.r.expect(
        "ledger",
        cid,
        errors,
        isHead ? "the head matches its snapshot" : "only the head is active",
      );
    }
    s.anchor(
      entry,
      "not_anchored",
      errors.length > 0 ? errors.join("; ") : "the head was not confirmed",
    );
    return;
  }
  // Not active (the head may also have moved on since the log was read): the log commits to it, so
  // the snapshot is covered. One the log lists as active but the ledger reports archived is
  // allowed, but the log document then misstates the ledger. `not_found` may be pruning or
  // visibility, so only an archived or rejected lookup is reported; a rejection also covers a
  // mismatch, so it leaves the state unconfirmable rather than archived.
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
    s.ledgerItemsRead.add(cid);
    const errors = [
      ...declarationMatchErrors(found, entry.snapshot, d, methodologyOf(s, entry)),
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

/** The methodology the snapshot names, when this run read it. */
function methodologyOf(s: Session, entry: DeclarationEntry) {
  return s.citedMethodology(entry.feedId, entry.snapshot.methodology_sha256)?.methodology;
}

function which(entry: DeclarationEntry): string {
  return `declaration for ${entry.asOf} r${entry.snapshot.revision}`;
}

/** A snapshot whose own declaration is not active: confirmed through the head. */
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
