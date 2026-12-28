/**
 * `followFeed`: the whole consumer loop behind one object. Each `sync()`
 * reads discovery again (keys rotate), polls the feed from where the last
 * sync stopped, verifies and stores what arrived (through the log, which must
 * extend the head an earlier sync recorded); `latest()` and `items()` read the
 * verified values, and `toJSON()` is the one state to save.
 *
 *     const feed = followFeed(url, { state: saved });
 *     const { ok, blocked } = await feed.sync();
 *     if (!ok) console.warn(blocked);
 *     console.table(feed.latest());
 *     save(feed.toJSON());
 */
import type { DiscoveryFeed, ValueItem } from "../core/types.js";
import { type CnsEntry, cnsBindingProblems } from "../internal/cns.js";
import { withMissingScheme } from "../internal/request.js";
import { type ExpectedPublisher, expectedPublisherErrors } from "../validate/expect.js";
import type { RecordedHead } from "../validate/log.js";
import { type Discovery, discover, discoveryUrl, selectFeed } from "./discovery.js";
import { ConsumerError, type FetchOptions, fetchOf, fetchOptionsOf, isJsonObject } from "./http.js";
import type { FailingEntry, PollState } from "./poll.js";
import { latestBySeries } from "./series.js";
import { ItemStore, type ItemStoreState } from "./store.js";
import { observed, type SyncEvent, type SyncOptions, type SyncResult, syncFeed } from "./sync.js";

/** Everything a followed feed keeps between runs, as plain JSON (`toJSON`). */
export interface FollowState {
  readonly version: 4;
  /** The discovery URL it follows; a state is refused for another publisher. */
  readonly discoveryUrl: string;
  /** The feed it follows; null before the first sync chose one. */
  readonly feedId: string | null;
  /** Where the next poll starts; null before the first sync. */
  readonly poll: PollState | null;
  readonly store: ItemStoreState;
  /** The newest verified head of the feed's log; each later log must extend it (SPEC.md 6, History). */
  readonly heads: readonly RecordedHead[];
  /**
   * The publisher and network the first successful sync read; each later sync
   * refuses a discovery document that names others. Absent before it, and in
   * a state saved by an earlier version (the next sync adds it).
   */
  readonly publisher?: { readonly party_id: string; readonly network: string };
}

export type FollowEvent =
  | SyncEvent
  | { readonly type: "discovered"; readonly discovery: Discovery; readonly feed: DiscoveryFeed };

export interface FollowOptions
  extends FetchOptions,
    Pick<
      SyncOptions,
      | "checkArchive"
      | "profiles"
      | "maxPages"
      | "maxLogPages"
      | "concurrency"
      | "ledger"
      | "checkIdleHead"
    > {
  /** The feed to follow. Default: the publisher's only feed (it throws when there are several). */
  feedId?: string;
  /** What `toJSON()` returned last time; omit or null to start from the feed's first item. */
  state?: FollowState | null;
  /** Called at each step, for progress display (`SyncEvent`, plus `discovered`). */
  onEvent?: (event: FollowEvent) => void;
  /**
   * The CNS entry the URL came from (`discoverByCns(...).cns`). Each sync then
   * refuses, before reading any page, a discovery document whose publisher is
   * not the entry's owner (or that names another CNS name), so the host cannot
   * swap in another publisher's keys after the first check.
   */
  cns?: Pick<CnsEntry, "name" | "party">;
  /**
   * The publisher's party and network, when you know them. Each sync refuses,
   * before reading any page, a discovery document that names others. Without
   * it the first sync's are kept in the state and hold from then on. Both
   * stop a swapped publisher only together with `ledger`: without a ledger
   * check a host can keep the names and serve its own keys.
   */
  expect?: ExpectedPublisher;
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
   * when discovery names another publisher or another key under a known key id,
   * or when `signal` aborts; nothing changes then. Calls run one after another.
   */
  sync(options?: { signal?: AbortSignal }): Promise<SyncResult>;
  /**
   * What the last sync that finished found wrong: why it held items back
   * (`SyncResult.blocked`), the host is stale (`stale`), or released values
   * changed with no correction (`seriesProblems`); empty when all is well or none ran.
   */
  problems(): readonly string[];
  /**
   * The newest verified value of each series (`latestBySeries(items())`): for a
   * flow, its newest period at its latest revision.
   */
  latest(): ValueItem[];
  /** Every value in effect: verified, not conflicted, corrections and withdrawals applied. */
  items(): ValueItem[];
  /** The state to save and pass back as `state`. */
  toJSON(): FollowState;
}

const LOG_INDEX_RE = /^[0-9]{1,15}$/;

function isFailingEntry(f: unknown): f is FailingEntry {
  return (
    isJsonObject(f) &&
    typeof f.entry === "string" &&
    LOG_INDEX_RE.test(f.entry) &&
    typeof f.since === "string" &&
    !Number.isNaN(Date.parse(f.since)) &&
    typeof f.sha256 === "string"
  );
}

function pollStateOf(value: unknown): PollState | null {
  if (value === null) return null;
  if (
    isJsonObject(value) &&
    typeof value.cursor === "string" &&
    (value.etag === null || typeof value.etag === "string") &&
    (value.compared === undefined ||
      (typeof value.compared === "string" && LOG_INDEX_RE.test(value.compared))) &&
    (value.unresolved === undefined ||
      (Array.isArray(value.unresolved) &&
        value.unresolved.every((i) => typeof i === "string" && LOG_INDEX_RE.test(i)))) &&
    (value.failing === undefined ||
      (Array.isArray(value.failing) && value.failing.every(isFailingEntry)))
  )
    return {
      cursor: value.cursor,
      etag: value.etag,
      ...(value.compared !== undefined ? { compared: value.compared } : {}),
      ...(value.unresolved !== undefined ? { unresolved: value.unresolved as string[] } : {}),
      ...(value.failing !== undefined
        ? { failing: value.failing as unknown as FailingEntry[] }
        : {}),
    };
  throw new Error("not a follow state: poll is not { cursor, etag }");
}

function publisherOf(value: unknown): FollowState["publisher"] {
  if (value === undefined) return undefined;
  if (
    isJsonObject(value) &&
    typeof value.party_id === "string" &&
    typeof value.network === "string"
  )
    return { party_id: value.party_id, network: value.network };
  throw new Error("not a follow state: publisher is not { party_id, network }");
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
  private publisher: FollowState["publisher"];
  private last: SyncResult | null = null;
  /** Where the syncs `maxPages` cut short ended, since the last complete one. */
  private readonly ends = new Set<string>();
  /** The last sync ended where an earlier one did: going on would go round in circles. */
  private repeats = false;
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
    if (state.version !== 4)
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
    this.heads = headsOf(state.heads);
    this.publisher = publisherOf(state.publisher);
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
      ...fetchOptionsOf(options),
      fetch: fetchOf(options),
      ...(signal ? { signal } : {}),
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
    this.checkPublisher(discovery);
    const feed = selectFeed(discovery, this.feedId ?? undefined);
    onEvent?.({ type: "discovered", discovery, feed });
    this.assertProgress(feed);
    const result = await syncFeed({
      ...fetchOptions,
      discovery,
      feed,
      store: this.store,
      // A follower starts at the feed's first item, so a state saved before
      // the comparison was kept has all of the log to compare.
      state: this.poll && { compared: "0", ...this.poll },
      ...(options.checkArchive !== undefined ? { checkArchive: options.checkArchive } : {}),
      ...(options.profiles ? { profiles: options.profiles } : {}),
      ...(options.maxPages !== undefined ? { maxPages: options.maxPages } : {}),
      ...(options.maxLogPages !== undefined ? { maxLogPages: options.maxLogPages } : {}),
      ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
      ...(options.ledger ? { ledger: options.ledger } : {}),
      ...(options.checkIdleHead !== undefined ? { checkIdleHead: options.checkIdleHead } : {}),
      ...(onEvent ? { onEvent } : {}),
      heads: this.heads,
    });
    this.feedId = feed.feed_id;
    this.poll = result.state;
    this.heads = result.heads;
    this.discovery = discovery;
    this.publisher ??= {
      party_id: discovery.document.publisher.party_id,
      network: discovery.document.network,
    };
    this.last = result;
    this.noteEnd(result);
    return result;
  }

  /** Refuses a discovery document of another publisher or network than expected, or than before. */
  private checkPublisher({ document, url }: Discovery): void {
    const { expect } = this.options;
    if (expect) {
      const errors = expectedPublisherErrors(expect, document);
      if (errors.length > 0) throw new ConsumerError(errors.join("; "), url);
    }
    if (!this.publisher) return;
    const { party_id: partyId, network } = this.publisher;
    const errors = expectedPublisherErrors({ partyId, network }, document);
    if (errors.length > 0)
      throw new ConsumerError(
        `${errors.join("; ")} (the saved state follows that publisher; start a new state to follow another)`,
        url,
      );
  }

  private noteEnd({ complete, state }: SyncResult): void {
    this.repeats = !complete && this.ends.has(state.cursor);
    if (complete) this.ends.clear();
    else this.ends.add(state.cursor);
  }

  /**
   * Throws when a caller that syncs until `complete` would be sent round in
   * circles. The sync that closed the circle returned what it stored: its new
   * items are in no later result. A call after this one tries again.
   */
  private assertProgress(feed: DiscoveryFeed): void {
    if (!this.repeats) return;
    this.repeats = false;
    throw new ConsumerError(
      `${feed.feed_url} goes back to an earlier page: its cursors repeat`,
      feed.feed_url,
      200,
    );
  }

  problems(): readonly string[] {
    const { blocked = [], stale = null, seriesProblems = [] } = this.last ?? {};
    return [
      ...blocked,
      ...(stale === null ? [] : [`stale: ${stale}`]),
      ...seriesProblems.map((p) => `series: ${p}`),
    ];
  }

  latest(): ValueItem[] {
    return latestBySeries(this.store.items());
  }

  items(): ValueItem[] {
    return this.store.items();
  }

  toJSON(): FollowState {
    return {
      version: 4,
      discoveryUrl: this.url,
      feedId: this.feedId,
      poll: this.poll,
      store: this.store.toJSON(),
      heads: [...this.heads],
      ...(this.publisher ? { publisher: this.publisher } : {}),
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
  // A custom fetch may resolve anything; the platform's reads "example.com" as a path.
  const url = options.fetch ? null : withMissingScheme(baseUrl);
  if (url !== null)
    throw new ConsumerError(`the base URL ${baseUrl} has no scheme: did you mean ${url}?`, baseUrl);
  const cns = options.cns;
  if (cns !== undefined && (typeof cns?.name !== "string" || typeof cns?.party !== "string"))
    throw new ConsumerError("followFeed's cns needs the entry's name and party", String(baseUrl));
  return new Follower(baseUrl, options);
}
