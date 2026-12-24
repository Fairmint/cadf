/**
 * The test feed of `@fairmint/cadf/testing`, read by the consumer as an
 * integration would.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ConsumerError, discover, followFeed, isJsonObject } from "../../src/consumer/index.js";
import { createTestFeed, exampleMethodology, type TestFeed } from "../../src/testing/index.js";

const ONBOARDED = "example.com/issuers_count";

let open: TestFeed[] = [];
afterEach(async () => {
  await Promise.all(open.map((f) => f.close()));
  open = [];
});

async function testFeed(...args: Parameters<typeof createTestFeed>): Promise<TestFeed> {
  const feed = await createTestFeed(...args);
  open.push(feed);
  return feed;
}

describe("createTestFeed", () => {
  it("serves a feed the consumer quickstart verifies, with no port", async () => {
    const feed = await testFeed({ snapshots: 3 });
    const followed = followFeed(feed.baseUrl, { fetch: feed.fetch });
    const result = await followed.sync();

    expect(feed.lastAsOf).toBe("2027-01-03T00:00:00Z");
    expect(result.items.length).toBe(feed.items().length);
    expect(result.items.filter((i) => !i.ok).map((i) => i.problems)).toEqual([]);
    expect(result.archives.every((a) => a.ok)).toBe(true);
    // One newest value per metric the example methodology releases (one metric is frozen).
    const released = exampleMethodology().metrics.filter((m) => !m.rule?.freeze);
    expect(
      followed
        .latest()
        .map((i) => i.metric)
        .sort(),
    ).toEqual(released.map((m) => m.key).sort());
    expect(followed.latest().every((i) => i.as_of.startsWith("2027-01-03T00:00:00Z"))).toBe(true);
  });

  it("signs with ML-DSA-65 on request, and the consumer verifies it the same way", async () => {
    const feed = await testFeed({ snapshots: 1, signingAlg: "ml-dsa-65" });
    const { items } = await followFeed(feed.baseUrl, { fetch: feed.fetch }).sync();
    expect(items.length).toBeGreaterThan(0);
    expect(items.filter((i) => !i.ok).map((i) => i.problems)).toEqual([]);
    expect(feed.items().every((i) => i.signature?.alg === "ml-dsa-65")).toBe(true);
  });

  it("publishes the next snapshot on request", async () => {
    const feed = await testFeed({ snapshots: 1 });
    const followed = followFeed(feed.baseUrl, { fetch: feed.fetch });
    await followed.sync();
    expect((await followed.sync()).items).toEqual([]);

    const published = await feed.publish();
    expect(feed.lastAsOf).toBe("2027-01-02T00:00:00Z");
    const { newlyEffective } = await followed.sync();
    expect(newlyEffective.map((i) => i.item_id).sort()).toEqual(
      published.map((i) => i.item_id).sort(),
    );
  });

  it("publishes a correction that replaces the original", async () => {
    const feed = await testFeed({ snapshots: 2 });
    const followed = followFeed(feed.baseUrl, { fetch: feed.fetch });
    await followed.sync();
    const original = feed
      .items()
      .find((i) => i.metric === ONBOARDED && i.as_of.startsWith("2027-01-01T00:00:00Z"));

    const [correction, ...rest] = await feed.correct("2027-01-01T00:00:00Z", ONBOARDED, "45");
    expect(rest).toEqual([]);
    expect(correction).toMatchObject({ value: "45", replaces: original?.item_id });

    const { newlyEffective, noLongerEffective } = await followed.sync();
    expect(newlyEffective.map((i) => i.item_id)).toEqual([correction?.item_id]);
    expect(noLongerEffective).toEqual([original?.item_id]);
    expect(followed.items().find((i) => i.item_id === original?.item_id)).toBeUndefined();
  });

  it("serves a tampered item that fails verification and is never used", async () => {
    const feed = await testFeed({ snapshots: 1 });
    const target = feed.items().find((i) => i.metric === ONBOARDED);
    if (!target) throw new Error("no item");
    feed.tamper(target.item_id);

    const followed = followFeed(feed.baseUrl, { fetch: feed.fetch });
    const result = await followed.sync();
    const synced = result.items.find(
      (i) => isJsonObject(i.raw) && i.raw.item_id === target.item_id,
    );
    expect(synced?.ok).toBe(false);
    expect(synced?.problems.join("\n")).toMatch(/^signature: bad signature/m);
    expect(followed.items().map((i) => i.item_id)).not.toContain(target.item_id);
    expect(followed.store.rejected().map((c) => c.itemId)).toContain(target.item_id);
    // The publisher's own record is unchanged.
    expect(feed.items().find((i) => i.item_id === target.item_id)).toEqual(target);
  });

  it("takes an edit for the tampered copy", async () => {
    const feed = await testFeed({ snapshots: 1 });
    const target = feed.items()[0];
    if (!target) throw new Error("no item");
    feed.tamper(target.item_id, (item) => ({ ...item, unit: "usd" }));
    const result = await followFeed(feed.baseUrl, { fetch: feed.fetch }).sync();
    const synced = result.items.find(
      (i) => isJsonObject(i.raw) && i.raw.item_id === target.item_id,
    );
    expect(isJsonObject(synced?.raw) && synced.raw.unit).toBe("usd");
    expect(synced?.ok).toBe(false);
  });

  it("serves under a base URL with a path, and refuses other hosts", async () => {
    const feed = await testFeed({ snapshots: 0, baseUrl: "https://data.example.test/cadf/" });
    expect(feed.baseUrl).toBe("https://data.example.test/cadf");
    expect(feed.items()).toEqual([]);
    const discovery = await discover(feed.baseUrl, { fetch: feed.fetch });
    expect(discovery.document.feeds.map((f) => f.feed_id)).toEqual([feed.feedId]);
    await expect(discover("https://elsewhere.example.test", { fetch: feed.fetch })).rejects.toThrow(
      ConsumerError,
    );
  });

  it("serves on a local HTTP server with listen", async () => {
    const feed = await testFeed({ snapshots: 2, listen: true });
    expect(feed.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    // No fetch option: the platform's fetch reaches the server.
    const followed = followFeed(feed.baseUrl);
    const result = await followed.sync();
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items.every((i) => i.ok)).toBe(true);
    expect((await followed.sync()).items).toEqual([]);
  });

  it("refuses a negative day count", async () => {
    await expect(createTestFeed({ snapshots: -1 })).rejects.toThrow(TypeError);
  });
});
