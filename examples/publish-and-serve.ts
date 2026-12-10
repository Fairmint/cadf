/**
 * Publish a feed, serve it and read it back, all in one process: a
 * methodology with two metrics (a point, the stock at the end of each day, and
 * a flow, the widgets shipped during it), the `MetricSource`s behind them, a
 * week of daily snapshots over the in-memory adapters, the feed served on
 * `node:http`, and the consumer verifying every item over HTTP.
 *
 *     npm install @fairmint/cadf
 *     bun publish-and-serve.ts   (or Node.js 24: save it as .mts, then node publish-and-serve.mts)
 *
 * A real publisher swaps the in-memory store, ledger and archive for its
 * own (`CantonDeclarationLedger` from `@fairmint/cadf/canton` anchors on
 * Canton) and keeps its signing seed secret.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { followFeed } from "@fairmint/cadf";
import { ed25519SeedSigner, signingKeyIdFor } from "@fairmint/cadf/core";
import {
  cutoffIso,
  hashInput,
  MemoryArchive,
  MemoryLedger,
  MemoryStore,
  type MetricSource,
  onlyParams,
  parseMethodology,
  periodLabel,
  requiredParam,
  runThrough,
} from "@fairmint/cadf/publisher";
import { addDays } from "@fairmint/cadf/rules";
import {
  activeKeyFor,
  bundledMethodologyFrom,
  createFeedHandler,
  feedUrls,
  MemoryFeedReader,
} from "@fairmint/cadf/server";

// The feed publishes the past week, through yesterday (the last full day).
const today = new Date().toISOString().slice(0, 10);
const feedStart = addDays(today, -7);

// 1. The methodology: which metrics the feed publishes, and their release rules.
const rule = {
  schedule: "daily",
  lag_days: "0",
  round_down: null,
  never_decrease: false,
  large_change_holdout: null,
  max_share: null,
  min_contributors: null,
  freeze: false,
};
const methodology = parseMethodology(
  JSON.stringify({
    cadf_methodology: "0.2",
    name: "widgets-0.1",
    feed_id: "widgets",
    spec_version: "0.3",
    description: "Widgets in stock at the end of each day, and widgets shipped during it.",
    asset: { id_scheme: "registry-scoped", id: "example:widgets", asset_class: "equity" },
    freeze_tags: [],
    metrics: [
      {
        key: "example.com/widgets_count",
        kind: "point",
        unit: "count",
        profile: "equity/0.1",
        source_key: "warehouse",
        source_params: { site: "north" },
        description: "Widgets in stock at the north site.",
        dimensions: {},
        trust: "declared",
        aggregation: "publisher",
        tags: [],
        rule,
      },
      {
        key: "example.com/widgets_shipped",
        kind: "flow",
        unit: "count",
        profile: "equity/0.1",
        source_key: "shipments",
        source_params: { site: "north" },
        description: "Widgets shipped from the north site, by shipping time, in the item's period.",
        dimensions: {},
        trust: "declared",
        aggregation: "publisher",
        tags: [],
        // A flow's first period starts here; each later one starts where the last ended.
        series_start: feedStart,
        rule,
      },
    ],
  }),
);

// 2. The metric sources. A point source returns the level at the cutoff; a flow source returns
// the amount over the period [start, end), never a running total. Both hash what they read.
const warehouse: MetricSource = {
  kinds: ["point"],
  async compute(request) {
    if (request.kind !== "point") throw new Error("warehouse computes points");
    onlyParams(request.params, ["site"], "warehouse");
    const site = requiredParam(request.params, "site", "warehouse");
    const stock = { site, count: String(1000 + request.cutoff.getUTCDate()) }; // your query here
    return {
      metric_key: request.metric_key,
      cutoff: cutoffIso(request.cutoff),
      value: stock.count,
      input_hashes: [hashInput("warehouse stock", stock)],
    };
  },
};

const shipments: MetricSource = {
  kinds: ["flow"],
  async compute(request) {
    if (request.kind !== "flow") throw new Error("shipments computes flows");
    onlyParams(request.params, ["site"], "shipments");
    const site = requiredParam(request.params, "site", "shipments");
    const { start, end } = request.period;
    // Your query here: shipped_at >= start and shipped_at < end.
    const days = (end.getTime() - start.getTime()) / 86_400_000;
    const shipped = { site, count: String(40 * days) };
    return {
      metric_key: request.metric_key,
      cutoff: cutoffIso(end),
      period_start: cutoffIso(start),
      value: shipped.count,
      input_hashes: [hashInput(`shipments@${periodLabel(request.period)}`, shipped)],
    };
  },
};

// 3. The feed's public address (items name it, so it comes first): a free local port here.
const server = createServer();
server.listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const address = server.address();
const baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

// 4. Publish every day of the past week.
const seed = crypto.getRandomValues(new Uint8Array(32)); // keep a real one secret
const publicKey = await ed25519SeedSigner("", seed).publicKey();
const signer = ed25519SeedSigner(signingKeyIdFor(methodology.feed_id, publicKey), seed);
const clock = { now: () => new Date() };
const store = new MemoryStore();
const archive = new MemoryArchive();

await runThrough(
  {
    methodology,
    config: {
      network: "devnet",
      mode: "root",
      padToTreeSize: 0,
      methodologyUrl: feedUrls(baseUrl, methodology.feed_id).methodology,
      feedStart,
    },
    adapters: {
      sources: { warehouse, shipments },
      store,
      ledger: new MemoryLedger(clock),
      signer,
      archive,
      clock,
    },
  },
  addDays(today, -1),
);

// 5. Serve it: createFeedHandler answers every route of the spec.
const handle = createFeedHandler({
  config: {
    network: "devnet",
    publisher: { partyId: "example-publisher::1220abcd", displayName: "Example", cnsName: null },
    feedTitle: "Widgets",
    mode: "root",
    observers: [],
    configuredKeys: [],
    pageSize: 500,
    // 0 only because everything was published before serving; a live feed keeps the default 120.
    settleSeconds: 0,
  },
  bundled: bundledMethodologyFrom(methodology),
  reader: MemoryFeedReader.fromStore(store, methodology.feed_id),
  archive: { get: async (key) => archive.text(key) ?? null },
  activeKey: async () => activeKeyFor(methodology.feed_id, publicKey),
  baseUrl,
  feedStart,
  now: () => new Date(),
});
server.on("request", nodeListener(handle, baseUrl));

// 6. Read it back as any consumer would: every item is verified. By default a feed keeps a
// history log: each snapshot's declaration advances the one before, so one declaration stays
// active, and its log commits to every snapshot.
const feed = followFeed(baseUrl);
const { items, log } = await feed.sync();
console.log(`${items.filter((i) => i.ok).length} of ${items.length} items verified`);
console.log(
  `history log: ${log?.log?.size ?? 0} snapshots, ${log?.ok ? "verified" : "not verified"}`,
);
console.table(
  feed.latest().map((i) => ({
    metric: i.metric,
    value: i.value,
    as_of: i.as_of,
    period: i.period_start ? `${i.period_start}/${i.period_end}` : "",
  })),
);
server.close();

/**
 * Serves a Fetch API handler on `node:http`. The handler rejects when the host
 * fails (a reader that cannot reach its database); node:http would leave that
 * request hanging, so it is answered 500 here.
 */
export function nodeListener(
  handle: (request: Request) => Promise<Response>,
  baseUrl: string,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers))
        if (typeof value === "string") headers.set(name, value);
      // Pass the method on: the handler answers GET and HEAD and refuses the rest with 405.
      const response = await handle(
        new Request(`${baseUrl}${req.url}`, { method: req.method ?? "GET", headers }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    } catch (error) {
      console.error(error);
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
      res.end("internal error");
    }
  };
}
