/**
 * Whether the feed's pages served everything the feed published. A page is
 * not signed as a whole, so a host can leave an item or a correction out of
 * it; the log commits to every snapshot, and the archive holds all of its
 * items. A sync compares the log with what it received and takes what is
 * missing from the archive. What it cannot take yet it remembers
 * (`PollState.unresolved`): a host that fails one request at the right moment
 * must not make the reader forget a correction.
 */
import { sha256Hex, utf8 } from "../core/bytes.js";
import type { JsonValue } from "../core/canonical-json.js";
import { itemDeclarationErrors } from "../validate/checks.js";
import type { FeedLog, RecordedHead } from "../validate/log.js";
import type { FailingEntry, PollState } from "./poll.js";
import { type ItemStore, type StoredItem, UNKNOWN_KEY_GRACE_MS } from "./store.js";
import { type ArchiveVerification, type ItemVerification, problemsOf } from "./verify.js";

/**
 * Unresolved entries remembered. Past it the comparison stops at the next one
 * instead of going on: nothing is lost, and neither the state nor the archives
 * read on an idle sync grow with what a host leaves out.
 */
const MAX_UNRESOLVED = 24;

/** Entries whose time is kept (`PollState.failing`), oldest first: a host decides how many fail. */
const MAX_FAILING = 1000;

/** The log entries a sync compared with the items it received. */
export interface LogComparison {
  /** The log compared, one that verified. */
  readonly log: FeedLog;
  /** The first entry compared. */
  readonly from: number;
  /** The last one: the newest snapshot the pages served, altered or not. -1 when nothing was compared. */
  readonly upTo: number;
  /** The newest entry a copy of this sync names, or -1. */
  readonly newest: number;
  /** Earlier entries still unresolved (`PollState.unresolved`), or again (`isDoubted`), compared again. */
  readonly unresolved: ReadonlySet<number>;
  /** Since when entries fail (`PollState.failing`), by entry. */
  readonly failing: ReadonlyMap<number, FailingEntry>;
  /** The oldest entry this reader follows: nothing older is taken from an archive. */
  readonly floor: number;
  /** The dates of the entries whose archive is to be read: left out so far, or unresolved. */
  readonly missingDates: readonly string[];
}

/** The snapshot an item says it is of. */
interface Named {
  readonly contract_id?: unknown;
  readonly merkle_root?: unknown;
}

/** The declaration a copy says anchors its snapshot, whatever else is wrong with it. */
function anchorIn(raw: JsonValue): Named | undefined {
  return (raw as { evidence?: { anchor?: Named } | null } | null)?.evidence?.anchor;
}

/**
 * The log's entries these anchors name, by declaration and root. A declaration
 * alone says nothing: anyone can put another one's id on a signed item. An
 * item included in the root the log lists is one its publisher committed to.
 */
function entriesNamed(log: FeedLog, anchors: Iterable<Named | undefined>): Set<number> {
  const index = new Map(log.entries.map((e, i) => [e.contract_id, i]));
  const out = new Set<number>();
  for (const a of anchors) {
    const i = typeof a?.contract_id === "string" ? index.get(a.contract_id) : undefined;
    if (i !== undefined && log.entries[i]?.merkle_root === a?.merkle_root) out.add(i);
  }
  return out;
}

/** The held copy with these canonical bytes, if any. */
export function heldCopy(store: ItemStore, verification: ItemVerification): StoredItem | undefined {
  if (verification.itemId === null || verification.canonical === null) return undefined;
  return store.copiesOf(verification.itemId).find((c) => c.canonical === verification.canonical);
}

/**
 * True for a copy held pending whose signature fails now. Its bytes did not
 * change, so the keys that discovery lists did, and nothing signs those: the
 * copy may be the publisher's own. Rejecting it must not make its log entry
 * forgotten. False when the item is held verified too.
 */
function isDoubted(verification: ItemVerification, store: ItemStore): boolean {
  const { itemId, canonical, checks } = verification;
  if (itemId === null || checks.signature.status === "pass") return false;
  return (
    store.copiesOf(itemId).some((c) => c.status === "pending" && c.canonical === canonical) &&
    !store.hasVerified(itemId)
  );
}

/**
 * True for a failing copy to hold pending until a log says more about the
 * entry it names: no entry is kept unresolved for it yet. Without a `log` that
 * verified this is any copy. With one it is a copy in doubt (`isDoubted`) that
 * the log does not list: a host can serve an older copy of its log. It waits
 * as long as one whose key is unknown, and then counts as made up.
 */
export function waitsForLog(
  raw: JsonValue,
  verification: ItemVerification,
  store: ItemStore,
  log: FeedLog | null,
  now: number,
): boolean {
  const anchor = anchorIn(raw);
  if (verification.ok || typeof anchor?.contract_id !== "string") return false;
  if (log === null) return true;
  const held = heldCopy(store, verification);
  return (
    held?.status === "pending" &&
    now - Date.parse(held.since) <= UNKNOWN_KEY_GRACE_MS &&
    isDoubted(verification, store) &&
    entriesNamed(log, [anchor]).size === 0
  );
}

/**
 * Compares `log` with the items received now (`verifications`) and held.
 * The range starts where the last comparison ended (`state.compared`), at the
 * log's first entry for a reader that started from it, or else at the oldest
 * entry held: a reader that starts from a stored cursor is not sent the whole
 * history. It ends at the newest snapshot received: a newer one may not be in
 * the pages yet. Pages are in publication order, which is not the log's order
 * for two snapshots published in the same second, so an unfinished walk
 * (`complete` false) compares nothing. An item counts as received when its
 * snapshot's root includes it, even when another check of it fails: the pages
 * did serve the snapshot. One the root does not include, which a host altered,
 * is not received, but the pages did get as far as the entry it names (`raws`).
 * The entry of a held copy that is in doubt (`isDoubted`) is unresolved again.
 */
export function compareWithLog(
  log: FeedLog,
  store: ItemStore,
  raws: readonly JsonValue[],
  verifications: readonly ItemVerification[],
  state: PollState | null,
  complete: boolean,
): LogComparison {
  const included = verifications.filter((v) => v.checks.inclusion.status === "pass");
  const named = (list: readonly ItemVerification[]) =>
    entriesNamed(
      log,
      list.map((v) => v.item?.evidence.anchor),
    );
  const received = named(included);
  const pending = store.pending().filter((c) => c.signed);
  const held = entriesNamed(log, [
    ...store.verifiedAnchors(),
    ...pending.map((c) => anchorIn(c.raw)),
  ]);
  let oldest = Number.POSITIVE_INFINITY;
  let newest = -1;
  for (const i of entriesNamed(log, raws.map(anchorIn))) {
    oldest = Math.min(oldest, i);
    newest = Math.max(newest, i);
  }
  for (const i of held) oldest = Math.min(oldest, i);
  const before = comparedOf(state);
  const from = before ?? oldest;
  // One past the end of this log stays too: an older copy of the log must not make it forgotten.
  const unresolved = new Set([
    ...(state?.unresolved ?? []).map(Number),
    ...named(included.filter((v) => isDoubted(v, store))),
  ]);
  // The pages had moved past these when an earlier sync compared them.
  const upTo = complete ? Math.max(newest, (before ?? 0) - 1, ...unresolved) : -1;
  const missing = new Set([...unresolved].filter((i) => i <= upTo));
  if (unresolved.size < MAX_UNRESOLVED)
    for (let i = from; i <= upTo; i++) if (!received.has(i) && !held.has(i)) missing.add(i);
  const dates = new Set([...missing].map((i) => (log.entries[i]?.as_of ?? "").slice(0, 10)));
  dates.delete("");
  const floor = Math.min(from, oldest, ...unresolved);
  const failing = new Map(state?.failing?.map((f) => [Number(f.entry), f]));
  return { log, from, upTo, newest, unresolved, failing, floor, missingDates: [...dates] };
}

/** Where a comparison starts: 0 for a reader at the feed's start, null for a cursor never compared. */
export function comparedOf(state: PollState | null): number | null {
  if (state === null) return 0;
  if (state.compared !== undefined) return Number(state.compared);
  return state.cursor === "start" ? 0 : null;
}

/** An archived item to store that was not received. */
export interface ArchivedItem {
  readonly raw: JsonValue;
  readonly verification: ItemVerification;
  /** True when the pages should have served it: its snapshot is in the range compared. */
  readonly unserved: boolean;
}

/** What the archives of a sync hold beyond the items it received. */
export interface ArchivedItems {
  /**
   * The items to store: verified, held until a check that can still pass does,
   * or rejected (their signature is valid, and their bytes fail for good).
   */
  readonly items: readonly ArchivedItem[];
  /** Why an item could not be taken from its archive: the copy there fails, as the pages' did if they served one. */
  readonly refused: readonly string[];
  /** Per log entry read: whether every item of its snapshot was received, is held or is in `items`. */
  readonly inFull: ReadonlyMap<number, boolean>;
  /** `LogComparison.failing`, with the entries that fail since this sync. */
  readonly failing: ReadonlyMap<number, FailingEntry>;
}

/** What a sync received, for `itemsNotReceived`. */
export interface ReceivedItems {
  /** By canonical JSON. */
  readonly copies: ReadonlySet<string>;
  readonly ids: ReadonlySet<string>;
  /** Whether items were accepted under this key id before this sync. */
  readonly isAccepted: (keyId: string) => boolean;
}

/**
 * The items of archives that passed, without those the store holds and those
 * received in this sync.
 *
 * An archived copy can fail although its snapshot's root holds: the root
 * covers neither the signature nor the anchor. One whose signature fails says
 * nothing about the publisher's item, also when the pages served the same
 * copy: it is refused, and the archive read again. One whose signature passes
 * is the publisher's own. It is stored pending when it failed only because its
 * methodology could not be read, and rejected when its own bytes fail for
 * good, since no later read can change those. But a host can publish a key of its
 * own under a new id: until an item was accepted under a key, a copy
 * it signed that fails for good settles nothing, unless its snapshot was first read
 * with the same items longer ago than an unknown key gets (`UNKNOWN_KEY_GRACE_MS`): a
 * publisher may have signed nothing else with that key. The time is kept per log entry
 * (`PollState.failing`) and not taken from the copies held: the store drops those past a
 * limit. A snapshot newer than the pages is taken whole or not at all: they will serve it,
 * or the next comparison finds it.
 */
export function itemsNotReceived(
  archives: readonly ArchiveVerification[],
  comparison: LogComparison,
  store: ItemStore,
  received: ReceivedItems,
): ArchivedItems {
  const { log, from, upTo, floor, unresolved } = comparison;
  const items: ArchivedItem[] = [];
  const refused: string[] = [];
  const cut = [...unresolved].filter((i) => i >= log.size);
  if (cut.length > 0)
    refused.push(
      `log: it has ${log.size} entries, and an earlier read listed entry ${Math.min(...cut)}, whose snapshot is still missing`,
    );
  const inFull = new Map<number, boolean>();
  const failing = new Map(comparison.failing);
  const isUnderNewKey = ({ checks, item }: ItemVerification) =>
    checks.signature.status === "pass" && !received.isAccepted(item?.signature?.key_id ?? "");
  for (const a of archives)
    for (const [i, s] of (a.archive?.snapshots ?? []).entries()) {
      const at = Number(s.declaration.log_index);
      if (at < floor || a.problems.length > 0) continue;
      const checked = a.snapshots[i];
      if (!checked || checked.snapshotProblems.length > 0) continue;
      const compared = at <= upTo && (at >= from || unresolved.has(at));
      let waits = false;
      if (checked.items.some((v) => !v.ok && !v.retryable && isUnderNewKey(v))) {
        // Sorted: a snapshot may list its items in any order.
        const canonical = checked.items.map((v) => v.canonical ?? "").sort();
        const sha256 = sha256Hex(utf8(canonical.join("\n")));
        const before = failing.get(at);
        const now = new Date().toISOString();
        const since = before?.sha256 === sha256 ? before.since : now;
        failing.set(at, { entry: String(at), since, sha256 });
        waits = Date.parse(now) - Date.parse(since) <= UNKNOWN_KEY_GRACE_MS;
      }
      const found: ArchivedItem[] = [];
      let missing = false;
      for (const [k, verification] of checked.items.entries()) {
        const { itemId, item, canonical, ok, retryable, checks } = verification;
        const verifies = checks.signature.status === "pass";
        const copies = itemId === null ? [] : store.copiesOf(itemId);
        const held = copies.find((c) => c.canonical === canonical);
        const isNewKey = waits && isUnderNewKey(verification);
        const signed = verifies && (ok || retryable || !isNewKey);
        if (itemId !== null && canonical !== null && store.hasVerified(itemId, canonical)) continue;
        const served = canonical !== null && received.copies.has(canonical);
        // Rejected under other keys, and its methodology cannot be read now. The store does not
        // check a rejected copy again, so only its log entry can bring it back.
        const stuck = signed && retryable && held?.status === "rejected";
        if (signed && !stuck && (served || (held && !ok))) continue;
        const takes =
          signed &&
          !stuck &&
          item !== null &&
          canonical !== null &&
          (!retryable || itemDeclarationErrors(item, canonical, s, a.date).length === 0);
        const archived: ArchivedItem = {
          raw: s.items[k] as unknown as JsonValue,
          verification,
          // A copy held under its id came from the pages, or was reported when it was stored.
          unserved:
            compared &&
            itemId !== null &&
            !received.ids.has(itemId) &&
            copies.length === 0 &&
            !store.hasVerified(itemId),
        };
        if (ok || takes) found.push(archived);
        else {
          missing = true;
          // A pending copy (its key is not published yet) says itself why it waits.
          if (!compared || held?.status === "pending") continue;
          const what =
            served || held
              ? "the archive holds the same copy of an item as received before, and it fails"
              : "the pages leave out an item, and its copy fails";
          const why = [
            ...problemsOf(verification),
            ...(isNewKey ? ["no item was accepted under its signing key before"] : []),
          ].join("; ");
          refused.push(`archive ${a.date}: ${what}: ${itemId ?? `item ${k}`}: ${why}`);
        }
      }
      const whole = !missing && found.every((x) => x.verification.ok);
      if (at <= upTo || whole) for (const item of found) items.push(item);
      inFull.set(at, at <= upTo ? !missing : whole);
    }
  return { items, refused, inFull, failing };
}

/**
 * Where the next comparison starts, and what it looks at again, once the
 * items of a sync are stored: every entry compared whose snapshot is not in
 * the store in full stays unresolved. An entry whose archive this sync did not
 * read is in full when a verified copy of it is held: that copy was accepted
 * together with its archive.
 */
export function nextComparison(
  comparison: LogComparison,
  store: ItemStore,
  { inFull, failing }: ArchivedItems,
): Required<Pick<PollState, "compared" | "unresolved" | "failing">> {
  const { log, from, upTo, newest, unresolved } = comparison;
  const verified = entriesNamed(log, store.verifiedAnchors());
  const settled = (i: number) => inFull.get(i) ?? (verified.has(i) && !unresolved.has(i));
  const open = new Set([...unresolved].filter((i) => !settled(i)));
  let next = from;
  for (; next <= upTo; next++) {
    if (settled(next)) continue;
    if (!open.has(next) && open.size >= MAX_UNRESOLVED) break;
    open.add(next);
  }
  // Newer than the pages, and taken from the archive already.
  if (next > upTo) while (next < log.entries.length && settled(next)) next++;
  const last = Math.max(upTo, newest);
  if (next <= last) {
    // Stopped early, or before an unfinished walk went on: the newest entry served stays in the
    // list too, so the next sync goes on up to it, also when the rest of the walk is empty. It takes the place of the ones that did so before, or each publication would add one.
    // An older copy of the log cannot say which entries past its end have verified items.
    for (const i of open) if (i > next && i < log.size && !verified.has(i)) open.delete(i);
    open.add(last);
  }
  // With some of its items verified, the next comparison would take one of these for settled.
  // They are not limited: each stands for verified items, which the store holds anyway.
  for (const [i, full] of inFull) if (!full && i >= next && verified.has(i)) open.add(i);
  return {
    compared: String(next),
    unresolved: [...open].sort((a, b) => a - b).map(String),
    // An entry the comparison stopped before keeps its time, or a long backlog would take a week per 24 entries.
    failing: [...failing]
      .filter(([i]) => open.has(i) || i >= next)
      .sort(([a], [b]) => a - b)
      .slice(0, MAX_FAILING)
      .map(([, f]) => f),
  };
}

/**
 * For a sync that received nothing: the recorded log lists a snapshot newer
 * than the pages have served. It needs no request: the head was recorded with
 * the log that lists it. A comparison at 0 says nothing: it also stands for a
 * state saved before comparisons were kept.
 */
export function withheldNewest(state: PollState, recorded: RecordedHead | null): string | null {
  const compared = Number(state.compared ?? 0);
  return recorded && compared > 0 && compared < Number(recorded.size)
    ? `the log this reader recorded has ${recorded.size} entries, and the feed's pages have not served a valid item of entry ${compared}`
    : null;
}
