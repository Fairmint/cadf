/**
 * `followFeed`: the whole consumer loop behind one object. Each `sync()`
 * reads discovery again (keys rotate), polls the feed from where the last
 * sync stopped, verifies and stores what arrived (in a feed with a log,
 * through the log, which must extend every head an earlier sync saw); `latest()` and `items()`
 * read the verified values, and `toJSON()` is the one state to save.
 *
 *     const feed = followFeed(url, { state: saved });
 *     await feed.sync();
 *     console.table(feed.latest());
 *     save(feed.toJSON());
 */
import type { CadfItem, DiscoveryFeed } from "../core/types.js";
import { type CnsEntry, cnsBindingProblems } from "../internal/cns.js";
import type { RecordedHead } from "../validate/log.js";
import { type Discovery, discover, discoveryUrl, selectFeed } from "./discovery.js";
import { ConsumerError, type FetchOptions, fetchOf, isJsonObject } from "./http.js";
import type { PollState } from "./poll.js";
import { latestBySeries } from "./series.js";
import { ItemStore, type ItemStoreState, type ItemStoreStateV1 } from "./store.js";
import { observed, type SyncEvent, type SyncOptions, type SyncResult, syncFeed } from "./sync.js";

/** Everything a followed feed keeps between runs, as plain JSON (`toJSON`). */
export interface FollowState {
  readonly version: 2;
  /** The discovery URL it follows; a state is refused for another publisher. */
  readonly discoveryUrl: string;
  /** The feed it follows; null before the first sync chose one. */
  readonly feedId: string | null;
  /** Where the next poll starts; null before the first sync. */
  readonly poll: PollState | null;
  readonly store: ItemStoreState | ItemStoreStateV1;
  /** Every head of the feed's log seen so far; each later log must extend them (SPEC.md 6, History). */
  readonly heads: readonly RecordedHead[];
}

/** Version 1 of the state (0.9 and earlier), which `followFeed` still reads: it recorded no heads. */
export type FollowStateV1 = Omit<FollowState, "version" | "heads"> & { readonly version: 1 };

export type FollowEvent =
  | SyncEvent
  | { readonly type: "discovered"; readonly discovery: Discovery; readonly feed: DiscoveryFeed };

export interface FollowOptions
  extends FetchOptions,
    Pick<SyncOptions, "checkArchive" | "profiles" | "maxPages" | "ledger"> {
  /** The feed to follow. Default: the publisher's only feed (it throws when there are several). */
  feedId?: string;
  /** What `toJSON()` returned last time; omit or null to start from the feed's first item. */
  state?: FollowState | FollowStateV1 | null;
  /** Called at each step, for progress display (`SyncEvent`, plus `discovered`). */
  onEvent?: (event: FollowEvent) => void;
  /**
   * The CNS entry the URL came from (`discoverByCns(...).cns`). Each sync then
   * refuses, before reading any page, a discovery document whose publisher is
   * not the entry's owner (or that names another CNS name), so the host cannot
   * swap in another publisher's keys after the first check.
   */
  cns?: Pick<CnsEntry, "name" | "party">;
}

export interface FollowedFeed {
  /** The feed followed; null until the first sync when `feedId` was not given. */
  readonly feedId: string | null;
  /** The discovery document the last successful sync read; null before. */
  readonly discovery: Discovery | null;
  /** Every copy held, for diagnostics (`pending()`, `rejected()`, `conflicts()`). */
  readonly store: ItemStore;
  /**
   * Reads discovery, polls from the saved cursor, verifies and stores what
   * arrived. Throws `ConsumerError` when discovery or a page cannot be read,
   * or `signal` aborts; nothing changes then. Calls run one after another.
   */
  sync(options?: { signal?: AbortSignal }): Promise<SyncResult>;
  /**
   * The newest verified value of each series (`latestBySeries(items())`): for a
   * flow, its newest period at its latest revision.
   */
  latest(): CadfItem[];
  /** Every effective item: verified, not conflicted, corrections applied. */
  items(): CadfItem[];
  /** The state to save and pass back as `state`. */
  toJSON(): FollowState;
}

function pollStateOf(value: unknown): PollState | null {
  if (value === null) return null;
  if (
    isJsonObject(value) &&
    typeof value.cursor === "string" &&
    (value.etag === null || typeof value.etag === "string")
  )
    return { cursor: value.cursor, etag: value.etag };
  throw new Error("not a follow state: poll is not { cursor, etag }");
}

const HEAD_KEYS = ["feed_id", "size", "root", "contract_id", "seen_at"] as const;

function headsOf(value: unknown): RecordedHead[] {
  if (
    Array.isArray(value) &&
    value.every((h) => isJsonObject(h) && HEAD_KEYS.every((k) => typeof h[k] === "string"))
  )
    return value as RecordedHead[];
  throw new Error("not a follow state: heads is not a list of recorded heads");
}

class Follower implements FollowedFeed {
  feedId: string | null;
  discovery: Discovery | null = null;
  readonly store: ItemStore;
  private poll: PollState | null;
  private heads: readonly RecordedHead[] = [];
  private readonly url: string;
  private running: Promise<unknown> = Promise.resolve();

  constructor(
    baseUrl: string,
    private readonly options: FollowOptions,
  ) {
    this.url = discoveryUrl(baseUrl);
    const state = options.state ?? null;
    if (state === null) {
      this.feedId = options.feedId ?? null;
      this.poll = null;
      this.store = new ItemStore();
      return;
    }
    if (!isJsonObject(state)) throw new Error("not a follow state: not an object");
    if (state.version !== 1 && state.version !== 2)
      throw new Error(`unknown follow state version ${String(state.version)}`);
    if (state.discoveryUrl !== this.url)
      throw new Error(`the saved state follows ${String(state.discoveryUrl)}, not ${this.url}`);
    if (state.feedId !== null && typeof state.feedId !== "string")
      throw new Error("not a follow state: feedId is not a string");
    if (options.feedId !== undefined && state.feedId !== null && state.feedId !== options.feedId)
      throw new Error(`the saved state follows feed ${state.feedId}, not ${options.feedId}`);
    this.feedId = options.feedId ?? state.feedId;
    this.poll = pollStateOf(state.poll);
    this.store = ItemStore.fromJSON(state.store);
    this.heads = state.version === 1 ? [] : headsOf(state.heads);
  }

  sync(call: { signal?: AbortSignal } = {}): Promise<SyncResult> {
    const next = this.running.then(
      () => this.run(call),
      () => this.run(call),
    );
    this.running = next.catch(() => {});
    return next;
  }

  private async run(call: { signal?: AbortSignal }): Promise<SyncResult> {
    const options = this.options;
    const signal = call.signal ?? options.signal;
    const fetchOptions: FetchOptions = {
      fetch: fetchOf(options),
      ...(signal ? { signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };
    const onEvent = options.onEvent;
    const discovery = await discover(this.url, {
      ...fetchOptions,
      ...(onEvent ? { fetch: observed(fetchOf(fetchOptions), onEvent) } : {}),
    });
    if (options.cns) {
      const problems = cnsBindingProblems(options.cns, discovery.document);
      if (problems.length > 0)
        throw new ConsumerError(`CNS ${options.cns.name}: ${problems.join("; ")}`, discovery.url);
    }
    const feed = selectFeed(discovery, this.feedId ?? undefined);
    onEvent?.({ type: "discovered", discovery, feed });
    const result = await syncFeed({
      ...fetchOptions,
      discovery,
      feed,
      store: this.store,
      state: this.poll,
      ...(options.checkArchive !== undefined ? { checkArchive: options.checkArchive } : {}),
      ...(options.profiles ? { profiles: options.profiles } : {}),
      ...(options.maxPages !== undefined ? { maxPages: options.maxPages } : {}),
      ...(options.ledger ? { ledger: options.ledger } : {}),
      ...(onEvent ? { onEvent } : {}),
      heads: this.heads,
    });
    this.feedId = feed.feed_id;
    this.poll = result.state;
    this.heads = result.heads;
    this.discovery = discovery;
    return result;
  }

  latest(): CadfItem[] {
    return latestBySeries(this.store.items());
  }

  items(): CadfItem[] {
    return this.store.items();
  }

  toJSON(): FollowState {
    return {
      version: 2,
      discoveryUrl: this.url,
      feedId: this.feedId,
      poll: this.poll,
      store: this.store.toJSON(),
      heads: [...this.heads],
    };
  }
}

/**
 * Follows one feed of the publisher at `baseUrl` (its base URL or its
 * discovery URL). Nothing is fetched until `sync()`.
 */
export function followFeed(baseUrl: string, options: FollowOptions = {}): FollowedFeed {
  if (typeof baseUrl !== "string" || baseUrl.trim() === "")
    throw new ConsumerError("followFeed needs the publisher's base URL", String(baseUrl));
  const cns = options.cns;
  if (cns !== undefined && (typeof cns?.name !== "string" || typeof cns?.party !== "string"))
    throw new ConsumerError("followFeed's cns needs the entry's name and party", String(baseUrl));
  return new Follower(baseUrl, options);
}
