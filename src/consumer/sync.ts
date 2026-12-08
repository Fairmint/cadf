/**
 * One consumer step for one feed: poll from the stored state, verify every
 * new item (and, by default, bind it to its archived snapshot and, in a feed
 * with a log, to the log through the head), and add it to the store. The caller keeps `state` and the store between calls, or
 * lets `followFeed` keep both.
 */
import type { JsonValue } from "../core/canonical-json.js";
import type { CadfItem, DiscoveryFeed, Supersession } from "../core/types.js";
import type { DeclarationFetcher } from "../validate/ledger.js";
import type { FeedLog, RecordedHead } from "../validate/log.js";
import type { Discovery } from "./discovery.js";
import {
  ConsumerError,
  type FetchLike,
  type FetchOptions,
  fetchOf,
  type JsonObject,
  throwIfAborted,
} from "./http.js";
import { type LogVerification, verifyLog } from "./log.js";
import { type FeedPoll, type PollState, pollFeed } from "./poll.js";
import {
  type AddResult,
  type CopyStatus,
  type ItemStore,
  restoreStore,
  type StoredItem,
  UNKNOWN_KEY_GRACE_MS,
} from "./store.js";
import {
  type ArchiveVerification,
  type ItemVerification,
  MethodologyCache,
  problemsOf,
  type VerifyContext,
  verifyArchive,
  verifyItem,
} from "./verify.js";

/**
 * One step of a sync, in the order it happens, for a caller that shows its
 * progress. `request` and `response` are every HTTP request the sync makes
 * through its own `fetch` (a `methodologies` cache passed in fetches with its
 * own).
 */
export type SyncEvent =
  | { readonly type: "request"; readonly url: string; readonly conditional: boolean }
  | {
      readonly type: "response";
      readonly url: string;
      /** The HTTP status, or null when the request failed. */
      readonly status: number | null;
      readonly error: string | null;
    }
  | { readonly type: "polled"; readonly poll: FeedPoll }
  | {
      /** An item checked: `recheck` is true for a held pending copy checked again. */
      readonly type: "verified";
      /** As served: an entry that is not an object fails its schema check. */
      readonly raw: JsonValue;
      readonly verification: ItemVerification;
      readonly recheck: boolean;
    }
  | { readonly type: "log"; readonly log: LogVerification }
  | { readonly type: "archive"; readonly archive: ArchiveVerification }
  | {
      /** An item added to the store: a polled one (`recheck` false) or a held copy checked again. */
      readonly type: "stored";
      readonly item: SyncedItem;
      readonly recheck: boolean;
    };

export interface SyncOptions extends FetchOptions {
  /**
   * The publisher's discovery document. Read it again (`discover`) before
   * every sync: an item signed with a key added since it was read fails.
   */
  discovery: Discovery;
  /** The feed of `discovery` to sync (`selectFeed`). */
  feed: DiscoveryFeed;
  store: ItemStore;
  /** The state the last sync returned; null for the first. */
  state: PollState | null;
  /** Reused across syncs to fetch each methodology once. Default: a new cache. */
  methodologies?: MethodologyCache;
  /**
   * Also check each new item's date in the archive and bind the item to it
   * (VERIFY "Check a snapshot"), and in a feed with a log read the log and
   * check each snapshot through it. Default true. A feed with recorded
   * `heads` is held to its log whatever discovery says now: even with this
   * off, a feed with recorded heads whose discovery says `keep-active` fails
   * the sync (no request is made for it).
   */
  checkArchive?: boolean;
  /**
   * Heads recorded by earlier syncs (`SyncResult.heads`): the feed's log must
   * extend every one, and a feed that has them must still keep a log.
   */
  heads?: readonly RecordedHead[];
  /**
   * Also confirm the feed's head on Canton, once per sync, in a feed with a
   * log. An item whose head the ledger refuses, or whose log an active
   * declaration forks (a fetcher that lists), stays pending.
   */
  ledger?: DeclarationFetcher;
  profiles?: VerifyContext["profiles"];
  maxPages?: number;
  /**
   * Check again the held `pending` copies (`store.pending()`): a copy that
   * failed only because its archive or methodology could not be fetched, or
   * its key was not in discovery yet, is verified on a later sync and becomes
   * effective. Each sync fetches the archive of every date that has a pending
   * copy whose item checks now pass. Copies whose own bytes failed are
   * `rejected` and never checked again, and so is a copy whose key is still
   * not in discovery a week after it was first held (`UNKNOWN_KEY_GRACE_MS`).
   * Default true.
   */
  reverify?: boolean;
  /**
   * Called at each step, for progress display. A throw from it fails the
   * sync and leaves the store as it was: `stored` events come once every
   * item is stored, and a throw from one undoes the sync's writes.
   */
  onEvent?: (event: SyncEvent) => void;
}

export interface SyncedItem {
  /** As served; an entry with no `item_id` is not stored (`AddResult` outcome `invalid`). */
  readonly raw: JsonValue;
  readonly verification: ItemVerification;
  /**
   * Problems binding it to its archived snapshot, and the feed's log problems
   * (`log: ...`, including `log: head not recorded: ...`); empty when it
   * bound, or the archive was not checked, and the log's head was recorded.
   */
  readonly archiveProblems: readonly string[];
  /**
   * Whether this sync checked it against its archive. False when `checkArchive`
   * is off, when the item has no date, or for a held copy that still fails its
   * item checks: empty `archiveProblems` then says nothing about the archive.
   */
  readonly archiveChecked: boolean;
  /** True when every check passed and it bound to its archive: it was stored as verified. */
  readonly ok: boolean;
  /** Every problem, one string each: `<check>: ...` and `archive: ...` (see `problemsOf`). */
  readonly problems: readonly string[];
  /** The status it was stored with. */
  readonly status: CopyStatus;
  readonly added: AddResult;
}

export interface SyncResult {
  /** The state to store for the next sync. */
  readonly state: PollState;
  readonly notModified: boolean;
  /** False when `maxPages` stopped the poll early: sync again to read the rest. */
  readonly complete: boolean;
  /** Every item received, in order, with what happened to it. */
  readonly items: readonly SyncedItem[];
  /**
   * The items that became effective in this sync (`store.effective()` after,
   * minus before): new verified items, held copies that passed a check
   * again, and corrections. What to forward to a database or a queue.
   */
  readonly newlyEffective: readonly CadfItem[];
  /** Ids that were effective before this sync and are not now (replaced by a correction, or conflicted). */
  readonly noLongerEffective: readonly string[];
  readonly archives: readonly ArchiveVerification[];
  /**
   * The feed's log, in a feed with a log when the archive was checked, or the
   * failure of a feed with recorded heads whose discovery dropped its log;
   * null otherwise.
   */
  readonly log: LogVerification | null;
  /**
   * The heads to keep for the next sync: `heads`, plus this sync's head once
   * (VERIFY "Check the log" step 4) the log rebuilt and extends every recorded
   * head, the ledger (if any) confirmed it, the fork check (a fetcher that
   * lists) found no fork, every archive read served every log entry of its
   * date (one that cannot be read serves none), every snapshot checked this
   * sync passed its own checks (log entry and proofs, root rebuilt, every item
   * of the feed), and every item checked, polled or held, whose own checks
   * passed bound to its snapshot. An item that fails only its own checks does
   * not hold the head back, nor does an archive that cannot be read for a date
   * with no log entry. A head not recorded holds
   * every item this sync checked pending (`log: head not recorded: ...`).
   */
  readonly heads: readonly RecordedHead[];
  /** Ids this sync made conflicted: two verified copies with different bytes. */
  readonly newlyConflicted: readonly string[];
  /** Ids of held copies that were not verified and passed in this sync. */
  readonly upgraded: readonly string[];
  /**
   * This poll's page supersessions that no verified correction in the store
   * confirms with a signed `replaces` (`ItemStore.unconfirmedSupersessions`).
   * They retire nothing; one that stays here is worth a warning. Only this
   * poll's pages: `store.unconfirmedSupersessions()` lists every one held.
   */
  readonly unconfirmedSupersessions: readonly Supersession[];
}

function statusOf(
  verification: ItemVerification,
  archiveProblems: readonly string[],
  held: StoredItem | undefined,
  now: number,
): CopyStatus {
  if (verification.ok) return archiveProblems.length === 0 ? "verified" : "pending";
  if (!verification.retryable) return "rejected";
  // Retryable with a failed signature means its key is not in discovery.
  const keyMissing = verification.checks.signature.status === "fail";
  if (
    keyMissing &&
    held !== undefined &&
    held.status !== "verified" &&
    now - Date.parse(held.since) > UNKNOWN_KEY_GRACE_MS
  )
    return "rejected";
  return "pending";
}

/**
 * Why a log that verified still must not have its head recorded (VERIFY
 * "Check the log" step 4): an archive read this sync has a problem of its
 * own (another feed or date, a log entry it does not serve), a snapshot
 * checked failed, or an item whose own checks passed did not bind to its
 * snapshot. An item failing only its own checks (a bad signature) is not a
 * reason, or one bad item per poll would keep the head from ever being
 * recorded. So an archive that could not be read withholds the head only
 * when the log has an entry of its date: one read only for an item with a
 * made-up date does not.
 */
function headWithheld(
  log: FeedLog,
  archives: readonly ArchiveVerification[],
  verifications: readonly ItemVerification[],
  bindingProblems: readonly (readonly string[])[],
): string[] {
  const reasons: string[] = [];
  for (const a of archives) {
    if (a.archive !== null || log.entries.some((e) => e.as_of.slice(0, 10) === a.date))
      for (const p of a.problems) reasons.push(`archive ${a.date}: ${p}`);
    for (const s of a.snapshots)
      if (s.snapshotProblems.length > 0) reasons.push(`snapshot ${a.date} r${s.revision} failed`);
  }
  for (const [i, v] of verifications.entries())
    if (v.ok && (bindingProblems[i]?.length ?? 0) > 0)
      reasons.push(`${v.itemId ?? `item ${i}`} did not bind to its snapshot`);
  return reasons;
}

/** The held copy with these canonical bytes, if any. */
function heldCopy(store: ItemStore, verification: ItemVerification): StoredItem | undefined {
  if (verification.itemId === null || verification.canonical === null) return undefined;
  return store.copiesOf(verification.itemId).find((c) => c.canonical === verification.canonical);
}

/** `fetch` that reports each request and its response to `onEvent`. */
export function observed(fetchImpl: FetchLike, onEvent: (event: SyncEvent) => void): FetchLike {
  return async (url, init) => {
    onEvent({ type: "request", url, conditional: "if-none-match" in init.headers });
    try {
      const response = await fetchImpl(url, init);
      onEvent({ type: "response", url, status: response.status, error: null });
      return response;
    } catch (e) {
      onEvent({
        type: "response",
        url,
        status: null,
        error: e instanceof Error ? e.message : String(e),
      });
      throw e;
    }
  };
}

/**
 * Polls `feed`, verifies what it received, and adds it to `store`. An item
 * is stored as verified only when `verifyItem` passed and, with
 * `checkArchive`, its archive binding did too. Throws `ConsumerError` when a
 * page cannot be read or `signal` aborts; nothing is added then, and the old
 * state still holds.
 */
export async function syncFeed(options: SyncOptions): Promise<SyncResult> {
  const emit = options.onEvent ?? (() => {});
  const fetchOptions: FetchOptions = {
    fetch: options.onEvent ? observed(fetchOf(options), emit) : fetchOf(options),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };
  const { store, feed } = options;
  const poll = await pollFeed(feed, options.state, {
    ...fetchOptions,
    discovery: options.discovery,
    ...(options.maxPages !== undefined ? { maxPages: options.maxPages } : {}),
  });
  emit({ type: "polled", poll });

  const methodologies = options.methodologies ?? new MethodologyCache(fetchOptions);
  const context: VerifyContext = {
    discovery: options.discovery,
    feed,
    methodologies,
    ...(options.profiles ? { profiles: options.profiles } : {}),
  };
  const polled = await Promise.all(poll.items.map((raw) => verifyItem(raw, context)));
  // A held copy this poll served again is checked once, as a polled item.
  const polledCanonical = new Set(
    polled.flatMap((v) => (v.canonical === null ? [] : [v.canonical])),
  );
  const recheck: JsonObject[] =
    options.reverify === false
      ? []
      : store
          .pending()
          .filter((c) => c.canonical === null || !polledCanonical.has(c.canonical))
          .map((c) => c.raw);
  const rechecked = await Promise.all(recheck.map((raw) => verifyItem(raw, context)));
  const raws = [...poll.items, ...recheck];
  const verifications = [...polled, ...rechecked];
  for (const [i, verification] of verifications.entries())
    emit({
      type: "verified",
      raw: raws[i] ?? null,
      verification,
      recheck: i >= poll.items.length,
    });

  const archiveProblems: string[][] = raws.map(() => []);
  const archiveChecked = new Set<number>();
  const archives: ArchiveVerification[] = [];
  const checkArchive = (options.checkArchive ?? true) && verifications.length > 0;
  // A feed moves to a log once and never back (SPEC 6): discovery that drops
  // the log must not switch off the check of the heads recorded for it.
  const recorded = (options.heads ?? []).some((h) => h.feed_id === feed.feed_id);
  // Checked on every sync, an empty poll included, and without a request.
  const droppedLog = recorded && feed.history !== "log";
  const log =
    (checkArchive && (feed.history === "log" || recorded)) || droppedLog
      ? await verifyLog(feed, {
          ...fetchOptions,
          discovery: options.discovery,
          ...(options.heads ? { heads: options.heads } : {}),
          ...(options.ledger ? { ledger: options.ledger } : {}),
        })
      : null;
  if (log) emit({ type: "log", log });
  const logProblems = log && !log.ok ? log.problems.map((p) => `log: ${p}`) : [];
  if (checkArchive) {
    const byDate = new Map<string, number[]>();
    for (const [i, v] of verifications.entries()) {
      // A held copy that still fails its item checks stays pending whatever
      // the archive says: fetching it again would only cost a request per sync.
      if (i >= poll.items.length && !v.ok) continue;
      const date = v.item?.as_of.slice(0, 10);
      if (date === undefined) continue;
      const list = byDate.get(date);
      if (list) list.push(i);
      else byDate.set(date, [i]);
    }
    for (const [date, indexes] of [...byDate].sort(([a], [b]) => (a < b ? -1 : 1))) {
      throwIfAborted(fetchOptions, feed.feed_url);
      const archive = await verifyArchive(feed, date, {
        ...fetchOptions,
        discovery: options.discovery,
        methodologies,
        ...(options.profiles ? { profiles: options.profiles } : {}),
        bind: indexes.map((i) => raws[i]),
        log: log?.log ?? null,
      });
      archives.push(archive);
      emit({ type: "archive", archive });
      for (const [k, i] of indexes.entries()) {
        archiveChecked.add(i);
        archiveProblems[i]?.push(...(archive.bindings[k]?.problems ?? ["not bound"]));
      }
    }
  }
  const withheld =
    log?.ok && log.log ? headWithheld(log.log, archives, verifications, archiveProblems) : [];
  // Every item is committed through the log, so a log that fails, or whose head
  // this sync does not record, holds every item it checked pending.
  const headProblems =
    withheld.length > 0 ? [`log: head not recorded: ${withheld.join("; ")}`] : [];
  for (const problems of archiveProblems) problems.push(...logProblems, ...headProblems);
  // An abort mid-sync failed fetches: storing those copies as pending would be noise.
  if (options.signal?.aborted) throw new ConsumerError("sync aborted", feed.feed_url);

  const before = new Set(store.effective().map((c) => c.itemId));
  const undo = options.onEvent ? store.toJSON() : null;
  store.addSupersessions(poll.supersessions);
  const newlyConflicted: string[] = [];
  const upgraded: string[] = [];
  const now = Date.now();
  const synced = raws.map((raw, i): SyncedItem => {
    const verification = verifications[i] as ItemVerification;
    const problems = archiveProblems[i] ?? [];
    const status = statusOf(verification, problems, heldCopy(store, verification), now);
    const added = store.add(raw, {
      status,
      signed: verification.checks.signature.status === "pass",
    });
    if (added.newlyConflicted && added.itemId !== null) newlyConflicted.push(added.itemId);
    if (added.upgraded && added.itemId !== null) upgraded.push(added.itemId);
    const item: SyncedItem = {
      raw,
      verification,
      archiveProblems: problems,
      archiveChecked: archiveChecked.has(i),
      ok: status === "verified",
      problems: problemsOf(verification, problems),
      status,
      added,
    };
    return item;
  });
  if (undo) {
    try {
      for (const [i, item] of synced.entries())
        emit({ type: "stored", item, recheck: i >= poll.items.length });
    } catch (e) {
      store[restoreStore](undo);
      throw e;
    }
  }

  const after = store.effective();
  const afterIds = new Set(after.map((c) => c.itemId));
  const unconfirmed = store.unconfirmedSupersessions();
  return {
    state: poll.state,
    notModified: poll.notModified,
    complete: poll.complete,
    items: synced.slice(0, poll.items.length),
    newlyEffective: after.filter((c) => !before.has(c.itemId)).map((c) => c.item),
    noLongerEffective: [...before].filter((id) => !afterIds.has(id)),
    archives,
    log,
    heads: log?.ok && withheld.length === 0 ? log.candidateHeads : (options.heads ?? []),
    newlyConflicted,
    upgraded,
    unconfirmedSupersessions: poll.supersessions.filter((s) =>
      unconfirmed.some((u) => u.item_id === s.item_id && u.replaced_by === s.replaced_by),
    ),
  };
}
