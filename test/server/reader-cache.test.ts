/**
 * What the server keeps between requests: the reader's projection of the
 * store and the log's subtree hashes. The answers must be the ones an
 * uncached read gives, after every kind of write.
 */
import { describe, expect, it } from "vitest";
import { sha256Hex, utf8 } from "../../src/core/bytes.js";
import { consistencyProof } from "../../src/core/log.js";
import { inclusionPath, merkleRoot } from "../../src/core/merkle.js";
import { MemoryStore, type SnapshotState, type Store } from "../../src/publisher/index.js";
import {
  logMembersFinder,
  MemoryFeedReader,
  type PublicFeedReader,
  servedLog,
} from "../../src/server/index.js";
import { LogTree } from "../../src/server/log-tree.js";
import { createTestFeed } from "../../src/testing/index.js";
import { SMALL_SCENARIO, smallFeed } from "../helpers/small-feed.js";

const FEED = "small";
const LATER = "2027-01-01T00:00:00Z";
const DATES = [
  "2026-12-02T00:00:00Z",
  "2026-12-03T00:00:00Z",
  "2026-12-04T00:00:00Z",
  "2026-12-05T00:00:00Z",
];

/** Everything a reader answers, over cut-off times between the publications. */
async function answers(reader: PublicFeedReader): Promise<unknown> {
  const all = await reader.itemsAfter(FEED, null, 1000, LATER);
  const settled = [
    LATER,
    ...new Set(all.map((i) => i.position.publishedAt)),
    "2026-12-01T00:00:00Z",
  ];
  return {
    all,
    after: await Promise.all(all.map((i) => reader.itemsAfter(FEED, i.position, 2, LATER))),
    bySettled: await Promise.all(
      settled.map(async (at) => [
        await reader.itemsAfter(FEED, null, 1000, at),
        await reader.newestSnapshotStart(FEED, at),
        await reader.latestPublication(FEED, at),
      ]),
    ),
    byDate: await Promise.all(DATES.map((d) => reader.snapshotsOn(FEED, d))),
    firstUse: [...(await reader.keyFirstUse(FEED))],
    hashes: [...(await reader.methodologyHashes(FEED))],
    log: await reader.feedLog(FEED),
    otherFeed: [await reader.itemsAfter("other", null, 9, LATER), await reader.feedLog("other")],
  };
}

/** A lister that says nothing about its version, so nothing is kept. */
const uncached = (store: MemoryStore) =>
  MemoryFeedReader.fromStore(
    { list: (f) => store.list(f), loadLog: (f) => store.loadLog(f) },
    FEED,
  );

/** `store`, calling `after` once each write is done. */
function watched(store: MemoryStore, after: (write: string) => Promise<void>): Store {
  const writes = new Set([
    "openSnapshot",
    "saveStep",
    "discardCompute",
    "appendLog",
    "markArchived",
    "saveObserverChange",
  ]);
  return new Proxy(store, {
    get(target, name) {
      const value = Reflect.get(target, name) as unknown;
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const result = await value.apply(target, args);
        if (writes.has(String(name))) await after(String(name));
        return result;
      };
    },
  });
}

describe("MemoryFeedReader over a store with a version", () => {
  it("answers as an uncached reader does, after every write of every kind of run", async () => {
    const store = new MemoryStore();
    const reader = MemoryFeedReader.fromStore(store, FEED);
    const seen = new Set<string>();
    const feed = await smallFeed(
      watched(store, async (write) => {
        seen.add(write);
        expect(await answers(reader), write).toEqual(await answers(uncached(store)));
      }),
    );
    for (const step of SMALL_SCENARIO) await step.run(feed);
    expect([...seen].sort()).toEqual([
      "appendLog",
      "markArchived",
      "openSnapshot",
      "saveObserverChange",
      "saveStep",
    ]);
    const log = await reader.feedLog(FEED);
    expect(log?.entries).toHaveLength(4);
    expect(log?.entries[2]?.observerChanges).toHaveLength(1);
  });

  it("follows a restore to an earlier state", async () => {
    const store = new MemoryStore();
    const reader = MemoryFeedReader.fromStore(store, FEED);
    const feed = await smallFeed(store);
    await SMALL_SCENARIO[0]?.run(feed);
    const earlier = store.export();
    const before = await answers(reader);
    await SMALL_SCENARIO[1]?.run(feed);
    expect(await answers(reader)).not.toEqual(before);
    store.restore(earlier);
    expect(await answers(reader)).toEqual(before);
  });

  it("reads the store once between two writes", async () => {
    const store = new MemoryStore();
    await SMALL_SCENARIO[0]?.run(await smallFeed(store));
    let lists = 0;
    const list = (feedId: string): SnapshotState[] => {
      lists++;
      return store.list(feedId);
    };
    const lister = {
      list,
      loadLog: (f: string) => store.loadLog(f),
      version: () => store.version(),
    };
    const reader = MemoryFeedReader.fromStore(lister, FEED);
    for (let i = 0; i < 5; i++) await answers(reader);
    // Once for the snapshots, once for the log.
    expect(lists).toBe(2);
    expect(await reader.feedLog(FEED)).toBe(await reader.feedLog(FEED));
  });

  it("does not keep a log it could not read", async () => {
    const store = new MemoryStore();
    await SMALL_SCENARIO[0]?.run(await smallFeed(store));
    let fail = true;
    const reader = new MemoryFeedReader(
      FEED,
      [],
      async () => {
        if (fail) throw new Error("the disk is away");
        return null;
      },
      () => 1,
    );
    await expect(reader.feedLog(FEED)).rejects.toThrow("the disk is away");
    fail = false;
    expect(await reader.feedLog(FEED)).toBeNull();
  });
});

describe("MemoryStore.version", () => {
  it("does not move for a write that changes nothing", async () => {
    const store = new MemoryStore();
    const feed = await smallFeed(store);
    for (const step of SMALL_SCENARIO) await step.run(feed);
    const version = store.version();
    const key = { feed_id: FEED, as_of: "2026-12-02T00:00:00Z", revision: 1 };
    const state = await store.openSnapshot(key, null);
    await store.saveStep(key, "publish", state.publish as NonNullable<typeof state.publish>);
    await store.markArchived(FEED, [(await store.loadLog(FEED))[0]?.contract_id ?? ""]);
    await store.appendLog(FEED, 0, [key]);
    expect(store.version()).toBe(version);
  });
});

describe("the test feed", () => {
  it("serves a tampered item after the feed was already read", async () => {
    const feed = await createTestFeed({ snapshots: 2 });
    const url = `${feed.baseUrl}/${feed.feedId}/feed.json`;
    const before = await (await feed.fetch(url)).text();
    const target = feed.items().at(-1)?.item_id ?? "";
    feed.tamper(target);
    const once = await (await feed.fetch(url)).text();
    expect(once).not.toBe(before);
    feed.tamper(target, (item) => ({ ...item, value: "987654" }));
    expect(await (await feed.fetch(url)).text()).toContain("987654");
  });
});

describe("LogTree", () => {
  const leaves = Array.from({ length: 33 }, (_, i) => sha256Hex(utf8(`leaf ${i}`)));

  it("gives core's roots, paths and proofs for every size", () => {
    for (let n = 0; n <= leaves.length; n++) {
      const some = leaves.slice(0, n);
      const tree = new LogTree(some);
      expect(tree.root()).toBe(merkleRoot(some));
      for (let i = 0; i < n; i++) {
        expect(tree.inclusionPath(i)).toEqual(inclusionPath(some, i));
        for (let m = 1; m <= i + 1; m++)
          expect(tree.consistencyProof(m, i + 1)).toEqual(consistencyProof(some, m, i + 1));
      }
    }
  });
});

describe("servedLog", () => {
  it("checks one log object once, and again once it grew", async () => {
    const store = new MemoryStore();
    const feed = await smallFeed(store);
    await SMALL_SCENARIO[0]?.run(feed);
    const reader = MemoryFeedReader.fromStore(store, FEED);
    const log = await reader.feedLog(FEED);
    if (!log) throw new Error("no log");
    const served = servedLog(FEED, log);
    expect(servedLog(FEED, log)).toBe(served);
    expect(() => servedLog("other", log)).toThrow("does not rebuild");
    await SMALL_SCENARIO[1]?.run(feed);
    const longer = await reader.feedLog(FEED);
    log.entries.push(...(longer?.entries.slice(2) ?? []));
    const again = servedLog(FEED, log);
    expect(again.leaves).toHaveLength(3);
    const third = log.entries[2];
    if (!third) throw new Error("no third entry");
    expect(logMembersFinder(again)(third).log_proof.head_size).toBe("3");
  });
});
