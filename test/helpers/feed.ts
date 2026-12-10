/**
 * A publisher environment for runtime tests: the example methodology,
 * fixture sources, a deterministic salt and clock, and any Store. It matches
 * the environment publishers' own job tests use, so replayed values agree.
 */
import { ed25519SeedSigner, type Signer, sha256Hex, utf8 } from "../../src/core/index.js";
import {
  type Contribution,
  dailySumSource,
  datedListSource,
  fixtureSource,
  type LedgerClient,
  ManualClock,
  MemoryArchive,
  MemoryLedger,
  type Methodology,
  type PublisherContext,
  type Store,
} from "../../src/publisher/index.js";
import { daysBetween } from "../../src/rules/index.js";
import { exampleMethodology } from "../../src/testing/index.js";

export { exampleMethodology };

export const FEED_START = "2026-06-01";

const day = (date: string) => daysBetween(FEED_START, date);

function companies(date: string): Contribution[] {
  const d = Math.max(0, day(date));
  return Array.from({ length: 6 }, (_, i) => ({
    contributor_id: `co-${i}`,
    value: String(20_000_000 + i * 3_000_000 + d * 150_000 * (1 + (i % 3))),
    disclosure: i === 0 ? ("public" as const) : null,
  }));
}

export interface FeedEnv {
  ctx: PublisherContext;
  ledger: MemoryLedger;
  archive: MemoryArchive;
  clock: ManualClock;
  signer: Signer;
}

export function feedEnv(
  store: Store,
  opts: { ledger?: (l: MemoryLedger) => LedgerClient; methodology?: Methodology } = {},
): FeedEnv {
  const clock = new ManualClock("2027-01-01T00:31:00Z");
  const ledger = new MemoryLedger(clock);
  const archive = new MemoryArchive();
  const signer = ed25519SeedSigner("test-key-1", new Uint8Array(32).fill(7));
  let salt = 0;
  const count = (base: number, perDay: number) =>
    fixtureSource((_key, date) => String(base + Math.floor(day(date) * perDay)));
  const ctx: PublisherContext = {
    methodology: opts.methodology ?? exampleMethodology(),
    config: {
      network: "devnet",
      mode: "root",
      padToTreeSize: 4,
      methodologyUrl: (name) => `https://feed.example.test/methodology/${name}`,
      observers: [],
      feedStart: FEED_START,
    },
    adapters: {
      sources: {
        "example.issuers": count(40, 0.5),
        "example.registers": count(30, 0.4),
        dated_list: datedListSource,
        "example.valuations": fixtureSource((_k, date) => {
          const contributions = companies(date);
          return {
            value: String(contributions.reduce((s, c) => s + BigInt(c.value), 0n)),
            contributions,
          };
        }),
        "example.holders": count(12_000, 37),
        "example.share_issuances": dailySumSource((_k, date) =>
          String(1_000 + 10 * Number(date.slice(8, 10))),
        ),
        "example.ledger_activity": dailySumSource(() => "3"),
      },
      store,
      ledger: opts.ledger ? opts.ledger(ledger) : ledger,
      signer,
      archive,
      clock,
      salt: () => sha256Hex(utf8(`salt-${salt++}`)),
    },
  };
  return { ctx, ledger, archive, clock, signer };
}
