/**
 * The items a consumer holds, deduplicated on `item_id` (SPEC.md 3.1:
 * consumers dedupe on it, and a publisher never serves two different items
 * under one id).
 *
 * - The same id with the same canonical JSON is a **replay**: skipped.
 * - The same id with different canonical JSON is a **conflict**. Every copy
 *   is kept, none replaces another, and the id is flagged for good: which
 *   copy is the publisher's is unknown, so no copy of it is effective again.
 * - An item with no canonical form (a JSON number, an unpaired surrogate)
 *   can never be compared, so it flags its id as a conflict too, and any
 *   later copy under that id stays conflicted.
 * - Corrections: an item that `replaces` another retires the replaced id
 *   from `effective()` once a verified copy of the correction, carrying that
 *   signed `replaces`, is held (SPEC.md 8). An unverified correction retires
 *   nothing. A page's `supersessions` are outside every signature, so they
 *   retire nothing on their own: one that no verified, signed `replaces`
 *   confirms is listed by `unconfirmedSupersessions()`.
 * - The same bytes added again as verified upgrade a held unverified copy,
 *   so a later check can fix a first one that failed for a network reason.
 * - The store holds its own deep-frozen snapshot of each item, taken when it
 *   is added: changing the caller's object afterwards changes nothing held,
 *   and every read returns frozen copies or fresh containers, so held bytes
 *   only ever change through `add` (SPEC.md 3.1: a copy is its bytes).
 *   Input JSON text cannot carry (a cycle, a non-finite number, an array
 *   hole, `undefined`, an accessor, a `Date` or other non-plain object) is
 *   `invalid` and not held, so a held copy restores from `toJSON` with the
 *   same bytes.
 *
 * The state round-trips through `toJSON` / `ItemStore.fromJSON`, so a
 * consumer keeps it between polls next to its `PollState`.
 */
import { canonicalize, type JsonValue } from "../core/canonical-json.js";
import type { Supersession } from "../core/types.js";
import { isJsonObject, type JsonObject } from "./http.js";

/** One copy of an item as held. */
export interface StoredItem {
  readonly item_id: string;
  /** The store's snapshot of the item as added, deep-frozen: it cannot be changed. */
  readonly raw: JsonObject;
  /** Canonical JSON, or null when the item has none. */
  readonly canonical: string | null;
  /** What the caller's verification said when it added this copy. */
  readonly verified: boolean;
}

export type AddOutcome =
  /** A new id, held. */
  | "added"
  /** The same id and the same bytes as a copy already held: skipped. */
  | "replay"
  /** The same id with other bytes, or an item with no canonical form: held beside the others, id flagged. */
  | "conflict"
  /** Not a JSON object with a string `item_id` (see `add`): not held. */
  | "invalid";

export interface AddResult {
  readonly outcome: AddOutcome;
  readonly item_id: string | null;
  /** True when this add flagged an id that was not flagged before. */
  readonly newlyConflicted: boolean;
  /** True when a replay with `verified: true` upgraded a held copy that was unverified. */
  readonly upgraded: boolean;
}

/** The serialized state of an `ItemStore`. */
export interface ItemStoreState {
  readonly version: 1;
  readonly items: readonly { item: JsonObject; verified: boolean }[];
  readonly conflicted: readonly string[];
  readonly supersessions: readonly Supersession[];
}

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
function snapshot(value: JsonValue, ancestors: Set<object> = new Set()): JsonValue {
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
        list.push(snapshot(own.value as JsonValue, ancestors));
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
        value: snapshot(own.value as JsonValue, ancestors),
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

function freezeCopy(copy: StoredItem): StoredItem {
  return Object.freeze(copy);
}

/** Text that compares two copies: canonical JSON, else a plain serialization, else nothing. */
function fingerprint(raw: JsonObject, canonical: string | null): string | null {
  if (canonical !== null) return `c:${canonical}`;
  try {
    return `j:${JSON.stringify(raw)}`;
  } catch {
    return null;
  }
}

function link(map: Map<string, Set<string>>, replaced: string, by: string): void {
  const set = map.get(replaced);
  if (set) set.add(by);
  else map.set(replaced, new Set([by]));
}

export class ItemStore {
  private readonly copies = new Map<string, StoredItem[]>();
  private readonly prints = new Map<string, Set<string>>();
  private readonly flagged = new Set<string>();
  /** Replaced id to the ids of held items whose `replaces` names it. */
  private readonly replacedBy = new Map<string, Set<string>>();
  /** The pages' supersessions, by replaced id (unsigned: informational only). */
  private readonly listed = new Map<string, Set<string>>();

  /**
   * Adds one received item. `verified` is the caller's verification result
   * for this copy (`verifyItem(...).ok`, and its archive binding); only
   * verified, unconflicted, unreplaced items are `effective()`.
   */
  add(input: JsonValue, options: { verified: boolean }): AddResult {
    const invalid: AddResult = {
      outcome: "invalid",
      item_id: null,
      newlyConflicted: false,
      upgraded: false,
    };
    // Everything below reads the store's own frozen snapshot, never `input`:
    // the canonical form, the fingerprint and the held copy all describe the
    // same bytes, and the caller cannot change them later.
    let raw: JsonValue;
    try {
      raw = snapshot(input);
    } catch {
      return invalid;
    }
    if (!isJsonObject(raw) || typeof raw.item_id !== "string") return invalid;
    const id = raw.item_id;
    let canonical: string | null;
    try {
      canonical = canonicalize(raw);
    } catch {
      canonical = null;
    }
    const print = fingerprint(raw, canonical);
    const prints = this.prints.get(id);
    if (print !== null && prints?.has(print)) {
      // The same bytes again: it cannot add a copy, but a passing check
      // upgrades the held copy (a first check that failed on a network error).
      let upgraded = false;
      const list = this.copies.get(id) ?? [];
      for (const [i, c] of list.entries()) {
        if (options.verified && !c.verified && fingerprint(c.raw, c.canonical) === print) {
          list[i] = freezeCopy({ ...c, verified: true });
          upgraded = true;
        }
      }
      return { outcome: "replay", item_id: id, newlyConflicted: false, upgraded };
    }
    const copy = freezeCopy({ item_id: id, raw, canonical, verified: options.verified });
    const held = this.copies.get(id);
    if (held) held.push(copy);
    else this.copies.set(id, [copy]);
    if (print !== null) {
      if (prints) prints.add(print);
      else this.prints.set(id, new Set([print]));
    }
    if (typeof raw.replaces === "string") link(this.replacedBy, raw.replaces, id);
    const conflict = held !== undefined || canonical === null;
    if (!conflict)
      return { outcome: "added", item_id: id, newlyConflicted: false, upgraded: false };
    const newlyConflicted = !this.flagged.has(id);
    this.flagged.add(id);
    return { outcome: "conflict", item_id: id, newlyConflicted, upgraded: false };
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
    return this.copies.get(by)?.some((c) => c.verified && c.raw.replaces === replaced) ?? false;
  }

  /** Every copy held under `itemId`, in the order received. */
  copiesOf(itemId: string): readonly StoredItem[] {
    return [...(this.copies.get(itemId) ?? [])];
  }

  /** The ids flagged as conflicts (a copy: changing it changes nothing held). */
  conflicts(): ReadonlySet<string> {
    return new Set(this.flagged);
  }

  /** Every held copy whose check did not pass, in the order received. */
  unverified(): StoredItem[] {
    return [...this.copies.values()].flat().filter((c) => !c.verified);
  }

  /**
   * The held ids that replace `itemId`. A replacement counts only when some
   * verified copy of it carries a signed `replaces` naming `itemId`: an
   * unverified correction, or a page supersession alone, is unauthenticated
   * and never retires a verified item. A conflicted correction with such a
   * verified copy still counts: the publisher signed that it replaces
   * `itemId` and its value is unknown, so the replaced item is not effective
   * either.
   */
  replacementsOf(itemId: string): string[] {
    return [...(this.replacedBy.get(itemId) ?? [])].filter((id) => this.confirms(id, itemId));
  }

  /** Number of ids held. */
  get size(): number {
    return this.copies.size;
  }

  /**
   * The items a reader can use: one per id, not conflicted, verified, and
   * not replaced by a correction held in the store (SPEC.md 8: each item
   * replaced by its latest correction). An id replaced by a conflicted
   * correction is not effective either: its current value is unknown.
   */
  effective(): StoredItem[] {
    const out: StoredItem[] = [];
    for (const [id, copies] of this.copies) {
      const [only] = copies;
      if (!only || copies.length !== 1 || this.flagged.has(id) || !only.verified) continue;
      if (this.replacementsOf(id).length > 0) continue;
      out.push(only);
    }
    return out;
  }

  toJSON(): ItemStoreState {
    const supersessions: Supersession[] = [];
    for (const [item_id, by] of this.listed)
      for (const replaced_by of by) supersessions.push({ item_id, replaced_by });
    return {
      version: 1,
      items: [...this.copies.values()].flat().map((c) => ({ item: c.raw, verified: c.verified })),
      conflicted: [...this.flagged],
      supersessions,
    };
  }

  /** A store from `toJSON` output: the same copies, flags and supersessions. */
  static fromJSON(state: ItemStoreState): ItemStore {
    if (state.version !== 1) throw new Error(`unknown item store state version ${state.version}`);
    const store = new ItemStore();
    for (const { item, verified } of state.items) store.add(item, { verified });
    for (const id of state.conflicted) store.flagged.add(id);
    store.addSupersessions(state.supersessions);
    return store;
  }
}
