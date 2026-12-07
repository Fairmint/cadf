/**
 * Persisted consumer state is read back by later releases: these golden
 * fixtures are frozen. Changing one means existing consumers' saved state
 * no longer loads, so add a migration instead.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type FollowState,
  followFeed,
  ItemStore,
  type ItemStoreStateV1,
} from "../../src/consumer/index.js";
import { BASE, exampleItems, fakePublisher } from "./publisher.js";

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as T;
}

const items = exampleItems();
const correction = items.find((i) => typeof i.replaces === "string");
const replacedId = correction?.replaces as string;
const [a, b, c] = items.filter((i) => i !== correction && i.item_id !== replacedId);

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
  const saved = fixture<FollowState>("follow-state-v1.json");

  it("loads and writes back the same JSON", () => {
    const feed = followFeed(BASE, { state: saved });
    expect(JSON.parse(JSON.stringify(feed.toJSON()))).toEqual(saved);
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
    const feed = followFeed(BASE, { state: saved, fetch: publisher.fetch });
    const result = await feed.sync();
    expect(publisher.log.filter((l) => l.startsWith("/example-equity/feed.json"))).toEqual([
      "/example-equity/feed.json?since=i6",
    ]);
    expect(result.newlyEffective.map((x) => x.item_id)).toEqual([c?.item_id]);
    // The tampered copy is checked once more, fails on its own bytes, and is not checked again.
    expect(feed.store.pending()).toEqual([]);
    expect(feed.store.rejected()).toHaveLength(2);
  });

  it("refuses a state for another publisher, another feed or an unknown version", () => {
    expect(() => followFeed("https://other.example", { state: saved })).toThrow(/follows/);
    expect(() => followFeed(BASE, { state: saved, feedId: "other" })).toThrow(/feed/);
    expect(() => followFeed(BASE, { state: { ...saved, version: 2 } as never })).toThrow(
      "unknown follow state version 2",
    );
    expect(() => followFeed(BASE, { state: { ...saved, poll: { cursor: 1 } } as never })).toThrow(
      /poll/,
    );
  });
});
