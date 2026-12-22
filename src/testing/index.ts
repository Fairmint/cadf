/**
 * `@fairmint/cadf/testing`: a complete CADF feed in memory, for testing an
 * integration offline. It runs the spec's example methodology
 * (`spec/examples/methodology.json`) through the real publisher, over the
 * in-memory store, ledger, archive and signer, and serves it with
 * `createFeedHandler`. Items are signed and anchored exactly as a live
 * feed's are, so a consumer verifies them with no special case.
 *
 *     const feed = await createTestFeed({ days: 3 });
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
import {
  type Contribution,
  dailySumSource,
  datedListSource,
  type FixtureValue,
  fixtureSource,
  ManualClock,
  MemoryArchive,
  MemoryLedger,
  MemoryStore,
  type Methodology,
  type PublisherContext,
  parseMethodology,
  runCorrection,
  runSnapshot,
  type SnapshotResult,
} from "../publisher/index.js";
import { addDays, daysBetween } from "../rules/dates.js";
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
  /** Days to publish before `createTestFeed` returns. Default 3. */
  days?: number;
  /**
   * The feed's first day. Default `2026-12-31`, a quarter end, so the first
   * day releases the quarterly metrics as well as the daily ones.
   */
  startDate?: string;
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
  /** The newest day published, or null before the first. */
  readonly lastDate: string | null;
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
  /** Publishes the next day and returns its items. */
  publishDay(): Promise<CadfItem[]>;
  /**
   * Publishes a correction of `metric` on `date` with a new value and
   * returns its items (none when the methodology's rules hold the value).
   * A consumer sees the correction replace the original.
   */
  correct(date: string, metric: string, value: string): Promise<CadfItem[]>;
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

const DEFAULT_START = "2026-12-31";
// A fixed, public test key: anything it signed is test data.
const TEST_SEED = new Uint8Array(32).fill(7);

function changedValue(item: CadfItem): CadfItem {
  return { ...item, value: item.value === "0" ? "1" : "0" };
}

/**
 * Example values for each source the example methodology names: counts that
 * grow day by day, a valuation split over six companies (so the max share
 * rule applies), and daily amounts for the flows. `overrides` holds corrected
 * values by metric and date (for a flow, that day's amount).
 */
function exampleSources(start: string, overrides: Map<string, string>) {
  const day = (date: string) => Math.max(0, daysBetween(start, date));
  const lookup =
    (base: (date: string) => FixtureValue) =>
    (metric: string, date: string): FixtureValue => {
      const value = base(date);
      const override = overrides.get(`${metric}@${date}`);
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
  const count = (base: number, perDay: number) =>
    fixtureSource(lookup((date) => String(base + day(date) * perDay)));
  const valuations = (date: string): FixtureValue => {
    const contributions: Contribution[] = Array.from({ length: 6 }, (_, i) => ({
      contributor_id: `company-${i}`,
      value: String(200_000_000 + i * 30_000_000 + day(date) * 1_500_000),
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
    "example.share_issuances": dailySumSource(lookup((date) => String(25_000 + day(date) * 500))),
    "example.ledger_activity": dailySumSource(lookup((date) => String(400 + day(date) * 3))),
  };
}

/**
 * Publishes the example feed for `days` days and serves it. Use `fetch` (no
 * port, works in a browser) or `listen` (a real local server) to read it,
 * `publishDay` to publish more, `correct` to publish a correction and
 * `tamper` to serve an altered item.
 */
export async function createTestFeed(options: TestFeedOptions = {}): Promise<TestFeed> {
  const days = options.days ?? 3;
  if (!Number.isInteger(days) || days < 0)
    throw new TypeError("days must be a whole number, 0 or more");
  const start = options.startDate ?? DEFAULT_START;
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
  const clock = new ManualClock(`${start}T00:00:00Z`);
  const archive = new MemoryArchive();
  const overrides = new Map<string, string>();
  const tampered = new Map<string, (item: CadfItem) => CadfItem>();
  /** How often `tamper` was called: what is served changes with it too. */
  let edits = 0;
  let salt = 0;

  const ctx: PublisherContext = {
    methodology,
    config: {
      network: "devnet",
      mode: "root",
      padToTreeSize: 8,
      methodologyUrl: feedUrls(baseUrl, feedId).methodology,
      feedStart: start,
    },
    adapters: {
      sources: exampleSources(start, overrides),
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

  let lastDate: string | null = null;
  const feed: TestFeed = {
    baseUrl,
    feedId,
    methodology,
    get lastDate() {
      return lastDate;
    },
    fetch,
    handler: (request) => handler(request),
    items: () => published().flatMap((s) => s.items),
    async publishDay() {
      const date = lastDate === null ? start : addDays(lastDate, 1);
      // Shortly after the day's cutoff, as a daily job runs.
      tick(`${addDays(date, 1)}T00:31:00Z`);
      const result = await runSnapshot(ctx, date);
      lastDate = date;
      return itemsOf(result);
    },
    async correct(date, metric, value) {
      overrides.set(`${metric}@${date}`, value);
      tick(clock.now().toISOString());
      return itemsOf(await runCorrection(ctx, date, [metric]));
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
    for (let i = 0; i < days; i++) await feed.publishDay();
  } catch (e) {
    await feed.close();
    throw e;
  }
  return feed;
}
