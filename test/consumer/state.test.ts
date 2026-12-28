/**
 * Persisted consumer state is read back by later releases: these golden
 * fixtures are frozen. Changing one means existing consumers' saved state
 * no longer loads, so add a migration instead.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type FollowState, followFeed, ItemStore } from "../../src/consumer/index.js";
import { type CadfItem, SPEC_VERSION } from "../../src/core/types.js";
import { BASE } from "./publisher.js";

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as T;
}

describe("follow state version 4", () => {
  const saved = fixture<FollowState>("follow-state-v4.json");

  it("loads and writes back the same JSON, its recorded heads included", () => {
    const feed = followFeed(BASE, { state: saved });
    expect(JSON.parse(JSON.stringify(feed.toJSON()))).toEqual({
      ...saved,
      store: { ...saved.store, spec_version: SPEC_VERSION },
    });
    expect(feed.feedId).toBe("example-equity");
    expect(saved.heads.map((h) => h.size)).toEqual(["2"]);
  });

  it("refuses heads that are not recorded heads", () => {
    expect(() => followFeed(BASE, { state: { ...saved, heads: [{ size: 2 }] } as never })).toThrow(
      /heads/,
    );
  });

  it("keeps the entries that fail, and refuses ones that are no such entry", () => {
    const entry = { entry: "1", since: "2027-01-02T00:00:00.000Z", sha256: "0".repeat(64) };
    const stateOf = (failing: unknown) =>
      ({ ...saved, poll: { ...saved.poll, unresolved: ["1"], failing } }) as FollowState;
    const state = stateOf([entry]);
    expect(followFeed(BASE, { state }).toJSON().poll).toEqual(state.poll);
    for (const failing of [{}, [1], [{ ...entry, entry: 1 }], [{ ...entry, since: "today" }]])
      expect(() => followFeed(BASE, { state: stateOf(failing) })).toThrow(/poll/);
  });

  it("refuses a state for another publisher, another feed or an unknown version", () => {
    expect(() => followFeed("https://other.example", { state: saved })).toThrow(/follows/);
    expect(() => followFeed(BASE, { state: saved, feedId: "other" })).toThrow(/feed/);
    for (const version of [3, 5])
      expect(() => followFeed(BASE, { state: { ...saved, version } as never })).toThrow(
        `unknown follow state version ${version}`,
      );
    expect(() => followFeed(BASE, { state: { ...saved, poll: { cursor: 1 } } as never })).toThrow(
      /poll/,
    );
  });
});

describe("item store state version 4", () => {
  const store = fixture<FollowState>("follow-state-v4.json").store;

  it("loads and writes back the same JSON", () => {
    expect(JSON.parse(JSON.stringify(ItemStore.fromJSON(store).toJSON()))).toEqual({
      ...store,
      spec_version: SPEC_VERSION,
    });
  });

  it("checks a rejected copy again only when a reader of another version rejected it", () => {
    const [entry] = store.items;
    if (!entry) throw new Error("expected an item");
    const rejected = {
      item: entry.item,
      status: "rejected" as const,
      since: "2027-01-02T00:00:00.000Z",
      signed: true,
    };
    const from = (state: object) => ItemStore.fromJSON({ version: 4, items: [rejected], ...state });
    expect(from({}).pending()).toHaveLength(1);
    expect(from({ spec_version: "0.5" }).pending()).toHaveLength(1);
    expect(from({ spec_version: SPEC_VERSION }).rejected()).toHaveLength(1);
  });

  it("refuses an unknown version and a malformed state with a clear error", () => {
    for (const version of [3, 5])
      expect(() => ItemStore.fromJSON({ ...store, version } as never)).toThrow(
        `unknown item store state version ${version}`,
      );
    expect(() => ItemStore.fromJSON({ version: 4 } as never)).toThrow(/items is not a list/);
    expect(() =>
      ItemStore.fromJSON({
        version: 4,
        items: [{ item: store.items[0]?.item, status: "maybe" }],
      } as never),
    ).toThrow(/no status/);
    expect(() => ItemStore.fromJSON(null as never)).toThrow(/not an object/);
  });

  it("shares nothing that can be changed with the state it writes, the state it read or its keys", () => {
    const [item] = store.items.map((i) => i.item as unknown as CadfItem);
    if (!item?.signature || !item.evidence.anchor) throw new Error("expected a served item");
    const { contract_id, merkle_root } = item.evidence.anchor;
    const key = {
      feed_id: item.feed_id,
      key_id: item.signature.key_id,
      alg: "ed25519",
      public_key: "AAAA",
    };
    const state = {
      ...store,
      compacted: [{ item_id: "old", sha256: "0".repeat(64), replaces: "older" }],
      compacted_anchors: [{ contract_id, merkle_root }],
      keys: [{ ...key, note: "not a field of a key" }],
    };
    const held = ItemStore.fromJSON(state);
    const before = structuredClone({ ...state, spec_version: SPEC_VERSION, keys: [key] });
    expect(held.toJSON()).toEqual(before);
    const spoil = (list: readonly object[] = []) => {
      for (const entry of list)
        for (const field of Object.keys(entry)) Object.assign(entry, { [field]: "spoiled" });
      (list as object[]).length = 0;
    };
    const written = held.toJSON();
    for (const list of [
      state.keys,
      state.compacted,
      state.compacted_anchors,
      written.keys,
      written.compacted,
      written.compacted_anchors,
      held.keys(),
      held.verifiedAnchors().slice(0, 1),
    ])
      spoil(list);
    expect(held.toJSON()).toEqual(before);
  });
});
