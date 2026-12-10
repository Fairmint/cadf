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
    compareText(a.date, b.date) ||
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
    date: state.key.date,
    revision: state.key.revision,
    publishedAt: publish.published_at,
    supersedes: state.supersedes,
    methodologySha256: compute.methodology_sha256,
    merkleRoot: commit.root,
    treeSize: commit.tree_size,
    paddingLeafHashes: commit.padding.map((p) => p.leaf_hash),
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
}

/** A store that reads a feed's log, as `MemoryStore.loadLog` does. */
export interface LogLister {
  loadLog(feedId: string): Promise<LogRecord[]>;
}

function keyId(key: SnapshotKey): string {
  return `${key.date}|${key.revision}`;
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
    if (r.contract_id === null)
      throw new Error(`log entry ${r.log_index} is before the head but not anchored`);
    return {
      logIndex: r.log_index,
      date: r.key.date,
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
  const observers =
    change?.observers ?? (state.log?.history === "log" ? state.log.observers : null);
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

export class MemoryFeedReader implements PublicFeedReader {
  private readonly load: (feedId: string) => readonly PublishedSnapshot[];
  private readonly loadLog: (feedId: string) => Promise<PublishedLog | null>;

  /**
   * Serves `snapshots` (published ones only) as the feed `feedId`. Pass a
   * function to read them afresh on every call. Each snapshot's items are
   * served in leaf order (by `evidence.anchor.leaf_index`), whatever order
   * they are given in. `log` reads the feed's log; without it the feed has
   * none.
   */
  constructor(
    feedId: string,
    snapshots: readonly PublishedSnapshot[] | (() => readonly PublishedSnapshot[]),
    log?: () => Promise<PublishedLog | null>,
  ) {
    const get = typeof snapshots === "function" ? snapshots : () => snapshots;
    this.load = (id) => (id === feedId ? get().map(inLeafOrder) : []);
    this.loadLog = async (id) => (id === feedId && log ? log() : null);
  }

  /** Serves what `store` has published for `feedId`, and its log, read on every call. */
  static fromStore(store: SnapshotLister & LogLister, feedId: string): MemoryFeedReader {
    return new MemoryFeedReader(
      feedId,
      () =>
        store.list(feedId).flatMap((s) => {
          const published = publishedSnapshotOf(s);
          return published ? [published] : [];
        }),
      async () => publishedLogOf(await store.loadLog(feedId), store.list(feedId)),
    );
  }

  private settled(feedId: string, settledBefore: string): PublishedSnapshot[] {
    return this.load(feedId)
      .filter((s) => compareUtcTimestamps(s.publishedAt, settledBefore) <= 0)
      .sort((a, b) =>
        comparePositions(
          { publishedAt: a.publishedAt, date: a.date, revision: a.revision, leafIndex: 0 },
          { publishedAt: b.publishedAt, date: b.date, revision: b.revision, leafIndex: 0 },
        ),
      );
  }

  async itemsAfter(
    feedId: string,
    after: FeedPosition | null,
    limit: number,
    settledBefore: string,
  ): Promise<PublishedItem[]> {
    const out: PublishedItem[] = [];
    for (const s of this.settled(feedId, settledBefore)) {
      const items = s.items.map((item, i) => ({ item, leafIndex: leafIndexOf(s, i) }));
      for (const { item, leafIndex } of items) {
        const position: FeedPosition = {
          publishedAt: s.publishedAt,
          date: s.date,
          revision: s.revision,
          leafIndex,
        };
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
    if (!newest) return null;
    return { publishedAt: newest.publishedAt, date: newest.date, revision: 1, leafIndex: -1 };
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

  async snapshotsOn(feedId: string, date: string): Promise<PublishedSnapshot[]> {
    return this.load(feedId)
      .filter((s) => s.date === date)
      .sort((a, b) => a.revision - b.revision);
  }

  async keyFirstUse(feedId: string): Promise<Map<string, string>> {
    const first = new Map<string, string>();
    for (const s of this.load(feedId)) {
      const seen = first.get(s.signingKeyId);
      if (seen === undefined || compareUtcTimestamps(s.recordTime, seen) < 0)
        first.set(s.signingKeyId, s.recordTime);
    }
    return first;
  }

  async methodologyHashes(feedId: string): Promise<Set<string>> {
    return new Set(this.load(feedId).map((s) => s.methodologySha256));
  }

  feedLog(feedId: string): Promise<PublishedLog | null> {
    return this.loadLog(feedId);
  }
}
