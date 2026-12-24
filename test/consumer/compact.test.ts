/**
 * `ItemStore.compact`: a reader that drops old values takes the same decisions
 * as one that keeps them all. Two readers get the same input, one of them
 * compacted at random moments and restored from its JSON, and are compared
 * after every step. The input comes from a seeded generator, so a failure
 * repeats.
 */
import { describe, expect, it } from "vitest";
import {
  type CadfItem,
  discover,
  type FollowedFeed,
  type FollowState,
  followFeed,
  ItemStore,
  type ItemStoreState,
  itemSeriesKey,
  latestBySeries,
  type PollState,
  type StoredItem,
  type SyncResult,
  selectFeed,
  syncFeed,
} from "../../src/consumer/index.js";
import { sha256Hex, utf8 } from "../../src/core/index.js";
import { createTestFeed } from "../../src/testing/index.js";
import { hideItems, hostOf, newMethodology } from "../helpers/host.js";
import { addDays } from "../helpers/time.js";

const METRIC = "example.com/issuers_count";

/** A generator of the numbers in [0, 1) that `seed` fixes (mulberry32). */
function randomOf(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (p: number) => next() < p,
    /** A whole number from 0 to n - 1. */
    below: (n: number) => Math.floor(next() * n),
    pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T,
  };
}
type Random = ReturnType<typeof randomOf>;

const json = <T>(value: unknown): T => JSON.parse(JSON.stringify(value)) as T;
const idsOf = (items: readonly CadfItem[]) => items.map((i) => i.item_id);
const reload = (store: ItemStore) => ItemStore.fromJSON(json<ItemStoreState>(store.toJSON()));

const copyText = (c: StoredItem) => `${c.itemId} ${sha256Hex(utf8(c.canonical ?? ""))}`;

/** What must be the same in a compacted store as in the full one. */
function decisions(store: ItemStore) {
  return {
    effective: [...store.effectiveIds()].sort(),
    conflicts: [...store.conflicts()].sort(),
    size: store.size,
    pending: store.pending().map(copyText).sort(),
    rejected: store.rejected().map(copyText).sort(),
    unconfirmed: store.unconfirmedSupersessions(),
    keys: store.keys(),
  };
}

/** The effective items of `full` that `small` did not drop, each the same. */
function expectSameValues(full: ItemStore, small: ItemStore) {
  const dropped = new Set(small.compactedIds());
  const kept = full.items().filter((i) => !dropped.has(i.item_id));
  const byId = (a: CadfItem, b: CadfItem) => (a.item_id < b.item_id ? -1 : 1);
  expect(small.items().sort(byId)).toEqual(kept.sort(byId));
}

/** Signed-looking items of two points and two flows, as a publisher would release them. */
async function publisherOf(random: Random) {
  const test = await createTestFeed({ snapshots: 1 });
  const base = test.items().find((i) => i.metric === METRIC) as CadfItem;
  let day = 0;
  let now = Date.parse("2027-01-01T01:00:00Z");
  const instant = () => {
    now += 60_000;
    return new Date(now).toISOString().replace(".000", "");
  };
  const all: CadfItem[] = [];
  const last = new Map<string, CadfItem>();
  const make = (metric: string, asOf: string, over: Partial<CadfItem>): CadfItem => ({
    ...structuredClone(base),
    metric,
    as_of: asOf,
    item_id: `${base.feed_id}:${metric}:all:${asOf}`,
    value: String(random.below(1e6)),
    release: { ...base.release, value_as_of: asOf, released_at: instant() },
    ...over,
  });
  const publish = () => {
    const asOf = addDays("2027-01-02T00:00:00Z", day++);
    const items = ["example.com/a_count", "example.com/b_count"].map((m) => make(m, asOf, {}));
    for (const metric of ["example.com/c_created", "example.com/d_created"]) {
      const held = last.get(metric);
      const { value, release, period_start, period_end } = held ?? {};
      if (held && value && release && period_start && period_end && random.chance(0.6))
        items.push(make(metric, asOf, { value, release, period_start, period_end }));
      else {
        const start = period_end ?? "2026-12-01T00:00:00Z";
        const end = asOf;
        const item = make(metric, asOf, { period_start: start, period_end: end });
        last.set(metric, item);
        items.push(item);
      }
    }
    all.push(...items);
    return items;
  };
  /** The next revision of a random released item; a hold is never corrected. */
  const correct = () => {
    const releases = all.filter((i) => i.period_end === undefined || i.period_end === i.as_of);
    const { item_id } = random.pick(releases);
    const baseId = item_id.replace(/:r\d+$/, "");
    const revisions = all.filter((i) => i.item_id.replace(/:r\d+$/, "") === baseId);
    const previous = revisions.at(-1) as CadfItem;
    const item: CadfItem = {
      ...structuredClone(previous),
      item_id: `${baseId}:r${revisions.length + 1}`,
      replaces: previous.item_id,
      value: String(random.below(1e6)),
      release: { ...previous.release, released_at: instant() },
    };
    all.push(item);
    const now_ = last.get(item.metric);
    if (now_ && now_.period_end === item.period_end) last.set(item.metric, item);
    return item;
  };
  const { keys } = await discover(test.baseUrl, { fetch: test.fetch });
  /** Records the key, by the one item here whose signature is real. */
  const recordKey = (store: ItemStore) => {
    store.add(base, { status: "verified" });
    store.recordKeys(keys, new Set([test.feedId]));
    expect(store.keys()).toHaveLength(1);
  };
  return { all, publish, correct, recordKey };
}

describe("a compacted store decides as a full one", () => {
  for (const conflicting of [false, true])
    it(`over random input${conflicting ? ", with ids signed twice" : ""}`, async () => {
      let dropped = 0;
      let retired = 0;
      for (let seed = 1; seed <= 3; seed++) {
        const random = randomOf(seed + (conflicting ? 100 : 0));
        const publisher = await publisherOf(random);
        const full = new ItemStore();
        let small = new ItemStore();
        for (const s of [full, small]) publisher.recordKey(s);
        const waiting: CadfItem[] = [];
        const add = (item: CadfItem, status: "verified" | "pending" | "rejected") => {
          const before = small.effectiveIds();
          const results = [full, small].map((s) => s.add(item, { status, signed: true }));
          expect(results[1], `seed ${seed}`).toEqual(results[0]);
          const after = small.effectiveIds();
          for (const id of small.compactedIds()) if (before.has(id) && !after.has(id)) retired++;
        };
        for (let step = 0; step < 50; step++) {
          for (const item of publisher.publish()) {
            // Some wait for a check, and pass it days later.
            const late = random.chance(0.05);
            if (late) waiting.push(item);
            add(item, late ? "pending" : "verified");
          }
          if (random.chance(0.4)) {
            const item = publisher.correct();
            add(item, "verified");
            const listed = [{ item_id: item.replaces ?? "", replaced_by: item.item_id }];
            for (const s of [full, small]) s.addSupersessions(listed);
          }
          if (waiting.length > 0 && random.chance(0.3))
            add(waiting.shift() as CadfItem, "verified");
          // The same bytes again, and other bytes that prove nothing.
          const again = random.pick(publisher.all);
          if (!waiting.includes(again)) add(again, "verified");
          if (random.chance(0.2)) add({ ...again, value: "0.5" }, "rejected");
          if (conflicting && random.chance(0.1)) add({ ...again, value: "0.25" }, "verified");
          if (random.chance(0.2)) {
            dropped += small.compact({ keepDays: 1 + random.below(10) });
            small = reload(small);
          }
          expect(decisions(small), `seed ${seed}, step ${step}`).toEqual(decisions(full));
          expectSameValues(full, small);
          const gone = new Set(small.compactedIds());
          const newest = latestBySeries(full.items());
          const expected = newest.filter((i) => !gone.has(i.item_id));
          // Only when every kept value of a series is in conflict does an older one count.
          if (!conflicting) expect(expected).toEqual(newest);
          const series = new Set(expected.map(itemSeriesKey));
          const actual = latestBySeries(small.items()).filter((i) => series.has(itemSeriesKey(i)));
          expect(actual, `seed ${seed}, step ${step}`).toEqual(expected);
        }
      }
      expect(dropped).toBeGreaterThan(500);
      expect(retired).toBeGreaterThan(10);
    });
});

describe("a compacted reader", () => {
  const outcome = (result: SyncResult, feed: FollowedFeed) => ({
    ...Object.fromEntries(
      (["ok", "blocked", "pending", "rejected", "conflicted", "stale", "complete"] as const).map(
        (k) => [k, result[k]],
      ),
    ),
    state: result.state,
    heads: result.heads.map((h) => [h.size, h.root]),
    newlyEffective: result.newlyEffective,
    noLongerEffective: [...result.noLongerEffective].sort(),
    recovered: result.recovered.map((i) => i.verification.itemId),
    unserved: result.unserved,
    latest: feed.latest(),
    ...decisions(feed.store),
  });

  it("follows a host that hides, alters and delays as a full one does", async () => {
    let dropped = 0;
    const seen = { recovered: 0, blocked: 0, pending: 0, retired: 0 };
    for (let seed = 1; seed <= 2; seed++) {
      const random = randomOf(seed);
      const test = await createTestFeed({ snapshots: 3 });
      const host = hostOf(test);
      const methodology = newMethodology(test);
      const options = { fetch: host.fetch, retries: 0 };
      const full = followFeed(host.baseUrl, options);
      let small = followFeed(host.baseUrl, options);
      for (let round = 0; round < 12; round++) {
        for (let i = random.below(3); i > 0; i--) await test.publish();
        if (random.chance(0.6)) {
          const asOfs = [...new Set(test.items().map((i) => i.as_of))];
          await test.correct(random.pick(asOfs), METRIC, String(random.below(1000)));
        }
        // This round's host: what its pages leave out, what its archive alters, what is down.
        const hidden = new Set(idsOf(test.items()).filter(() => random.chance(0.05)));
        const altered = new Set(idsOf(test.items()).filter(() => random.chance(0.02)));
        methodology.down.clear();
        if (random.chance(0.2)) methodology.down.add("new");
        const down = random.chance(0.15);
        host.answer = (path) =>
          down && path.includes("/archive/")
            ? new Response("", { status: 503 })
            : methodology.serve(path);
        host.edit = (path, doc) => {
          if (path.includes("/feed.json"))
            doc.items = (doc.items as CadfItem[]).filter((i) => !hidden.has(i.item_id));
          if (!path.includes("/archive/")) return;
          for (const s of doc.snapshots as { items: CadfItem[] }[])
            for (const { item_id, signature } of s.items)
              if (altered.has(item_id) && signature) signature.sig = `A${signature.sig.slice(1)}`;
        };
        const results = [await full.sync(), await small.sync()] as [SyncResult, SyncResult];
        const where = `seed ${seed}, round ${round}`;
        expect(outcome(results[1], small), where).toEqual(outcome(results[0], full));
        expectSameValues(full.store, small.store);
        seen.recovered += results[0].recovered.length;
        seen.blocked += results[0].blocked.length;
        seen.pending += results[0].pending;
        const gone = new Set(small.store.compactedIds());
        seen.retired += results[1].noLongerEffective.filter((id) => gone.has(id)).length;
        if (random.chance(0.6)) {
          dropped += small.store.compact({ keepDays: 1 + random.below(3) });
          small = followFeed(host.baseUrl, {
            ...options,
            state: json<FollowState>(small.toJSON()),
          });
        }
      }
    }
    expect(dropped).toBeGreaterThan(100);
    // The rounds covered what they are for.
    for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(0);
  });
});

describe("compact", () => {
  async function storeOf(snapshots: number) {
    const test = await createTestFeed({ snapshots });
    const feed = followFeed(test.baseUrl, { fetch: test.fetch });
    await feed.sync();
    return { test, feed };
  }

  it("keeps the newest days in full and an id and a hash of each older item", async () => {
    const { feed } = await storeOf(10);
    const { store } = feed;
    const before = store.items();
    const size = JSON.stringify(store.toJSON()).length;
    expect(store.toJSON().compacted).toBeUndefined();
    expect(store.compact({ keepDays: 3 })).toBeGreaterThan(30);
    // The newest three of the ten days from 2027-01-01T00:00:00Z, the newest older value of each series, and the first item.
    const recent = before.filter((i) => i.as_of >= "2027-01-08T00:00:00Z");
    expect(store.items()).toEqual(expect.arrayContaining(recent));
    expect(store.items()).toHaveLength(recent.length + 7);
    expect([...store.effectiveIds()].sort()).toEqual(idsOf(before).sort());
    expect(JSON.stringify(store.toJSON()).length).toBeLessThan(size * 0.6);
    expect(store.toJSON().compacted?.[0]).toMatchObject({
      sha256: expect.stringMatching(/^\w{64}$/),
    });
    expect(store.compact({ keepDays: 3 })).toBe(0);
  });

  it("keeps everything when keepDays goes back further than any date", async () => {
    const { feed } = await storeOf(3);
    const before = feed.store.toJSON();
    for (const keepDays of [1e6, 2 ** 31 - 1, Number.MAX_SAFE_INTEGER, 1e300])
      expect(feed.store.compact({ keepDays })).toBe(0);
    expect(feed.store.toJSON()).toEqual(before);
  });

  it("is safe between the syncs of an unfinished read, and asks for nothing twice", async () => {
    const test = await createTestFeed({ snapshots: 8 });
    const read = async (compact: boolean) => {
      const { baseUrl, fetch, log } = hostOf(test);
      const paged = (url: string, init?: RequestInit) =>
        fetch(url.includes("since=") ? `${url}&limit=6` : url, init);
      const feed = followFeed(baseUrl, { fetch: paged, maxPages: 1 });
      let result = await feed.sync();
      while (!result.complete) {
        if (compact) feed.store.compact({ keepDays: 1 });
        result = await feed.sync();
        expect(result).toMatchObject({ ok: true, unserved: [], recovered: [], rejected: 0 });
      }
      expect([...feed.store.effectiveIds()].sort()).toEqual(idsOf(test.items()).sort());
      return log;
    };
    expect(await read(true)).toEqual(await read(false));
  });

  it("reads no archive again for dropped items while the pages leave out a correction", async () => {
    const read = async (compact: boolean) => {
      const test = await createTestFeed({ snapshots: 3 });
      const host = hostOf(test);
      const paged = (url: string, init?: RequestInit) =>
        host.fetch(url.includes("since=") ? `${url}&limit=12` : url, init);
      const options = { fetch: paged, maxPages: 1, retries: 0 };
      let feed = followFeed(host.baseUrl, options);
      while (!(await feed.sync()).complete);
      const [hidden] = await test.correct("2027-01-01T00:00:00Z", METRIC, "99");
      for (let i = 0; i < 10; i++) await test.publish();
      host.edit = hideItems((id) => id === hidden?.item_id);
      let result = await feed.sync();
      let archives: string[] = [];
      // A day that was read and accepted some syncs before the last.
      host.answer = (path) =>
        path.endsWith("/archive/2027-01-05T00:00:00Z") && idsOf(feed.store.items()).some(isLate)
          ? new Response("", { status: 503 })
          : undefined;
      while (!result.complete) {
        if (compact) feed.store.compact({ keepDays: 1 });
        const state = json<FollowState>(feed.toJSON());
        feed = followFeed(host.baseUrl, { ...options, state });
        host.log.length = 0;
        result = await feed.sync();
        archives = host.log.filter((path) => path.includes("/archive/"));
      }
      expect(result).toMatchObject({ ok: true, blocked: [], unserved: [hidden?.item_id] });
      return archives;
    };
    const isLate = (id: string) => id.endsWith("2027-01-07T00:00:00Z");
    expect(await read(true)).toEqual(await read(false));
  });

  it("keeps every item of a signing key that is not recorded yet, for its own feed", async () => {
    const test = await createTestFeed({ snapshots: 8 });
    const listed = (await discover(test.baseUrl, { fetch: test.fetch })).keys;
    const [key] = listed.values();
    if (!key) throw new Error("expected a key");
    const store = new ItemStore();
    const isNew = (i: CadfItem) => i.as_of >= "2027-01-04T00:00:00Z";
    for (const i of test.items()) {
      const signature = i.signature && { ...i.signature, key_id: isNew(i) ? "new" : key.key_id };
      expect(store.add({ ...i, signature }, { status: "verified" }).outcome).toBe("added");
    }
    const recent = idsOf(test.items().filter(isNew));
    const held = () => store.verified().map((c) => c.itemId);
    const record = (keyId: string, feedId: string) =>
      store.recordKeys(new Map([[keyId, { ...key, key_id: keyId }]]), new Set([feedId]));
    record(key.key_id, test.feedId);
    record("new", "another-feed");
    expect(store.compact({ keepDays: 1 })).toBeGreaterThan(0);
    expect(held()).toEqual(expect.arrayContaining(recent));
    // Recorded, they are old items like others.
    record("new", test.feedId);
    store.compact({ keepDays: 1 });
    expect(held()).not.toContain(recent[0]);
  });

  it("still gets back what was left out before the reader compared its first log", async () => {
    const test = await createTestFeed({ snapshots: 3 });
    const host = hostOf(test);
    const [hidden] = await test.correct("2027-01-02T00:00:00Z", METRIC, "99");
    for (let i = 0; i < 4; i++) await test.publish();
    host.edit = hideItems((id) => id === hidden?.item_id);
    const store = new ItemStore();
    const read = async (state: PollState | null, checkArchive: boolean) => {
      const discovery = await discover(host.baseUrl, { fetch: host.fetch });
      const feed = selectFeed(discovery);
      return syncFeed({ discovery, feed, store, state, checkArchive, fetch: host.fetch });
    };
    // From a stored cursor, the oldest item held says which part of the log to compare.
    const { compared: _, ...state } = (await read(null, false)).state;
    store.compact({ keepDays: 1 });
    await test.publish();
    const result = await read(state, true);
    expect(result.unserved).toEqual([hidden?.item_id]);
    expect(result.noLongerEffective).toEqual([hidden?.replaces]);
  });

  it("does not take a dropped item for one the pages left out", async () => {
    const { test, feed } = await storeOf(6);
    feed.store.compact({ keepDays: 1 });
    const [corrected] = await test.correct("2027-01-03T00:00:00Z", METRIC, "99");
    const result = await feed.sync();
    expect(result).toMatchObject({ ok: true, recovered: [], unserved: [] });
    expect(idsOf(result.newlyEffective)).toEqual([corrected?.item_id]);
    expect(result.noLongerEffective).toEqual([corrected?.replaces]);
  });

  it("finds a second signed copy of a dropped item in the archive", async () => {
    const { test, feed } = await storeOf(6);
    feed.store.compact({ keepDays: 1 });
    const { poll, ...state } = json<{
      poll: PollState;
      store: { compacted: { item_id: string; sha256: string }[] };
    }>(feed);
    const other = state.store.compacted.find((c) =>
      c.item_id.endsWith("holders_count:all:2027-01-03T00:00:00Z"),
    );
    if (!other) throw new Error("the item was dropped");
    // The copy received before had other bytes.
    other.sha256 = "0".repeat(64);
    // A state of 0.14 did not compare the log yet, so this reads every archive.
    const { compared: _, ...older } = poll;
    const saved = { ...state, poll: older } as unknown as FollowState;
    const next = followFeed(test.baseUrl, { fetch: test.fetch, state: saved });
    await test.correct("2027-01-03T00:00:00Z", METRIC, "99");
    const result = await next.sync();
    expect(result).toMatchObject({ newlyConflicted: [other.item_id], unserved: [] });
    expect(result.noLongerEffective).toContain(other.item_id);
  });

  it("keeps an earlier revision that verifies late out of effect", async () => {
    const { feed } = await storeOf(5);
    const first = feed.items().find((i) => i.metric === METRIC) as CadfItem;
    const store = new ItemStore();
    for (const item of feed.items()) if (item !== first) store.add(item, { status: "verified" });
    store.recordKeys(feed.discovery?.keys ?? new Map(), new Set([first.feed_id]));
    const { item_id } = first;
    store.add(first, { status: "pending", signed: true });
    // The second revision was never received.
    const third = { ...first, item_id: `${item_id}:r3`, replaces: `${item_id}:r2`, value: "3" };
    store.add(third, { status: "verified" });
    store.compact({ keepDays: 1 });
    expect(store.compactedIds()).toContain(third.item_id);
    expect(store.pending()).toHaveLength(1);
    store.add(first, { status: "verified" });
    expect(idsOf(store.items())).not.toContain(item_id);
    expect(store.effectiveIds().has(third.item_id)).toBe(true);
  });

  it("does nothing on an empty store and refuses a keepDays that is no count of days", () => {
    const store = new ItemStore();
    expect(store.compact({ keepDays: 1 })).toBe(0);
    for (const keepDays of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => store.compact({ keepDays })).toThrow(/keepDays must be a whole number/);
  });

  it("refuses a state whose compacted items or keys are malformed", () => {
    const state = { version: 3, items: [], supersessions: [] } as const;
    for (const compacted of [{}, [1], [{ item_id: "a", sha256: "b" }]])
      expect(() => ItemStore.fromJSON({ ...state, compacted } as never)).toThrow(/compacted/);
    for (const compacted_anchors of [{}, [1], [{ contract_id: "00" }]])
      expect(() => ItemStore.fromJSON({ ...state, compacted_anchors } as never)).toThrow(/anchors/);
    expect(() => ItemStore.fromJSON({ ...state, keys: [{ key_id: "a" }] } as never)).toThrow(
      /keys/,
    );
  });
});
