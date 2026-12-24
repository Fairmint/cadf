import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { followFeed } from "../../src/index.js";
import { MemoryLedger } from "../../src/publisher/index.js";
import { type CorrectionQueue, MemoryFreezeStore } from "../../src/runtime/index.js";
import { type ServiceConfig, serviceConfigFromEnv } from "../../src/service/config.js";
import { nodeFiles } from "../../src/service/files.js";
import { type RunningService, startService } from "../../src/service/service.js";
import { addDays } from "../helpers/time.js";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const address = probe.address();
  await new Promise((done) => probe.close(done));
  return typeof address === "object" && address ? address.port : 0;
}

// The deployable example: the files the Dockerfile ships and docs/publishing.md walks through.
const EXAMPLE = fileURLToPath(new URL("../../examples/publisher-service", import.meta.url));

const quiet = { info() {}, warn() {}, error() {} };
const running: RunningService[] = [];
afterEach(async () => {
  for (const s of running.splice(0)) await s.close();
});

async function fixture(demo: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "cadf-service-"));
  const port = await freePort();
  const today = `${new Date().toISOString().slice(0, 10)}T00:00:00Z`;
  const config: ServiceConfig = {
    methodologyFile: join(EXAMPLE, "methodology.json"),
    sourcesModule: join(EXAMPLE, "sources.mjs"),
    profileFiles: [join(EXAMPLE, "profile.json")],
    stateDir: join(dir, "state"),
    baseUrl: `http://127.0.0.1:${port}`,
    host: "127.0.0.1",
    port,
    network: "devnet",
    mode: "root",
    publisherParty: demo ? null : `example-publisher::1220${"ab".repeat(32)}`,
    displayName: "Example",
    feedTitle: null,
    schedule: { every: "P1D", from: addDays(today, -2) },
    observers: [],
    signingAlg: "ed25519",
    signingSeed: demo ? null : Uint8Array.from({ length: 32 }, (_, i) => i + 1),
    sweepMinutes: 60,
    settleSeconds: 0,
    cors: false,
    demo,
  };
  return config;
}

async function syncedValues(baseUrl: string) {
  const feed = followFeed(baseUrl);
  const { items, log } = await feed.sync();
  return { verified: items.filter((i) => i.ok).length, total: items.length, log, feed };
}

describe("startService", () => {
  it("publishes the missed days and serves a feed a consumer verifies", async () => {
    const config = await fixture(true);
    const service = await startService(config, { env: {}, log: quiet, autoSweep: false });
    running.push(service);

    const result = await service.sweep();
    expect(result?.snapshots.map((s) => s.status)).toEqual(["published", "published", "published"]);

    // Three days of a point in two grades and a flow.
    const { verified, total, log, feed } = await syncedValues(config.baseUrl);
    expect(total).toBe(9);
    expect(verified).toBe(9);
    expect(log?.ok).toBe(true);
    // The flow's first release starts at its series_start; each later one where the last ended.
    const shipped = feed
      .items()
      .filter((i) => i.metric === "example-warehouse/shipped")
      .sort((a, b) => (a.as_of < b.as_of ? -1 : 1));
    expect(shipped.map((i) => i.period_start)).toEqual([
      "2026-12-01T00:00:00Z",
      shipped[0]?.period_end,
      shipped[1]?.period_end,
    ]);
    expect(shipped.at(-1)?.period_end).toBe(addDays(config.schedule.from, 2));
    expect((await fetch(`${config.baseUrl}/healthz`)).status).toBe(200);
  });

  it("signs with ML-DSA-65 when CADF_SIGNING_ALG selects it", async () => {
    const config = { ...(await fixture(true)), signingAlg: "ml-dsa-65" as const };
    const service = await startService(config, { env: {}, log: quiet, autoSweep: false });
    running.push(service);
    await service.sweep();
    const { verified, total, feed } = await syncedValues(config.baseUrl);
    expect([verified, total]).toEqual([9, 9]);
    expect(new Set(feed.items().map((i) => i.signature?.alg))).toEqual(new Set(["ml-dsa-65"]));
  });

  it("keeps its state across a restart and publishes nothing twice", async () => {
    const config = await fixture(false);
    // The ledger is injected: a real one is Canton, which the process keeps on its own.
    const ledger = new MemoryLedger({ now: () => new Date() });
    const first = await startService(config, { env: {}, log: quiet, autoSweep: false, ledger });
    await first.sweep();
    await first.close();

    const second = await startService(config, { env: {}, log: quiet, autoSweep: false, ledger });
    running.push(second);
    const again = await second.sweep();
    expect(again?.snapshots).toEqual([]);
    expect(ledger.declarations.length).toBe(3);
    expect((await syncedValues(config.baseUrl)).verified).toBe(9);
  });

  it("makes the state directory itself, also when only directories in it are used", async () => {
    const config = await fixture(false);
    const made = vi.spyOn(nodeFiles, "makeDir");
    const now = () => new Date();
    const options = { env: {}, log: quiet, autoSweep: false, ledger: new MemoryLedger({ now }) };
    const corrections = {} as CorrectionQueue;
    running.push(
      await startService(config, { ...options, corrections, freezes: new MemoryFreezeStore(now) }),
    );
    // `makeDirectory` syncs the name of the directory it is asked for.
    expect(made).toHaveBeenCalledWith(config.stateDir);
    made.mockRestore();
  });

  it("gives a sweep asked for during a run that run's result, and runs nothing twice", async () => {
    const config = await fixture(false);
    const ledger = new MemoryLedger({ now: () => new Date() });
    const service = await startService(config, { env: {}, log: quiet, autoSweep: false, ledger });
    running.push(service);
    const first = service.sweep();
    const second = service.sweep();
    expect(second).toBe(first);
    expect((await first)?.snapshots).toHaveLength(3);
    // Once the run is over, a new sweep runs again and finds nothing left to publish.
    expect((await service.sweep())?.snapshots).toEqual([]);
    expect(ledger.declarations.length).toBe(3);
  });

  it("refuses a methodology that names a source the module does not export", async () => {
    const config = await fixture(true);
    const empty = join(dirname(config.stateDir), "empty-sources.mjs");
    writeFileSync(empty, "export const sources = {};\n");
    await expect(
      startService({ ...config, sourcesModule: empty }, { env: {}, log: quiet, autoSweep: false }),
    ).rejects.toThrow("no source for source_key stock");
  });

  it("refuses a source that does not state its kinds", async () => {
    const config = await fixture(true);
    const file = join(dirname(config.stateDir), "kindless-sources.mjs");
    writeFileSync(
      file,
      "export const sources = { stock: { kinds: ['point'], compute() {} }, shipments: { compute() {} } };\n",
    );
    await expect(
      startService({ ...config, sourcesModule: file }, { env: {}, log: quiet, autoSweep: false }),
    ).rejects.toThrow(/every MetricSource states its `kinds`.*shipments does not/);
  });

  it("refuses a flow bound to a source that computes only points", async () => {
    const config = await fixture(true);
    const file = join(dirname(config.stateDir), "point-sources.mjs");
    writeFileSync(
      file,
      "export const sources = { stock: { kinds: ['point'], compute() {} }, shipments: { kinds: ['point'], compute() {} } };\n",
    );
    await expect(
      startService({ ...config, sourcesModule: file }, { env: {}, log: quiet, autoSweep: false }),
    ).rejects.toThrow(
      "example-warehouse/shipped:registry-scoped/example%3Acoffee is a flow, and source shipments computes point",
    );
  });
});

describe("serviceConfigFromEnv", () => {
  const base = {
    CADF_METHODOLOGY: "m.json",
    CADF_SOURCES: "s.mjs",
    CADF_BASE_URL: "https://feed.example.com/",
    CADF_FEED_START: "2027-01-02T00:00:00Z",
  };

  it("lists every problem at once", () => {
    expect(() => serviceConfigFromEnv({ CADF_PORT: "x", CADF_NETWORK: "the moon" })).toThrow(
      /CADF_METHODOLOGY is required[\s\S]*CADF_SOURCES is required[\s\S]*CADF_BASE_URL is required[\s\S]*CADF_NETWORK must be[\s\S]*CADF_PORT must be/,
    );
  });

  it("refuses a sweep interval the timer cannot hold", () => {
    expect(serviceConfigFromEnv({ ...base, CADF_SWEEP_MINUTES: "35791" }).sweepMinutes).toBe(35791);
    expect(() => serviceConfigFromEnv({ ...base, CADF_SWEEP_MINUTES: "43200" })).toThrow(
      "CADF_SWEEP_MINUTES must be a number of minutes from 1 to 35791",
    );
  });

  it("is a demo without a ledger, never on mainnet", () => {
    expect(serviceConfigFromEnv(base)).toMatchObject({
      demo: true,
      baseUrl: "https://feed.example.com",
      network: "devnet",
    });
    expect(() => serviceConfigFromEnv({ ...base, CADF_NETWORK: "mainnet" })).toThrow(
      "CADF_LEDGER_JSON_API_URL is required on mainnet",
    );
  });

  it("needs the party and a signing seed once a ledger is configured", () => {
    const withLedger = { ...base, CADF_LEDGER_JSON_API_URL: "http://ledger.invalid" };
    expect(() => serviceConfigFromEnv(withLedger)).toThrow(/CADF_PUBLISHER_PARTY is required/);
    expect(() => serviceConfigFromEnv(withLedger)).toThrow(/CADF_SIGNING_SEED is required/);
    const config = serviceConfigFromEnv({
      ...withLedger,
      CADF_PUBLISHER_PARTY: "p::1220ab",
      CADF_SIGNING_SEED: "ab".repeat(32),
    });
    expect(config.demo).toBe(false);
    expect(config.signingSeed).toHaveLength(32);
    expect(config.signingAlg).toBe("ed25519");
    expect(serviceConfigFromEnv({ ...base, CADF_SIGNING_ALG: "ml-dsa-65" }).signingAlg).toBe(
      "ml-dsa-65",
    );
    expect(() => serviceConfigFromEnv({ ...base, CADF_SIGNING_ALG: "ml-dsa-87" })).toThrow(
      /CADF_SIGNING_ALG must be ed25519 or ml-dsa-65/,
    );
    expect(() =>
      serviceConfigFromEnv({
        ...withLedger,
        CADF_PUBLISHER_PARTY: "p::1220ab",
        CADF_SIGNING_SEED: "ab".repeat(32),
        CADF_OBSERVERS: "other::1, p::1220ab",
      }),
    ).toThrow(/CADF_OBSERVERS must not name the publisher party/);
  });
});
