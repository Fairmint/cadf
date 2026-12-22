/**
 * One consumer step for one feed: poll from the stored state, verify every
 * new item (and, by default, bind it to its archived snapshot and, in a feed
 * with a log, to the log through the head), and add it to the store. The caller keeps `state` and the store between calls, or
 * lets `followFeed` keep both.
 */
import type { JsonValue } from "../core/canonical-json.js";
import type { CadfItem, DiscoveryFeed, SigningKey, Supersession } from "../core/types.js";
import { errorText } from "../internal/util.js";
import { changedKeyErrors, verifiesUnder } from "../validate/keys.js";
import type { DeclarationFetcher } from "../validate/ledger.js";
import {
  advanceRecordedHead,
  type FeedLog,
  largestRecordedHead,
  type RecordedHead,
} from "../validate/log.js";
import { ArchiveReader } from "./archives.js";
import type { Discovery } from "./discovery.js";
import {
  ConsumerError,
  type FetchLike,
  type FetchOptions,
  fetchOf,
  fetchOptionsOf,
  type JsonObject,
  throwIfAborted,
} from "./http.js";
import { checkIdleHead, type LogVerification } from "./log.js";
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
  type ArchivedItems,
  comparedOf,
  compareWithLog,
  heldCopy,
  itemsNotReceived,
  type LogComparison,
  nextComparison,
  waitsForLog,
  withheldNewest,
} from "./unserved.js";
import {
  type ArchiveVerification,
  type ItemVerification,
  MethodologyCache,
  problemsOf,
  type VerifyContext,
  verifyItem,
} from "./verify.js";

/** Archive reads in flight at once, by default. */
export const DEFAULT_CONCURRENCY = 6;
/**
 * Archive dates checked together. A long read is accepted one such batch at a
 * time, so a host that stops answering half way costs one batch, not all of it.
 */
const BATCH_DATES = 24;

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
  /** The log read; again when a snapshot was published during the sync. */
  | { readonly type: "log"; readonly log: LogVerification }
  /** An archive date checked, in date order; again when the date got a new snapshot during the sync. */
  | { readonly type: "archive"; readonly archive: ArchiveVerification }
  | {
      /** An item added to the store: a polled one (`recheck` false) or a held copy checked again. */
      readonly type: "stored";
      readonly item: SyncedItem;
      readonly recheck: boolean;
    }
  /**
   * An archived item stored that the feed's pages did not serve: verified
   * (`SyncResult.recovered`), `item.status` "pending" while its methodology
   * cannot be read, or "rejected" when the publisher signed bytes that fail.
   */
  | { readonly type: "recovered"; readonly item: SyncedItem };

export interface SyncOptions extends FetchOptions {
  /**
   * The publisher's discovery document. Read it again (`discover`) before
   * every sync: an item signed with a key added since it was read fails.
   * One that lists another key under a key id in `store.keys()` for one of its feeds is refused.
   */
  discovery: Discovery;
  /** The feed of `discovery` to sync (`selectFeed`). */
  feed: DiscoveryFeed;
  /** Holds the items and the keys they were accepted under: keep both (`toJSON`) between syncs. */
  store: ItemStore;
  /** The state the last sync returned; null for the first. */
  state: PollState | null;
  /** Reused across syncs to fetch each methodology once. Default: a new cache. */
  methodologies?: MethodologyCache;
  /**
   * Also check each new item's date in the archive and bind the item to it
   * (VERIFY "Check a snapshot"), and read the log and
   * check each snapshot through it. Default true.
   */
  checkArchive?: boolean;
  /**
   * Heads recorded by earlier syncs (`SyncResult.heads`): the feed's log must
   * extend every one, and a feed that has them must still keep a log.
   */
  heads?: readonly RecordedHead[];
  /**
   * Also confirm the feed's head on Canton, once per sync that reads the log.
   * An item whose head the ledger refuses, or whose log an active
   * declaration forks (a fetcher that lists), stays pending.
   */
  ledger?: DeclarationFetcher;
  /**
   * On a sync that received nothing, look the newest recorded head up on
   * Canton: an archived one means the feed moved on and the host did not show
   * it (`SyncResult.stale`). Default: when `ledger` reads archived
   * declarations (route A and PQS, where it is a read), and not for a
   * disclosure check, where each lookup is a transaction.
   */
  checkIdleHead?: boolean;
  profiles?: VerifyContext["profiles"];
  /** Feed pages one sync reads at most (`complete` is then false). Default 1000. */
  maxPages?: number;
  /** Log pages one sync reads at most; a longer log fails. Default 1000 (10 million entries). */
  maxLogPages?: number;
  /** Archive dates read at once. Default 6. Results and events stay in date order. */
  concurrency?: number;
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
  /**
   * True when the feed's pages were read to the end; false when `maxPages`
   * stopped early: sync again to read the rest. It says nothing about whether
   * the items verified: see `ok`.
   */
  readonly complete: boolean;
  /**
   * True when nothing holds items back: `blocked` is empty and the store has
   * no pending copy. An empty result with `ok` true is a feed with nothing new.
   */
  readonly ok: boolean;
  /**
   * Why items are held back, each reason once: the log's problems, archives
   * that could not be read, snapshots that failed, items that did not bind,
   * items the archive holds only in a copy whose signature fails, snapshots
   * left for the next sync to read, and the checks a pending item still fails.
   */
  readonly blocked: readonly string[];
  /** Copies in the store after this sync that are not verified yet and are checked again on the next. */
  readonly pending: number;
  /** Copies in the store whose own bytes failed a check. They are never used, and `ok` does not count them. */
  readonly rejected: number;
  /** Ids in the store with two different verified copies: neither is effective. */
  readonly conflicted: number;
  /**
   * Set when this sync received nothing although the feed moved on: the log
   * whose head this reader recorded lists a snapshot newer than any the pages
   * served, or the ledger shows a newer head (`SyncOptions.checkIdleHead`).
   * For a few minutes that is normal: a publisher holds new items back briefly
   * before its pages serve them. One that stays means the host is frozen, or
   * withholds snapshots.
   */
  readonly stale: string | null;
  /** Every item received, in order, with what happened to it. */
  readonly items: readonly SyncedItem[];
  /**
   * Verified items stored from the archives this sync read, that no feed page
   * had served, or only in a copy that failed. An item published moments ago
   * is normal here. One whose methodology cannot be read is held pending
   * instead, and is in `newlyEffective` once it passes.
   */
  readonly recovered: readonly SyncedItem[];
  /**
   * The ids of the archived items stored (`recovered`, held pending, or
   * rejected because the publisher signed bytes that fail) that the pages
   * should have served: the log has their snapshot before one the pages did
   * serve. Each is listed once. An honest host leaves none out, so
   * this is worth a warning, unless an earlier version of this library
   * dropped them from the store (it could, on a long first read). An item left
   * out whose archive cannot be read, or holds an altered copy, is in
   * `blocked` until it can be stored. So is one served, but only in a copy
   * whose signature fails and which its archive holds too.
   */
  readonly unserved: readonly string[];
  /**
   * The items that became effective in this sync (`store.effectiveIds()` after,
   * minus before): new verified items, held copies that passed a check
   * again, corrections, and `recovered` items. What to forward to a database
   * or a queue.
   */
  readonly newlyEffective: readonly CadfItem[];
  /** Ids that were effective before this sync and are not now (replaced by a correction, or conflicted). */
  readonly noLongerEffective: readonly string[];
  readonly archives: readonly ArchiveVerification[];
  /**
   * The feed's log as last read in this sync; null when it was not: nothing
   * was checked, and `checkIdleHead` gave no reason to read it.
   */
  readonly log: LogVerification | null;
  /**
   * The heads to keep for the next sync: `heads`, with this sync's head in
   * place of the feed's earlier ones once
   * (VERIFY "Check the log" step 4) the log rebuilt and extends every recorded
   * head, the ledger (if any) confirmed it, the fork check (a fetcher that
   * lists) found no fork, every archive read served every log entry of its
   * date (one that cannot be read serves none), every snapshot checked
   * passed its own checks (log entry and proofs, root rebuilt, every item
   * of the feed), and every item checked, polled or held, whose own checks
   * passed bound to its snapshot. An item that fails only its own checks does
   * not hold the head back, nor does an archive that cannot be read for a date
   * with no log entry.
   *
   * A long read is checked 24 archive dates at a time, oldest first. The
   * dates before one that fails are accepted; from the first batch that fails
   * on, no more archives are read, and every item is held pending
   * (`log: head not recorded: ...`) until a later sync.
   */
  readonly heads: readonly RecordedHead[];
  /** Ids this sync made conflicted: two verified copies with different bytes. */
  readonly newlyConflicted: readonly string[];
  /** Ids of held copies that were not verified and passed in this sync. */
  readonly upgraded: readonly string[];
  /**
   * This poll's page supersessions that no verified correction in the store
   * confirms with a signed `replaces` (`ItemStore.unconfirmedSupersessions`).
   * They retire nothing; one that stays here is worth a warning. All of this
   * poll's pages: `store.unconfirmedSupersessions()` lists the newest 1,000 held.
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
): { archives: string[]; bindings: string[] } {
  const reasons: string[] = [];
  const bindings: string[] = [];
  for (const a of archives) {
    if (a.archive !== null || log.entries.some((e) => e.as_of.slice(0, 10) === a.date))
      for (const p of a.problems) reasons.push(`archive ${a.date}: ${p}`);
    for (const s of a.snapshots)
      if (s.snapshotProblems.length > 0) reasons.push(`snapshot ${a.date} r${s.revision} failed`);
  }
  for (const [i, v] of verifications.entries())
    if (v.ok && (bindingProblems[i]?.length ?? 0) > 0)
      bindings.push(`${v.itemId ?? `item ${i}`} did not bind to its snapshot`);
  return { archives: reasons, bindings };
}

/** The reasons of `headWithheld` for a reader: a failed snapshot with what failed. */
function archiveReasons(archives: readonly ArchiveVerification[]): string[] {
  return archives.flatMap((a) => [
    ...a.problems.map((p) => `archive ${a.date}: ${p}`),
    ...a.snapshots.flatMap((x) =>
      x.snapshotProblems.map((p) => `snapshot ${a.date} r${x.revision}: ${p}`),
    ),
  ]);
}

/** What a sync may conclude from the keys that discovery lists. */
interface ListedKeys {
  /** Whether items were accepted under this key id before; true for all when the store holds none. */
  readonly isAccepted: (keyId: string) => boolean;
  /** The listed keys, without those that fail an item held under their id. */
  readonly toRecord: ReadonlyMap<string, SigningKey>;
  /** The feeds of the discovery document: a store may hold those of other publishers too. */
  readonly feedIds: ReadonlySet<string>;
}

/**
 * Held items that failed a listed key. The next sync of the same store tries these
 * first, so that it finds the failure again without verifying every item held.
 */
const failedItems = new WeakSet<CadfItem>();

/** Whether every item verifies under `key`. */
function allVerifyUnder(items: readonly CadfItem[], key: SigningKey): boolean {
  const failed = [...items.filter((i) => failedItems.has(i)), ...items].find(
    (item) => !verifiesUnder(item, key),
  );
  if (failed) failedItems.add(failed);
  return failed === undefined;
}

/**
 * Refuses a discovery document that lists another key under an id that items
 * were accepted under: a host could sign a broken copy of a correction with it,
 * and the reader would settle the correction as the publisher's own mistake.
 * A state saved before keys were recorded has only the items: a key that fails
 * one of them is not taken for the one they were accepted under. Their order says
 * nothing: a host may have signed the first one held on the sync before. Only the
 * feeds of this document count: another publisher may use the same key id.
 */
function checkListedKeys(
  store: ItemStore,
  { document, keys, url }: Discovery,
  feed: DiscoveryFeed,
): ListedKeys {
  const feedIds = new Set([feed.feed_id, ...document.feeds.map((f) => f.feed_id)]);
  const recorded = store.keys().filter((k) => feedIds.has(k.feed_id));
  const errors = changedKeyErrors(keys, recorded);
  if (errors.length > 0)
    throw new ConsumerError(
      `${errors.join("; ")}. Nothing was read. If the publisher did this itself, start again with a new state`,
      url,
    );
  const accepted = new Set(recorded.map((k) => k.key_id));
  const unrecorded = new Map<string, CadfItem[]>();
  for (const { item } of store.verified()) {
    const id = item.signature?.key_id;
    if (id === undefined || accepted.has(id) || !feedIds.has(item.feed_id)) continue;
    const items = unrecorded.get(id);
    if (items) items.push(item);
    else unrecorded.set(id, [item]);
  }
  const isFirst = accepted.size === 0 && unrecorded.size === 0;
  const toRecord = new Map(keys);
  for (const [id, items] of unrecorded) {
    const key = keys.get(id);
    if (!key || allVerifyUnder(items, key)) accepted.add(id);
    else toRecord.delete(id);
  }
  return { isAccepted: (id) => isFirst || accepted.has(id), toRecord, feedIds };
}

/**
 * `fetch` that reports each request and its response to `onEvent`. A throw
 * from `onEvent` is not a network failure: it is never tried again.
 */
export function observed(fetchImpl: FetchLike, onEvent: (event: SyncEvent) => void): FetchLike {
  const report = (event: SyncEvent & { url: string }) => {
    try {
      onEvent(event);
    } catch (e) {
      throw new ConsumerError(`onEvent threw: ${errorText(e)}`, event.url, null, { cause: e });
    }
  };
  return async (url, init) => {
    report({ type: "request", url, conditional: "if-none-match" in init.headers });
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await fetchImpl(url, init);
    } catch (e) {
      report({ type: "response", url, status: null, error: errorText(e) });
      throw e;
    }
    report({ type: "response", url, status: response.status, error: null });
    return response;
  };
}

/** What the checks of one sync decided: which items bound, and what the next sync keeps. */
interface CheckedItems {
  /** Per item: its archive and log problems, and whether an archive was read for it. */
  readonly problems: readonly (readonly string[])[];
  readonly archiveChecked: ReadonlySet<number>;
  readonly archives: readonly ArchiveVerification[];
  readonly log: LogVerification | null;
  readonly heads: readonly RecordedHead[];
  readonly blocked: readonly string[];
  /** The log compared with what was received; null when no log verified. */
  readonly comparison: LogComparison | null;
  /** The archives accepted: their verified items may be stored. */
  readonly accepted: readonly ArchiveVerification[];
}

/** The items a sync checks: the polled ones first, then held pending copies. */
interface ItemsToCheck {
  readonly raws: readonly JsonValue[];
  readonly verifications: readonly ItemVerification[];
  readonly polled: number;
}

/** The indexes of the items to bind to each archive date. */
function indexesByDate({ verifications, polled }: ItemsToCheck): Map<string, number[]> {
  const byDate = new Map<string, number[]>();
  for (const [i, v] of verifications.entries()) {
    // A held copy that still fails its item checks stays pending whatever
    // the archive says: fetching it again would only cost a request per sync.
    if (i >= polled && !v.ok) continue;
    const date = v.item?.as_of.slice(0, 10);
    if (date === undefined) continue;
    const list = byDate.get(date);
    if (list) list.push(i);
    else byDate.set(date, [i]);
  }
  return byDate;
}

/**
 * Reads the log and the archives of the items, 24 dates at a time, and binds
 * each item. Each batch is one read in VERIFY's sense: when it passes, its
 * items are accepted and the head is recorded; the first that fails ends the
 * reading, and it and every date after it wait for a later sync. The dates of
 * snapshots the pages left out are read with the others.
 */
async function checkThroughLog(
  options: SyncOptions,
  fetchOptions: FetchOptions,
  methodologies: MethodologyCache,
  items: ItemsToCheck,
  poll: FeedPoll,
  emit: (event: SyncEvent) => void,
): Promise<CheckedItems> {
  const { feed, store } = options;
  const { raws, verifications } = items;
  const byDate = indexesByDate(items);
  const problems: string[][] = raws.map(() => []);
  const archiveChecked = new Set<number>();
  const archives = new Map<string, ArchiveVerification>();
  const accepted = new Map<string, ArchiveVerification>();
  const reader = await ArchiveReader.open({
    ...fetchOptions,
    feed,
    discovery: options.discovery,
    methodologies,
    concurrency: options.concurrency ?? DEFAULT_CONCURRENCY,
    bind: (date) => (byDate.get(date) ?? []).map((i) => raws[i]),
    onLog: (log) => emit({ type: "log", log }),
    onArchive: (archive) => emit({ type: "archive", archive }),
    ...(options.heads ? { heads: options.heads } : {}),
    ...(options.ledger ? { ledger: options.ledger } : {}),
    ...(options.profiles ? { profiles: options.profiles } : {}),
    ...(options.maxLogPages !== undefined ? { maxLogPages: options.maxLogPages } : {}),
  });
  let comparison: LogComparison | null = null;
  let heads = options.heads ?? [];
  const record = () => {
    const { ok, log } = reader.log;
    if (ok && log) heads = advanceRecordedHead(heads, log.recorded(new Date().toISOString()));
  };
  let withheld: string[] = [];
  let blocked: string[] = [];
  const waiting = new Set(raws.keys());
  for (;;) {
    // Compared again with a log read again. One that fails says nothing about what is missing.
    const compared: FeedLog | null = reader.log.ok ? reader.log.log : null;
    if (compared && comparison?.log !== compared)
      comparison = compareWithLog(
        compared,
        store,
        raws,
        verifications,
        options.state,
        poll.complete,
      );
    const dates = [...new Set([...byDate.keys(), ...(comparison?.missingDates ?? [])])]
      .filter((date) => !archives.has(date))
      .sort()
      .slice(0, BATCH_DATES);
    if (dates.length === 0) break;
    throwIfAborted(fetchOptions, feed.feed_url);
    const read = await reader.check(dates);
    const batch: number[] = [];
    for (const archive of read) {
      archives.set(archive.date, archive);
      // A date of an earlier batch read again keeps what that batch accepted.
      for (const [k, i] of (byDate.get(archive.date) ?? []).entries()) {
        if (!waiting.has(i)) continue;
        batch.push(i);
        archiveChecked.add(i);
        problems[i] = [...(archive.bindings[k]?.problems ?? ["not bound"])];
      }
    }
    const { log } = reader.log;
    if (!reader.log.ok || !log) break;
    const reasons = headWithheld(
      log,
      read,
      batch.map((i) => verifications[i] as ItemVerification),
      batch.map((i) => problems[i] ?? []),
    );
    withheld = [...reasons.archives, ...reasons.bindings];
    if (withheld.length > 0) {
      blocked = [...archiveReasons(read), ...reasons.bindings];
      break;
    }
    for (const archive of read) accepted.set(archive.date, archive);
    for (const i of batch) waiting.delete(i);
    record();
  }
  // Every item is committed through the log, so a log that fails, or whose head
  // was not recorded, holds every item not accepted before it pending.
  const reasons = reader.log.ok
    ? withheld.length > 0
      ? [`log: head not recorded: ${withheld.join("; ")}`]
      : []
    : reader.log.problems.map((p) => `log: ${p}`);
  for (const i of waiting) problems[i]?.push(...reasons);
  // With no archive to read, the log alone decides.
  if (archives.size === 0) record();
  return {
    problems,
    archiveChecked,
    archives: [...archives.values()],
    log: reader.log,
    heads,
    blocked: reader.log.ok ? blocked : reasons,
    comparison,
    accepted: [...accepted.values()],
  };
}

/** The state to go on from: the poll's cursor, and how far the log is compared once the items are stored. */
function nextState(
  options: SyncOptions,
  { cursor, etag }: PollState,
  checked: CheckedItems | null,
  archived: ArchivedItems | null,
): PollState {
  const { state, store } = options;
  let compared = state?.compared;
  let unresolved = state?.unresolved ?? [];
  if (checked?.comparison && archived && Number.isFinite(checked.comparison.from))
    ({ compared, unresolved } = nextComparison(checked.comparison, store, archived.inFull));
  // A reader that began at the feed's start and could not read the log yet still did begin there.
  else if (checked) compared = comparedOf(state)?.toString();
  return {
    cursor,
    etag,
    ...(compared !== undefined ? { compared } : {}),
    ...(unresolved.length > 0 ? { unresolved } : {}),
  };
}

/**
 * Polls `feed`, verifies what it received, and adds it to `store`. An item
 * is stored as verified only when `verifyItem` passed and, with
 * `checkArchive`, its archive binding did too. Throws `ConsumerError` when a
 * page cannot be read, discovery lists another key under a known key id, or
 * `signal` aborts; nothing is added then, and the old state still holds.
 * Anything else that keeps items back is reported, not thrown: see
 * `SyncResult.ok`.
 */
export async function syncFeed(options: SyncOptions): Promise<SyncResult> {
  const { concurrency } = options;
  if (concurrency !== undefined && !(Number.isInteger(concurrency) && concurrency >= 1))
    throw new TypeError(`concurrency must be a whole number, 1 or more, not ${concurrency}`);
  const emit = options.onEvent ?? (() => {});
  const fetchOptions: FetchOptions = {
    ...fetchOptionsOf(options),
    fetch: options.onEvent ? observed(fetchOf(options), emit) : fetchOf(options),
  };
  const { store, feed } = options;
  const { isAccepted, toRecord, feedIds } = checkListedKeys(store, options.discovery, feed);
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
  const received = new Set(polled.flatMap((v) => (v.canonical === null ? [] : [v.canonical])));
  const recheck: JsonObject[] =
    options.reverify === false
      ? []
      : store
          .pending()
          .filter((c) => c.canonical === null || !received.has(c.canonical))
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

  const checkArchive = options.checkArchive ?? true;
  // Entries left unresolved are looked at again on a sync that received nothing too.
  const checked =
    checkArchive && (verifications.length > 0 || (options.state?.unresolved?.length ?? 0) > 0)
      ? await checkThroughLog(
          options,
          fetchOptions,
          methodologies,
          { raws, verifications, polled: poll.items.length },
          poll,
          emit,
        )
      : null;
  const recorded = largestRecordedHead(options.heads ?? [], feed.feed_id);
  const { ledger } = options;
  const idle =
    checkArchive &&
    !checked &&
    recorded &&
    ledger &&
    (options.checkIdleHead ?? ledger.readsArchived === true)
      ? await checkIdleHead(feed, recorded, ledger, {
          ...fetchOptions,
          discovery: options.discovery,
          heads: options.heads ?? [],
          ...(options.maxLogPages !== undefined ? { maxLogPages: options.maxLogPages } : {}),
        })
      : null;
  if (idle?.log) emit({ type: "log", log: idle.log });
  // An abort mid-sync failed fetches: storing those copies as pending would be noise.
  if (options.signal?.aborted) throw new ConsumerError("sync aborted", feed.feed_url);

  const before = store.effectiveIds();
  const undo = options.onEvent ? store.toJSON() : null;
  const newlyConflicted: string[] = [];
  const upgraded: string[] = [];
  const now = Date.now();
  const keep = (
    raw: JsonValue,
    verification: ItemVerification,
    problems: readonly string[],
    archiveWasChecked: boolean,
  ): SyncedItem => {
    const status =
      checked && waitsForLog(raw, verification, store, checked.comparison?.log ?? null, now)
        ? "pending"
        : statusOf(verification, problems, heldCopy(store, verification), now);
    const added = store.add(raw, {
      status,
      signed: verification.checks.signature.status === "pass",
    });
    if (added.newlyConflicted && added.itemId !== null) newlyConflicted.push(added.itemId);
    if (added.upgraded && added.itemId !== null) upgraded.push(added.itemId);
    return {
      raw,
      verification,
      archiveProblems: problems,
      archiveChecked: archiveWasChecked,
      ok: status === "verified",
      problems: problemsOf(verification, problems),
      status,
      added,
    };
  };
  const synced = raws.map((raw, i) =>
    keep(
      raw,
      verifications[i] as ItemVerification,
      checked?.problems[i] ?? [],
      checked?.archiveChecked.has(i) ?? false,
    ),
  );
  const receivedIds = new Set(polled.flatMap((v) => (v.itemId === null ? [] : [v.itemId])));
  const archived = checked?.comparison
    ? itemsNotReceived(checked.accepted, checked.comparison, store, {
        copies: received,
        ids: receivedIds,
        isAccepted,
      })
    : null;
  const fromArchive = (archived?.items ?? []).map(({ raw, verification }) =>
    keep(raw, verification, [], true),
  );
  store.recordKeys(toRecord, feedIds);
  // After the items: the store limits only those no correction it holds confirms.
  store.addSupersessions(poll.supersessions);
  if (undo) {
    try {
      for (const [i, item] of synced.entries())
        emit({ type: "stored", item, recheck: i >= poll.items.length });
      for (const item of fromArchive) emit({ type: "recovered", item });
    } catch (e) {
      store[restoreStore](undo);
      throw e;
    }
  }

  const after = store.effective();
  const afterIds = store.effectiveIds();
  // An item its own checks hold back (a key or methodology not readable yet) says why itself.
  const ownReasons = [...synced, ...fromArchive]
    .filter((x) => x.status === "pending" && !x.verification.ok)
    .flatMap((x) => problemsOf(x.verification));
  const pending = store.pending().length;
  const state = nextState(options, poll.state, checked, archived);
  const reasons = new Set([
    ...(checked?.blocked ?? []),
    ...(archived?.refused ?? []),
    ...(idle?.problems ?? []),
    ...ownReasons,
  ]);
  // One sync reads a limited number of the archives missing: the rest are not read yet, and none failed.
  if (reasons.size === 0 && pending === 0 && checked && poll.complete && state.unresolved?.length)
    reasons.add(
      `log: ${state.unresolved.length} snapshot(s) are still missing, and the next sync reads their archives`,
    );
  const blocked = [...reasons];
  const heads = checked?.heads ?? idleHeads(options.heads ?? [], idle?.log ?? null, recorded);
  // With an item pending, `blocked` says why: it may be of the very entry missing.
  const withheld =
    checkArchive && poll.items.length === 0 && pending === 0
      ? withheldNewest(state, largestRecordedHead(heads, feed.feed_id))
      : null;
  return {
    state,
    notModified: poll.notModified,
    complete: poll.complete,
    ok: blocked.length === 0 && pending === 0,
    blocked,
    pending,
    rejected: store.rejected().length,
    conflicted: store.conflicts().size,
    stale: idle?.stale ?? withheld,
    items: synced.slice(0, poll.items.length),
    recovered: fromArchive.filter((item) => item.ok),
    unserved: (archived?.items ?? []).flatMap(({ unserved, verification }) =>
      unserved && verification.itemId !== null ? [verification.itemId] : [],
    ),
    newlyEffective: after.filter((c) => !before.has(c.itemId)).map((c) => c.item),
    noLongerEffective: [...before].filter((id) => !afterIds.has(id)),
    archives: checked?.archives ?? [],
    log: checked?.log ?? idle?.log ?? null,
    heads,
    newlyConflicted,
    upgraded,
    unconfirmedSupersessions: poll.supersessions.filter(
      (s) => !store.replacementsOf(s.item_id).includes(s.replaced_by),
    ),
  };
}

/**
 * The heads after an idle sync. A head of the same size under another
 * contract id is an observer change, and takes the old one's place; a larger
 * one stays unrecorded until the pages serve its snapshots, so `stale` keeps
 * saying they do not.
 */
function idleHeads(
  heads: readonly RecordedHead[],
  read: LogVerification | null,
  recorded: RecordedHead | null,
): readonly RecordedHead[] {
  return read?.ok && read.log && recorded && Number(recorded.size) === read.log.size
    ? advanceRecordedHead(heads, read.log.recorded(new Date().toISOString()))
    : heads;
}
