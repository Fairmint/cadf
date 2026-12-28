/**
 * `PublicFeedReader` over snapshots held in memory: the reference
 * implementation of the reader contract, for tests, examples and small
 * self-hosted feeds. `MemoryFeedReader.fromStore` serves what the publisher's
 * `MemoryStore` (or any store that can list its snapshots) has published.
 */
import type { LogRecord, SnapshotKey, SnapshotState } from "../publisher/types.js";
import type {
  FeedPosition,
  PublicFeedReader,
  PublishedItem,
  PublishedLog,
  PublishedSnapshot,
} from "./reader.js";
import { compareUtcTimestamps } from "./time.js";

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Publication order (SPEC.md 9.2); `publishedAt` compares as an instant. */
export function comparePositions(a: FeedPosition, b: FeedPosition): number {
  return (
    compareUtcTimestamps(a.publishedAt, b.publishedAt) ||
    compareText(a.asOf, b.asOf) ||
    a.revision - b.revision ||
    a.leafIndex - b.leafIndex
  );
}

/**
 * The public part of a snapshot the publisher completed, or null while its
 * publish step has not run. Items keep their committed leaf index.
 */
export function publishedSnapshotOf(state: SnapshotState): PublishedSnapshot | null {
  const { compute, commit, anchor, sign, publish } = state;
  if (!publish || !compute || !commit || !anchor || !sign) return null;
  return {
    asOf: state.key.as_of,
    revision: state.key.revision,
    publishedAt: publish.published_at,
    supersedes: state.supersedes,
    methodologySha256: compute.methodology_sha256,
    merkleRoot: commit.root,
    treeSize: commit.tree_size,
    contractId: anchor.contract_id,
    updateId: anchor.update_id,
    recordTime: anchor.record_time,
    createdEventBlob: anchor.created_event_blob,
    templateId: anchor.template_id ?? null,
    synchronizerId: anchor.synchronizer_id ?? null,
    mode: anchor.mode,
    signingKeyId: anchor.signing_key_id,
    items: sign.items,
  };
}

/** A store that lists a feed's snapshots, as `MemoryStore.list` does. */
export interface SnapshotLister {
  list(feedId: string): SnapshotState[];
  /**
   * Optional. A value that changes with every write to the store, and never
   * comes back to an earlier one, as `MemoryStore.version` does. With it a
   * `MemoryFeedReader` reads the store again only after a write; without it,
   * on every call.
   */
  version?(): number | string;
}

/** A store that reads a feed's log, as `MemoryStore.loadLog` does. */
export interface LogLister {
  loadLog(feedId: string): Promise<LogRecord[]>;
}

function keyId(key: SnapshotKey): string {
  return `${key.as_of}|${key.revision}`;
}

/**
 * The public log of a feed from the publisher's records (`Store.loadLog`) and
 * snapshot states: every entry through the newest published declaration that
 * carries a `history`, or null when there is none yet. It ends where the
 * archive does, so every entry it lists is in an archive and the head's blob
 * can be served. Between anchoring a declaration and publishing its snapshot
 * the log stays at the last published head, which the ledger may already have
 * archived for that moment: a reader that finds it archived reads the log
 * again.
 */
export function publishedLogOf(
  records: readonly LogRecord[],
  states: readonly SnapshotState[],
): PublishedLog | null {
  const stateOf = new Map(states.map((s) => [keyId(s.key), s]));
  const published = (r: LogRecord | undefined): boolean => {
    const state = r && stateOf.get(keyId(r.key));
    return state !== undefined && publishedSnapshotOf(state) !== null;
  };
  let end = records.length - 1;
  while (
    end >= 0 &&
    (records[end]?.history == null ||
      records[end]?.contract_id === null ||
      !published(records[end]))
  )
    end--;
  const last = records[end];
  if (!last) return null;
  const state = stateOf.get(keyId(last.key));
  const anchor = state?.anchor;
  if (!anchor || anchor.contract_id !== last.contract_id) {
    throw new Error(`the log head ${last.contract_id} has no matching anchor step`);
  }
  const entries = records.slice(0, end + 1).map((r) => {
    if (r.contract_id === null || r.history === null)
      throw new Error(`log entry ${r.log_index} is before the head but not anchored`);
    return {
      logIndex: r.log_index,
      asOf: r.key.as_of,
      revision: r.key.revision,
      merkleRoot: r.merkle_root,
      contractId: r.contract_id,
      ...(r.observer_changes.length > 0
        ? { observerChanges: r.observer_changes.map((c) => c.contract_id) }
        : {}),
      history: r.history,
      // The successor that archived it is not published yet: the served log still ends here.
      active: r === last ? true : r.active,
    };
  });
  // After an observer change the head is the copy, with its own create and observers.
  const change = last.observer_changes.at(-1);
  const created = change ?? anchor;
  // An advance keeps the observers of the declaration it replaces, also of a copy made after its plan.
  const kept = records[end - 1]?.observer_changes.at(-1)?.observers ?? state.log?.observers;
  const observers = change?.observers ?? kept ?? null;
  return {
    entries,
    head: {
      updateId: created.update_id,
      recordTime: created.record_time,
      mode: anchor.mode,
      createdEventBlob: created.created_event_blob,
      templateId: created.template_id ?? null,
      synchronizerId: created.synchronizer_id ?? null,
      ...(observers ? { observers } : {}),
    },
  };
}

function leafIndexOf(snapshot: PublishedSnapshot, i: number): number {
  const anchored = snapshot.items[i]?.evidence.anchor?.leaf_index;
  return anchored !== undefined && /^(0|[1-9]\d*)$/.test(anchored) ? Number(anchored) : i;
}

/** `snapshot` with its items in leaf order, as the reader contract requires. */
function inLeafOrder(snapshot: PublishedSnapshot): PublishedSnapshot {
  const order = snapshot.items.map((item, i) => ({ item, leafIndex: leafIndexOf(snapshot, i) }));
  if (order.every((o, i) => i === 0 || (order[i - 1]?.leafIndex ?? 0) <= o.leafIndex))
    return snapshot;
  order.sort((a, b) => a.leafIndex - b.leafIndex);
  return { ...snapshot, items: order.map((o) => o.item) };
}

/** What the reader's methods answer from: the published snapshots, ordered once. */
interface Projection {
  /** In publication order, items in leaf order. */
  ordered: readonly PublishedSnapshot[];
  /** Per `as_of`, in revision order. */
  byAsOf: ReadonlyMap<string, readonly PublishedSnapshot[]>;
  /** Earliest record time per signing key id. */
  firstUse: ReadonlyMap<string, string>;
  methodologyHashes: ReadonlySet<string>;
}

function startOf(s: PublishedSnapshot, leafIndex: number): FeedPosition {
  return { publishedAt: s.publishedAt, asOf: s.asOf, revision: s.revision, leafIndex };
}

function project(snapshots: readonly PublishedSnapshot[]): Projection {
  const ordered = snapshots
    .map(inLeafOrder)
    .sort((a, b) => comparePositions(startOf(a, 0), startOf(b, 0)));
  const byAsOf = new Map<string, PublishedSnapshot[]>();
  const firstUse = new Map<string, string>();
  for (const s of ordered) {
    const sameDate = byAsOf.get(s.asOf);
    if (sameDate) sameDate.push(s);
    else byAsOf.set(s.asOf, [s]);
    const seen = firstUse.get(s.signingKeyId);
    if (seen === undefined || compareUtcTimestamps(s.recordTime, seen) < 0)
      firstUse.set(s.signingKeyId, s.recordTime);
  }
  for (const sameDate of byAsOf.values()) sameDate.sort((a, b) => a.revision - b.revision);
  return {
    ordered,
    byAsOf,
    firstUse,
    methodologyHashes: new Set(ordered.map((s) => s.methodologySha256)),
  };
}

/** How many of `list`, whose first elements pass `test` and the rest do not, pass it. */
function countWhile<T>(list: readonly T[], test: (value: T) => boolean): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (test(list[mid] as T)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * `read`, called again only once `version` moved or the last read failed; on
 * every call when there is no version.
 */
function cached<T>(read: () => T, version: (() => number | string) | undefined): () => T {
  if (!version) return read;
  let last: { at: number | string; value: T } | null = null;
  return () => {
    // Taken before reading: a write during an async read makes the next call read again.
    const at = version();
    if (last?.at === at) return last.value;
    const kept = { at, value: read() };
    last = kept;
    if (kept.value instanceof Promise)
      kept.value.catch(() => {
        if (last === kept) last = null;
      });
    return kept.value;
  };
}

/**
 * Serves snapshots held in memory. What it returns is shared between calls
 * while the feed does not change: do not write to it.
 */
export class MemoryFeedReader implements PublicFeedReader {
  private readonly projection: () => Projection;
  private readonly log: () => Promise<PublishedLog | null>;

  /**
   * Serves `snapshots` (published ones only) as the feed `feedId`. Pass a
   * function to read them afresh on every call. Each snapshot's items are
   * served in leaf order (by `evidence.anchor.leaf_index`), whatever order
   * they are given in. `log` reads the feed's log; without it the feed has
   * none. With `version` (see `SnapshotLister.version`), `snapshots` and `log`
   * are read again only once it changed, so a request does not cost the whole
   * feed.
   */
  constructor(
    private readonly feedId: string,
    snapshots: readonly PublishedSnapshot[] | (() => readonly PublishedSnapshot[]),
    log?: () => Promise<PublishedLog | null>,
    version?: () => number | string,
  ) {
    const get = typeof snapshots === "function" ? snapshots : () => snapshots;
    this.projection = cached(() => project(get()), version);
    this.log = cached(async () => log?.() ?? null, version);
  }

  /**
   * Serves what `store` has published for `feedId`, and its log: read after
   * every write when the store has a `version`, else on every call.
   */
  static fromStore(store: SnapshotLister & LogLister, feedId: string): MemoryFeedReader {
    return new MemoryFeedReader(
      feedId,
      () =>
        store.list(feedId).flatMap((s) => {
          const published = publishedSnapshotOf(s);
          return published ? [published] : [];
        }),
      async () => publishedLogOf(await store.loadLog(feedId), store.list(feedId)),
      store.version ? () => store.version?.() ?? 0 : undefined,
    );
  }

  private published(feedId: string): Projection {
    return feedId === this.feedId ? this.projection() : project([]);
  }

  /** The snapshots published no later than `settledBefore`, in publication order. */
  private settled(feedId: string, settledBefore: string): readonly PublishedSnapshot[] {
    const { ordered } = this.published(feedId);
    const isSettled = (s: PublishedSnapshot) =>
      compareUtcTimestamps(s.publishedAt, settledBefore) <= 0;
    return ordered.slice(0, countWhile(ordered, isSettled));
  }

  async itemsAfter(
    feedId: string,
    after: FeedPosition | null,
    limit: number,
    settledBefore: string,
  ): Promise<PublishedItem[]> {
    const settled = this.settled(feedId, settledBefore);
    const isBefore = (s: PublishedSnapshot) =>
      after !== null && comparePositions(startOf(s, 0), { ...after, leafIndex: 0 }) < 0;
    const out: PublishedItem[] = [];
    for (const s of settled.slice(countWhile(settled, isBefore))) {
      for (const [i, item] of s.items.entries()) {
        const position = startOf(s, leafIndexOf(s, i));
        if (after && comparePositions(position, after) <= 0) continue;
        if (out.length >= limit) return out;
        out.push({ position, item, replaces: item.replaces ?? null });
      }
    }
    return out;
  }

  async newestSnapshotStart(feedId: string, settledBefore: string): Promise<FeedPosition | null> {
    const newest = this.settled(feedId, settledBefore)
      .filter((s) => s.revision === 1)
      .at(-1);
    return newest ? startOf(newest, -1) : null;
  }

  async latestPublication(feedId: string, settledBefore: string) {
    const latest = this.settled(feedId, settledBefore).at(-1);
    if (!latest) return null;
    return {
      publishedAt: latest.publishedAt,
      signingKeyId: latest.signingKeyId,
      methodologyUrl: latest.items[0]?.evidence.methodology ?? null,
    };
  }

  async snapshotsOn(feedId: string, asOf: string): Promise<PublishedSnapshot[]> {
    return [...(this.published(feedId).byAsOf.get(asOf) ?? [])];
  }

  async keyFirstUse(feedId: string): Promise<Map<string, string>> {
    return new Map(this.published(feedId).firstUse);
  }

  async methodologyHashes(feedId: string): Promise<Set<string>> {
    return new Set(this.published(feedId).methodologyHashes);
  }

  async feedLog(feedId: string): Promise<PublishedLog | null> {
    return feedId === this.feedId ? this.log() : null;
  }
}
