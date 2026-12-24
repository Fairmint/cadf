/** The running service: operator requests, injected parts, its status, its log and how it stops. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { followFeed } from "../../src/index.js";
import {
  cutoffIso,
  MemoryArchive,
  MemoryStore,
  type MetricSource,
  SourceNotReadyError,
} from "../../src/publisher/index.js";
import { logAlertSink, MemoryCorrectionQueue, MemoryFreezeStore } from "../../src/runtime/index.js";
import { MemoryFeedReader } from "../../src/server/index.js";
import type { ServiceConfig } from "../../src/service/config.js";
import { FileFreezeStore } from "../../src/service/file-freezes.js";
import { dropRequest, refusedRequests, waitingRequests } from "../../src/service/requests.js";
import type { ServiceStatus } from "../../src/service/status.js";
import { watchRun } from "../../src/service/sweeper.js";
import { fetchAt, recordedLog, type TestService, testService } from "../helpers/service.js";

const services: TestService[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const s of services.splice(0)) await s.stop();
});
function service(overrides: Partial<ServiceConfig> = {}): TestService {
  const s = testService(overrides);
  services.push(s);
  return s;
}

const point = (value: (day: string, grade: string) => string): MetricSource => ({
  kinds: ["point"],
  async compute(request) {
    if (request.kind !== "point") throw new Error("a point source");
    const cutoff = cutoffIso(request.cutoff);
    return {
      metric_key: request.metric_key,
      cutoff,
      value: value(cutoff.slice(0, 10), request.dimensions?.grade ?? ""),
      input_hashes: [],
    };
  },
});
const flow: MetricSource = {
  kinds: ["flow"],
  async compute(request) {
    if (request.kind !== "flow") throw new Error("a flow source");
    return {
      metric_key: request.metric_key,
      cutoff: cutoffIso(request.period.end),
      period_start: cutoffIso(request.period.start),
      value: "40",
      input_hashes: [],
    };
  },
};
const PREMIUM = "example-warehouse/stock:grade=premium";
const person = { feedId: "coffee", reason: "a private reason", author: "ops" };

async function latest(url: string): Promise<Map<string, string>> {
  const feed = followFeed("http://feed.test", { fetch: fetchAt(url) });
  const { items } = await feed.sync();
  expect(items.every((i) => i.ok)).toBe(true);
  return new Map(
    feed.latest().map((i) => [`${i.metric} ${i.dimensions.grade ?? ""}`.trim(), i.value]),
  );
}

describe("operator requests", () => {
  it("publishes a correction at the next sweep, once", async () => {
    const s = service();
    let premium = "7";
    const sources = { stock: point(() => premium), shipments: flow };
    const running = await s.start({ sources });
    await running.sweep();
    premium = "8";
    s.clock.advance(1_000);
    const { id } = await dropRequest(s.config.stateDir, {
      ...person,
      kind: "correct",
      asOf: "2026-12-04T00:00:00Z",
      series: [PREMIUM],
    });
    const result = await running.sweep();
    expect(result?.correction).toMatchObject({ status: "done" });
    expect(waitingRequests(s.config.stateDir)).toEqual([]);
    expect((await latest(running.url)).get("example-warehouse/stock premium")).toBe("8");
    const kept = JSON.parse(readFileSync(join(s.config.stateDir, "corrections.json"), "utf8"));
    expect(kept.requests).toEqual([
      expect.objectContaining({ id, status: "done", revision: 2, requested_by: "ops" }),
    ]);
    expect((await running.sweep())?.correction).toBeNull();
    expect(s.log.lines).toContainEqual({
      level: "info",
      message: "cadf operator request taken up",
      data: { id, kind: "correct" },
    });
    expect(JSON.stringify(s.log.lines)).not.toContain("private reason");
  });

  it("gets a stuck day going with a freeze, and lifts it", async () => {
    const s = service();
    const broken = (cutoffDay: string, grade: string) => {
      if (cutoffDay >= "2026-12-04" && grade === "premium") throw new Error("the scale is broken");
      return "7";
    };
    const sources = { stock: point(broken), shipments: flow };
    const running = await s.start({ sources });
    expect(await running.sweep()).toBeNull();
    const target = { targetKind: "series", target: PREMIUM } as const;
    await dropRequest(s.config.stateDir, { ...person, kind: "freeze", ...target });
    // Day 3 ended before the freeze was made, and still runs under it.
    expect((await running.sweep())?.snapshots.map((x) => x.asOf)).toEqual(["2026-12-04T00:00:00Z"]);
    expect((await latest(running.url)).get("example-warehouse/stock premium")).toBe("7");

    await dropRequest(s.config.stateDir, { ...person, kind: "unfreeze", ...target });
    s.clock.set("2026-12-05T00:30:00Z");
    // The freeze was in force when this day ended, so the day stays held; the next one is not.
    expect((await running.sweep())?.snapshots).toHaveLength(1);
    s.clock.set("2026-12-06T00:30:00Z");
    expect(await running.sweep()).toBeNull();
    const history = await new FileFreezeStore(join(s.config.stateDir, "freezes.json")).history(
      "coffee",
    );
    expect(history.map((r) => [r.version, r.frozen, r.changedBy])).toEqual([
      [1, true, "ops"],
      [2, false, "ops"],
    ]);
  });

  it("sets a request it cannot take aside, with why, and logs no reason", async () => {
    const s = service();
    const running = await s.start();
    const { id } = await dropRequest(s.config.stateDir, {
      ...person,
      kind: "freeze",
      targetKind: "series",
      target: "example.com/none",
    });
    expect((await running.sweep())?.snapshots).toHaveLength(3);
    expect(refusedRequests(s.config.stateDir)).toEqual([
      expect.objectContaining({ id, error: expect.stringContaining("example.com/none") }),
    ]);
    expect(s.log.lines).toContainEqual({
      level: "warn",
      message: "cadf operator request refused",
      data: { id },
    });
  });
});

describe("a request that cannot be read or recorded", () => {
  const FREEZE = { ...person, kind: "freeze", targetKind: "series", target: PREMIUM } as const;

  it("holds back neither the later ones nor the day, and is named in the log", async () => {
    const s = service();
    const running = await s.start();
    // Read as a file, a directory fails for every user, root included.
    mkdirSync(join(s.config.stateDir, "requests", "0.json"));
    const { id } = await dropRequest(s.config.stateDir, FREEZE);
    expect((await running.sweep())?.snapshots).toHaveLength(3);
    expect(s.log.lines).toContainEqual({
      level: "error",
      message: "cadf operator request could not be read",
      data: { id: "0", errno: "EISDIR" },
    });
    expect(s.log.lines).toContainEqual(expect.objectContaining({ data: { id, kind: "freeze" } }));
    expect(waitingRequests(s.config.stateDir)).toEqual([]);
  });

  it("stays, with the system's error in the log, when it cannot be recorded", async () => {
    const s = service();
    const running = await s.start();
    // Nothing can be renamed over a directory that is not empty. Windows says it in another word.
    const errno = process.platform === "win32" ? "EPERM" : "EISDIR";
    mkdirSync(join(s.config.stateDir, "freezes.json", "in-the-way"), { recursive: true });
    await dropRequest(s.config.stateDir, FREEZE);
    expect((await running.sweep())?.snapshots).toHaveLength(3);
    expect(s.log.lines).toContainEqual({
      level: "error",
      message: "cadf operator requests could not be taken up",
      data: { error: "Error", errno },
    });
    expect(waitingRequests(s.config.stateDir)).toHaveLength(1);
  });
});

describe("injected parts", () => {
  it("uses the host's store, archive, alerts, corrections and freezes", async () => {
    const s = service();
    const store = new MemoryStore();
    const memory = new MemoryArchive();
    const archive = {
      put: memory.put.bind(memory),
      get: async (key: string) => memory.text(key) ?? null,
    };
    const { parseMethodology } = await import("../../src/publisher/index.js");
    const methodology = parseMethodology(readFileSync(s.config.methodologyFile, "utf8"));
    const corrections = new MemoryCorrectionQueue(methodology, () => s.clock.now());
    const freezes = new MemoryFreezeStore(() => s.clock.now());
    const alerts = recordedLog();
    const running = await s.start({
      storage: { store, reader: MemoryFeedReader.fromStore(store, "coffee") },
      archive,
      alerts: logAlertSink(alerts),
      corrections,
      freezes,
    });
    await running.sweep();
    expect((await latest(running.url)).size).toBe(3);
    expect(await store.loadLog("coffee")).toHaveLength(3);
    expect(alerts.lines.filter((l) => l.message === "cadf snapshot")).toHaveLength(3);

    s.clock.advance(1_000);
    await corrections.request({
      feedId: "coffee",
      asOf: "2026-12-04T00:00:00Z",
      series: [PREMIUM],
      reason: "r",
      requestedBy: "ops",
    });
    expect((await running.sweep())?.correction).toMatchObject({ status: "done" });
    // A request file cannot reach a queue the host keeps.
    await dropRequest(s.config.stateDir, {
      ...person,
      kind: "correct",
      asOf: "2026-12-04T00:00:00Z",
      series: [PREMIUM],
    });
    await running.sweep();
    expect(refusedRequests(s.config.stateDir)[0]?.error).toMatch(/keeps its own correction/);
  });

  it("builds sources with an async factory and closes them", async () => {
    const s = service();
    s.config.sourcesModule = join(s.dir, "sources.mjs");
    const marker = `cadf-test-${Math.random()}`;
    writeFileSync(
      s.config.sourcesModule,
      `const source = (kind) => ({ kinds: [kind], compute() { throw new Error("unused"); } });
export async function sources(env) {
  globalThis[env.MARKER] = "open";
  return { stock: source("point"), shipments: source("flow") };
}
export async function close() { globalThis[${JSON.stringify(marker)}] = "closed"; }
`,
    );
    const state = globalThis as unknown as Record<string, string>;
    const running = await s.start({ env: { MARKER: marker } });
    expect(state[marker]).toBe("open");
    await running.close();
    expect(state[marker]).toBe("closed");

    // A start that fails later leaves nothing open.
    state[marker] = "";
    writeFileSync(join(s.config.stateDir, "corrections.json"), '{"format": 9}');
    await expect(s.start({ env: { MARKER: marker } })).rejects.toThrow("corrections.json");
    expect(state[marker]).toBe("closed");
  });

  it.each([
    ["throws", 'throw new Error("no such table");', "no such table"],
    ["returns no sources", "return { stock: {} };", "must export `sources`"],
  ])("closes the module when its factory opened a pool and then %s", async (_name, end, why) => {
    const s = service();
    s.config.sourcesModule = join(s.dir, "sources.mjs");
    writeFileSync(
      s.config.sourcesModule,
      `export async function sources(env) { env.POOL = "open"; pool = env; ${end} }
let pool;
export async function close() { pool.POOL = "closed"; throw new Error("not closed well"); }
`,
    );
    const env: Record<string, string> = {};
    await expect(s.start({ env })).rejects.toThrow(why);
    expect(env.POOL).toBe("closed");
  });
});

describe("/status", () => {
  const read = async (url: string) => {
    const response = await fetch(`${url}/status`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return { text: await response.clone().text(), body: (await response.json()) as ServiceStatus };
  };

  it("follows a feed that catches up, falls behind and waits", async () => {
    const s = service();
    const secret = "stock table of Acme is late";
    let mode: "ok" | "fail" | "wait" = "ok";
    const stock = point(() => {
      if (mode === "fail") throw new Error(secret);
      if (mode === "wait") throw new SourceNotReadyError(secret);
      return "7";
    });
    const running = await s.start({ sources: { stock, shipments: flow } });
    const at = "2026-12-04T00:30:00Z";
    expect((await read(running.url)).body).toEqual({
      feed_id: "coffee",
      started_at: at,
      running_since: null,
      last_run: null,
      newest_published: null,
      snapshots_behind: 3,
    });
    await running.sweep();
    expect((await read(running.url)).body).toMatchObject({
      last_run: { started_at: at, finished_at: at, result: "ok" },
      newest_published: "2026-12-04T00:00:00Z",
      snapshots_behind: 0,
    });
    s.clock.set("2026-12-06T00:30:00Z");
    mode = "fail";
    await running.sweep();
    const failed = await read(running.url);
    expect(failed.body).toMatchObject({ last_run: { result: "failed" }, snapshots_behind: 2 });
    mode = "wait";
    await running.sweep();
    const waiting = await read(running.url);
    expect(waiting.body).toMatchObject({ last_run: { result: "waiting" }, snapshots_behind: 2 });
    expect(failed.text + waiting.text).not.toContain("Acme");
    // The process is alive all the while.
    expect((await fetch(`${running.url}/healthz`)).status).toBe(200);
  });

  it("shows the run in progress", async () => {
    const s = service();
    let release = () => {};
    const held = new Promise<void>((done) => {
      release = done;
    });
    const stock = point(() => "7");
    const slow: MetricSource = {
      ...stock,
      compute: async (r) => {
        await held;
        return stock.compute(r);
      },
    };
    const running = await s.start({ sources: { stock: slow, shipments: flow } });
    const sweep = running.sweep();
    expect((await read(running.url)).body.running_since).toBe("2026-12-04T00:30:00Z");
    release();
    await sweep;
    expect((await read(running.url)).body.running_since).toBeNull();
  });
});

describe("the log", () => {
  const failing = {
    stock: point(() => {
      throw new Error("Acme");
    }),
    shipments: flow,
  };
  const hints = (s: TestService) =>
    s.log.lines.filter((l) => l.message.includes("CADF_LOG_ERROR_DETAIL"));

  it("leaves messages out and names the switch once", async () => {
    const s = service();
    const running = await s.start({ sources: failing });
    await running.sweep();
    await running.sweep();
    expect(hints(s)).toHaveLength(1);
    expect(JSON.stringify(s.log.lines)).not.toContain("Acme");
    expect(s.log.lines).toContainEqual(
      expect.objectContaining({
        level: "error",
        data: expect.objectContaining({ source: "stock" }),
      }),
    );
  });

  it("holds messages with CADF_LOG_ERROR_DETAIL, and then no hint", async () => {
    const s = service({ logErrorDetail: true });
    await (await s.start({ sources: failing })).sweep();
    expect(hints(s)).toEqual([]);
    expect(JSON.stringify(s.log.lines)).toContain("Acme");
  });

  it("warns for as long as a run goes on", () => {
    vi.useFakeTimers();
    const log = recordedLog();
    const stop = watchRun(log, 10);
    vi.advanceTimersByTime(25 * 60_000);
    stop();
    vi.advanceTimersByTime(60 * 60_000);
    expect(log.lines.map((l) => [l.message, l.data])).toEqual([
      ["cadf sweep still running", { minutes: 10 }],
      ["cadf sweep still running", { minutes: 20 }],
    ]);
  });
});

describe("a slow source and a stop", () => {
  const hanging = (seen: { signal?: AbortSignal | undefined }): MetricSource => ({
    kinds: ["point"],
    compute: (request) => {
      seen.signal = request.signal;
      return new Promise(() => {});
    },
  });

  it("gives up on a source after CADF_SOURCE_TIMEOUT_SECONDS", async () => {
    const s = service({ sourceTimeoutSeconds: 0.02 });
    const running = await s.start({ sources: { stock: hanging({}), shipments: flow } });
    expect(await running.sweep()).toBeNull();
    expect(s.log.lines).toContainEqual(
      expect.objectContaining({
        level: "error",
        data: expect.objectContaining({ source: "stock" }),
      }),
    );
  });

  it("ends a run in progress when it stops, and closes once", async () => {
    const s = service();
    const seen: { signal?: AbortSignal | undefined } = {};
    const running = await s.start({ sources: { stock: hanging(seen), shipments: flow } });
    const sweep = running.sweep();
    await vi.waitFor(() => expect(seen.signal).toBeDefined(), { timeout: 20_000 });
    expect(running.close()).toBe(running.close());
    await running.close();
    expect((await sweep)?.stopped).toBe(true);
    await expect(fetch(`${running.url}/healthz`)).rejects.toThrow();
  });

  it("does not wait for ever for a run that cannot end", async () => {
    const s = service();
    // The ledger is not given the signal, unlike a source.
    let asked = false;
    s.ledger.activeDeclarations = () => {
      asked = true;
      return new Promise(() => {});
    };
    const running = await s.start({ shutdownWaitMs: 20 });
    void running.sweep();
    await vi.waitFor(() => expect(asked).toBe(true), { timeout: 20_000 });
    await running.close();
    expect(s.log.lines.at(-1)?.message).toMatch(/stopped before the run in progress ended/);
  });

  it("does not wait for ever for a sources module that does not close", async () => {
    const s = service({ logErrorDetail: true });
    s.config.sourcesModule = join(s.dir, "sources.mjs");
    writeFileSync(
      s.config.sourcesModule,
      `const source = (kind) => ({ kinds: [kind], compute() { throw new Error("unused"); } });
export const sources = { stock: source("point"), shipments: source("flow") };
export const close = () => new Promise(() => {});
`,
    );
    const running = await s.start({ shutdownWaitMs: 20 });
    await running.close();
    const left = {
      level: "warn",
      message: "cadf stopped before the sources module had closed",
      data: undefined,
    };
    expect(s.log.lines.at(-1)).toEqual(left);

    // A start that fails says why, not that the module did not close.
    writeFileSync(join(s.config.stateDir, "corrections.json"), '{"format": 9}');
    await expect(s.start({ shutdownWaitMs: 20 })).rejects.toThrow("corrections.json");
    expect(s.log.lines.filter((l) => l.message === left.message)).toHaveLength(2);
  });

  it("logs a sources module that fails to close, and stops", async () => {
    const s = service();
    s.config.sourcesModule = join(s.dir, "sources.mjs");
    writeFileSync(
      s.config.sourcesModule,
      `const source = (kind) => ({ kinds: [kind], compute() { throw new Error("unused"); } });
export const sources = { stock: source("point"), shipments: source("flow") };
export const close = () => { throw new TypeError("Acme"); };
`,
    );
    await (await s.start()).close();
    expect(s.log.lines.at(-1)).toEqual({
      level: "error",
      message: "cadf sources module did not close",
      data: { error: "TypeError" },
    });
    writeFileSync(join(s.config.stateDir, "corrections.json"), '{"format": 9}');
    await expect(s.start()).rejects.toThrow("corrections.json");
  });
});
