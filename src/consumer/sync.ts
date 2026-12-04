/**
 * One consumer step for one feed: poll from the stored state, verify every
 * new item (and, by default, bind it to its archived snapshot), and add it
 * to the store. The caller keeps `state` and the store between calls.
 */
import type { DiscoveryFeed } from "../core/types.js";
import type { Discovery } from "./discovery.js";
import type { FetchOptions, JsonObject } from "./http.js";
import { type PollState, pollFeed } from "./poll.js";
import type { AddResult, ItemStore } from "./store.js";
import {
  type ArchiveVerification,
  type ItemVerification,
  MethodologyCache,
  type VerifyContext,
  verifyArchive,
  verifyItem,
} from "./verify.js";

export interface SyncOptions extends FetchOptions {
  discovery: Discovery;
  feed: DiscoveryFeed;
  store: ItemStore;
  /** The state the last sync returned; null for the first. */
  state: PollState | null;
  /** Reused across syncs to fetch each methodology once. Default: a new cache. */
  methodologies?: MethodologyCache;
  /** Also check each new item's date in the archive and bind the item to it (VERIFY "Check a snapshot"). Default true. */
  checkArchive?: boolean;
  profiles?: VerifyContext["profiles"];
  maxPages?: number;
}

export interface SyncedItem {
  readonly raw: JsonObject;
  readonly verification: ItemVerification;
  /** Problems binding it to its archived snapshot; empty when it bound or the archive was not checked. */
  readonly archiveProblems: readonly string[];
  readonly added: AddResult;
}

export interface SyncResult {
  /** The state to store for the next sync. */
  readonly state: PollState;
  readonly notModified: boolean;
  readonly complete: boolean;
  /** Every item received, in order, with what happened to it. */
  readonly items: readonly SyncedItem[];
  readonly archives: readonly ArchiveVerification[];
  /** Ids this sync flagged as conflicts for the first time. */
  readonly newlyConflicted: readonly string[];
}

/**
 * Polls `feed`, verifies what it received, and adds it to `store`. An item
 * is added as verified only when `verifyItem` passed and, with
 * `checkArchive`, its archive binding did too. Throws `ConsumerError` when a
 * page cannot be read; nothing is added then, and the old state still holds.
 */
export async function syncFeed(options: SyncOptions): Promise<SyncResult> {
  const fetchOptions: FetchOptions = options.fetch ? { fetch: options.fetch } : {};
  const poll = await pollFeed(options.feed, options.state, {
    ...fetchOptions,
    ...(options.maxPages !== undefined ? { maxPages: options.maxPages } : {}),
  });
  const methodologies = options.methodologies ?? new MethodologyCache(fetchOptions);
  const context: VerifyContext = {
    discovery: options.discovery,
    feed: options.feed,
    methodologies,
    ...(options.profiles ? { profiles: options.profiles } : {}),
  };
  const verifications = await Promise.all(poll.items.map((raw) => verifyItem(raw, context)));

  const archiveProblems: string[][] = poll.items.map(() => []);
  const archives: ArchiveVerification[] = [];
  if (options.checkArchive ?? true) {
    const byDate = new Map<string, number[]>();
    for (const [i, v] of verifications.entries()) {
      const date = v.item?.as_of.slice(0, 10);
      if (date === undefined) continue;
      const list = byDate.get(date);
      if (list) list.push(i);
      else byDate.set(date, [i]);
    }
    for (const [date, indexes] of [...byDate].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const archive = await verifyArchive(options.feed, date, {
        ...fetchOptions,
        discovery: options.discovery,
        bind: indexes.map((i) => poll.items[i] as JsonObject),
      });
      archives.push(archive);
      for (const [k, i] of indexes.entries())
        archiveProblems[i]?.push(...(archive.bindings[k]?.problems ?? ["not bound"]));
    }
  }

  options.store.addSupersessions(poll.supersessions);
  const newlyConflicted: string[] = [];
  const items = poll.items.map((raw, i): SyncedItem => {
    const verification = verifications[i] as ItemVerification;
    const problems = archiveProblems[i] ?? [];
    const added = options.store.add(raw, { verified: verification.ok && problems.length === 0 });
    if (added.newlyConflicted && added.item_id !== null) newlyConflicted.push(added.item_id);
    return { raw, verification, archiveProblems: problems, added };
  });
  return {
    state: poll.state,
    notModified: poll.notModified,
    complete: poll.complete,
    items,
    archives,
    newlyConflicted,
  };
}
