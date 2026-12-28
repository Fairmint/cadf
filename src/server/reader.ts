/**
 * What the public routes read: published snapshots and their items, in
 * publication order. A host implements `PublicFeedReader` over its own
 * storage (a database, for example); `MemoryFeedReader` is the in-memory
 * reference implementation.
 *
 * Publication order (SPEC.md 9.2): snapshots in the order they were published
 * (`publishedAt` as an instant, see `compareUtcTimestamps`, then `as_of` and revision for snapshots stamped in the same
 * second), and within a snapshot in leaf order. A reader returns published
 * snapshots only, and only their public members.
 */
import type { CadfItem, DeclarationHistory, PublicationMode } from "../core/types.js";

/** A point in publication order. `leafIndex` -1 is "before the snapshot's first item". */
export interface FeedPosition {
  publishedAt: string;
  asOf: string;
  revision: number;
  leafIndex: number;
}

export interface PublishedItem {
  position: FeedPosition;
  item: CadfItem;
  replaces: string | null;
}

export interface PublishedSnapshot {
  asOf: string;
  revision: number;
  publishedAt: string;
  supersedes: string | null;
  methodologySha256: string;
  merkleRoot: string;
  treeSize: number;
  contractId: string;
  updateId: string;
  recordTime: string;
  createdEventBlob: string | null;
  /** The declaration's template id in package-id form, when the anchor recorded it. */
  templateId?: string | null;
  /** The synchronizer of the declaration's create, when the anchor recorded it. */
  synchronizerId?: string | null;
  mode: PublicationMode;
  signingKeyId: string;
  /** Served items, in leaf order. */
  items: CadfItem[];
}

/** One entry of a feed's log (SPEC.md 5.7) with its anchored declaration. */
export interface PublishedLogEntry {
  logIndex: number;
  /** The snapshot the entry is for. */
  asOf: string;
  revision: number;
  merkleRoot: string;
  /** The declaration that anchored the snapshot. */
  contractId: string;
  /** The declarations that replaced it through observer changes, oldest first. */
  observerChanges?: string[];
  /**
   * The declaration's `history` as created, or as the publisher planned it: the server puts the
   * entry before's newest declaration in `previous` when an observer change landed after the plan.
   */
  history: DeclarationHistory;
  /** False once the publisher advanced past the entry's newest declaration or archived it. */
  active: boolean;
}

/**
 * The ledger details of the head (the last entry's newest declaration: its
 * last observer change, else the one that anchored it) that its entry does
 * not hold.
 */
export interface PublishedLogHead {
  updateId: string;
  recordTime: string;
  mode: PublicationMode;
  /** As for `PublishedSnapshot.createdEventBlob`; the server applies the full-mode rule. */
  createdEventBlob: string | null;
  templateId?: string | null;
  synchronizerId?: string | null;
  /**
   * The head's observer parties, when the publisher recorded them: those of its last observer
   * change, else of the last one of the entry before, else those its log step names.
   */
  observers?: string[];
}

/**
 * A feed's log through its head: the newest anchored declaration that
 * carries a `history`. `entries` run from log index 0 to the head's, so
 * there are `history.size` of them; an entry reserved for a snapshot whose
 * declaration is not anchored yet is not part of it.
 */
export interface PublishedLog {
  entries: PublishedLogEntry[];
  head: PublishedLogHead;
}

export interface PublicFeedReader {
  /** Up to `limit` items after `after` (exclusive), in publication order, published no later than `settledBefore`. */
  itemsAfter(
    feedId: string,
    after: FeedPosition | null,
    limit: number,
    settledBefore: string,
  ): Promise<PublishedItem[]>;
  /** The position just before the newest revision 1 snapshot's first item, or null when none. */
  newestSnapshotStart(feedId: string, settledBefore: string): Promise<FeedPosition | null>;
  /** The newest `published_at` and its snapshot's signing key id, or null when nothing is published. */
  latestPublication(
    feedId: string,
    settledBefore: string,
  ): Promise<{ publishedAt: string; signingKeyId: string; methodologyUrl: string | null } | null>;
  /** Every published revision of the snapshot at `asOf`, in revision order, with its items in leaf order. */
  snapshotsOn(feedId: string, asOf: string): Promise<PublishedSnapshot[]>;
  /** Earliest declaration record time per signing key id. */
  keyFirstUse(feedId: string): Promise<Map<string, string>>;
  /** Methodology hashes of published snapshots. */
  methodologyHashes(feedId: string): Promise<Set<string>>;
  /**
   * The feed's log through its head, or null when no declaration is anchored
   * and published yet. Return the same object while the log is unchanged when
   * you can: the server hashes the log once per object. Never change one that
   * was returned; build a new one.
   */
  feedLog(feedId: string): Promise<PublishedLog | null>;
}
