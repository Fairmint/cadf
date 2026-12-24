/** A `startFeeds` for tests: the example's coffee and tea, from a feeds file, with sources a test can break. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LedgerClient } from "../../src/publisher/index.js";
import { ManualClock, MemoryLedger } from "../../src/publisher/index.js";
import { type RunningFeeds, startFeeds } from "../../src/service/feeds.js";
import { feedsConfigFromEnv } from "../../src/service/feeds-config.js";
import type { FeedParts, FeedsOptions } from "../../src/service/options.js";
import type { FeedsStatus } from "../../src/service/status.js";
import { type ValidationReport, validateFeed } from "../../src/validate/index.js";
import { parseProfile } from "../../src/validate/profiles.js";
import { EXAMPLE, fetchAt, recordedLog } from "./service.js";

/**
 * Sources of plain JavaScript. A file `<name>-broken` beside the module makes
 * the sources throw, one `<name>-down` the factory, and `<name>-value` holds
 * the stock.
 */
const moduleText = (name: string) => `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const at = (suffix) => new URL("./${name}-" + suffix, import.meta.url);
const iso = (date) => date.toISOString().replace(".000Z", "Z");
const answer = (request, end, more) => {
  if (existsSync(at("broken"))) throw new Error("Acme holds 7 of ${name}");
  const value = existsSync(at("value")) ? readFileSync(at("value"), "utf8") : "40";
  return { metric_key: request.metric_key, cutoff: iso(end), value, input_hashes: [], ...more };
};
export const sources = async () => {
  if (existsSync(at("down"))) throw new Error("no database at Acme");
  appendFileSync(at("opened"), "x");
  return {
    stock: { kinds: ["point"], compute: async (r) => answer(r, r.cutoff) },
    shipments: {
      kinds: ["flow"],
      compute: async (r) => answer(r, r.period.end, { period_start: iso(r.period.start) }),
    },
  };
};
export const close = () => appendFileSync(at("closed"), "x");
`;

export type FeedEntry = Record<string, unknown>;

export interface TestFeeds {
  dir: string;
  /** `CADF_STATE_DIR`. */
  stateDir: string;
  env: Record<string, string>;
  /** The feeds file, as the next start finds it. */
  feeds: Record<string, FeedEntry>;
  clock: ManualClock;
  ledger: MemoryLedger;
  log: ReturnType<typeof recordedLog>;
  /** Makes or removes the file `name`, which the sources look for. */
  set(name: string, text?: string): void;
  unset(name: string): void;
  start(
    options?: Partial<FeedsOptions> & { ledger?: LedgerClient },
  ): Promise<RunningFeeds & { url: string }>;
  stop(): Promise<void>;
}

/** Feed start 2026-12-02T00:00:00Z for coffee and 2026-12-03T00:00:00Z for tea, with the clock on 2026-12-05T00:00:00Z. */
export function testFeeds(): TestFeeds {
  const dir = mkdtempSync(join(tmpdir(), "cadf-feeds-"));
  const clock = new ManualClock("2026-12-04T00:30:00Z");
  const ledger = new MemoryLedger(clock);
  const log = recordedLog();
  const running: RunningFeeds[] = [];
  const set = (name: string, text = "") => writeFileSync(join(dir, name), text);
  for (const name of ["coffee", "tea"]) set(`${name}.mjs`, moduleText(name));
  const entry = (name: string, file: string, start: string) => ({
    methodology: join(EXAMPLE, file),
    profiles: [join(EXAMPLE, "profile.json")],
    sources: `${name}.mjs`,
    feed_start: start,
  });
  const world: TestFeeds = {
    dir,
    stateDir: join(dir, "state"),
    env: {
      CADF_FEEDS: join(dir, "feeds.json"),
      CADF_STATE_DIR: join(dir, "state"),
      CADF_BASE_URL: "http://feed.test",
      CADF_HOST: "127.0.0.1",
      CADF_PORT: "0",
      CADF_PUBLISHER_PARTY: `example-publisher::1220${"ab".repeat(32)}`,
      CADF_SIGNING_SEED: "01".repeat(32),
      CADF_SETTLE_SECONDS: "0",
    },
    feeds: {
      coffee: entry("coffee", "methodology.json", "2026-12-02T00:00:00Z"),
      tea: entry("tea", "tea-methodology.json", "2026-12-03T00:00:00Z"),
    },
    clock,
    ledger,
    log,
    set,
    unset: (name) => rmSync(join(dir, name)),
    async start({ ledger: given = ledger, parts, ...options } = {}) {
      set("feeds.json", JSON.stringify({ feeds: world.feeds }));
      const partsOf = (feedId: string): FeedParts => ({ ledger: given, ...parts?.(feedId) });
      const service = await startFeeds(feedsConfigFromEnv(world.env, partsOf), {
        env: world.env,
        log,
        autoSweep: false,
        clock,
        parts: partsOf,
        ...options,
      });
      running.push(service);
      return { ...service, url: `http://127.0.0.1:${service.port}` };
    },
    async stop() {
      for (const service of running.splice(0)) await service.close();
    },
  };
  return world;
}

/** Validates every feed at `url` from its start, through the public routes. */
export function validated(url: string): Promise<ValidationReport> {
  return validateFeed({
    baseUrl: "http://feed.test",
    fetch: fetchAt(url),
    since: "start",
    profiles: [parseProfile(readFileSync(join(EXAMPLE, "profile.json"), "utf8"))],
  });
}

export async function statusAt(url: string): Promise<FeedsStatus> {
  return (await fetch(`${url}/status`)).json() as Promise<FeedsStatus>;
}
