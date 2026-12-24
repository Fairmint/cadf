/**
 * The items a consumer holds, deduplicated on `item_id` (SPEC.md 3.6:
 * consumers dedupe on it, and a publisher never serves two different items
 * under one id).
 *
 * Each held copy has a status, from the caller's verification:
 *
 * - `verified`: every check passed.
 * - `pending`: a check failed that can pass later (an archive or
 *   methodology that could not be fetched, a key not in discovery yet).
 *   `pending()` lists these for a later sync to check again. A copy whose
 *   key is still not in discovery after `UNKNOWN_KEY_GRACE_MS` is rejected
 *   instead: anyone can serve an item under a key id nobody published.
 * - `rejected`: the copy's own bytes fail a check (a bad signature, schema
 *   or id), which never changes. Kept for diagnostics and never checked
 *   again. An item with no canonical form is always rejected.
 *
 * - The same id with the same bytes is a **replay**: nothing is added, but a
 *   passing check upgrades a held copy to `verified`.
 * - Only verified copies can **conflict**: two verified copies with
 *   different bytes under one id are evidence that the publisher signed two
 *   items under it, and no copy of that id is effective again. A copy that
 *   is not verified proves nothing (anyone on the path can serve one), so it
 *   never affects which copy is effective.
 * - Corrections: an item that `replaces` another retires the replaced id
 *   from `effective()` once a verified copy of the correction, carrying that
 *   signed `replaces`, is held (SPEC.md 8). A verified later revision of the
 *   same metric and `as_of` retires every earlier one too, so one series never
 *   has two effective values in a snapshot. A page's `supersessions` are outside
 *   every signature, so they retire nothing on their own: one that no
 *   verified, signed `replaces` confirms is listed by
 *   `unconfirmedSupersessions()`.
 * - The store holds its own deep-frozen snapshot of each item, taken when it
 *   is added: changing the caller's object afterwards changes nothing held,
 *   and every read returns frozen copies or fresh containers. Input JSON
 *   text cannot carry (a cycle, a non-finite number, an array hole,
 *   `undefined`, an accessor, a `Date` or other non-plain object) is
 *   `invalid` and not held, so a held copy restores from `toJSON` with the
 *   same bytes.
 *
 * The state round-trips through `toJSON` / `ItemStore.fromJSON`. It grows with
 * every item; `compact` keeps old ones by id and hash only.
 */
import { HASH_HEX_RE, sha256Hex, utf8 } from "../core/bytes.js";
import { canonicalize, type JsonValue } from "../core/canonical-json.js";
import type { CadfItem, SigningKey, Supersession } from "../core/types.js";
import { addSeconds, secondsBetween } from "../rules/schedule.js";
import { parseRevision } from "../validate/checks.js";
import {
  isRecordedKey,
  type RecordedKey,
  verifiesUnder,
  withRecordedKeys,
} from "../validate/keys.js";
import { parseDocument } from "../validate/schemas.js";
import { isJsonObject, type JsonObject } from "./http.js";
import { latestBySeries } from "./series.js";

/** What a verification said about a copy; see the module comment. */
export type CopyStatus = "verified" | "pending" | "rejected";

interface CopyFields {
  readonly itemId: string;
  /** The store's snapshot of the item as added, deep-frozen: it cannot be changed. */
  readonly raw: JsonObject;
  /** Canonical JSON, or null when the item has none. */
  readonly canonical: string | null;
}

/** A copy that passed every check: `item` is the same snapshot, typed. */
export interface VerifiedCopy extends CopyFields {
  readonly status: "verified";
  readonly item: CadfItem;
}

/** A copy that did not pass (yet). */
export interface UnverifiedCopy extends CopyFields {
  readonly status: "pending" | "rejected";
  readonly item: null;
  /** When the store first held these bytes (ISO 8601). */
  readonly since: string;
  /**
   * True when the copy's signature verified under a published key, so only
   * the publisher could have made it. The store drops copies that are not
   * signed (or that are rejected) past 1,000 of them; a signed pending copy
   * stays until it verifies or its id holds too many copies.
   */
  readonly signed: boolean;
}

/** One copy of an item as held. */
export type StoredItem = VerifiedCopy | UnverifiedCopy;

export type AddOutcome =
  /** Bytes not held before under this id, held now. */
  | "added"
  /** The same id and the same bytes as a copy already held: nothing added. */
  | "replay"
  /** A verified copy whose bytes differ from another verified copy of the id: held, id conflicted. */
  | "conflict"
  /** Not a JSON object with a string `item_id` (see `add`): not held. */
  | "invalid";

export interface AddResult {
  readonly outcome: AddOutcome;
  readonly itemId: string | null;
  /** True when this add made the id conflicted. */
  readonly newlyConflicted: boolean;
  /** True when a replay with `status: "verified"` upgraded a held copy that was not verified. */
  readonly upgraded: boolean;
}

/** The serialized state of an `ItemStore` (`toJSON`). */
export interface ItemStoreState {
  readonly version: 3;
  readonly items: readonly {
    readonly item: JsonObject;
    readonly status: CopyStatus;
    /** Unverified copies only (`UnverifiedCopy.since`); a missing one reads as the load time. */
    readonly since?: string;
    /** Unverified copies only (`UnverifiedCopy.signed`); missing reads as false. */
    readonly signed?: boolean;
  }[];
  readonly supersessions: readonly Supersession[];
  /** Verified items kept by id and hash only (`ItemStore.compact`); absent when there are none. */
  readonly compacted?: readonly CompactedItem[];
  /** The snapshots those items came in (`ItemStore.verifiedAnchors`), each once. */
  readonly compacted_anchors?: readonly NamedAnchor[];
  /** The signing keys items were verified under (`ItemStore.keys`); absent in a state saved before 0.16. */
  readonly keys?: readonly RecordedKey[];
}

/** What names a snapshot's log entry in an item's anchor. */
interface NamedAnchor {
  readonly contract_id: string;
  readonly merkle_root: string;
}

/** What stays of a verified item that `ItemStore.compact` dropped. */
export interface CompactedItem {
  readonly item_id: string;
  /** SHA-256 of its canonical JSON, signature included: what tells the same copy from another one. */
  readonly sha256: string;
  /** Its signed `replaces`, for a correction. */
  readonly replaces?: string;
}

/** Options of `ItemStore.compact`. */
export interface CompactOptions {
  /**
   * Days kept in full, counted back from the newest effective item's `as_of`; a
   * whole number, 1 or more. More days than the store spans keep everything.
   */
  readonly keepDays: number;
}

/** What `ItemStore.add` is told about a copy. */
export interface AddOptions {
  readonly status: CopyStatus;
  /** The copy's signature verified under a published key (see `UnverifiedCopy.signed`). Default false. */
  readonly signed?: boolean;
}

/**
 * Copies that are not verified, kept per id. Past it the oldest rejected copy
 * goes, else the oldest pending copy that is not signed, else the oldest
 * pending copy.
 */
const MAX_UNVERIFIED_COPIES = 8;
/**
 * Copies anyone could have made (rejected, or pending and not signed), kept in
 * the whole store. A signed pending copy never counts towards it:
 * only the publisher can make one, and the cursor has moved past it, so a
 * dropped one would be lost.
 */
const MAX_UNSIGNED_TOTAL = 1000;
/** The first instant there is: nothing is older. */
const EARLIEST = "0000-01-01T00:00:00Z";
/** Supersessions no verified correction confirms, kept in the whole store: nothing signs them either. */
const MAX_UNCONFIRMED_SUPERSESSIONS = 1000;

/** The verified items held of these feeds that have no recorded key, by feed and key id. For `syncFeed`. */
export const itemsWithoutKey: unique symbol = Symbol("itemsWithoutKey");
/**
 * Records keys as `ItemStore.recordKeys` does, without checking the items under them:
 * `syncFeed` checked those held before (`fittingKeys`) and each one it added.
 */
export const recordCheckedKeys: unique symbol = Symbol("recordCheckedKeys");

/**
 * Held items that failed a listed key. The next check of the same store tries these
 * first, so that it finds the failure again without verifying every item held.
 */
const failedItems = new WeakSet<CadfItem>();

/** The keys of `listed`, without those that fail an item of `held` (`itemsWithoutKey`) under their id. */
export function fittingKeys(
  listed: ReadonlyMap<string, SigningKey>,
  held: ReadonlyMap<string, readonly CadfItem[]>,
): Map<string, SigningKey> {
  const out = new Map(listed);
  for (const [id, items] of held) {
    const key = listed.get(id);
    if (!key) continue;
    const failed = [...items.filter((i) => failedItems.has(i)), ...items].find(
      (item) => !verifiesUnder(item, key),
    );
    if (!failed) continue;
    failedItems.add(failed);
    out.delete(id);
  }
  return out;
}

/** Puts a store back to an earlier `toJSON`, in place; `syncFeed` uses it to undo a failed sync. */
export const restoreStore: unique symbol = Symbol("restoreStore");

/**
 * How long a pending copy whose signing key is not in discovery stays
 * pending (7 days). A publisher lists a key before it signs with it, so a
 * key still missing after this is one nobody published, and `syncFeed`
 * stores the copy as `rejected`. A held copy whose signature fails later
 * waits as long for a log that lists its snapshot.
 */
export const UNKNOWN_KEY_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A deep, frozen copy of a JSON value: plain objects and dense arrays only,
 * each own property a data property read once, `__proto__` kept as a plain
 * key. Throws on anything JSON text cannot carry, so the snapshot, its
 * canonical form and its `toJSON` / `fromJSON` round trip all describe the
 * same bytes: a cycle, a non-finite number, a hole or `undefined` in an
 * array, an accessor property, a symbol or bigint, and any object that is not
 * a plain object or array (a `Date`, `Map`, `Set` or class instance, which
 * would otherwise snapshot as `{}`). `-0` is kept: JSON writes it as `0`,
 * and every fingerprint here is taken from JSON text.
 */
function snapshot(value: unknown, ancestors: Set<object> = new Set()): JsonValue {
  if (value === null || typeof value !== "object") {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new TypeError("a non-finite number is not a JSON value");
      return value;
    }
    throw new TypeError("not a JSON value");
  }
  if (ancestors.has(value)) throw new TypeError("a cycle is not a JSON value");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype)
        throw new TypeError("only plain arrays are JSON values");
      const list: JsonValue[] = [];
      for (let i = 0; i < value.length; i++) {
        const own = Object.getOwnPropertyDescriptor(value, i);
        if (!own) throw new TypeError("an array hole is not a JSON value");
        if (!("value" in own)) throw new TypeError("an accessor is not a JSON value");
        list.push(snapshot(own.value, ancestors));
      }
      Object.freeze(list);
      return list;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null)
      throw new TypeError("only plain objects are JSON values");
    const copy: Record<string, JsonValue> = {};
    for (const [k, own] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (!own.enumerable) continue;
      if (!("value" in own)) throw new TypeError("an accessor is not a JSON value");
      Object.defineProperty(copy, k, {
        value: snapshot(own.value, ancestors),
        enumerable: true,
        writable: false,
        configurable: false,
      });
    }
    Object.freeze(copy);
    return copy;
  } finally {
    ancestors.delete(value);
  }
}

/** Text that compares two copies: canonical JSON, else a plain serialization. */
function fingerprint(raw: JsonObject, canonical: string | null): string {
  return canonical !== null ? `c:${canonical}` : `j:${JSON.stringify(raw)}`;
}

/** The copy as held, its status checked: a `verified` copy must be a schema-valid, canonical item. */
function makeCopy(
  itemId: string,
  raw: JsonObject,
  canonical: string | null,
  status: CopyStatus,
  since: string,
  signed: boolean,
): StoredItem {
  if (status === "verified" && canonical !== null) {
    const parsed = parseDocument("servedItem", raw);
    if (parsed.ok) return Object.freeze({ itemId, raw, canonical, status, item: parsed.value });
  }
  return Object.freeze({
    itemId,
    raw,
    canonical,
    status: status === "pending" && canonical !== null ? "pending" : "rejected",
    item: null,
    since,
    signed,
  });
}

/** True for a copy the store-wide limit counts and may drop. */
function isDroppable(c: StoredItem): c is UnverifiedCopy {
  return c.status === "rejected" || (c.status === "pending" && !c.signed);
}

/** Which unverified copy goes first: rejected, then pending not signed, then pending; oldest first. */
function dropRank(c: StoredItem): number {
  if (c.status === "verified") return Number.POSITIVE_INFINITY;
  if (c.status === "rejected") return 0;
  return c.signed ? 2 : 1;
}

function link(map: Map<string, Set<string>>, replaced: string, by: string): void {
  const set = map.get(replaced);
  if (set) set.add(by);
  else map.set(replaced, new Set([by]));
}

function supersessionKey(replaced: string, by: string): string {
  return JSON.stringify([replaced, by]);
}

/** The index of the copy to drop first (`dropRank`, oldest first), or -1 when none is unverified. */
function firstToDrop(list: readonly StoredItem[]): number {
  let best = -1;
  let bestCopy: UnverifiedCopy | null = null;
  for (const [i, c] of list.entries()) {
    if (c.status === "verified") continue;
    const rank = dropRank(c);
    if (
      bestCopy === null ||
      rank < dropRank(bestCopy) ||
      (rank === dropRank(bestCopy) && c.since < bestCopy.since)
    ) {
      best = i;
      bestCopy = c;
    }
  }
  return best;
}

function hashOf(canonical: string): string {
  return sha256Hex(utf8(canonical));
}

function verifiedCount(copies: readonly StoredItem[] | undefined): number {
  return copies?.filter((c) => c.status === "verified").length ?? 0;
}

function isNamedAnchor(a: unknown): a is NamedAnchor {
  return isJsonObject(a) && typeof a.contract_id === "string" && typeof a.merkle_root === "string";
}

export class ItemStore {
  private readonly copies = new Map<string, StoredItem[]>();
  /** Replaced id to the ids of held items whose `replaces` names it. */
  private readonly replacedBy = new Map<string, Set<string>>();
  /** The pages' supersessions by both ids, oldest first (unsigned: informational only). */
  private readonly listed = new Map<string, Supersession>();
  /** The held copies `MAX_UNSIGNED_TOTAL` counts (`isDroppable`). */
  private readonly droppable = new Set<UnverifiedCopy>();
  /** What is left of the verified items `compact` dropped, by id. */
  private readonly compacted = new Map<string, CompactedItem>();
  /** Their snapshots, by declaration and root. */
  private readonly compactedAnchors = new Map<string, NamedAnchor>();
  private recordedKeys: readonly RecordedKey[] = [];

  /**
   * Adds one received copy with the status its verification gave
   * (`syncFeed` derives it from `verifyItem` and the archive binding). A
   * `verified` copy that is not a canonical, schema-valid served item is held
   * as `rejected`, so a held verified copy always has a typed `item`.
   */
  add(input: unknown, options: AddOptions): AddResult {
    return this.addCopy(input, options.status, options.signed ?? false, new Date().toISOString());
  }

  private addCopy(input: unknown, status: CopyStatus, signed: boolean, since: string): AddResult {
    const invalid: AddResult = {
      outcome: "invalid",
      itemId: null,
      newlyConflicted: false,
      upgraded: false,
    };
    // Everything below reads the store's own frozen snapshot, never `input`.
    let raw: JsonValue;
    try {
      raw = snapshot(input);
    } catch {
      return invalid;
    }
    if (!isJsonObject(raw) || typeof raw.item_id !== "string") return invalid;
    const itemId = raw.item_id;
    let canonical: string | null;
    try {
      canonical = canonicalize(raw);
    } catch {
      canonical = null;
    }
    const print = fingerprint(raw, canonical);
    const list = this.copies.get(itemId) ?? [];
    const old = this.compacted.has(itemId) ? 1 : 0;
    const wasConflicted = verifiedCount(list) + old > 1;
    const result = (outcome: AddOutcome, upgraded: boolean): AddResult => ({
      outcome,
      itemId,
      newlyConflicted: !wasConflicted && verifiedCount(list) + old > 1,
      upgraded,
    });
    if (canonical !== null && this.isCompacted(itemId, canonical)) return result("replay", false);

    const held = list.findIndex((c) => fingerprint(c.raw, c.canonical) === print);
    const heldCopy = list[held];
    if (heldCopy) {
      // A held copy only moves forward: pending to verified or rejected, rejected to verified.
      if (heldCopy.status === "verified") return result("replay", false);
      const heldSince = heldCopy.since;
      if (status === heldCopy.status || status === "pending") {
        // The latest check says whether its key is published now.
        if (heldCopy.status === "pending" && status === "pending")
          this.put(
            list,
            held,
            makeCopy(itemId, heldCopy.raw, heldCopy.canonical, "pending", heldSince, signed),
          );
        return result("replay", false);
      }
      const next = makeCopy(itemId, heldCopy.raw, heldCopy.canonical, status, heldSince, signed);
      this.put(list, held, next);
      return result("replay", next.status === "verified");
    }

    const copy = makeCopy(itemId, raw, canonical, status, since, signed);
    this.copies.set(itemId, list);
    this.put(list, list.length, copy);
    if (copy.status !== "verified") {
      this.trimUnverified(list);
      this.trimTotal(copy);
    }
    return result(
      copy.status === "verified" && verifiedCount(list) + old > 1 ? "conflict" : "added",
      false,
    );
  }

  /** Holds `copy` at `index` of its id's list, in place of the copy there. */
  private put(list: StoredItem[], index: number, copy: StoredItem): void {
    const old = list[index];
    if (old && isDroppable(old)) this.droppable.delete(old);
    list[index] = copy;
    if (isDroppable(copy)) this.droppable.add(copy);
    if (copy.status === "verified" && copy.item.replaces !== undefined)
      link(this.replacedBy, copy.item.replaces, copy.itemId);
  }

  private drop(list: StoredItem[], index: number): void {
    const [old] = list.splice(index, 1);
    if (old && isDroppable(old)) this.droppable.delete(old);
  }

  private trimUnverified(list: StoredItem[]): void {
    while (list.filter((c) => c.status !== "verified").length > MAX_UNVERIFIED_COPIES)
      this.drop(list, firstToDrop(list));
  }

  /** Drops the copies past `MAX_UNSIGNED_TOTAL`, never `added`, the one just added. */
  private trimTotal(added: StoredItem): void {
    while (this.droppable.size > MAX_UNSIGNED_TOTAL) {
      const others = [...this.droppable].filter((c) => c !== added);
      const pick = others[firstToDrop(others)];
      if (!pick) return;
      const list = this.copies.get(pick.itemId) ?? [];
      this.drop(list, list.indexOf(pick));
      if (list.length === 0) this.copies.delete(pick.itemId);
    }
  }

  /**
   * Records a page's supersessions (SPEC.md 9.2). They are not signed, so
   * they never retire an item: only a verified correction's own `replaces`
   * does. One no such correction confirms is listed by
   * `unconfirmedSupersessions()`; past 1,000 of those the oldest are dropped.
   */
  addSupersessions(supersessions: readonly Supersession[]): void {
    for (const { item_id, replaced_by } of supersessions) {
      const key = supersessionKey(item_id, replaced_by);
      if (!this.listed.has(key)) this.listed.set(key, { item_id, replaced_by });
    }
    for (const s of this.unconfirmedSupersessions().slice(0, -MAX_UNCONFIRMED_SUPERSESSIONS))
      this.listed.delete(supersessionKey(s.item_id, s.replaced_by));
  }

  /**
   * The pages' supersessions that no verified copy of `replaced_by` confirms
   * with a signed `replaces` naming `item_id`: a page that lists a
   * replacement the publisher did not sign (or one whose correction is not
   * held or not verified yet). Worth a warning; they retire nothing.
   */
  unconfirmedSupersessions(): Supersession[] {
    return this.supersessions().filter((s) => !this.confirms(s.replaced_by, s.item_id));
  }

  /** Fresh copies of the supersessions held. */
  private supersessions(): Supersession[] {
    return [...this.listed.values()].map((s) => ({ ...s }));
  }

  /** True when a verified copy of `by` carries a signed `replaces` naming `replaced`. */
  private confirms(by: string, replaced: string): boolean {
    return (
      this.compacted.get(by)?.replaces === replaced ||
      (this.copies.get(by)?.some((c) => c.status === "verified" && c.item.replaces === replaced) ??
        false)
    );
  }

  /** Every copy held in full under `itemId`, in the order received. */
  copiesOf(itemId: string): readonly StoredItem[] {
    return [...(this.copies.get(itemId) ?? [])];
  }

  /**
   * True when a verified copy of `itemId` was received, with these canonical
   * bytes when given. It counts the items `compact` dropped.
   */
  hasVerified(itemId: string, canonical?: string): boolean {
    if (this.isCompacted(itemId, canonical)) return true;
    const copies = this.copies.get(itemId) ?? [];
    return copies.some(
      (c) => c.status === "verified" && (canonical === undefined || c.canonical === canonical),
    );
  }

  private isCompacted(itemId: string, canonical?: string): boolean {
    const old = this.compacted.get(itemId);
    return old !== undefined && (canonical === undefined || old.sha256 === hashOf(canonical));
  }

  /** The ids with two verified copies that differ (a fresh set: changing it changes nothing held). */
  conflicts(): ReadonlySet<string> {
    const out = new Set<string>();
    for (const [id, copies] of this.copies)
      if (verifiedCount(copies) + (this.compacted.has(id) ? 1 : 0) > 1) out.add(id);
    return out;
  }

  /** Held copies to check again (a check failed that can pass later), in the order received. */
  pending(): UnverifiedCopy[] {
    return this.withStatus("pending");
  }

  /** Held copies whose own bytes failed a check, in the order received. They are not checked again. */
  rejected(): UnverifiedCopy[] {
    return this.withStatus("rejected");
  }

  /** Every verified copy held in full, replaced and conflicted ones included (`effective()` leaves those out). */
  verified(): VerifiedCopy[] {
    const out: VerifiedCopy[] = [];
    for (const copies of this.copies.values())
      for (const c of copies) if (c.status === "verified") out.push(c);
    return out;
  }

  private withStatus(status: "pending" | "rejected"): UnverifiedCopy[] {
    const out: UnverifiedCopy[] = [];
    for (const copies of this.copies.values())
      for (const c of copies) if (c.status === status) out.push(c);
    return out;
  }

  /**
   * The held ids that replace `itemId`. A replacement counts only when some
   * verified copy of it carries a signed `replaces` naming `itemId`: an
   * unverified correction, or a page supersession alone, never retires a
   * verified item. A conflicted correction with such a verified copy still
   * counts: the publisher signed that it replaces `itemId` and its value is
   * unknown, so the replaced item is not effective either.
   */
  replacementsOf(itemId: string): string[] {
    return [...(this.replacedBy.get(itemId) ?? [])].filter((id) => this.confirms(id, itemId));
  }

  /** Number of ids held, those of compacted items included. */
  get size(): number {
    let more = 0;
    for (const id of this.compacted.keys()) if (!this.copies.has(id)) more++;
    return this.copies.size + more;
  }

  /**
   * The signing keys that verified items were accepted under, as discovery
   * listed them then. `syncFeed` keeps them and refuses a discovery document
   * that lists another key under one of these ids for the same feed.
   */
  keys(): readonly RecordedKey[] {
    return this.recordedKeys.map((k) => ({ ...k }));
  }

  /**
   * Records the key of every verified item held that has none yet, from the
   * keys by id that the discovery document of `feedIds` lists. Discovery is not
   * signed, so a key is recorded for a feed only when every verified item of
   * the feed held under its id verifies with it. Items of other feeds are left
   * alone: another publisher may use the same id for a key of its own.
   */
  recordKeys(listed: ReadonlyMap<string, SigningKey>, feedIds: ReadonlySet<string>): void {
    for (const [feedId, held] of this[itemsWithoutKey](feedIds)) {
      const fitting = fittingKeys(listed, held);
      this.recordedKeys = withRecordedKeys(this.recordedKeys, feedId, held.keys(), fitting);
    }
  }

  [recordCheckedKeys](feedId: string, listed: ReadonlyMap<string, SigningKey>): void {
    for (const held of this[itemsWithoutKey](new Set([feedId])).values())
      this.recordedKeys = withRecordedKeys(this.recordedKeys, feedId, held.keys(), listed);
  }

  [itemsWithoutKey](feedIds: ReadonlySet<string>): Map<string, Map<string, CadfItem[]>> {
    const known = new Map<string, Set<string>>();
    for (const k of this.recordedKeys) link(known, k.feed_id, k.key_id);
    const out = new Map<string, Map<string, CadfItem[]>>();
    for (const { item } of this.verified()) {
      const id = item.signature?.key_id;
      const feedId = item.feed_id;
      if (id === undefined || !feedIds.has(feedId) || known.get(feedId)?.has(id)) continue;
      const byKey = out.get(feedId) ?? new Map<string, CadfItem[]>();
      out.set(feedId, byKey);
      const items = byKey.get(id);
      if (items) items.push(item);
      else byKey.set(id, [item]);
    }
    return out;
  }

  /**
   * The copies a reader can use: per id the one verified copy (copies that
   * are not verified are ignored), not conflicted, not replaced by a
   * correction held in the store, and not an earlier revision of a metric
   * and `as_of` that a verified later revision exists for (SPEC.md 8: each item
   * replaced by its latest correction). An id replaced by a conflicted
   * correction is not effective either: its current value is unknown.
   */
  effective(): VerifiedCopy[] {
    const isRetired = this.retiredTest();
    const out: VerifiedCopy[] = [];
    for (const [id, copies] of this.copies) {
      const verified = copies.filter((c): c is VerifiedCopy => c.status === "verified");
      const [only] = verified;
      if (!only || verified.length !== 1 || this.compacted.has(id) || isRetired(id)) continue;
      out.push(only);
    }
    return out;
  }

  /** Tells the ids a held correction, or a verified later revision, took out of effect. */
  private retiredTest(): (id: string) => boolean {
    const latest = new Map<string, number>();
    const see = (id: string) => {
      const rev = parseRevision(id);
      if (rev && rev.revision > (latest.get(rev.base) ?? 0)) latest.set(rev.base, rev.revision);
    };
    for (const [id, copies] of this.copies) if (verifiedCount(copies) > 0) see(id);
    for (const id of this.compacted.keys()) see(id);
    return (id) => {
      if (this.replacementsOf(id).length > 0) return true;
      const rev = parseRevision(id);
      return rev !== null && (latest.get(rev.base) ?? 0) > rev.revision;
    };
  }

  /** The ids in effect: those of `effective()`, and of compacted items nothing retired since. */
  effectiveIds(): Set<string> {
    const ids = new Set(this.effective().map((c) => c.itemId));
    const isRetired = this.retiredTest();
    for (const id of this.compacted.keys())
      if (verifiedCount(this.copies.get(id)) === 0 && !isRetired(id)) ids.add(id);
    return ids;
  }

  /** The ids of the items `compact` dropped, in effect or not. */
  compactedIds(): string[] {
    return [...this.compacted.keys()];
  }

  /**
   * The declaration and root of the snapshot of each verified item, those of
   * dropped items included: which entries of the feed's log this reader has
   * items of. One may come more than once.
   */
  verifiedAnchors(): NamedAnchor[] {
    const held = this.verified().flatMap((c) => c.item.evidence.anchor ?? []);
    return [...this.copiedAnchors(), ...held];
  }

  /**
   * Makes the store smaller: a verified item older than the newest `keepDays`
   * days keeps only its id, the hash of its bytes and its `replaces`. Returns
   * how many items it dropped. Call it after the items were delivered
   * (`SyncResult.newlyEffective`) and before `toJSON`: a dropped value is gone.
   *
   * Kept in full: every pending and rejected copy, both copies of a conflict,
   * the newest value of each series, also when it is older (`latestBySeries`),
   * the first item received, every item signed with a key that is not
   * recorded yet (`syncFeed` records them, `recordKeys` does without it), and
   * the recorded keys. Each snapshot's declaration and root is
   * kept once. So a store that was compacted takes the same
   * decisions as one that was not: which copy is a replay, which ids conflict,
   * and what a correction retires. `effective()` and everything read from it
   * lack the dropped values.
   */
  compact({ keepDays }: CompactOptions): number {
    if (!Number.isInteger(keepDays) || keepDays < 1)
      throw new TypeError(`keepDays must be a whole number, 1 or more, not ${keepDays}`);
    const effective = this.items();
    const newest = effective
      .map((i) => i.as_of)
      .sort()
      .at(-1);
    if (newest === undefined) return 0;
    const seconds = Math.min(keepDays * 86_400, secondsBetween(EARLIEST, newest));
    const cutoff = addSeconds(newest, -seconds);
    const older = effective.filter((i) => i.as_of <= cutoff);
    const keep = new Set(latestBySeries(older).map((i) => i.item_id));
    // The items of a key not recorded yet are what tells it from one a host lists under its id.
    const nameOf = (feedId: string, keyId: string) => JSON.stringify([feedId, keyId]);
    const known = new Set(this.recordedKeys.map((k) => nameOf(k.feed_id, k.key_id)));
    for (const [n, { itemId, item }] of this.verified().entries())
      if (n === 0 || (item.signature && !known.has(nameOf(item.feed_id, item.signature.key_id))))
        keep.add(itemId);
    let dropped = 0;
    for (const [id, copies] of [...this.copies]) {
      const verified = copies.filter((c): c is VerifiedCopy => c.status === "verified");
      const [only] = verified;
      if (!only || verified.length !== 1 || this.compacted.has(id)) continue;
      if (only.canonical === null || only.item.as_of > cutoff || keep.has(id)) continue;
      const { replaces } = only.item;
      const sha256 = hashOf(only.canonical);
      this.compacted.set(id, { item_id: id, sha256, ...(replaces ? { replaces } : {}) });
      if (only.item.evidence.anchor) this.addCompactedAnchor(only.item.evidence.anchor);
      this.drop(copies, copies.indexOf(only));
      if (copies.length === 0) this.copies.delete(id);
      dropped++;
    }
    return dropped;
  }

  private copiedAnchors(): NamedAnchor[] {
    return [...this.compactedAnchors.values()].map((a) => ({ ...a }));
  }

  private addCompactedAnchor({ contract_id, merkle_root }: NamedAnchor): void {
    this.compactedAnchors.set(`${contract_id} ${merkle_root}`, { contract_id, merkle_root });
  }

  /** The effective items, typed (`effective()` without the copy metadata). */
  items(): CadfItem[] {
    return this.effective().map((c) => c.item);
  }

  [restoreStore](state: ItemStoreState): void {
    const back = ItemStore.fromJSON(state);
    const refill = <K, V>(into: Map<K, V>, from: Map<K, V>) => {
      into.clear();
      for (const [k, v] of from) into.set(k, v);
    };
    refill(this.copies, back.copies);
    refill(this.replacedBy, back.replacedBy);
    refill(this.listed, back.listed);
    refill(this.compacted, back.compacted);
    refill(this.compactedAnchors, back.compactedAnchors);
    this.recordedKeys = back.recordedKeys;
    this.droppable.clear();
    for (const c of back.droppable) this.droppable.add(c);
  }

  toJSON(): ItemStoreState {
    return {
      version: 3,
      items: [...this.copies.values()]
        .flat()
        .map((c) =>
          c.status === "verified"
            ? { item: c.raw, status: c.status }
            : { item: c.raw, status: c.status, since: c.since, signed: c.signed },
        ),
      supersessions: this.supersessions(),
      ...(this.compacted.size > 0
        ? {
            compacted: [...this.compacted.values()].map((c) => ({ ...c })),
            compacted_anchors: this.copiedAnchors(),
          }
        : {}),
      ...(this.recordedKeys.length > 0 ? { keys: this.keys() } : {}),
    };
  }

  /**
   * A store from `toJSON` output: the same copies, statuses and
   * supersessions. Copies are not checked again: the state is trusted as the
   * store wrote it.
   */
  static fromJSON(state: ItemStoreState): ItemStore {
    const fail = (why: string): never => {
      throw new Error(`not an item store state: ${why}`);
    };
    if (!isJsonObject(state)) return fail("not an object");
    const { version } = state;
    if (version !== 3) throw new Error(`unknown item store state version ${String(version)}`);
    if (!Array.isArray(state.items)) return fail("items is not a list");
    if (!Array.isArray(state.supersessions)) return fail("supersessions is not a list");
    const store = new ItemStore();
    // Before the items: a copy held under a compacted id is told apart by it.
    store.loadCompacted(state.compacted, fail);
    const anchors: unknown = state.compacted_anchors ?? [];
    if (!Array.isArray(anchors) || !anchors.every(isNamedAnchor))
      return fail("compacted_anchors is not a list of { contract_id, merkle_root }");
    for (const a of anchors) store.addCompactedAnchor(a);
    if (state.keys !== undefined) {
      const keys: unknown = state.keys;
      if (!Array.isArray(keys) || !keys.every(isRecordedKey))
        return fail("keys is not a list of recorded keys");
      store.recordedKeys = keys.map(({ feed_id, key_id, alg, public_key }) => ({
        feed_id,
        key_id,
        alg,
        public_key,
      }));
    }
    for (const entry of state.items as readonly unknown[]) {
      if (!isJsonObject(entry)) return fail("an item entry is not an object");
      const status: CopyStatus | null =
        entry.status === "verified" || entry.status === "pending" || entry.status === "rejected"
          ? entry.status
          : null;
      if (status === null) return fail("an item entry has no status");
      const since = typeof entry.since === "string" ? entry.since : new Date().toISOString();
      if (store.addCopy(entry.item, status, entry.signed === true, since).outcome === "invalid")
        return fail("an item entry holds no item");
    }
    const supersessions: Supersession[] = [];
    for (const s of state.supersessions as readonly unknown[]) {
      if (!isJsonObject(s) || typeof s.item_id !== "string" || typeof s.replaced_by !== "string")
        return fail("a supersession is not { item_id, replaced_by }");
      supersessions.push({ item_id: s.item_id, replaced_by: s.replaced_by });
    }
    store.addSupersessions(supersessions);
    return store;
  }

  private loadCompacted(list: unknown, fail: (why: string) => never): void {
    if (list === undefined) return;
    if (!Array.isArray(list)) fail("compacted is not a list");
    for (const c of list as readonly unknown[]) {
      if (
        !isJsonObject(c) ||
        typeof c.item_id !== "string" ||
        typeof c.sha256 !== "string" ||
        !HASH_HEX_RE.test(c.sha256) ||
        (c.replaces !== undefined && typeof c.replaces !== "string")
      )
        fail("a compacted item is not { item_id, sha256 }");
      const { item_id, sha256, replaces } = c;
      this.compacted.set(item_id, { item_id, sha256, ...(replaces ? { replaces } : {}) });
      if (replaces) link(this.replacedBy, replaces, item_id);
    }
  }
}
