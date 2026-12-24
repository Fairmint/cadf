/**
 * A feed publishes as often as its publisher likes: each of these is run,
 * served, validated and read from end to end (SPEC.md sections 2 and 9.3).
 */
import { describe, expect, it } from "vitest";
import { flowPeriods, followFeed, sumFlow } from "../src/consumer/index.js";
import { ed25519SeedSigner, sha256Hex, utf8 } from "../src/core/index.js";
import {
  fixtureSource,
  ManualClock,
  MemoryArchive,
  MemoryLedger,
  MemoryStore,
  type Methodology,
  type MetricSource,
  type PublisherContext,
  parseMethodology,
  runCorrection,
  runSnapshot,
} from "../src/publisher/index.js";
import { seriesKey } from "../src/rules/index.js";
import {
  activeKeyFor,
  bundledMethodologyFrom,
  createFeedHandler,
  type FeedServerContext,
  MemoryFeedReader,
  publishedLogOf,
  publishedSnapshotOf,
} from "../src/server/index.js";
import { createTestFeed } from "../src/testing/index.js";
import { type ValidateFetch, validateFeed } from "../src/validate/index.js";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

async function readAll(baseUrl: string, fetch: Fetch) {
  const report = await validateFeed({ baseUrl, fetch: fetch as ValidateFetch, since: "start" });
  expect(report.findings.filter((f) => f.status !== "skip")).toEqual([]);
  const feed = followFeed(baseUrl, { fetch });
  let result = await feed.sync();
  while (!result.complete) result = await feed.sync();
  expect(result.ok).toBe(true);
  return feed;
}

describe("a feed on any schedule", () => {
  it.each([
    { every: "PT1M", start: "2027-01-31T23:58:00Z", snapshots: 4, last: "2027-02-01T00:01:00Z" },
    { every: "PT1H", start: "2027-01-01T22:00:00Z", snapshots: 4, last: "2027-01-02T01:00:00Z" },
    { every: "P1M", start: "2027-01-31T17:30:00Z", snapshots: 3, last: "2027-03-31T17:30:00Z" },
    { every: "P1Y", start: "2027-01-01T00:00:00Z", snapshots: 2, last: "2028-01-01T00:00:00Z" },
  ])("validates and reads at $every", async ({ every, start, snapshots, last }) => {
    const served = await createTestFeed({ every, start, snapshots });
    const feed = await readAll(served.baseUrl, served.fetch);
    expect(feed.latest().every((i) => i.as_of === last)).toBe(true);
  });
});

const BASE = "https://warehouse.example.test";

function methodology(): Methodology {
  const metric = {
    unit: "bags",
    asset: { id_scheme: "example.com/warehouse", id: "north" },
    aggregation: "publisher",
  };
  return parseMethodology(
    JSON.stringify({
      name: "on-change-1",
      feed_id: "warehouse",
      spec_version: "0.5",
      description: "Coffee in a warehouse, published when it changes.",
      metrics: [
        {
          ...metric,
          key: "example.com/stock",
          kind: "point",
          source_key: "stock",
          dimensions: { origin: "São Paulo, lot 7" },
          description: "Bags in stock.",
          meta: { "example.com/room": "3" },
        },
        {
          ...metric,
          key: "example.com/shipped",
          kind: "flow",
          source_key: "shipped",
          series_start: "2027-01-01T00:00:00Z",
          description: "Bags shipped.",
        },
        {
          ...metric,
          key: "example.com/moisture",
          kind: "point",
          source_key: "moisture",
          description: "Moisture.",
        },
      ],
    }),
  );
}

/** A feed with no schedule: `publish` is called when something changed. */
async function onChangeFeed(sources: Record<string, MetricSource>, m = methodology()) {
  const seed = new Uint8Array(32).fill(5);
  const probe = ed25519SeedSigner("probe", seed);
  const active = activeKeyFor(m.feed_id, await probe.publicKey());
  const store = new MemoryStore();
  const clock = new ManualClock("2027-01-01T00:00:00Z");
  const archive = new MemoryArchive();
  let salt = 0;
  const ctx: PublisherContext = {
    methodology: m,
    config: {
      network: "devnet",
      mode: "root",
      padToTreeSize: 4,
      methodologyUrl: (name) => `${BASE}/methodology/${name}`,
    },
    adapters: {
      sources,
      store,
      ledger: new MemoryLedger(clock),
      signer: ed25519SeedSigner(active.keyId, seed),
      archive,
      clock,
      salt: () => sha256Hex(utf8(`salt-${salt++}`)),
    },
  };
  const context: FeedServerContext = {
    config: {
      network: "devnet",
      publisher: { partyId: "warehouse::1220test", displayName: "Warehouse", cnsName: null },
      feedTitle: "Coffee",
      mode: "root",
      observers: [],
      configuredKeys: [],
      pageSize: 100,
      settleSeconds: 0,
      access: "restricted",
      updatePolicy: "On every change.",
    },
    bundled: bundledMethodologyFrom(m),
    reader: new MemoryFeedReader(
      m.feed_id,
      () =>
        store.list(m.feed_id).flatMap((s) => {
          const p = publishedSnapshotOf(s);
          return p ? [p] : [];
        }),
      async () => publishedLogOf(await store.loadLog(m.feed_id), store.list(m.feed_id)),
      () => store.version(),
    ),
    archive: { get: async (key) => archive.text(key) ?? null },
    activeKey: async () => active,
    baseUrl: BASE,
    feedStart: "2027-01-01T00:00:00Z",
    now: () => clock.now(),
  };
  const handler = createFeedHandler(context);
  return {
    fetch: ((input, init) => handler(new Request(input, init))) as Fetch,
    async publish(asOf: string) {
      clock.set(new Date(Date.parse(asOf) + 2_000));
      expect((await runSnapshot(ctx, asOf)).status).toBe("published");
    },
    /** What came late for the snapshot of `asOf`, published an hour after the newest one. */
    async correct(asOf: string, metric: string) {
      const series = m.metrics.filter((x) => x.key === metric).map(seriesKey);
      clock.advance(3_600_000);
      const { status, state } = await runCorrection(ctx, asOf, series);
      expect(status).toBe("published");
      return state.sign?.items ?? [];
    },
    run: (asOf: string) => runSnapshot(ctx, asOf),
  };
}

describe("a feed that publishes when something changes", () => {
  it("validates and reads, with a value that is missing, a flow and a restricted feed", async () => {
    const at = {
      first: "2027-01-01T09:14:07Z",
      second: "2027-01-01T09:14:52Z",
      third: "2027-03-09T16:00:00Z",
    };
    const stock: Record<string, string> = {
      [at.first]: "120",
      [at.second]: "80",
      [at.third]: "95",
    };
    const shipped: Record<string, string> = {
      [at.first]: "0",
      [at.second]: "40",
      [at.third]: "10",
    };
    const feed = await onChangeFeed({
      stock: fixtureSource((_key, asOf) => stock[asOf] ?? "0"),
      // The probe broke after the second reading, which it had not made on the first.
      moisture: fixtureSource((_key, asOf) => (asOf === at.second ? "11.5" : null)),
      shipped: {
        kinds: ["flow"],
        async compute(request) {
          if (request.kind !== "flow") throw new Error("a flow only");
          const end = request.period.end.toISOString().replace(".000Z", "Z");
          return {
            metric_key: request.metric_key,
            period_start: request.period.start.toISOString().replace(".000Z", "Z"),
            cutoff: end,
            value: shipped[end] ?? "0",
            input_hashes: [],
          };
        },
      },
    });
    for (const asOf of Object.values(at)) await feed.publish(asOf);

    const reader = await readAll(BASE, feed.fetch);
    const items = reader.items();
    const of = (metric: string) => items.filter((i) => i.metric === `example.com/${metric}`);
    expect(of("stock").map((i) => [i.as_of, i.value])).toEqual([
      [at.first, "120"],
      [at.second, "80"],
      [at.third, "95"],
    ]);
    expect(of("stock")[0]).toMatchObject({
      dimensions: { origin: "São Paulo, lot 7" },
      meta: { "example.com/room": "3" },
    });
    // Left out before its first value, then held: the other metrics never waited.
    expect(of("moisture").map((i) => [i.as_of, i.release.value_as_of, i.value])).toEqual([
      [at.second, at.second, "11.5"],
      [at.third, at.second, "11.5"],
    ]);
    // Each period starts where the last one ended.
    expect(
      flowPeriods(of("shipped")).map((p) => [p.period_start, p.period_end, p.item.value]),
    ).toEqual([
      ["2027-01-01T00:00:00Z", at.first, "0"],
      [at.first, at.second, "40"],
      [at.second, at.third, "10"],
    ]);
    expect(sumFlow(of("shipped"), "2027-01-01T00:00:00Z", at.third)).toBe("50");
    const discovery = (await (
      await feed.fetch(`${BASE}/.well-known/canton-asset-feed.json`)
    ).json()) as {
      feeds: Record<string, unknown>[];
    };
    expect(discovery.feeds[0]).toMatchObject({
      access: "restricted",
      update_policy: "On every change.",
    });
    expect(discovery.feeds[0]).not.toHaveProperty("max_interval");
  });
});

describe("data that comes late", () => {
  const at = ["10", "11", "12", "13"].map((h) => `2027-01-01T${h}:00:00Z`) as [
    string,
    string,
    string,
    string,
  ];
  const START = "2027-01-01T00:00:00Z";
  const utc = (date: Date) => date.toISOString().replace(".000Z", "Z");

  /** Sources that answer with what `known` holds: levels by instant, amounts by the hour they end. */
  interface Known {
    stock: Record<string, string>;
    shipped: Record<string, string>;
    /** Where the amounts it answers with start. Default: the instant before. */
    since?: string;
  }
  function late(known: Known) {
    return onChangeFeed({
      stock: fixtureSource((_key, asOf) => known.stock[asOf] ?? null),
      moisture: fixtureSource(() => null),
      shipped: {
        kinds: ["flow"],
        async compute(request) {
          if (request.kind !== "flow") throw new Error("a flow only");
          const end = utc(request.period.end);
          const value = known.shipped[end];
          if (value === undefined) return null;
          // It has the amounts since the last instant it knows, not since the last release.
          const since = known.since ?? at[at.indexOf(end) - 1] ?? START;
          const [start] = [since, utc(request.period.start)].sort().reverse();
          return {
            metric_key: request.metric_key,
            period_start: start as string,
            cutoff: end,
            value,
            input_hashes: [],
          };
        },
      },
    });
  }

  it("is released by a correction of the snapshot that held or left the metric out", async () => {
    const known: Known = {
      stock: { [at[1]]: "80", [at[3]]: "60" },
      shipped: { [at[0]]: "5", [at[2]]: "10", [at[3]]: "15" },
    };
    const feed = await late(known);
    for (const asOf of at) await feed.publish(asOf);
    const before = await readAll(BASE, feed.fetch);
    const periods = (reader: typeof before) =>
      flowPeriods(reader.items().filter((i) => i.metric === "example.com/shipped")).map((p) => [
        p.period_start,
        p.period_end,
        p.item.value,
      ]);
    // The hour with no amount is a gap, not a zero.
    expect(periods(before)).toEqual([
      [START, at[0], "5"],
      [at[1], at[2], "10"],
      [at[2], at[3], "15"],
    ]);

    // Left out by the first snapshot, held by the third; and the amount of the second hour.
    known.stock[at[0]] = "100";
    known.stock[at[2]] = "70";
    known.shipped[at[1]] = "7";
    expect(await feed.correct(at[0], "example.com/stock")).toMatchObject([
      { value: "100", release: { value_as_of: at[0] } },
    ]);
    await feed.correct(at[2], "example.com/stock");
    await feed.correct(at[1], "example.com/shipped");

    const after = await readAll(BASE, feed.fetch);
    const stock = after
      .items()
      .filter((i) => i.metric === "example.com/stock")
      .sort((a, b) => a.as_of.localeCompare(b.as_of));
    expect(stock.map((i) => [i.as_of, i.release.value_as_of, i.value])).toEqual([
      [at[0], at[0], "100"],
      [at[1], at[1], "80"],
      [at[2], at[2], "70"],
      [at[3], at[3], "60"],
    ]);
    expect(after.latest().find((i) => i.metric === "example.com/stock")?.value).toBe("60");
    expect(periods(after)).toEqual([
      [START, at[0], "5"],
      [at[0], at[1], "7"],
      [at[1], at[2], "10"],
      [at[2], at[3], "15"],
    ]);
    // A reader that followed from before agrees with one that starts now.
    const follower = followFeed(BASE, { fetch: feed.fetch, state: before.toJSON() });
    expect((await follower.sync()).seriesProblems).toEqual([]);
    expect(follower.items().map((i) => i.item_id)).toEqual(after.items().map((i) => i.item_id));
  });

  it("is not released twice", async () => {
    const known: Known = {
      stock: { [at[0]]: "100" },
      shipped: { [at[0]]: "5" },
    };
    const feed = await late(known);
    for (const asOf of at.slice(0, 2)) await feed.publish(asOf);
    // The third snapshot covers both hours.
    const [first, second, third] = at;
    known.shipped[third] = "17";
    known.since = first;
    await feed.publish(third);
    delete known.since;
    known.shipped[second] = "7";
    await expect(feed.correct(second, "example.com/shipped")).rejects.toThrow(
      `the snapshot of ${third} already released ${first}/${third}, which covers a part of it; correct that one`,
    );
    // Nothing newer than its last release was known, and nothing is.
    await expect(feed.correct(second, "example.com/stock")).rejects.toThrow(/nothing to correct/);
    await readAll(BASE, feed.fetch);
  });

  it("does not run a snapshot that is out again, and says so", async () => {
    const feed = await late({ stock: { [at[0]]: "100" }, shipped: {} });
    await feed.publish(at[0]);
    const again = await feed.run(at[0]);
    expect(again.status).toBe("exists");
    expect(again.state.sign?.items).toHaveLength(1);
  });
});

describe("a source that answers with an earlier level than asked", () => {
  const [first, second] = ["2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z"] as const;
  const [COUNT, TOTAL] = ["example.com/sites", "example.com/stock"];

  /** `sites` selects the holdout's threshold for `stock`; `known` has what the sources answer. */
  function feedOf(
    known: {
      sites: Record<string, [cutoff: string, value: string]>;
      stock: Record<string, string>;
    },
    more: object = {},
  ) {
    const base = methodology();
    const stock = base.metrics[0] as Methodology["metrics"][number];
    const steps = [
      { at_least: "0", threshold: "10" },
      { at_least: "100", threshold: "1000" },
    ];
    const m = parseMethodology(
      JSON.stringify({
        ...base,
        metrics: [
          { ...stock, dimensions: {}, key: COUNT, source_key: "sites", ...more },
          {
            ...stock,
            dimensions: {},
            rule: { large_change_holdout: { threshold_by: COUNT, steps } },
          },
        ],
      }),
    );
    const utc = (date: Date) => date.toISOString().replace(".000Z", "Z");
    const source = (answer: (asOf: string) => object | null): MetricSource => ({
      kinds: ["point"],
      async compute(request) {
        if (request.kind !== "point") throw new Error("a point only");
        const found = answer(utc(request.cutoff));
        return (
          found && {
            metric_key: request.metric_key,
            cutoff: utc(request.cutoff),
            value: "0",
            input_hashes: [],
            ...found,
          }
        );
      },
    });
    return onChangeFeed(
      {
        sites: source((asOf) => {
          const found = known.sites[asOf];
          return found ? { cutoff: found[0], value: found[1] } : null;
        }),
        stock: source((asOf) => {
          const value = known.stock[asOf];
          return value === undefined
            ? null
            : { value, contributions: [{ contributor_id: "a", value, disclosure: null }] };
        }),
      },
      m,
    );
  }
  const values = async (feed: Awaited<ReturnType<typeof onChangeFeed>>, metric: string) =>
    (await readAll(BASE, feed.fetch))
      .items()
      .filter((i) => i.metric === metric)
      .sort((a, b) => a.as_of.localeCompare(b.as_of))
      .map((i) => [i.release.value_as_of, i.value]);

  it("does not choose a threshold with it: the smallest applies", async () => {
    const between = "2027-01-02T12:00:00Z";
    const known = {
      sites: { [first]: [first, "200"], [second]: [between, "200"] } as Record<
        string,
        [string, string]
      >,
      stock: { [first]: "5", [second]: "505" },
    };
    const feed = await feedOf(known);
    await feed.publish(first);
    await feed.publish(second);
    expect(await values(feed, TOTAL as string)).toEqual([
      [first, "5"],
      [second, "5"],
    ]);
    expect(await values(feed, COUNT as string)).toEqual([
      [first, "200"],
      [between, "200"],
    ]);

    // Its correction asks for the instant that was released, not for the newer one that is due.
    known.sites = { [between]: [between, "210"] };
    expect(await feed.correct(second, COUNT as string)).toMatchObject([
      { value: "210", release: { value_as_of: between } },
    ]);
  });

  it("gives no hint of the next release while the level that was due is still to come", async () => {
    const schedule = { every: "P1M", from: "2026-12-01T00:00:00Z" };
    const sites = { "2027-01-01T00:00:00Z": ["2026-12-01T00:00:00Z", "7"] as [string, string] };
    const feed = await feedOf({ sites, stock: {} }, { rule: { schedule } });
    await feed.publish(first);
    const [item] = (await readAll(BASE, feed.fetch)).items();
    expect(item?.release.value_as_of).toBe("2026-12-01T00:00:00Z");
    expect(item?.release).not.toHaveProperty("next_release_not_before");
  });

  it("is refused before the series starts", async () => {
    const sites = { [first]: ["2027-01-01T00:00:00Z", "7"] as [string, string] };
    const feed = await feedOf({ sites, stock: {} }, { series_start: first });
    await expect(feed.publish(first)).rejects.toThrow(/before the metric's series_start/);
  });
});
