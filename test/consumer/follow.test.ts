/**
 * The one-call consumer (`followFeed`), what a sync reports (`newlyEffective`,
 * `ok`, `problems`, progress events), series helpers and the correction
 * chain, against the fake publisher.
 */
import { describe, expect, it } from "vitest";
import {
  type CadfItem,
  discover,
  type FetchLike,
  type FollowEvent,
  followFeed,
  ItemStore,
  itemSeriesKey,
  latestBySeries,
  selectFeed,
  seriesOf,
  syncFeed,
} from "../../src/consumer/index.js";
import type { ArchiveSnapshot } from "../../src/core/types.js";
import { createTestFeed } from "../../src/testing/index.js";
import { snapshotCorrectionErrors } from "../../src/validate/checks.js";
import { BASE, copy, exampleItems, fakePublisher } from "./publisher.js";

const CORRECTED =
  "example-equity:example.com/issuers_count:registry-scoped/example%3Aall-registers:all:2027-01-01T00:00:00Z";

describe("followFeed", () => {
  it("is the whole consumer: sync, latest values, one state to save", async () => {
    const publisher = fakePublisher();
    const feed = followFeed(BASE, { fetch: publisher.fetch });
    const first = await feed.sync();
    expect(first.newlyEffective).toHaveLength(7);
    expect(feed.latest().map((i) => [i.metric, i.value])).toEqual([
      ["equity-aggregate/holders_count", "12000"],
      ["equity-aggregate/shares_issued", "25000"],
      ["equity-aggregate/valuation_usd", "1600000000"],
      ["example.com/issuers_count", "151"],
      ["example.com/products_count", "1"],
      ["example.com/registers_count", "149"],
      ["example.com/transactions_count", "37"],
    ]);
    expect(feed.feedId).toBe("example-equity");

    // A new process, from the saved state: nothing new, one 304.
    const saved = JSON.parse(JSON.stringify(feed.toJSON()));
    publisher.log.length = 0;
    const later = followFeed(BASE, { fetch: publisher.fetch, state: saved });
    const again = await later.sync();
    expect(again.newlyEffective).toEqual([]);
    expect(later.latest()).toEqual(feed.latest());
    const idle = await later.sync();
    expect(idle.notModified).toBe(true);
    // Discovery is read on every sync, so a key added by a rotation is seen.
    expect(publisher.log.filter((l) => l.startsWith("/.well-known/"))).toHaveLength(2);
  });

  it("verifies items signed with a key the publisher adds later (rotation)", async () => {
    const publisher = fakePublisher();
    const discovery = copy(publisher.model.discovery);
    const [key] = discovery.signing_keys as object[];
    publisher.model.discovery = { ...discovery, signing_keys: [{ ...key, key_id: "older-key" }] };
    const feed = followFeed(BASE, { fetch: publisher.fetch });
    // A page naming a key discovery does not list is not this feed's page yet.
    await expect(feed.sync()).rejects.toThrow(/signing_key_id .* is not in discovery/);
    expect(feed.store.pending()).toEqual([]);
    publisher.model.discovery = discovery;
    const after = await feed.sync();
    expect(after.newlyEffective).toHaveLength(7);
  });

  it("refuses to guess among several feeds", async () => {
    const publisher = fakePublisher();
    const d = copy(publisher.model.discovery);
    const [only] = d.feeds as { feed_id: string }[];
    publisher.model.discovery = {
      ...d,
      feeds: [...(d.feeds as []), { ...only, feed_id: "other" }],
    };
    await expect(followFeed(BASE, { fetch: publisher.fetch }).sync()).rejects.toThrow(/name one/);
    const named = followFeed(BASE, { fetch: publisher.fetch, feedId: "example-equity" });
    expect((await named.sync()).newlyEffective).toHaveLength(7);
  });

  it("runs overlapping syncs one after another", async () => {
    const publisher = fakePublisher();
    const feed = followFeed(BASE, { fetch: publisher.fetch });
    const [a, b] = await Promise.all([feed.sync(), feed.sync()]);
    expect(a.newlyEffective).toHaveLength(7);
    expect(b.items).toEqual([]);
  });

  it("reports every step and request to onEvent", async () => {
    const publisher = fakePublisher();
    const events: FollowEvent[] = [];
    await followFeed(BASE, { fetch: publisher.fetch, onEvent: (e) => events.push(e) }).sync();
    const types = events.map((e) => e.type);
    expect(types.slice(0, 3)).toEqual(["request", "response", "discovered"]);
    expect(types.indexOf("polled")).toBeLessThan(types.indexOf("verified"));
    expect(types.indexOf("log")).toBeLessThan(types.indexOf("archive"));
    expect(types.indexOf("archive")).toBeLessThan(types.indexOf("stored"));
    const requests = events.flatMap((e) => (e.type === "request" ? [new URL(e.url).pathname] : []));
    expect(requests).toEqual([
      "/.well-known/canton-asset-feed.json",
      "/example-equity/feed.json",
      "/example-equity/feed.json",
      "/example-equity/feed.json",
      "/example-equity/feed.json",
      "/methodology/example-equity-0.1",
      "/example-equity/log",
      "/example-equity/archive/2027-01-01T00:00:00Z",
    ]);
    expect(events.filter((e) => e.type === "stored")).toHaveLength(8);
  });
});

describe("a progress callback that throws", () => {
  it("fails the sync and leaves the store and cursor as they were", async () => {
    const publisher = fakePublisher();
    let stored = 0;
    const feed = followFeed(BASE, {
      fetch: publisher.fetch,
      onEvent: (e) => {
        if (e.type === "stored" && ++stored === 3) throw new Error("display crashed");
      },
    });
    await expect(feed.sync()).rejects.toThrow("display crashed");
    expect(feed.items()).toEqual([]);
    expect(feed.toJSON().poll).toBeNull();
    expect(feed.toJSON().store.items).toEqual([]);
    expect(feed.store.keys()).toEqual([]);
    const retry = await feed.sync();
    expect(retry.newlyEffective).toHaveLength(7);
    expect(feed.items()).toHaveLength(7);
  });
});

describe("syncFeed results", () => {
  async function setup(items = exampleItems()) {
    const publisher = fakePublisher(items);
    const discovery = await discover(BASE, { fetch: publisher.fetch });
    return { publisher, discovery, feed: selectFeed(discovery) };
  }

  it("flattens each item's problems and says whether it was stored as verified", async () => {
    const items = exampleItems();
    const head = items[0];
    if (!head) throw new Error("no items");
    const { publisher, discovery, feed } = await setup([{ ...head, value: "1" }]);
    const run = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
    });
    const [synced] = run.items;
    expect(synced?.ok).toBe(false);
    expect(synced?.problems).toContain(
      "signature: bad signature: does not verify under key cadf-test-vector-key-0",
    );
    expect(synced?.problems.some((p) => p.startsWith("inclusion: wrong root"))).toBe(true);
    expect(synced?.problems.some((p) => p.startsWith("archive: "))).toBe(true);
  });

  it("newlyEffective holds upgraded copies and corrections, and noLongerEffective what they retire", async () => {
    const feed = await createTestFeed({ snapshots: 1 });
    const followed = followFeed(feed.baseUrl, { fetch: feed.fetch });
    const first = await followed.sync();
    const original = feed.items().find((i) => i.metric === "example.com/issuers_count");
    if (!original) throw new Error("no item to correct");
    expect(first.newlyEffective.map((i) => i.item_id)).toContain(original.item_id);
    const [correction] = await feed.correct(
      "2027-01-01T00:00:00Z",
      "example.com/issuers_count",
      "41",
    );
    const second = await followed.sync();
    expect(second.newlyEffective.map((i) => i.item_id)).toContain(correction?.item_id);
    expect(second.noLongerEffective).toContain(original.item_id);
    expect(second.recovered).toEqual([]);
  });

  it("checks a held pending copy the poll serves again once, and lists it as upgraded", async () => {
    const items = exampleItems();
    const store = new ItemStore();
    for (const raw of items) store.add(raw, { status: "pending" });
    const { publisher, discovery, feed } = await setup(items);
    let verifications = 0;
    const run = await syncFeed({
      discovery,
      feed,
      store,
      state: null,
      fetch: publisher.fetch,
      onEvent: (e) => {
        if (e.type === "verified") verifications++;
      },
    });
    expect(verifications).toBe(items.length);
    expect(run.upgraded).toEqual(items.map((i) => i.item_id));
    expect(run.newlyEffective).toHaveLength(7);
    expect(publisher.log.filter((l) => l.includes("/archive/"))).toHaveLength(1);
  });
});

describe("series", () => {
  const item = (over: Partial<CadfItem>): CadfItem => {
    const base = exampleItems()[0] as unknown as CadfItem;
    return { ...base, ...over };
  };

  it("a series is asset (scheme, id and admin), metric, dimensions and unit", () => {
    const a = item({});
    expect(itemSeriesKey(a)).toBe(
      itemSeriesKey(item({ value: "9", as_of: "2027-01-02T00:00:00Z" })),
    );
    expect(itemSeriesKey(a)).not.toBe(itemSeriesKey(item({ unit: "usd" })));
    expect(itemSeriesKey(a)).not.toBe(itemSeriesKey(item({ dimensions: { class: "a" } })));
    expect(itemSeriesKey(a)).not.toBe(itemSeriesKey(item({ asset: { ...a.asset, id: "other" } })));
    expect(itemSeriesKey(a)).not.toBe(
      itemSeriesKey(item({ asset: { ...a.asset, id_scheme: "isin" } })),
    );
    expect(itemSeriesKey(a)).not.toBe(
      itemSeriesKey(item({ asset: { ...a.asset, admin: "admin::1220aa" } })),
    );
  });

  it("latestBySeries takes the newest value_as_of, at its latest released_at", () => {
    const at = (value: string, as_of: string, value_as_of: string, released_at: string) =>
      item({
        item_id: `x:${as_of}:${value}`,
        as_of,
        value,
        release: { value_as_of, released_at },
      });
    const [day1, day2, day3] = [1, 2, 3].map((d) => `2027-01-0${d}T00:00:00Z`) as [
      string,
      string,
      string,
    ];
    const old = at("1", day1, day1, "2027-01-01T00:31:00Z");
    const now = at("2", day2, day2, "2027-01-02T00:31:00Z");
    const hold = at("2", day3, day2, "2027-01-02T00:31:00Z");
    const corrected = at("4", day2, day2, "2027-01-02T09:00:00Z");
    const other = item({ unit: "usd", value: "3" });
    const ids = (items: CadfItem[]) =>
      latestBySeries(items).flatMap((i) => (i.unit === "usd" ? [] : [i.item_id]));
    expect(latestBySeries([now, other, old])).toHaveLength(2);
    expect(ids([now, other, old])).toEqual([now.item_id]);
    // The newest snapshot that repeats the release, unless a correction was released since.
    expect(ids([hold, now, old])).toEqual([hold.item_id]);
    expect(ids([hold, corrected, now, old])).toEqual([corrected.item_id]);
    expect(
      seriesOf([now, old])
        .get(itemSeriesKey(now))
        ?.map((i) => i.value),
    ).toEqual(["1", "2"]);
  });
});

describe("the correction chain (SPEC.md 8)", () => {
  const revision = (n: number, replaces?: string) => ({
    item_id: n === 1 ? CORRECTED : `${CORRECTED}:r${n}`,
    release: { value_as_of: "2027-01-01T00:00:00Z", released_at: `2027-01-0${n}T00:31:00Z` },
    ...(replaces ? { replaces } : {}),
  });
  const snapshot = (n: number, ...items: object[]) =>
    ({ revision: String(n), items }) as unknown as ArchiveSnapshot;

  it("a revision must replace the latest earlier revision, which an earlier snapshot holds", () => {
    const r1 = snapshot(1, revision(1));
    const r2 = snapshot(2, revision(2, CORRECTED));
    expect(snapshotCorrectionErrors(r1, [])).toEqual([]);
    expect(snapshotCorrectionErrors(r2, [r1])).toEqual([]);
    expect(snapshotCorrectionErrors(snapshot(3, revision(3, `${CORRECTED}:r2`)), [r1, r2])).toEqual(
      [],
    );
    expect(snapshotCorrectionErrors(snapshot(3, revision(3, CORRECTED)), [r1, r2])).toEqual([
      `${CORRECTED}:r3 replaces ${CORRECTED}; the latest earlier revision is ${CORRECTED}:r2`,
    ]);
    expect(
      snapshotCorrectionErrors(r2, [snapshot(1, { item_id: "f:m:s/a:all:2027-01-01T00:00:00Z" })]),
    ).toEqual([`${CORRECTED}:r2 replaces ${CORRECTED}, which no earlier revision holds`]);
  });

  it("the store keeps only the latest verified revision of a metric and date effective", () => {
    const [original] = exampleItems().filter((i) => i.item_id === CORRECTED);
    if (!original) throw new Error("no item");
    const store = new ItemStore();
    store.add(original, { status: "verified" });
    store.add({ ...original, ...revision(2, CORRECTED), value: "151" }, { status: "verified" });
    store.add({ ...original, ...revision(3, CORRECTED), value: "42" }, { status: "verified" });
    expect(store.items().map((i) => [i.item_id, i.value])).toEqual([[`${CORRECTED}:r3`, "42"]]);
  });
});

describe("the default fetch gets a signal", () => {
  it("each request carries an AbortSignal", async () => {
    const publisher = fakePublisher();
    const seen: (AbortSignal | undefined)[] = [];
    const spy: FetchLike = (url, init) => {
      seen.push(init.signal);
      return publisher.fetch(url, init);
    };
    await discover(BASE, { fetch: spy });
    expect(seen[0]).toBeInstanceOf(AbortSignal);
  });
});
