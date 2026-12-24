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
  runSnapshot,
} from "../src/publisher/index.js";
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
  const metric = { trust: "declared", aggregation: "publisher", unit: "bags" };
  return parseMethodology(
    JSON.stringify({
      cadf_methodology: "0.3",
      name: "on-change-1",
      feed_id: "warehouse",
      spec_version: "0.4",
      description: "Coffee in a warehouse, published when it changes.",
      asset: { id_scheme: "example.com/warehouse", id: "north" },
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
async function onChangeFeed(sources: Record<string, MetricSource>) {
  const m = methodology();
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
