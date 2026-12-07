/**
 * The items a consumer holds, deduplicated on `item_id` (SPEC.md 3.1:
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
 *   same metric and date retires every earlier one too, so one series never
 *   has two effective values for a date. A page's `supersessions` are outside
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
 * The state round-trips through `toJSON` / `ItemStore.fromJSON`.
 */
import { canonicalize, type JsonValue } from "../core/canonical-json.js";
import type { CadfItem, Supersession } from "../core/types.js";
import { parseRevision } from "../validate/checks.js";
import { parseDocument } from "../validate/schemas.js";
import { isJsonObject, type JsonObject } from "./http.js";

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
   * the publisher could have made it. A copy that is not signed goes first
   * when the store drops unverified copies.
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
  readonly version: 2;
  readonly items: readonly {
    readonly item: JsonObject;
    readonly status: CopyStatus;
    /** Unverified copies only (`UnverifiedCopy.since`); a missing one reads as the load time. */
    readonly since?: string;
    /** Unverified copies only (`UnverifiedCopy.signed`); missing reads as false. */
    readonly signed?: boolean;
  }[];
  readonly supersessions: readonly Supersession[];
}

/** What `ItemStore.add` is told about a copy. */
export interface AddOptions {
  readonly status: CopyStatus;
  /** The copy's signature verified under a published key (see `UnverifiedCopy.signed`). Default false. */
  readonly signed?: boolean;
}

/** Version 1 of the state (0.6 and earlier), which `fromJSON` still reads. */
export interface ItemStoreStateV1 {
  readonly version: 1;
  readonly items: readonly { readonly item: JsonObject; readonly verified: boolean }[];
  readonly conflicted: readonly string[];
  readonly supersessions: readonly Supersession[];
}

/**
 * Copies that are not verified, kept per id and in the whole store. Past
 * either limit the oldest rejected copy goes, else the oldest pending copy
 * that is not signed, else the oldest pending copy: forged copies cannot push
 * out one the publisher signed while an unsigned one is held.
 */
const MAX_UNVERIFIED_COPIES = 8;
const MAX_UNVERIFIED_TOTAL = 1000;

/** Puts a store back to an earlier `toJSON`, in place; `syncFeed` uses it to undo a failed sync. */
export const restoreStore: unique symbol = Symbol("restoreStore");

/**
 * How long a pending copy whose signing key is not in discovery stays
 * pending (7 days). A publisher lists a key before it signs with it, so a
 * key still missing after this is one nobody published, and `syncFeed`
 * stores the copy as `rejected`.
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

function verifiedCount(copies: readonly StoredItem[] | undefined): number {
  return copies?.filter((c) => c.status === "verified").length ?? 0;
}

export class ItemStore {
  private readonly copies = new Map<string, StoredItem[]>();
  /** Replaced id to the ids of held items whose `replaces` names it. */
  private readonly replacedBy = new Map<string, Set<string>>();
  /** The pages' supersessions, by replaced id (unsigned: informational only). */
  private readonly listed = new Map<string, Set<string>>();
  /** Ids holding at least one unverified copy, and how many such copies are held in all. */
  private readonly unverifiedIds = new Set<string>();
  private unverifiedTotal = 0;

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
    const wasConflicted = verifiedCount(list) > 1;
    const result = (outcome: AddOutcome, upgraded: boolean): AddResult => ({
      outcome,
      itemId,
      newlyConflicted: !wasConflicted && verifiedCount(list) > 1,
      upgraded,
    });

    const held = list.findIndex((c) => fingerprint(c.raw, c.canonical) === print);
    const heldCopy = list[held];
    if (heldCopy) {
      // A held copy only moves forward: pending to verified or rejected, rejected to verified.
      if (heldCopy.status === "verified") return result("replay", false);
      const heldSince = heldCopy.since;
      if (status === heldCopy.status || status === "pending") {
        // The latest check says whether its key is published now.
        if (heldCopy.status === "pending" && status === "pending")
          list[held] = makeCopy(
            itemId,
            heldCopy.raw,
            heldCopy.canonical,
            "pending",
            heldSince,
            signed,
          );
        return result("replay", false);
      }
      const next = makeCopy(itemId, heldCopy.raw, heldCopy.canonical, status, heldSince, signed);
      list[held] = next;
      if (next.status === "verified") {
        this.linkReplaces(next);
        this.unverifiedTotal--;
        if (list.every((c) => c.status === "verified")) this.unverifiedIds.delete(itemId);
      }
      return result("replay", next.status === "verified");
    }

    const copy = makeCopy(itemId, raw, canonical, status, since, signed);
    list.push(copy);
    this.copies.set(itemId, list);
    if (copy.status === "verified") this.linkReplaces(copy);
    else {
      this.unverifiedTotal++;
      this.unverifiedIds.add(itemId);
      this.trimUnverified(list);
      this.trimTotal(itemId);
    }
    return result(
      copy.status === "verified" && verifiedCount(list) > 1 ? "conflict" : "added",
      false,
    );
  }

  private linkReplaces(copy: VerifiedCopy): void {
    if (copy.item.replaces !== undefined) link(this.replacedBy, copy.item.replaces, copy.itemId);
  }

  private trimUnverified(list: StoredItem[]): void {
    while (list.filter((c) => c.status !== "verified").length > MAX_UNVERIFIED_COPIES) {
      list.splice(firstToDrop(list), 1);
      this.unverifiedTotal--;
    }
  }

  /** Drops unverified copies past `MAX_UNVERIFIED_TOTAL`, never the copy of `keep` just added. */
  private trimTotal(keep: string): void {
    while (this.unverifiedTotal > MAX_UNVERIFIED_TOTAL) {
      let pick: { id: string; index: number; rank: number; since: string } | null = null;
      for (const id of this.unverifiedIds) {
        const list = this.copies.get(id) ?? [];
        const candidates = id === keep ? list.slice(0, -1) : list;
        const index = firstToDrop(candidates);
        const c = candidates[index];
        if (!c || c.status === "verified") continue;
        const rank = dropRank(c);
        if (pick === null || rank < pick.rank || (rank === pick.rank && c.since < pick.since))
          pick = { id, index, rank, since: c.since };
      }
      if (pick === null) return;
      const list = this.copies.get(pick.id) ?? [];
      list.splice(pick.index, 1);
      this.unverifiedTotal--;
      if (list.length === 0) this.copies.delete(pick.id);
      if (list.every((c) => c.status === "verified")) this.unverifiedIds.delete(pick.id);
    }
  }

  /**
   * Records a page's supersessions (SPEC.md 9.2). They are not signed, so
   * they never retire an item: only a verified correction's own `replaces`
   * does. One no such correction confirms is listed by
   * `unconfirmedSupersessions()`.
   */
  addSupersessions(supersessions: readonly Supersession[]): void {
    for (const s of supersessions) link(this.listed, s.item_id, s.replaced_by);
  }

  /**
   * The pages' supersessions that no verified copy of `replaced_by` confirms
   * with a signed `replaces` naming `item_id`: a page that lists a
   * replacement the publisher did not sign (or one whose correction is not
   * held or not verified yet). Worth a warning; they retire nothing.
   */
  unconfirmedSupersessions(): Supersession[] {
    const out: Supersession[] = [];
    for (const [item_id, by] of this.listed)
      for (const replaced_by of by)
        if (!this.confirms(replaced_by, item_id)) out.push({ item_id, replaced_by });
    return out;
  }

  /** True when a verified copy of `by` carries a signed `replaces` naming `replaced`. */
  private confirms(by: string, replaced: string): boolean {
    return (
      this.copies.get(by)?.some((c) => c.status === "verified" && c.item.replaces === replaced) ??
      false
    );
  }

  /** Every copy held under `itemId`, in the order received. */
  copiesOf(itemId: string): readonly StoredItem[] {
    return [...(this.copies.get(itemId) ?? [])];
  }

  /** The ids with two verified copies that differ (a fresh set: changing it changes nothing held). */
  conflicts(): ReadonlySet<string> {
    const out = new Set<string>();
    for (const [id, copies] of this.copies) if (verifiedCount(copies) > 1) out.add(id);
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

  /** Number of ids held. */
  get size(): number {
    return this.copies.size;
  }

  /**
   * The copies a reader can use: per id the one verified copy (copies that
   * are not verified are ignored), not conflicted, not replaced by a
   * correction held in the store, and not an earlier revision of a metric
   * and date that a verified later revision exists for (SPEC.md 8: each item
   * replaced by its latest correction). An id replaced by a conflicted
   * correction is not effective either: its current value is unknown.
   */
  effective(): VerifiedCopy[] {
    const latest = new Map<string, number>();
    for (const [id, copies] of this.copies) {
      const rev = verifiedCount(copies) > 0 ? parseRevision(id) : null;
      if (rev && rev.revision > (latest.get(rev.base) ?? 0)) latest.set(rev.base, rev.revision);
    }
    const out: VerifiedCopy[] = [];
    for (const [id, copies] of this.copies) {
      const verified = copies.filter((c): c is VerifiedCopy => c.status === "verified");
      const [only] = verified;
      if (!only || verified.length !== 1) continue;
      if (this.replacementsOf(id).length > 0) continue;
      const rev = parseRevision(id);
      if (rev && (latest.get(rev.base) ?? 0) > rev.revision) continue;
      out.push(only);
    }
    return out;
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
    this.unverifiedIds.clear();
    for (const id of back.unverifiedIds) this.unverifiedIds.add(id);
    this.unverifiedTotal = back.unverifiedTotal;
  }

  toJSON(): ItemStoreState {
    const supersessions: Supersession[] = [];
    for (const [item_id, by] of this.listed)
      for (const replaced_by of by) supersessions.push({ item_id, replaced_by });
    return {
      version: 2,
      items: [...this.copies.values()]
        .flat()
        .map((c) =>
          c.status === "verified"
            ? { item: c.raw, status: c.status }
            : { item: c.raw, status: c.status, since: c.since, signed: c.signed },
        ),
      supersessions,
    };
  }

  /**
   * A store from `toJSON` output: the same copies, statuses and
   * supersessions. Copies are not checked again: the state is trusted as the
   * store wrote it. Version 1 state is read too: its unverified copies become
   * `pending` (checked again on the next sync), and its conflict flags are
   * dropped, because a conflict now needs two verified copies, which the
   * copies themselves show.
   */
  static fromJSON(state: ItemStoreState | ItemStoreStateV1): ItemStore {
    const fail = (why: string): never => {
      throw new Error(`not an item store state: ${why}`);
    };
    if (!isJsonObject(state)) return fail("not an object");
    const { version } = state;
    if (version !== 1 && version !== 2)
      throw new Error(`unknown item store state version ${String(version)}`);
    if (!Array.isArray(state.items)) return fail("items is not a list");
    if (!Array.isArray(state.supersessions)) return fail("supersessions is not a list");
    const store = new ItemStore();
    for (const entry of state.items as readonly unknown[]) {
      if (!isJsonObject(entry)) return fail("an item entry is not an object");
      const status: CopyStatus | null =
        version === 1
          ? typeof entry.verified === "boolean"
            ? entry.verified
              ? "verified"
              : "pending"
            : null
          : entry.status === "verified" || entry.status === "pending" || entry.status === "rejected"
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
}
