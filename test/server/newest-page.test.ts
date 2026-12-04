import { beforeAll, describe, expect, it } from "vitest";
import { parseStrictJson } from "../../src/core/canonical-json.js";
import type { FeedDocument } from "../../src/core/types.js";
import type { FeedServerContext } from "../../src/server/index.js";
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
