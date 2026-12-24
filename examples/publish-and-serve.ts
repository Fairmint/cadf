/**
 * Publish a feed, serve it and read it back, all in one process: a
 * profile of its own (a commodity in a warehouse), a methodology with a point
 * (the stock at each snapshot, one series per grade) and a flow (what was
 * shipped since the one before), the `MetricSource`s behind them, a week of
 * snapshots over the in-memory adapters, the feed served on `node:http`, and
 * the consumer verifying every item over HTTP.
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
  checkMethodologyProfiles,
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
import { addSeconds } from "@fairmint/cadf/rules";
import {
  activeKeyFor,
  bundledMethodologyFrom,
  createFeedHandler,
  feedUrls,
  MemoryFeedReader,
} from "@fairmint/cadf/server";
import { parseProfile } from "@fairmint/cadf/validate";

// The feed publishes the past week, one snapshot a day. How often is up to you: `every` can be an
// hour or a month, and a feed that publishes only on change opens a snapshot when there is one.
const every = "P1D";
const today = `${new Date().toISOString().slice(0, 10)}T00:00:00Z`;
const feedStart = addSeconds(today, -7 * 86_400);

// 1. The profile: the vocabulary of this asset class, with its units and dimensions. A reader needs
// it to check the items, so publish the file beside your documentation. (For equity, use the
// profile the package ships, equity-aggregate/0.1.)
const profile = parseProfile(
  JSON.stringify({
    profile: "example-warehouse",
    version: "0.1",
    status: "draft",
    kind: "public_aggregate",
    asset_class: "commodity",
    metrics: [
      {
        key: "example-warehouse/stock",
        unit: "tonnes",
        kind: "point",
        dimensions: { grade: ["standard", "premium"] },
        description: "Coffee held at as_of, over every warehouse, one item per grade.",
      },
      {
        key: "example-warehouse/shipped",
        unit: "tonnes",
        kind: "flow",
        dimensions: {},
        description: "Coffee that left a warehouse in [period_start, period_end).",
      },
    ],
  }),
);

// 2. The methodology: which metrics the feed publishes, and their release rules.
const common = {
  unit: "tonnes",
  asset: { id_scheme: "registry-scoped", id: "example:coffee", asset_class: "commodity" },
  profile: "example-warehouse/0.1",
  source_params: { commodity: "coffee" },
  aggregation: "publisher",
  tags: [],
  // Release rules are optional: a schedule, a lag, rounding, a minimum of contributors...
  rule: {},
};
const stockOf = (grade: string) => ({
  ...common,
  key: "example-warehouse/stock",
  kind: "point",
  source_key: "stock",
  description: `Coffee of ${grade} grade in our warehouses at as_of.`,
  dimensions: { grade },
});
const methodology = parseMethodology(
  JSON.stringify({
    name: "coffee-0.1",
    feed_id: "coffee",
    spec_version: "0.5",
    description: "Coffee in our warehouses, and coffee shipped from them since the last snapshot.",
    freeze_tags: [],
    metrics: [
      stockOf("standard"),
      stockOf("premium"),
      {
        ...common,
        key: "example-warehouse/shipped",
        kind: "flow",
        source_key: "shipments",
        description: "Coffee shipped from our warehouses, by departure time, in the item's period.",
        dimensions: {},
        // A flow's first period starts here; each later one starts where the last ended.
        series_start: feedStart,
      },
    ],
  }),
);
// Items cannot be changed once published, so check the methodology against its profile first.
const { errors } = checkMethodologyProfiles(
  methodology,
  new Map([["example-warehouse/0.1", profile]]),
);
if (errors.length > 0) throw new Error(errors.join("\n"));

// 3. The metric sources. A point source returns the level at the cutoff; a flow source returns
// the amount over the period [start, end), never a running total. Both hash what they read.
const stock: MetricSource = {
  kinds: ["point"],
  async compute(request) {
    if (request.kind !== "point") throw new Error("stock computes points");
    onlyParams(request.params, ["commodity"], "stock");
    const commodity = requiredParam(request.params, "commodity", "stock");
    // One source serves every grade: the series asked for names its dimensions.
    const grade = request.dimensions?.grade ?? "";
    const base = grade === "premium" ? 200 : 1000; // your query here
    const held = { commodity, grade, tonnes: String(base + request.cutoff.getUTCDate()) };
    return {
      metric_key: request.metric_key,
      cutoff: cutoffIso(request.cutoff),
      value: held.tonnes,
      input_hashes: [hashInput("warehouse stock", held)],
    };
  },
};

const shipments: MetricSource = {
  kinds: ["flow"],
  async compute(request) {
    if (request.kind !== "flow") throw new Error("shipments computes flows");
    onlyParams(request.params, ["commodity"], "shipments");
    const commodity = requiredParam(request.params, "commodity", "shipments");
    const { start, end } = request.period;
    // Your query here: departed_at >= start and departed_at < end.
    const hours = (end.getTime() - start.getTime()) / 3_600_000;
    const shipped = { commodity, tonnes: String(Math.round((40 * hours) / 24)) };
    return {
      metric_key: request.metric_key,
      cutoff: cutoffIso(end),
      period_start: cutoffIso(start),
      value: shipped.tonnes,
      input_hashes: [hashInput(`shipments@${periodLabel(request.period)}`, shipped)],
    };
  },
};

// 4. The feed's public address (items name it, so it comes first): a free local port here.
const server = createServer();
server.listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const address = server.address();
const baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

// 5. Publish every snapshot of the past week.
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
      schedule: { every, from: feedStart },
    },
    adapters: {
      sources: { stock, shipments },
      store,
      ledger: new MemoryLedger(clock),
      signer,
      archive,
      clock,
    },
  },
  today,
);

// 6. Serve it: createFeedHandler answers every route of the spec.
const handle = createFeedHandler({
  config: {
    network: "devnet",
    publisher: { partyId: "example-publisher::1220abcd", displayName: "Example", cnsName: null },
    feedTitle: "Coffee",
    updatePolicy: "Once a day, after midnight UTC.",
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

// 7. Read it back as any consumer would: every item is verified, and the profile is passed so its
// rules are checked too. By default a feed keeps a history log: each snapshot's declaration advances
// the one before, so one declaration stays active, and its log commits to every snapshot.
const feed = followFeed(baseUrl, { profiles: [profile] });
const { items, log } = await feed.sync();
console.log(`${items.filter((i) => i.ok).length} of ${items.length} items verified`);
console.log(
  `history log: ${log?.log?.size ?? 0} snapshots, ${log?.ok ? "verified" : "not verified"}`,
);
console.table(
  feed.latest().map((i) => ({
    metric: i.metric,
    grade: i.dimensions.grade ?? "",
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
