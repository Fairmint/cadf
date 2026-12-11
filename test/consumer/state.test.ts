/**
 * Persisted consumer state is read back by later releases: these golden
 * fixtures are frozen. Changing one means existing consumers' saved state
 * no longer loads, so add a migration instead.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type FollowState, followFeed, ItemStore } from "../../src/consumer/index.js";
import { BASE } from "./publisher.js";

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as T;
}

describe("follow state version 2", () => {
  const saved = fixture<FollowState>("follow-state-v2.json");

  it("loads and writes back the same JSON, its recorded heads included", () => {
    const feed = followFeed(BASE, { state: saved });
    expect(JSON.parse(JSON.stringify(feed.toJSON()))).toEqual(saved);
    expect(feed.feedId).toBe("example-equity");
    expect(saved.heads.map((h) => h.size)).toEqual(["2"]);
  });

  it("refuses heads that are not recorded heads", () => {
    expect(() => followFeed(BASE, { state: { ...saved, heads: [{ size: 2 }] } as never })).toThrow(
      /heads/,
    );
  });

  it("refuses a state for another publisher, another feed or an unknown version", () => {
    expect(() => followFeed("https://other.example", { state: saved })).toThrow(/follows/);
    expect(() => followFeed(BASE, { state: saved, feedId: "other" })).toThrow(/feed/);
    for (const version of [1, 3])
      expect(() => followFeed(BASE, { state: { ...saved, version } as never })).toThrow(
        `unknown follow state version ${version}`,
      );
    expect(() => followFeed(BASE, { state: { ...saved, poll: { cursor: 1 } } as never })).toThrow(
      /poll/,
    );
  });
});

describe("item store state version 2", () => {
  const store = fixture<FollowState>("follow-state-v2.json").store;

  it("loads and writes back the same JSON", () => {
    expect(JSON.parse(JSON.stringify(ItemStore.fromJSON(store).toJSON()))).toEqual(store);
  });

  it("refuses an unknown version and a malformed state with a clear error", () => {
    for (const version of [1, 3])
      expect(() => ItemStore.fromJSON({ ...store, version } as never)).toThrow(
        `unknown item store state version ${version}`,
      );
    expect(() => ItemStore.fromJSON({ version: 2, supersessions: [] } as never)).toThrow(
      /items is not a list/,
    );
    expect(() =>
      ItemStore.fromJSON({
        version: 2,
        items: [{ item: store.items[0]?.item, status: "maybe" }],
        supersessions: [],
      } as never),
    ).toThrow(/no status/);
    expect(() => ItemStore.fromJSON(null as never)).toThrow(/not an object/);
  });
});
