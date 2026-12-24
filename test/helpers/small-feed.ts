/**
 * A small feed for tests that run a publisher over a store or a ledger of
 * their own: two counts a day, and a scenario that goes through every kind of
 * store write (daily snapshots, a correction, an observer change).
 */
import { sha256Hex, utf8 } from "../../src/core/bytes.js";
import { ed25519SeedSigner } from "../../src/core/signing.js";
import {
  type ArchiveWriter,
  dailySumSource,
  fixtureSource,
  type LedgerClient,
  ManualClock,
  MemoryArchive,
  MemoryLedger,
  type Methodology,
  type PublisherContext,
  parseMethodology,
  runCorrection,
  runThrough,
  type Store,
} from "../../src/publisher/index.js";
import { activeKeyFor } from "../../src/server/index.js";

export const SMALL_START = "2026-12-02T00:00:00Z";

const metric = (key: string, kind: "point" | "flow", source: string) => ({
  key,
  kind,
  unit: "count",
  profile: "equity/0.1",
  source_key: source,
  trust: "declared",
  aggregation: "publisher",
  ...(kind === "flow" ? { series_start: "2026-12-01T00:00:00Z" } : {}),
  description: "A count for tests.",
});

export function smallMethodology(): Methodology {
  return parseMethodology(
    JSON.stringify({
      cadf_methodology: "0.3",
      name: "small-0.1",
      feed_id: "small",
      spec_version: "0.4",
      description: "A feed for tests.",
      asset: { id_scheme: "registry-scoped", id: "example:small", asset_class: "equity" },
      metrics: [
        metric("example.com/parts", "point", "parts"),
        metric("example.com/moves", "flow", "moves"),
      ],
    }),
  );
}

export interface SmallFeed {
  ctx: PublisherContext;
  clock: ManualClock;
  archive: ArchiveWriter;
}

/** Runs of one feed over `store`; salts differ at every call, as a real publisher's do. */
export async function smallFeed(
  store: Store,
  parts: { ledger?: LedgerClient; clock?: ManualClock; archive?: ArchiveWriter } = {},
): Promise<SmallFeed> {
  const methodology = smallMethodology();
  const seed = new Uint8Array(32).fill(3);
  const probe = ed25519SeedSigner("probe", seed);
  const { keyId } = activeKeyFor(methodology.feed_id, await probe.publicKey());
  const clock = parts.clock ?? new ManualClock("2026-12-02T12:00:00Z");
  const archive = parts.archive ?? new MemoryArchive();
  let salt = 0;
  const run = Math.random();
  const ctx: PublisherContext = {
    methodology,
    config: {
      network: "devnet",
      mode: "root",
      padToTreeSize: 4,
      methodologyUrl: (name) => `https://feed.example/methodology/${name}`,
      observers: [],
      schedule: { every: "P1D", from: SMALL_START },
    },
    adapters: {
      sources: {
        parts: fixtureSource((_key, asOf) => String(100 + Number(asOf.slice(8, 10)))),
        moves: dailySumSource(() => "4"),
      },
      store,
      ledger: parts.ledger ?? new MemoryLedger(clock),
      signer: ed25519SeedSigner(keyId, seed),
      archive,
      clock,
      salt: () => sha256Hex(utf8(`${run} ${salt++}`)),
    },
  };
  return { ctx, clock, archive };
}

/**
 * The scenario, step by step: two days, a correction of the first, then a day
 * under another observer list (an observer change of the head comes first).
 * Every step may be run again after it failed or finished.
 */
export const SMALL_SCENARIO: readonly { name: string; run(feed: SmallFeed): Promise<unknown> }[] = [
  {
    name: "two days",
    run: ({ ctx, clock }) => {
      clock.set(new Date("2026-12-03T00:31:00Z"));
      return runThrough(ctx, "2026-12-03T00:00:00Z");
    },
  },
  {
    name: "a correction",
    run: ({ ctx, clock }) => {
      clock.set(new Date("2026-12-03T06:00:00Z"));
      return runCorrection(ctx, "2026-12-02T00:00:00Z", ["example.com/parts"], { revision: 2 });
    },
  },
  {
    name: "a day after an observer change",
    run: ({ ctx, clock }) => {
      clock.set(new Date("2026-12-04T00:31:00Z"));
      const config = { ...ctx.config, observers: ["reader::1220aa"] };
      return runThrough({ ...ctx, config }, "2026-12-04T00:00:00Z");
    },
  },
];
