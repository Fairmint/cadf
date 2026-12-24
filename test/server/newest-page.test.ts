import { beforeAll, describe, expect, it } from "vitest";
import { parseStrictJson } from "../../src/core/canonical-json.js";
import type { FeedDocument } from "../../src/core/types.js";
import {
  type FeedPosition,
  type FeedServerContext,
  feedPage,
  MAX_PAGE_SIZE,
  type PublicFeedReader,
  type PublishedItem,
} from "../../src/server/index.js";
import { FEED_PATH, type FeedFixture, ORIGIN, publishedFeed, request } from "./fixture.js";

let fx: FeedFixture;

beforeAll(async () => {
  fx = await publishedFeed();
});

function withPageSize(pageSize: number): FeedServerContext {
  return { ...fx.context, config: { ...fx.context.config, pageSize } };
}

async function newest(context: FeedServerContext, query = ""): Promise<FeedDocument> {
  const res = await request(context, `${ORIGIN}${FEED_PATH}/feed.json${query}`);
  expect(res.status, res.body).toBe(200);
  return parseStrictJson(res.body) as unknown as FeedDocument;
}

describe("newest page is never cut short by the page size (SPEC 9.2)", () => {
  it("serves every item of the newest snapshot whatever pageSize and limit say", async () => {
    const full = await newest(fx.context);
    expect(full.items.length).toBeGreaterThan(2);
    for (const page of [
      await newest(withPageSize(2)),
      await newest(withPageSize(2), "?limit=1"),
      await newest(fx.context, "?limit=1"),
    ]) {
      expect(page.items).toEqual(full.items);
      expect(page.next).toBe(full.next);
      expect(page.has_more).toBe(false);
    }
  });

  it("serves every newest item in the Atom feed too", async () => {
    const full = await newest(fx.context);
    const res = await request(withPageSize(2), `${ORIGIN}${FEED_PATH}/feed.atom`);
    expect(res.status).toBe(200);
    expect(res.body.match(/<entry>/g)?.length).toBe(full.items.length);
  });
});

describe("newest page past MAX_PAGE_SIZE items", () => {
  /** A reader whose newest snapshot holds `n` items (real items, synthetic positions). */
  function withNewestItems(n: number): { context: FeedServerContext; calls: number[] } {
    const calls: number[] = [];
    const real = fx.context.reader;
    const reader = Object.assign(Object.create(real) as PublicFeedReader, {
      newestSnapshotStart: async (): Promise<FeedPosition> => ({ ...START, leafIndex: -1 }),
      itemsAfter: async (
        feedId: string,
        after: FeedPosition | null,
        limit: number,
        settled: string,
      ): Promise<PublishedItem[]> => {
        calls.push(limit);
        const template = (await real.itemsAfter(feedId, null, 1, settled))[0];
        if (!template) throw new Error("fixture has no item");
        const from = (after?.leafIndex ?? -1) + 1;
        const count = Math.max(0, Math.min(limit, n - from));
        return Array.from({ length: count }, (_, i) => ({
          ...template,
          position: { ...START, leafIndex: from + i },
          item: { ...template.item, item_id: `${template.item.item_id}#${from + i}` },
        }));
      },
    });
    return { context: { ...fx.context, reader }, calls };
  }

  const START = { publishedAt: "2027-01-03T00:31:00Z", asOf: "2027-01-03T00:00:00Z", revision: 1 };

  it.each([
    [MAX_PAGE_SIZE, 2],
    [MAX_PAGE_SIZE + 1, 2],
  ])("serves all %i items in chunks (%i reads)", async (n, reads) => {
    const { context, calls } = withNewestItems(n);
    const page = await feedPage(context, {});
    expect(page.items).toHaveLength(n);
    expect(new Set(page.items.map((i) => i.item_id)).size).toBe(n);
    expect(page.has_more).toBe(false);
    expect(calls).toEqual(Array(reads).fill(MAX_PAGE_SIZE));
  });
});
