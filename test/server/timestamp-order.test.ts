import { describe, expect, it } from "vitest";
import type { CadfItem } from "../../src/core/types.js";
import {
  comparePositions,
  compareUtcTimestamps,
  MemoryFeedReader,
  type PublishedSnapshot,
} from "../../src/server/index.js";

const FEED = "synthetic-feed";

function snapshot(
  date: string,
  publishedAt: string,
  extra: Partial<PublishedSnapshot> = {},
): PublishedSnapshot {
  return {
    date,
    revision: 1,
    publishedAt,
    supersedes: null,
    methodologySha256: "0".repeat(64),
    merkleRoot: "1".repeat(64),
    treeSize: 1,
    paddingLeafHashes: [],
    contractId: `contract-${date}`,
    updateId: `update-${date}`,
    recordTime: publishedAt,
    createdEventBlob: null,
    mode: "root",
    signingKeyId: "key-a",
    items: [{ id: `item-${date}`, evidence: {} } as unknown as CadfItem],
    ...extra,
  };
}

describe("timestamps compare as instants, not strings", () => {
  it("orders fractional seconds after the whole second and ignores trailing zeros", () => {
    expect(compareUtcTimestamps("2026-01-01T00:00:00.500Z", "2026-01-01T00:00:00Z")).toBe(1);
    expect(compareUtcTimestamps("2026-01-01T00:00:00Z", "2026-01-01T00:00:00.000Z")).toBe(0);
    expect(compareUtcTimestamps("2026-01-01T00:00:00.5Z", "2026-01-01T00:00:00.500000Z")).toBe(0);
    expect(compareUtcTimestamps("2026-01-01T00:00:00.000000001Z", "2026-01-01T00:00:00.000Z")).toBe(
      1,
    );
    expect(compareUtcTimestamps("2026-01-01T00:00:00.9Z", "2026-01-01T00:00:01Z")).toBe(-1);
    expect(
      comparePositions(
        { publishedAt: "2026-01-01T00:00:00.500Z", date: "2026-01-01", revision: 1, leafIndex: 0 },
        { publishedAt: "2026-01-01T00:00:00Z", date: "2026-01-02", revision: 1, leafIndex: 0 },
      ),
    ).toBeGreaterThan(0);
  });

  it("serves a fractional publication after one cursor-stamped on its whole second", async () => {
    const reader = new MemoryFeedReader(FEED, [
      snapshot("2026-01-02", "2026-01-01T00:00:00Z"),
      snapshot("2026-01-01", "2026-01-01T00:00:00.500Z"),
    ]);
    const all = await reader.itemsAfter(FEED, null, 10, "2026-01-01T00:00:01Z");
    expect(all.map((i) => i.position.date)).toEqual(["2026-01-02", "2026-01-01"]);
    const first = all[0]?.position ?? null;
    const rest = await reader.itemsAfter(FEED, first, 10, "2026-01-01T00:00:01Z");
    expect(rest.map((i) => i.position.date)).toEqual(["2026-01-01"]);
  });

  it("holds back a publication stamped later within the settle second", async () => {
    const reader = new MemoryFeedReader(FEED, [snapshot("2026-01-01", "2026-01-01T00:00:00.500Z")]);
    expect(await reader.latestPublication(FEED, "2026-01-01T00:00:00Z")).toBeNull();
    expect(await reader.latestPublication(FEED, "2026-01-01T00:00:00.5Z")).not.toBeNull();
  });

  it("reports a key's first use as its earliest record time", async () => {
    const reader = new MemoryFeedReader(FEED, [
      snapshot("2026-01-01", "2026-01-01T00:00:00Z", { recordTime: "2026-01-01T00:00:00Z" }),
      snapshot("2026-01-02", "2026-01-02T00:00:00Z", { recordTime: "2026-01-01T00:00:00.250Z" }),
    ]);
    expect((await reader.keyFirstUse(FEED)).get("key-a")).toBe("2026-01-01T00:00:00Z");
  });
});
