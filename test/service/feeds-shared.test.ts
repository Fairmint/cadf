/** What the feeds of one service share, when one of them would hold back or spoil it for the others. */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DiscoveryDocument } from "../../src/core/types.js";
import { MemoryStore, type Methodology, type Store } from "../../src/publisher/index.js";
import { seriesKey } from "../../src/rules/engine.js";
import {
  effectiveMethodology,
  type FreezeRecord,
  MemoryCorrectionQueue,
  MemoryFreezeStore,
} from "../../src/runtime/index.js";
import { MemoryFeedReader, type PublicFeedReader } from "../../src/server/index.js";
import { loadModule, reopenedSources } from "../../src/service/sources-module.js";
import { ledgerWith, storeWith } from "../helpers/delegate.js";
import { statusAt, type TestFeeds, testFeeds } from "../helpers/feeds.js";

const stops: TestFeeds[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s.stop();
});
function feeds(): TestFeeds {
  const f = testFeeds();
  stops.push(f);
  return f;
}

const STANDARD = "example-warehouse/stock:grade=standard";
const until = async (reached: () => boolean) => vi.waitFor(() => expect(reached()).toBe(true));

const methodologyOf = (f: TestFeeds, id: string): Methodology =>
  JSON.parse(readFileSync(String(f.feeds[id]?.methodology), "utf8"));

/** Gives the feed `id` its methodology under another name. */
function rename(f: TestFeeds, id: string, name: string): void {
  const methodology = { ...methodologyOf(f, id), name };
  f.set(`${name}.json`, JSON.stringify(methodology));
  Object.assign(f.feeds[id] ?? {}, { methodology: join(f.dir, `${name}.json`) });
}

describe("the methodology names of the feeds", () => {
  async function frozen(feedId: string) {
    const freezes = new MemoryFreezeStore(() => new Date("2026-11-01T00:00:00Z"));
    const change = { feedId, kind: "series", target: STANDARD, frozen: true } as const;
    const record: FreezeRecord = await freezes.record({
      ...change,
      reason: "late upload",
      changedBy: "ops@example.com",
      expectedVersion: 0,
    });
    return { freezes, record };
  }

  it("are not free while a day decided under them is unfinished", async () => {
    const f = feeds();
    const down = Object.assign(Object.create(f.ledger) as typeof f.ledger, {
      createDeclaration: () => Promise.reject(new Error("the ledger is down")),
    });
    const first = await f.start({ ledger: down });
    expect(await first.sweep("coffee")).toBeNull();
    await f.stop();
    rename(f, "coffee", "coffee-0.2");
    rename(f, "tea", "coffee-0.1");
    await expect(f.start()).rejects.toThrow(
      "feed tea: its methodology has the name coffee-0.1, which feed coffee had before",
    );
    // With a name of its own the unfinished day is finished under the old file, which stays readable.
    rename(f, "tea", "tea-0.2");
    const next = await f.start();
    expect((await next.sweep("coffee"))?.snapshots).toHaveLength(3);
    expect((await fetch(`${next.url}/methodology/coffee-0.1`)).status).toBe(200);
  });

  it.each([
    ["with Store.incompleteDates", true],
    ["without it", false],
  ])(
    "are not free while version 0.15 left a day behind later ones, a store %s",
    async (_how, lists) => {
      const f = feeds();
      const memory = new MemoryStore();
      // `storeWith` gives the required methods only.
      const plain = storeWith(memory, {});
      const storageOf = (store: Store) => ({
        storage: { store, reader: MemoryFeedReader.fromStore(memory, "coffee") },
      });
      const parts = (id: string) => (id === "coffee" ? storageOf(lists ? memory : plain) : {});
      // A ledger that does not tell its active declaration: the day is decided and gets no log entry.
      const down = ledgerWith(f.ledger, {
        activeDeclarations: () => Promise.reject(new Error("the ledger is down")),
      });
      expect(await (await f.start({ parts, ledger: down })).sweep("coffee")).toBeNull();
      await f.stop();
      // That version looked at no earlier day, so the next days went past the first.
      rename(f, "coffee", "coffee-0.2");
      Object.assign(f.feeds.coffee ?? {}, { feed_start: "2026-12-02" });
      const refusal =
        "feed tea: its methodology has the name coffee-0.1, which feed coffee had before";
      const { tea } = structuredClone(f.feeds);
      // Also when the feed now starts after that day.
      rename(f, "tea", "coffee-0.1");
      await expect(f.start({ parts })).rejects.toThrow(refusal);
      Object.assign(f.feeds, { tea });
      const past = storeWith(memory, {
        loadSnapshot: async (key) => (key.date === "2026-12-01" ? null : memory.loadSnapshot(key)),
      });
      const second = await f.start({ parts: (id) => (id === "coffee" ? storageOf(past) : {}) });
      expect((await second.sweep("coffee"))?.snapshots).toHaveLength(2);
      await f.stop();
      Object.assign(f.feeds.coffee ?? {}, { feed_start: "2026-12-01" });
      rename(f, "coffee", "coffee-0.3");
      rename(f, "tea", "coffee-0.1");
      await expect(f.start({ parts })).rejects.toThrow(refusal);
      rename(f, "tea", "tea-0.2");
      const next = await f.start({ parts });
      expect((await next.sweep("coffee"))?.snapshots).toMatchObject([{ date: "2026-12-01" }]);
      expect((await fetch(`${next.url}/methodology/coffee-0.1`)).status).toBe(200);
    },
  );

  it.each([
    ["not in the log, nor is the next", { logged: false, drops: false, next: ["fails"] }],
    ["one of two before the log", { logged: false, drops: false, next: ["fails", "runs"] }],
    ["of a series the feed no longer has", { logged: false, drops: true, next: ["runs"] }],
    ["in the log, many entries back", { logged: true, drops: false, next: ["runs"] }],
  ])("are not free while the feed start is after an unfinished day: %s", async (_what, how) => {
    const f = feeds();
    const memory = new MemoryStore();
    const storageOf = (store: Store) => ({
      storage: { store, reader: MemoryFeedReader.fromStore(memory, "coffee") },
    });
    const parts = (id: string) => (id === "coffee" ? storageOf(memory) : {});
    const original = methodologyOf(f, "coffee");
    const [first, second] = original.metrics;
    if (how.drops) {
      f.set("one.json", JSON.stringify({ ...original, metrics: [first] }));
      Object.assign(f.feeds.coffee ?? {}, { methodology: join(f.dir, "one.json") });
    }
    // The first day stops before its log entry, or once it is anchored.
    const down = ledgerWith(f.ledger, {
      activeDeclarations: () => Promise.reject(new Error("the ledger is down")),
    });
    const full = storeWith(memory, {
      saveStep: (key, step, output) =>
        step === "sign"
          ? Promise.reject(new Error("the disk is full"))
          : memory.saveStep(key, step, output),
    });
    f.clock.set("2026-12-02T00:30:00Z");
    const broken = how.logged
      ? await f.start({ parts: (id) => (id === "coffee" ? storageOf(full) : {}) })
      : await f.start({ parts, ledger: down });
    expect(await broken.sweep("coffee")).toBeNull();
    await f.stop();
    expect(await memory.loadLog("coffee")).toHaveLength(how.logged ? 1 : 0);

    // The feed goes on from the next day under another name, once more if that one fails too.
    // Version 0.15 did so in each case: it did not look at the days before the feed start.
    if (how.drops) f.set("one.json", JSON.stringify({ ...original, metrics: [second] }));
    rename(f, "coffee", "coffee-0.2");
    f.clock.set("2026-12-16T00:30:00Z");
    for (const [i, outcome] of how.next.entries()) {
      const from = `2026-12-0${i + 2}`;
      Object.assign(f.feeds.coffee ?? {}, { feed_start: from });
      const past = storeWith(memory, {
        loadSnapshot: async (key) => (key.date < from ? null : memory.loadSnapshot(key)),
      });
      const next = await f.start({
        parts: how.logged ? parts : (id) => (id === "coffee" ? storageOf(past) : {}),
        ledger: outcome === "runs" ? f.ledger : down,
      });
      expect((await next.sweep("coffee"))?.snapshots.length).toBe(
        outcome === "runs" ? 14 - i : undefined,
      );
      await f.stop();
    }

    rename(f, "tea", "coffee-0.1");
    await expect(f.start({ parts })).rejects.toThrow(
      "feed tea: its methodology has the name coffee-0.1, which feed coffee had before",
    );
    rename(f, "tea", "tea-0.2");
    await f.start({ parts });
  });

  it("are not free while a correction decided under them is unfinished", async () => {
    const f = feeds();
    const { metrics } = methodologyOf(f, "coffee");
    const corrections = new MemoryCorrectionQueue(methodologyOf(f, "coffee"), () => f.clock.now());
    const parts = (id: string) => (id === "coffee" ? { corrections } : {});
    f.clock.set("2026-12-20T00:30:00Z");
    expect((await (await f.start({ parts })).sweep("coffee"))?.snapshots.length).toBeGreaterThan(
      10,
    );
    await f.stop();
    // Only the correction is decided under this name, and it gets no entry in the log.
    rename(f, "coffee", "coffee-0.2");
    const down = new Proxy(f.ledger, {
      get: () => () => Promise.reject(new Error("the ledger is down")),
    });
    await corrections.request({
      feedId: "coffee",
      date: "2026-12-02",
      series: metrics.slice(0, 1).map(seriesKey),
      reason: "recount",
      requestedBy: "ops@example.com",
    });
    f.set("coffee-value", "41");
    await (await f.start({ parts, ledger: down })).sweep("coffee");
    expect(await corrections.running()).toMatchObject([{ date: "2026-12-02", revision: 2 }]);
    await f.stop();
    rename(f, "coffee", "coffee-0.3");
    rename(f, "tea", "coffee-0.2");
    await expect(f.start({ parts })).rejects.toThrow(
      "feed tea: its methodology has the name coffee-0.2, which feed coffee had before",
    );
  });

  it("are not free while a correction is anchored and not published, many entries back", async () => {
    const f = feeds();
    const memory = new MemoryStore();
    const { metrics } = methodologyOf(f, "coffee");
    const corrections = new MemoryCorrectionQueue(methodologyOf(f, "coffee"), () => f.clock.now());
    const coffee = (overrides: Partial<Store>, more = {}) => ({
      parts: (id: string) =>
        id === "coffee"
          ? {
              storage: {
                store: storeWith(memory, overrides),
                reader: MemoryFeedReader.fromStore(memory, "coffee"),
              },
              ...more,
            }
          : {},
    });
    expect((await (await f.start(coffee({}))).sweep("coffee"))?.snapshots).toHaveLength(3);
    await f.stop();
    rename(f, "coffee", "coffee-0.2");
    await corrections.request({
      feedId: "coffee",
      date: "2026-12-02",
      series: metrics.slice(0, 1).map(seriesKey),
      reason: "recount",
      requestedBy: "ops@example.com",
    });
    f.set("coffee-value", "41");
    const full = coffee(
      {
        saveStep: (key, step, output) =>
          step === "sign"
            ? Promise.reject(new Error("the disk is full"))
            : memory.saveStep(key, step, output),
      },
      { corrections },
    );
    await (await f.start(full)).sweep("coffee");
    expect(await memory.loadLog("coffee")).toHaveLength(4);
    await f.stop();
    // An earlier version published the days after it, as if it were done, and the request is gone.
    rename(f, "coffee", "coffee-0.3");
    f.clock.set("2026-12-16T00:30:00Z");
    const past = coffee({
      loadSnapshot: async (key) => {
        const state = await memory.loadSnapshot(key);
        const publish = { published_at: "2026-12-04T00:30:00Z" };
        return state && key.revision > 1 ? { ...state, publish } : state;
      },
    });
    expect((await (await f.start(past)).sweep("coffee"))?.snapshots).toHaveLength(12);
    await f.stop();
    rename(f, "tea", "coffee-0.2");
    await expect(f.start(coffee({}))).rejects.toThrow(
      "feed tea: its methodology has the name coffee-0.2, which feed coffee had before",
    );
  });

  it("are not free in a state that kept no methodology files, as before 0.15", async () => {
    const f = feeds();
    await (await f.start()).sweep("coffee");
    await f.stop();
    rmSync(join(f.stateDir, "feeds/coffee/methodologies"), { recursive: true });
    rename(f, "coffee", "coffee-0.2");
    rename(f, "tea", "coffee-0.1");
    await expect(f.start()).rejects.toThrow(
      "feed tea: its methodology has the name coffee-0.1, which feed coffee had before",
    );
  });

  it("are not those an operator freeze gives another feed", async () => {
    const f = feeds();
    const { record } = await frozen("coffee");
    const { name } = effectiveMethodology(methodologyOf(f, "coffee"), [record]);
    rename(f, "tea", name);
    await expect(f.start()).rejects.toThrow(
      `feed coffee: an operator freeze can give its methodology the name ${name}, which feed tea has`,
    );
  });

  it("are not the shortened ones that a freeze gives a feed with a long name", async () => {
    const f = feeds();
    rename(f, "coffee", `coffee-${"x".repeat(113)}`);
    const { record } = await frozen("coffee");
    const { name } = effectiveMethodology(methodologyOf(f, "coffee"), [record]);
    expect(name).toMatch(/^coffee-x{101}\.freeze-[0-9a-f]{12}$/);
    rename(f, "tea", name);
    await expect(f.start()).rejects.toThrow(
      `feed coffee: an operator freeze can give its methodology the name ${name}, which feed tea has`,
    );
  });

  it("are free when a freeze shortens another long name to the same start", async () => {
    const f = feeds();
    for (const id of ["coffee", "tea"]) rename(f, id, `house-${"x".repeat(110)}-${id}`);
    const { freezes } = await frozen("coffee");
    const parts = (id: string) => (id === "coffee" ? { freezes } : {});
    expect((await (await f.start({ parts })).sweep("coffee"))?.snapshots).toHaveLength(3);
    await f.stop();
    await f.start({ parts });
  });

  it("are not free when the file of another feed has the name that a freeze gives", async () => {
    const f = feeds();
    const all = f.feeds;
    for (const id of ["coffee", "tea"]) rename(f, id, `house-${"x".repeat(110)}-${id}`);
    const { record } = await frozen("coffee");
    const { name } = effectiveMethodology(methodologyOf(f, "coffee"), [record]);
    // Tea has had a file of which a freeze makes a name of that form too, and publishes under the name itself.
    f.feeds = { tea: all.tea ?? {} };
    await f.start();
    await f.stop();
    rename(f, "tea", name);
    const refusal = `feed coffee: an operator freeze can give its methodology the name ${name}, which feed tea has`;
    f.feeds = all;
    await expect(f.start()).rejects.toThrow(refusal);
    f.feeds = { tea: all.tea ?? {} };
    expect((await (await f.start()).sweep("tea"))?.snapshots).not.toEqual([]);
    await f.stop();
    rename(f, "tea", "tea-0.3");
    f.feeds = all;
    await expect(f.start()).rejects.toThrow(refusal);
  });

  it.each([
    ["short", "coffee-0.1", "coffee-0.2"],
    ["long", `house-${"x".repeat(110)}-1`, `house-${"x".repeat(110)}-2`],
  ])(
    "are not those of which another feed only published a freeze: %s",
    async (_what, name, later) => {
      const f = feeds();
      rename(f, "coffee", name);
      const { freezes, record } = await frozen("coffee");
      const parts = (id: string) => (id === "coffee" ? { freezes } : {});
      const first = await f.start({ parts });
      expect((await first.sweep("coffee"))?.snapshots).toHaveLength(3);
      await f.stop();
      rename(f, "coffee", later);
      rename(f, "tea", name);
      const { name: taken } = effectiveMethodology({ ...methodologyOf(f, "coffee"), name }, [
        record,
      ]);
      await expect(f.start({ parts })).rejects.toThrow(
        `feed tea: an operator freeze can give its methodology the name ${taken}, which feed coffee has`,
      );
    },
  );

  it("cannot be shared by two feeds that each published under one before", async () => {
    const f = feeds();
    const all = f.feeds;
    for (const id of ["coffee", "tea"]) {
      f.feeds = { [id]: all[id] ?? {} };
      rename(f, id, "house-0.1");
      expect((await (await f.start()).sweep(id))?.snapshots).not.toEqual([]);
      await f.stop();
      rename(f, id, `${id}-0.2`);
    }
    f.feeds = all;
    await expect(f.start()).rejects.toThrow(
      "feed coffee: items of it and of feed tea both cite the methodology name house-0.1;",
    );
  });

  it("cannot be shared by two feeds that each published only a freeze of one", async () => {
    const f = feeds();
    const all = f.feeds;
    // Tea with the series of coffee, so that a freeze of it adds the same to the name.
    const { metrics } = methodologyOf(f, "coffee");
    f.set("tea.json", JSON.stringify({ ...methodologyOf(f, "tea"), metrics }));
    Object.assign(all.tea ?? {}, { methodology: join(f.dir, "tea.json") });
    const stores = {
      coffee: (await frozen("coffee")).freezes,
      tea: (await frozen("tea")).freezes,
    };
    const parts = (id: string) => ({ freezes: stores[id as keyof typeof stores] });
    for (const id of ["coffee", "tea"]) {
      f.feeds = { [id]: all[id] ?? {} };
      rename(f, id, "house-0.1");
      expect((await (await f.start({ parts })).sweep(id))?.snapshots).not.toEqual([]);
      await f.stop();
      rename(f, id, `${id}-0.2`);
    }
    f.feeds = all;
    await expect(f.start({ parts })).rejects.toThrow(
      /items of it and of feed tea both cite the methodology name house-0\.1\.freeze-[0-9a-f]{12};/,
    );
  });

  it("are free when another feed had one and decided nothing under it, also after a freeze", async () => {
    const f = feeds();
    const all = f.feeds;
    rename(f, "tea", "coffee-0.1");
    f.feeds = { tea: all.tea ?? {} };
    await f.start();
    await f.stop();
    rename(f, "tea", "tea-0.2");
    f.feeds = all;
    const { freezes } = await frozen("tea");
    const parts = (id: string) => (id === "tea" ? { freezes } : {});
    const service = await f.start({ parts });
    for (const id of ["coffee", "tea"])
      expect((await service.sweep(id))?.snapshots).not.toEqual([]);
    await f.stop();
    await f.start({ parts });
  });

  it("are free again after a start with a mistaken file was refused", async () => {
    const f = feeds();
    const right = structuredClone(f.feeds);
    const { freezes } = await frozen("tea");
    const parts = (id: string) => (id === "tea" ? { freezes } : {});
    const service = await f.start({ parts });
    for (const id of ["coffee", "tea"]) await service.sweep(id);
    await f.stop();
    rename(f, "coffee", "coffee-0.2");
    rename(f, "tea", "coffee-0.1");
    await expect(f.start({ parts })).rejects.toThrow("which feed coffee had before");
    f.feeds = right;
    await f.start({ parts });
  });
});

describe("a storage that does not answer at a start", () => {
  it.each([
    ["reader", "latestPublication", "first"],
    // The one for discovery of all feeds: no feed is known then.
    ["reader", "latestPublication", "last"],
    ["reader", "keyFirstUse", "first"],
    ["store", "loadLog", "first"],
    ["store", "incompleteDates", "first"],
  ] as const)("in %s.%s, the %s call, is in the log until it does", async (part, method, which) => {
    const f = feeds();
    const store = new MemoryStore();
    const reader = MemoryFeedReader.fromStore(store, "tea");
    const parts = (id: string) => (id === "tea" ? { storage: { store, reader } } : {});
    await (await f.start({ parts })).sweep("tea");
    await f.stop();
    let answer = (_: unknown): void => {};
    const waiting = new Promise<never>((done) => {
      answer = done as typeof answer;
    });
    const target = (part === "store" ? store : reader) as unknown as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;
    const real = (target[method] as (typeof target)[string]).bind(target);
    let calls = 0;
    target[method] = (...args) => {
      calls += 1;
      return real(...args);
    };
    await f.start({ parts });
    await f.stop();
    let left = which === "first" ? 1 : calls;
    target[method] = (...args) => {
      left -= 1;
      return left <= 0 ? waiting.then(() => real(...args)) : real(...args);
    };
    f.log.lines.length = 0;
    const { setTimeout: realTimeout } = globalThis;
    const waits = () => f.log.lines.filter(({ message }) => message.startsWith("cadf start still"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const start = f.start({ parts });
      while (waits().length < 3) {
        await vi.advanceTimersByTimeAsync(5_000);
        await new Promise((done) => realTimeout(done, 5));
      }
      expect(waits()).toEqual(
        [60, 120, 180].map((seconds) =>
          expect.objectContaining({
            data: which === "first" ? { feedId: "tea", seconds } : { seconds },
          }),
        ),
      );
      answer(null);
      await start;
    } finally {
      vi.useRealTimers();
    }
  });
});

it("tells at once that a feed cannot start while the storage of another does not answer", async () => {
  const f = feeds();
  f.set("keys.json", "{");
  Object.assign(f.feeds.coffee ?? {}, { retired_keys: "keys.json" });
  const store = new MemoryStore();
  const reader = MemoryFeedReader.fromStore(store, "tea");
  let answer = (_: Map<string, string>): void => {};
  vi.spyOn(reader, "keyFirstUse").mockReturnValue(
    new Promise((done) => {
      answer = done;
    }),
  );
  const start = f.start({ parts: (id) => (id === "tea" ? { storage: { store, reader } } : {}) });
  const refused = expect(start).rejects.toThrow(/^feed coffee: .*keys\.json/);
  await vi.waitFor(() =>
    expect(f.log.lines).toContainEqual({
      level: "error",
      message: "cadf feed cannot start, so none will",
      data: { feedId: "coffee", error: "Error" },
    }),
  );
  answer(new Map());
  await refused;
});

describe("the snapshots read at a start", () => {
  /** The storage of `feedId`, which counts what is read of it. */
  function counted(feedId: string) {
    const store = new MemoryStore();
    const reads = { dates: [] as string[], missing: 0, now: 0, most: 0 };
    const loadSnapshot: typeof store.loadSnapshot = async (key) => {
      reads.dates.push(key.date);
      reads.most = Math.max(reads.most, ++reads.now);
      await new Promise((done) => setTimeout(done, 1));
      reads.now--;
      const state = await store.loadSnapshot(key);
      if (!state) reads.missing++;
      return state;
    };
    const slow = Object.assign(Object.create(store) as MemoryStore, { loadSnapshot });
    const reset = () => Object.assign(reads, { dates: [], missing: 0, most: 0 });
    const reader = MemoryFeedReader.fromStore(slow, feedId);
    return { storage: { store: slow, reader }, reads, reset };
  }

  /** Coffee and tea with 40 days each, stopped. */
  async function published() {
    const f = feeds();
    const all = { coffee: counted("coffee"), tea: counted("tea") };
    const parts = (id: string) => ({ storage: all[id as keyof typeof all].storage });
    f.clock.set("2027-01-10T00:30:00Z");
    const service = await f.start({ parts });
    for (const id of ["coffee", "tea"])
      expect((await service.sweep(id))?.snapshots.length).toBeGreaterThanOrEqual(39);
    await f.stop();
    for (const { reset } of Object.values(all)) reset();
    return { f, parts, ...all };
  }

  it("are few when the state keeps the methodologies they were decided under", async () => {
    const { f, parts, coffee, tea } = await published();
    await f.start({ parts });
    for (const { reads } of [coffee, tea]) {
      expect(new Set(reads.dates).size).toBeLessThanOrEqual(10);
      // One: the check of the units asks for a correction of the last release.
      expect(reads.missing).toBeLessThanOrEqual(1);
    }
  });

  it("are none for the names when all is published, as with one feed", async () => {
    const { f, parts, coffee } = await published();
    await f.start({ parts });
    const withBoth = coffee.reads.dates.length;
    await f.stop();
    coffee.reset();
    f.feeds = { coffee: f.feeds.coffee ?? {} };
    await f.start({ parts });
    // What is left is the check of the signing keys.
    expect(coffee.reads.dates).toHaveLength(withBoth);
    expect(new Set(coffee.reads.dates).size).toBeLessThanOrEqual(10);
  });

  it("are more, a few at once, for a name that nothing else tells", async () => {
    const f = feeds();
    const { storage, reads, reset } = counted("coffee");
    const parts = (id: string) => (id === "coffee" ? { storage } : {});
    for (const [name, now] of [
      ["coffee-0.1", "2026-12-06T00:30:00Z"],
      ["coffee-0.2", "2027-01-10T00:30:00Z"],
    ] as const) {
      rename(f, "coffee", name);
      f.clock.set(now);
      expect((await (await f.start({ parts })).sweep("coffee"))?.snapshots).not.toEqual([]);
      await f.stop();
    }
    // As of version 0.14, which kept no methodology files.
    rmSync(join(f.stateDir, "feeds/coffee/methodologies"), { recursive: true });
    rename(f, "coffee", "coffee-0.3");
    rename(f, "tea", "coffee-0.1");
    reset();
    await expect(f.start({ parts })).rejects.toThrow(
      "feed tea: its methodology has the name coffee-0.1, which feed coffee had before",
    );
    expect(new Set(reads.dates).size).toBeGreaterThan(30);
    expect(reads.missing).toBeLessThanOrEqual(1);
    expect(reads.most).toBeGreaterThan(1);
    expect(reads.most).toBeLessThanOrEqual(10);
  });
});

describe("a feed whose storage fails or does not answer", () => {
  /** Tea with a storage of the host's, whose reader answers as `mode` says. */
  function ownStorage() {
    const store = new MemoryStore();
    const inner = MemoryFeedReader.fromStore(store, "tea");
    const state: { mode: "ok" | "fails" | "hangs" } = { mode: "ok" };
    const answersAgain = () => vi.waitFor(() => expect(state.mode).not.toBe("hangs"), 60_000);
    const guarded = <A extends unknown[], T>(call: (...args: A) => Promise<T>) => {
      return (...args: A): Promise<T> => {
        if (state.mode === "fails") return Promise.reject(new Error("no database at Acme"));
        return state.mode === "hangs" ? answersAgain().then(() => call(...args)) : call(...args);
      };
    };
    const reader: PublicFeedReader = {
      itemsAfter: guarded((...a) => inner.itemsAfter(...a)),
      newestSnapshotStart: guarded((...a) => inner.newestSnapshotStart(...a)),
      latestPublication: guarded((...a) => inner.latestPublication(...a)),
      snapshotsOn: guarded((...a) => inner.snapshotsOn(...a)),
      keyFirstUse: guarded((...a) => inner.keyFirstUse(...a)),
      methodologyHashes: guarded((...a) => inner.methodologyHashes(...a)),
      feedLog: guarded((...a) => inner.feedLog(...a)),
    };
    return { state, storage: { store, reader } };
  }

  it.each(["fails", "hangs"] as const)("which %s, stays in discovery and /status", async (mode) => {
    const f = feeds();
    const { state, storage } = ownStorage();
    const service = await f.start({ parts: (id) => (id === "tea" ? { storage } : {}) });
    const get = async (path: string) => {
      const res = await fetch(service.url + path, { signal: AbortSignal.timeout(8_000) });
      return { status: res.status, body: await res.text() };
    };
    const DISCOVERY = "/.well-known/canton-asset-feed.json";
    for (const id of ["coffee", "tea"]) await service.sweep(id);
    const before = await get(DISCOVERY);
    const [, tea] = (await statusAt(service.url)).feeds;
    expect(tea).toMatchObject({ newest_published: "2026-12-03", days_behind: 0 });

    state.mode = mode;
    const error = mode === "fails" ? "Error" : "StorageTimeoutError";
    f.clock.set("2026-12-05T00:30:00Z");
    await service.sweep("coffee");
    expect(await get(DISCOVERY)).toEqual(before);
    const { signing_keys: keys } = JSON.parse(before.body) as DiscoveryDocument;
    expect(keys).toHaveLength(2);
    for (const { key_id } of keys) expect((await get(`/keys/${key_id}`)).status).toBe(200);
    const status = await get("/status");
    expect(JSON.parse(status.body)).toMatchObject({
      feeds: [
        { feed_id: "coffee", newest_published: "2026-12-04", days_behind: 0 },
        { feed_id: "tea", newest_published: "2026-12-03", days_behind: 1 },
      ],
    });
    expect((await get("/methodology/coffee-0.1")).status).toBe(200);
    for (const message of [
      "cadf discovery repeats what the storage said last",
      "cadf status repeats what the storage said last, if anything",
    ])
      expect(f.log.lines).toContainEqual({
        level: "warn",
        message,
        data: { feedId: "tea", error },
      });
    expect(JSON.stringify(f.log.lines)).not.toContain("Acme");

    // Once it answers, so does what it says now.
    state.mode = "ok";
    await service.sweep("tea");
    expect((await statusAt(service.url)).feeds[1]).toMatchObject({
      newest_published: "2026-12-04",
      days_behind: 0,
    });
  });

  it.each(["fails", "hangs"] as const)(
    "which %s only for /status, does not hold up a start",
    async (mode) => {
      const f = feeds();
      const { storage } = ownStorage();
      const newestSnapshotStart = (): Promise<never> =>
        mode === "fails" ? Promise.reject(new Error("no database at Acme")) : new Promise(() => {});
      // Frozen, as a host's reader may be.
      const reader = Object.freeze({ ...storage.reader, newestSnapshotStart });
      const own = { storage: { ...storage, reader } };
      const before = performance.now();
      const service = await f.start({ parts: (id) => (id === "tea" ? own : {}) });
      expect(performance.now() - before).toBeLessThan(1_900);
      await service.sweep("coffee");
      expect((await statusAt(service.url)).feeds).toMatchObject([
        { feed_id: "coffee", newest_published: "2026-12-03", days_behind: 0 },
        { feed_id: "tea", newest_published: null, days_behind: 2 },
      ]);
      expect(f.log.lines).toContainEqual({
        level: "warn",
        message: "cadf status repeats what the storage said last, if anything",
        data: { feedId: "tea", error: mode === "fails" ? "Error" : "StorageTimeoutError" },
      });
    },
  );
});

describe("a sources factory", () => {
  /** A module that counts what its factory opened, and whose `close` ends only the last one. */
  const pools = (name: string) => `
import { appendFileSync, existsSync } from "node:fs";
const at = (suffix) => new URL("./${name}-" + suffix, import.meta.url);
let pool = null;
export const sources = async () => {
  const id = Math.random().toString(36).slice(2);
  appendFileSync(at("log"), "call\\n");
  while (existsSync(at("slow"))) await new Promise((done) => setTimeout(done, 5));
  pool = id;
  appendFileSync(at("log"), "open " + id + "\\n");
  if (existsSync(at("down"))) throw new Error("no database at Acme");
  return { stock: { kinds: ["point"], compute: () => {} } };
};
export const close = async () => {
  while (existsSync(at("stuck"))) await new Promise((done) => setTimeout(done, 5));
  appendFileSync(at("log"), "close " + pool + "\\n");
};
`;
  let made = 0;
  async function module(...marks: string[]) {
    const f = feeds();
    const name = `pool${made++}`;
    f.set(`${name}.mjs`, pools(name));
    for (const mark of marks) f.set(`${name}-${mark}`);
    const file = join(f.dir, `${name}.mjs`);
    const sources = reopenedSources(file, await loadModule(file), {}, async (close) => {
      const closed = close();
      // As the service: it does not wait for one that hangs.
      if (!marks.includes("stuck")) await closed;
    });
    const log = join(f.dir, `${name}-log`);
    return {
      sources,
      unset: (mark: string) => f.unset(`${name}-${mark}`),
      /** The words of the log, each pool by its number. */
      log(): string[] {
        const ids: string[] = [];
        const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
        return lines.map((line) => {
          const [word, id] = line.split(" ") as [string, string?];
          if (id === undefined) return word;
          if (!ids.includes(id)) ids.push(id);
          return `${word} ${ids.indexOf(id) + 1}`;
        });
      },
    };
  }

  it("that failed is cleaned up after before it is called again, once for all who asked", async () => {
    const m = await module("down");
    const failed = await Promise.allSettled([m.sources.open(), m.sources.open()]);
    expect(failed.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(m.log()).toEqual(["call", "open 1", "close 1"]);
    m.unset("down");
    await Promise.all([m.sources.open(), m.sources.open()]);
    await m.sources.close();
    expect(m.log().slice(3)).toEqual(["call", "open 2", "close 2"]);
  });

  it("that still runs at the stop is waited for, and then cleaned up after", async () => {
    const m = await module("slow");
    const opened = m.sources.open();
    await until(() => m.log().length > 0);
    const closed = m.sources.close();
    await new Promise((done) => setTimeout(done, 50));
    expect(m.log()).toEqual(["call"]);
    m.unset("slow");
    await Promise.all([opened, closed]);
    expect(m.log()).toEqual(["call", "open 1", "close 1"]);
    // A run that was given up at the stop may still ask.
    await expect(m.sources.open()).rejects.toThrow("are not available");
    expect(m.log()).toHaveLength(3);
  });

  it("is not called again before the cleanup of its failed call ended, however long", async () => {
    const m = await module("down", "stuck");
    await expect(m.sources.open()).rejects.toThrow("are not available");
    m.unset("down");
    // Asked meanwhile, it fails at once.
    await expect(m.sources.open()).rejects.toThrow("are not available");
    expect(m.log()).toEqual(["call", "open 1"]);
    m.unset("stuck");
    await until(() => m.log().length > 2);
    await m.sources.open();
    // The late cleanup ended what the failed call opened, and not what is in use.
    expect(m.log()).toEqual(["call", "open 1", "close 1", "call", "open 2"]);
    await m.sources.close();
  });

  it("whose cleanup still runs at the stop is waited for", async () => {
    const m = await module("down", "stuck");
    await expect(m.sources.open()).rejects.toThrow("are not available");
    let closed = false;
    const closing = m.sources.close().then(() => {
      closed = true;
    });
    await new Promise((done) => setTimeout(done, 30));
    expect(closed).toBe(false);
    m.unset("stuck");
    await closing;
    expect(m.log()).toEqual(["call", "open 1", "close 1"]);
  });

  it("whose cleanup never ends is not called again, and holds up no run and no stop", async () => {
    const f = feeds();
    f.set("tea.mjs", pools("tea"));
    f.set("tea-down");
    f.set("tea-stuck");
    Object.assign(f.feeds.tea ?? {}, { source_timeout_seconds: 0 });
    const service = await f.start({ shutdownWaitMs: 100 });
    f.unset("tea-down");
    const before = performance.now();
    for (let i = 0; i < 3; i++) expect(await service.sweep("tea")).toBeNull();
    expect((await service.sweep("coffee"))?.snapshots).toHaveLength(3);
    expect(readFileSync(join(f.dir, "tea-log"), "utf8").match(/call/g)).toHaveLength(1);
    await f.stop();
    expect(performance.now() - before).toBeLessThan(4_000);
    for (const message of [
      "cadf sources module still closes after a failed call; its factory is not called before that ends",
      "cadf stopped before the sources module had closed",
    ])
      expect(f.log.lines).toContainEqual({ level: "warn", message, data: { feedId: "tea" } });
    f.unset("tea-stuck");
  });
});
