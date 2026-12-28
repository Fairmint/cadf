/**
 * `@fairmint/cadf/testing`: a complete CADF feed in memory, for testing an
 * integration offline. It runs the spec's example methodology
 * (`spec/examples/methodology.json`) through the real publisher, over the
 * in-memory store, ledger, archive and signer, and serves it with
 * `createFeedHandler`. Items are signed and anchored exactly as a live
 * feed's are, so a consumer verifies them with no special case.
 *
 *     const feed = await createTestFeed({ snapshots: 3 });
 *     const followed = followFeed(feed.baseUrl, { fetch: feed.fetch });
 *     await followed.sync();
 *
 * It imports no Node.js built-in, so it runs in a browser too; only
 * `listen` needs Node.js.
 * The values are synthetic; the signing key is fixed and public, so never
 * trust it outside tests.
 *
 * @module @fairmint/cadf/testing
 */
import type { SignatureAlgorithm } from "../core/algorithms.js";
import { sha256Hex, utf8 } from "../core/bytes.js";
import { ed25519SeedSigner, mlDsa65SeedSigner } from "../core/signing.js";
import type { CadfItem } from "../core/types.js";
import { isoSeconds } from "../internal/time.js";
import {
  type Contribution,
  datedListSource,
  type FixtureValue,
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
  type SnapshotResult,
} from "../publisher/index.js";
import { isInstant, nextScheduled } from "../rules/schedule.js";
import {
  activeKeyFor,
  bundledMethodologyFrom,
  createFeedHandler,
  type FeedServerContext,
  feedUrls,
  MemoryFeedReader,
  type PublishedSnapshot,
  publishedLogOf,
  publishedSnapshotOf,
} from "../server/index.js";
import { listen } from "./listen.js";
import { EXAMPLE_METHODOLOGY_TEXT } from "./methodology.generated.js";

export { archiveContract, type ContractCase, storeContract } from "./contracts.js";

/** The spec's example methodology (`spec/examples/methodology.json`), parsed. */
export function exampleMethodology(): Methodology {
  return parseMethodology(EXAMPLE_METHODOLOGY_TEXT);
}

export interface TestFeedOptions {
  /** The algorithm the feed signs with. Default `ed25519`; `ml-dsa-65` tests the post-quantum path. */
  signingAlg?: SignatureAlgorithm;
  /** Snapshots to publish before `createTestFeed` returns. Default 3. */
  snapshots?: number;
  /**
   * The first snapshot's `as_of`. Default `2027-01-01T00:00:00Z`, when the
   * quarterly metrics release too.
   */
  start?: string;
  /** The time from one snapshot to the next, for example `PT1H`. Default `P1D`. */
  every?: string;
  /** Where the feed claims to be served. Default `https://feed.example.test`. Ignored with `listen`. */
  baseUrl?: string;
  /**
   * Serve the feed on a local HTTP server (`http://127.0.0.1:<port>`), for
   * code that fetches by URL and cannot take a `fetch`. Node.js 22.3+ only; call
   * `close()` when done. Default false.
   */
  listen?: boolean;
  /** Answer CORS preflights and expose `ETag`, as `createFeedHandler`'s `cors`. Default false. */
  cors?: boolean;
}

/** A published, served test feed. See `createTestFeed`. */
export interface TestFeed {
  /** The base URL to pass to `followFeed` or `discover`. */
  readonly baseUrl: string;
  readonly feedId: string;
  readonly methodology: Methodology;
  /** The `as_of` of the newest snapshot, or null before the first. */
  readonly lastAsOf: string | null;
  /**
   * A `fetch` that answers from the feed in process, with no port. Pass it as
   * the consumer's `fetch` option. A URL on another origin fails as an
   * unreachable host does; a path outside `baseUrl` is answered 404.
   */
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** The feed's request handler, for a server of your own (`Bun.serve`, a worker). */
  readonly handler: (request: Request) => Promise<Response>;
  /** Every published item, in publication order, as signed (tampering does not show here). */
  items(): CadfItem[];
  /** Publishes the next snapshot and returns its items. */
  publish(): Promise<CadfItem[]>;
  /**
   * Publishes a correction of `metric` in the snapshot at `asOf` with a new value and
   * returns its items (none when the methodology's rules hold the value).
   * A consumer sees the correction replace the original.
   */
  correct(asOf: string, metric: string, value: string): Promise<CadfItem[]>;
  /**
   * Withdraws `metric` in the snapshot at `asOf` and returns the item that says so. A consumer
   * sees the value go, with none in its place.
   */
  withdraw(asOf: string, metric: string): Promise<CadfItem[]>;
  /**
   * Serves `itemId` changed from now on, in its feed page and its archive,
   * with its signature untouched, as a compromised server or cache would.
   * `edit` defaults to changing the value. A follower that already read the
   * item does not poll it again, so tamper one the next sync reads first.
   */
  tamper(itemId: string, edit?: (item: CadfItem) => CadfItem): void;
  /** Stops the local server, if `listen` started one. */
  close(): Promise<void>;
}

const DEFAULT_START = "2027-01-01T00:00:00Z";
// A fixed, public test key: anything it signed is test data.
const TEST_SEED = new Uint8Array(32).fill(7);

function changedValue(item: CadfItem): CadfItem {
  return { ...item, value: item.value === "0" ? "1" : "0" };
}

/** A flow source that takes the amount of each period from its end. */
function amountSource(amount: (metric: string, end: string) => string): MetricSource {
  return {
    kinds: ["flow"],
    async compute(request) {
      if (request.kind !== "flow") throw new Error(`${request.metric_key} is not a flow`);
      const end = isoSeconds(request.period.end);
      const value = amount(request.metric_key, end);
      return {
        metric_key: request.metric_key,
        period_start: isoSeconds(request.period.start),
        cutoff: end,
        value,
        input_hashes: [{ input: `${request.metric_key}@${end}`, sha256: sha256Hex(utf8(value)) }],
      };
    },
  };
}

/**
 * Example values for each source the example methodology names: counts that
 * grow with each snapshot, a valuation split over six companies (so the max
 * share rule applies), and amounts for the flows. `overrides` holds corrected
 * values by metric and instant.
 */
function exampleSources(numberOf: (asOf: string) => number, overrides: Map<string, string>) {
  const lookup =
    (base: (n: number) => FixtureValue) =>
    (metric: string, asOf: string): FixtureValue => {
      const value = base(numberOf(asOf));
      const override = overrides.get(`${metric}@${asOf}`);
      if (override === undefined) return value;
      if (typeof value === "string" || !value.contributions) return override;
      // Keep the parts adding up to the total: the difference goes to the first contributor.
      const [first, ...rest] = value.contributions;
      if (!first) return override;
      const delta = BigInt(override) - BigInt(value.value);
      return {
        value: override,
        contributions: [{ ...first, value: String(BigInt(first.value) + delta) }, ...rest],
      };
    };
  const count = (base: number, step: number) =>
    fixtureSource(lookup((n) => String(base + n * step)));
  const amount = (base: number, step: number) =>
    amountSource(
      (metric, end) => overrides.get(`${metric}@${end}`) ?? String(base + numberOf(end) * step),
    );
  const valuations = (n: number): FixtureValue => {
    const contributions: Contribution[] = Array.from({ length: 6 }, (_, i) => ({
      contributor_id: `company-${i}`,
      value: String(200_000_000 + i * 30_000_000 + n * 1_500_000),
      disclosure: i === 0 ? "public" : null,
    }));
    const total = contributions.reduce((s, c) => s + BigInt(c.value), 0n);
    return { value: String(total), contributions };
  };
  return {
    "example.issuers": count(40, 1),
    "example.registers": count(30, 1),
    dated_list: datedListSource,
    "example.valuations": fixtureSource(lookup(valuations)),
    "example.holders": count(12_000, 37),
    "example.share_issuances": amount(25_000, 500),
    "example.transactions": amount(400, 3),
  };
}

/**
 * Publishes `snapshots` snapshots of the example feed and serves it. Use `fetch` (no
 * port, works in a browser) or `listen` (a real local server) to read it,
 * `publish` to publish more, `correct` to publish a correction, `withdraw` to take a value
 * back and `tamper` to serve an altered item.
 */
export async function createTestFeed(options: TestFeedOptions = {}): Promise<TestFeed> {
  const snapshots = options.snapshots ?? 3;
  if (!Number.isInteger(snapshots) || snapshots < 0)
    throw new TypeError("snapshots must be a whole number, 0 or more");
  const start = options.start ?? DEFAULT_START;
  if (!isInstant(start)) throw new TypeError(`start must be YYYY-MM-DDTHH:MM:SSZ, not ${start}`);
  const schedule = { every: options.every ?? "P1D", from: start };
  const methodology = exampleMethodology();
  const feedId = methodology.feed_id;

  let handler: (request: Request) => Promise<Response> = async () =>
    new Response(null, { status: 503 });
  let server: { origin: string; close(): Promise<void> } | null = null;
  if (options.listen) {
    server = await listen((request) => handler(request));
  }
  const baseUrl = (server?.origin ?? options.baseUrl ?? "https://feed.example.test").replace(
    /\/+$/,
    "",
  );
  const basePath = new URL(baseUrl).pathname.replace(/\/+$/, "");

  const alg = options.signingAlg ?? "ed25519";
  const seedSigner = alg === "ml-dsa-65" ? mlDsa65SeedSigner : ed25519SeedSigner;
  const active = activeKeyFor(feedId, await seedSigner("probe", TEST_SEED).publicKey(), alg);
  const store = new MemoryStore();
  const clock = new ManualClock(start);
  const archive = new MemoryArchive();
  const overrides = new Map<string, string>();
  /** The `as_of` of every snapshot, in order: its place gives the example values. */
  const asOfs: string[] = [];
  const tampered = new Map<string, (item: CadfItem) => CadfItem>();
  /** How often `tamper` was called: what is served changes with it too. */
  let edits = 0;
  let salt = 0;

  const ctx: PublisherContext = {
    methodology,
    config: {
      network: "devnet",
      mode: "root",
      methodologyUrl: feedUrls(baseUrl, feedId).methodology,
      schedule,
    },
    adapters: {
      sources: exampleSources((asOf) => Math.max(0, asOfs.indexOf(asOf)), overrides),
      store,
      ledger: new MemoryLedger(clock),
      signer: seedSigner(active.keyId, TEST_SEED),
      archive,
      clock,
      salt: () => sha256Hex(utf8(`test-salt-${salt++}`)),
    },
  };

  const published = (): PublishedSnapshot[] =>
    store.list(feedId).flatMap((s) => {
      const p = publishedSnapshotOf(s);
      return p ? [p] : [];
    });
  const served = (): PublishedSnapshot[] =>
    published().map((s) => ({
      ...s,
      items: s.items.map((i) => tampered.get(i.item_id)?.(structuredClone(i)) ?? i),
    }));

  const context: FeedServerContext = {
    config: {
      network: "devnet",
      publisher: {
        partyId: "test-publisher::1220test",
        displayName: "Test Publisher",
        cnsName: null,
      },
      feedTitle: "Test feed (synthetic data)",
      maxInterval: schedule.every,
      mode: "root",
      observers: [],
      configuredKeys: [],
      pageSize: 100,
      // The clock moves only when the test publishes, so nothing needs to settle.
      settleSeconds: 0,
    },
    bundled: bundledMethodologyFrom(methodology),
    reader: new MemoryFeedReader(
      feedId,
      served,
      async () => publishedLogOf(await store.loadLog(feedId), store.list(feedId)),
      () => `${store.version()} ${edits}`,
    ),
    archive: { get: async (key) => archive.text(key) ?? null },
    activeKey: async () => active,
    baseUrl,
    feedStart: start,
    now: () => clock.now(),
  };
  handler = createFeedHandler(context, { basePath, cors: options.cors === true });

  const origin = new URL(baseUrl).origin;
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== origin)
      throw new TypeError(`fetch failed: the test feed serves ${origin} only`);
    return handler(request);
  };

  const itemsOf = (result: SnapshotResult): CadfItem[] =>
    publishedSnapshotOf(result.state)?.items ?? [];
  /** Moves the clock forward, to `at` or one second, whichever is later. */
  const tick = (at: string) => {
    const next = Math.max(clock.now().getTime() + 1000, Date.parse(at));
    clock.set(new Date(next));
  };

  const feed: TestFeed = {
    baseUrl,
    feedId,
    methodology,
    get lastAsOf() {
      return asOfs.at(-1) ?? null;
    },
    fetch,
    handler: (request) => handler(request),
    items: () => published().flatMap((s) => s.items),
    async publish() {
      const last = asOfs.at(-1);
      const asOf = last === undefined ? start : nextScheduled(schedule, last);
      asOfs.push(asOf);
      tick(asOf);
      return itemsOf(await runSnapshot(ctx, asOf));
    },
    async correct(asOf, metric, value) {
      overrides.set(`${metric}@${asOf}`, value);
      tick(clock.now().toISOString());
      return itemsOf(await runCorrection(ctx, asOf, [metric]));
    },
    async withdraw(asOf, metric) {
      tick(clock.now().toISOString());
      return itemsOf(await runCorrection(ctx, asOf, [metric], { withdraw: true }));
    },
    tamper(itemId, edit = changedValue) {
      tampered.set(itemId, edit);
      edits++;
    },
    close: async () => {
      await server?.close();
    },
  };
  try {
    for (let i = 0; i < snapshots; i++) await feed.publish();
  } catch (e) {
    await feed.close();
    throw e;
  }
  return feed;
}
