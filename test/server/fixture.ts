/**
 * A published feed for the server tests: the example methodology, run by the
 * publisher over the in-memory adapters across a quarter start, plus a
 * correction published an hour later, served by `src/server` over
 * `MemoryFeedReader.fromStore`.
 */
import { sha256Hex, utf8 } from "../../src/core/bytes.js";
import { canonicalize } from "../../src/core/canonical-json.js";
import { ed25519SeedSigner } from "../../src/core/signing.js";
import {
  dailySumSource,
  datedListSource,
  fixtureSource,
  ManualClock,
  MemoryArchive,
  MemoryLedger,
  MemoryStore,
  type Methodology,
  type PublisherContext,
  runCorrection,
  runThrough,
} from "../../src/publisher/index.js";
import {
  activeKeyFor,
  bundledMethodologyFrom,
  createFeedHandler,
  type FeedHost,
  type FeedServerContext,
  feedUrls,
  MemoryFeedReader,
  type ServingConfig,
} from "../../src/server/index.js";
import { exampleMethodology } from "../../src/testing/index.js";
import type { HttpClient } from "../../src/validate/index.js";
import { daysBetween } from "../helpers/time.js";

export const BASE_PATH = "/cadf";
export const ORIGIN = "https://feed.example";
export const BASE_URL = `${ORIGIN}${BASE_PATH}`;
/** The example feed's id, and the path its feed-scoped routes are under. */
export const FEED_ID = "example-equity";
export const FEED_PATH = `${BASE_PATH}/${FEED_ID}`;
export const FEED_START = "2026-12-28T00:00:00Z";
export const THROUGH = "2027-01-03T00:00:00Z";
/** A made-up party id for tests only. */
export const PUBLISHER_PARTY = "example-publisher::1220aaaa";

export interface FeedFixture {
  ctx: PublisherContext;
  context: FeedServerContext;
  store: MemoryStore;
  archive: MemoryArchive;
  methodology: Methodology;
  keyId: string;
}

/**
 * The example feed, or with `feedId` the same methodology under another feed
 * id and methodology name (`<feed id>-0.1`), signed with another key: a
 * second feed for a host that serves several. `keyId` names that key otherwise.
 */
export async function publishedFeed(feedId?: string, keyId?: string): Promise<FeedFixture> {
  const example = exampleMethodology();
  const methodology =
    feedId === undefined ? example : { ...example, feed_id: feedId, name: `${feedId}-0.1` };
  const seed = new Uint8Array(32).fill(feedId === undefined ? 9 : 11);
  const probe = ed25519SeedSigner("probe", seed);
  const own = activeKeyFor(methodology.feed_id, await probe.publicKey());
  const active = { ...own, keyId: keyId ?? own.keyId };
  const signer = ed25519SeedSigner(active.keyId, seed);
  const store = new MemoryStore();
  const clock = new ManualClock("2027-01-03T00:31:00Z");
  const ledger = new MemoryLedger(clock);
  const archive = new MemoryArchive();
  const urls = feedUrls(BASE_URL, methodology.feed_id);
  const day = (asOf: string) => daysBetween(FEED_START, asOf);
  const count = (base: number, perDay: number) =>
    fixtureSource((_key, asOf) => String(base + Math.floor(day(asOf) * perDay)));
  let salt = 0;
  const ctx: PublisherContext = {
    methodology,
    config: {
      network: "devnet",
      mode: "root",
      padToTreeSize: 16,
      methodologyUrl: urls.methodology,
      observers: [],
      schedule: { every: "P1D", from: FEED_START },
    },
    adapters: {
      sources: {
        "example.issuers": count(41, 1),
        "example.registers": count(37, 1),
        dated_list: datedListSource,
        "example.valuations": count(1_234_567_890, 13_579),
        "example.holders": count(4_321, 3),
        "example.share_issuances": dailySumSource((_k, asOf) =>
          String(1_000 + 10 * Number(asOf.slice(8, 10))),
        ),
        "example.transactions": dailySumSource(() => "3"),
      },
      store,
      ledger,
      signer,
      archive,
      clock,
      salt: () => sha256Hex(utf8(`salt-${salt++}`)),
    },
  };
  await runThrough(ctx, THROUGH);
  clock.advance(3600_000);
  await runCorrection(ctx, "2026-12-31T00:00:00Z", ["example.com/issuers_count"]);

  const config: ServingConfig = {
    network: "devnet",
    publisher: { partyId: PUBLISHER_PARTY, displayName: "Example Registry", cnsName: null },
    feedTitle: "Example Registry equity aggregates",
    maxInterval: "P1D",
    mode: "root",
    observers: [],
    configuredKeys: [],
    pageSize: 500,
    settleSeconds: 120,
  };
  const context: FeedServerContext = {
    config,
    bundled: bundledMethodologyFrom(methodology),
    reader: MemoryFeedReader.fromStore(store, methodology.feed_id),
    archive: { get: async (key) => archive.text(key) ?? null },
    activeKey: async () => active,
    baseUrl: BASE_URL,
    feedStart: FEED_START,
    now: () => new Date("2027-01-10T00:00:00Z"),
  };
  // The bundled text is the hashed text (SPEC.md 10).
  if (context.bundled.text !== canonicalize(methodology)) throw new Error("fixture methodology");
  return { ctx, context, store, archive, methodology, keyId: active.keyId };
}

export interface Served {
  status: number;
  headers: Headers;
  body: string;
}

/** A request against `context`, by absolute URL, served by the shipped `createFeedHandler`. */
export async function request(
  context: FeedServerContext | FeedHost,
  url: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<Served> {
  const u = new URL(url);
  if (u.origin !== ORIGIN) return { status: 404, headers: new Headers(), body: "" };
  const res = await createFeedHandler(context, { basePath: BASE_PATH })(
    new Request(u, { method, headers }),
  );
  return { status: res.status, headers: res.headers, body: await res.text() };
}

/** The validator's HTTP client, served in process. */
export function httpClient(context: () => FeedServerContext | FeedHost): HttpClient {
  return {
    async get(url, headers) {
      const res = await request(context(), url, headers ?? {});
      return { status: res.status, header: (n) => res.headers.get(n), body: res.body };
    },
  };
}
