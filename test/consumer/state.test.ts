/**
 * Persisted consumer state is read back by later releases: these golden
 * fixtures are frozen. Changing one means existing consumers' saved state
 * no longer loads, so add a migration instead.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type FollowState,
  type FollowStateV1,
  followFeed,
  ItemStore,
  type ItemStoreState,
  type ItemStoreStateV1,
  type JsonObject,
} from "../../src/consumer/index.js";
import { BASE, exampleItems, fakePublisher } from "./publisher.js";

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as T;
}

const items = exampleItems();
const correction = items.find((i) => typeof i.replaces === "string");
const replacedId = correction?.replaces as string;
// The items the frozen fixtures hold, by metric (the example feed has gained items since).
const [a, b, c] = [
  "equity/holders_count",
  "equity/valuation_usd",
  "example.com/cap_tables_count",
].map((metric) => items.find((i) => i.metric === metric && i.replaces === undefined));

describe("item store state version 1", () => {
  const v1 = fixture<ItemStoreStateV1>("item-store-state-v1.json");

  it("migrates: unverified copies become pending, and a conflict flag without two verified copies is dropped", () => {
    const store = ItemStore.fromJSON(v1);
    // v1 flagged `a` because of an unverified tampered copy; that never proved a conflict.
    expect(store.conflicts().size).toBe(0);
    expect(store.effective().map((x) => x.itemId)).toEqual([
      a?.item_id,
      b?.item_id,
      correction?.item_id,
    ]);
    expect(store.pending().map((x) => x.raw.value)).toEqual(["999", c?.value]);
    expect(store.replacementsOf(replacedId)).toEqual([correction?.item_id]);
    expect(store.unconfirmedSupersessions()).toEqual([
      { item_id: b?.item_id, replaced_by: `${b?.item_id as string}:r9` },
    ]);
    expect(store.toJSON().version).toBe(2);
  });

  it("refuses an unknown version and a malformed state with a clear error", () => {
    expect(() => ItemStore.fromJSON({ ...v1, version: 3 } as never)).toThrow(
      "unknown item store state version 3",
    );
    expect(() => ItemStore.fromJSON({ version: 2, supersessions: [] } as never)).toThrow(
      /items is not a list/,
    );
    expect(() =>
      ItemStore.fromJSON({
        version: 2,
        items: [{ item: a, status: "maybe" }],
        supersessions: [],
      } as never),
    ).toThrow(/no status/);
    expect(() => ItemStore.fromJSON(null as never)).toThrow(/not an object/);
  });
});

describe("follow state version 1 (item store state version 2)", () => {
  const saved = fixture<FollowStateV1>("follow-state-v1.json");

  it("loads, and writes back version 2 with no recorded heads", () => {
    const feed = followFeed(BASE, { state: saved });
    expect(JSON.parse(JSON.stringify(feed.toJSON()))).toEqual({ ...saved, version: 2, heads: [] });
    expect(feed.feedId).toBe("example-equity");
    expect(feed.store.rejected().map((x) => x.raw.value)).toEqual(["5"]);
    expect(feed.items().map((x) => x.item_id)).toEqual([
      a?.item_id,
      b?.item_id,
      correction?.item_id,
    ]);
  });

  it("resumes from its cursor and verifies the pending copies", async () => {
    const publisher = fakePublisher();
    // The frozen copies are CADF 0.1 items; put the 0.2 example items in their place, keeping
    // each tampered value, so the copies can bind to today's archive.
    const current = new Map(exampleItems().map((i) => [i.item_id, i]));
    const refresh = (item: JsonObject): JsonObject => {
      const fresh = current.get(item.item_id as string);
      if (!fresh) return item;
      return fresh.value === item.value ? fresh : { ...fresh, value: item.value };
    };
    const store = saved.store as ItemStoreState;
    const state: FollowStateV1 = {
      ...saved,
      store: { ...store, items: store.items.map((x) => ({ ...x, item: refresh(x.item) })) },
    };
    const feed = followFeed(BASE, { state, fetch: publisher.fetch });
    const result = await feed.sync();
    expect(publisher.log.filter((l) => l.startsWith("/example-equity/feed.json"))).toEqual([
      "/example-equity/feed.json?since=i6",
    ]);
    // The pending copy of `c`, and the example feed's last item, published after the saved cursor.
    expect(result.newlyEffective.map((x) => x.item_id)).toEqual([
      c?.item_id,
      "example-equity:example.com/tokenized_securities_count:all:2026-12-31",
    ]);
    // The tampered copy is checked once more, fails on its own bytes, and is not checked again.
    expect(feed.store.pending()).toEqual([]);
    expect(feed.store.rejected()).toHaveLength(2);
  });

  it("refuses a state for another publisher, another feed or an unknown version", () => {
    expect(() => followFeed("https://other.example", { state: saved })).toThrow(/follows/);
    expect(() => followFeed(BASE, { state: saved, feedId: "other" })).toThrow(/feed/);
    expect(() => followFeed(BASE, { state: { ...saved, version: 3 } as never })).toThrow(
      "unknown follow state version 3",
    );
    expect(() => followFeed(BASE, { state: { ...saved, poll: { cursor: 1 } } as never })).toThrow(
      /poll/,
    );
  });
});

describe("follow state version 2", () => {
  const saved = fixture<FollowState>("follow-state-v2.json");

  it("loads and writes back the same JSON, its recorded heads included", () => {
    const feed = followFeed(BASE, { state: saved });
    expect(JSON.parse(JSON.stringify(feed.toJSON()))).toEqual(saved);
    expect(saved.heads.map((h) => h.size)).toEqual(["2"]);
  });

  it("refuses heads that are not recorded heads", () => {
    expect(() => followFeed(BASE, { state: { ...saved, heads: [{ size: 2 }] } as never })).toThrow(
      /heads/,
    );
  });
});
