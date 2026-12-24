/** A `startService` for tests: the example's methodology and sources, a set clock, a free port and a log to read. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ManualClock, MemoryLedger } from "../../src/publisher/index.js";
import type { ServiceConfig } from "../../src/service/config.js";
import type { StartOptions } from "../../src/service/options.js";
import { type RunningService, startService } from "../../src/service/service.js";

/** The deployable example: the files the Dockerfile ships and docs/publishing.md walks through. */
export const EXAMPLE = fileURLToPath(new URL("../../examples/publisher-service", import.meta.url));

export interface LogLine {
  level: "info" | "warn" | "error";
  message: string;
  data: Record<string, unknown> | undefined;
}

export function recordedLog() {
  const lines: LogLine[] = [];
  const at =
    (level: LogLine["level"]) =>
    (message: string, data?: Record<string, unknown>): void => {
      lines.push({ level, message, data });
    };
  return { lines, info: at("info"), warn: at("warn"), error: at("error") };
}

export interface TestService {
  config: ServiceConfig;
  clock: ManualClock;
  ledger: MemoryLedger;
  log: ReturnType<typeof recordedLog>;
  dir: string;
  /** Starts it, on a port of its own, again and again over one state directory. */
  start(options?: Partial<StartOptions>): Promise<RunningService & { url: string }>;
  /** Stops everything `start` started. */
  stop(): Promise<void>;
}

/**
 * Feed start 2026-12-02T00:00:00Z, with the clock on 2026-12-05T00:00:00Z, so three days are due.
 * `CADF_BASE_URL` is a name that resolves nowhere: read the feed at `url` with
 * `fetchAt`.
 */
export function testService(overrides: Partial<ServiceConfig> = {}): TestService {
  const dir = mkdtempSync(join(tmpdir(), "cadf-service-"));
  const clock = new ManualClock("2026-12-04T00:30:00Z");
  const ledger = new MemoryLedger(clock);
  const log = recordedLog();
  const running: RunningService[] = [];
  const config: ServiceConfig = {
    methodologyFile: join(EXAMPLE, "methodology.json"),
    sourcesModule: join(EXAMPLE, "sources.mjs"),
    profileFiles: [join(EXAMPLE, "profile.json")],
    stateDir: join(dir, "state"),
    baseUrl: "http://feed.test",
    host: "127.0.0.1",
    port: 0,
    network: "devnet",
    mode: "root",
    publisherParty: `example-publisher::1220${"ab".repeat(32)}`,
    displayName: "Example",
    feedTitle: null,
    schedule: { every: "P1D", from: "2026-12-02T00:00:00Z" },
    observers: [],
    signingAlg: "ed25519",
    signingSeed: new Uint8Array(32).fill(1),
    sweepMinutes: 60,
    settleSeconds: 0,
    cors: false,
    demo: false,
    ...overrides,
  };
  return {
    config,
    clock,
    ledger,
    log,
    dir,
    async start(options = {}) {
      const service = await startService(config, {
        env: {},
        log,
        autoSweep: false,
        clock,
        ledger,
        ...options,
      });
      running.push(service);
      return { ...service, url: `http://127.0.0.1:${service.port}` };
    },
    async stop() {
      for (const service of running.splice(0)) await service.close();
    },
  };
}

/** A `fetch` that reads `http://feed.test` from where the service listens. */
export function fetchAt(url: string): typeof fetch {
  return (input, init) => {
    const from = input instanceof Request ? input.url : String(input);
    return fetch(from.replace("http://feed.test", url), init);
  };
}
