/**
 * The consumer against the reference server (`src/server`) serving two feeds
 * under one base URL: it discovers both, takes every URL from discovery, and
 * verifies and stores each feed's whole history.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  discover,
  type FetchLike,
  ItemStore,
  MethodologyCache,
  type PollState,
  selectFeed,
  syncFeed,
} from "../../src/consumer/index.js";
import type { FeedHost } from "../../src/server/index.js";
import { BASE_URL, publishedFeed, request } from "../server/fixture.js";

let host: FeedHost;
const log: string[] = [];

const fetchFromHost: FetchLike = async (url, init) => {
  log.push(url);
  const res = await request(host, url, init.headers);
  return { status: res.status, headers: res.headers, text: async () => res.body };
};

beforeAll(async () => {
  const [a, b] = await Promise.all([publishedFeed(), publishedFeed("example-equity-b")]);
  host = { feeds: [a.context, b.context] };
});

describe("consumer and reference server", () => {
  it("syncs each of two feeds under one base URL, every item verified and bound", async () => {
    const discovery = await discover(BASE_URL, { fetch: fetchFromHost });
    expect(discovery.document.feeds.map((f) => f.feed_id)).toEqual([
      "example-equity",
      "example-equity-b",
    ]);
    const methodologies = new MethodologyCache({ fetch: fetchFromHost });
    for (const feedId of ["example-equity", "example-equity-b"]) {
      const feed = selectFeed(discovery, feedId);
      const store = new ItemStore();
      let state: PollState | null = null;
      const first = await syncFeed({
        discovery,
        feed,
        store,
        state,
        methodologies,
        fetch: fetchFromHost,
      });
      expect(first.items.length).toBeGreaterThan(10);
      const failed = first.items.filter((i) => !i.verification.ok || i.archiveProblems.length > 0);
      expect(failed.map((i) => [i.verification.checks, i.archiveProblems])).toEqual([]);
      expect(first.items.every((i) => i.verification.item?.feed_id === feedId)).toBe(true);
      expect(first.items.every((i) => i.added.outcome === "added")).toBe(true);
      expect(first.archives.every((a) => a.ok)).toBe(true);
      // The fixture's correction retires one item.
      expect(store.effective()).toHaveLength(store.size - 1);
      state = first.state;

      const second = await syncFeed({ discovery, feed, store, state, fetch: fetchFromHost });
      expect(second.items).toEqual([]);
      const third = await syncFeed({
        discovery,
        feed,
        store,
        state: second.state,
        fetch: fetchFromHost,
      });
      expect(third.notModified).toBe(true);
    }
    // Every URL came from discovery: the feed routes are under each feed's own path.
    expect(
      log
        .filter((u) => u.includes("/feed.json"))
        .filter((u) => !/\/cadf\/example-equity(-b)?\//.test(u)),
    ).toEqual([]);
  });
});
