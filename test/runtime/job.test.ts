/** What the feed job adds around a snapshot: stopping, warnings, freezes, and the model queue. */
import { describe, expect, it } from "vitest";
import {
  errorContext,
  MemoryStore,
  type Methodology,
  type MetricSource,
  methodologyHash,
  SnapshotWarning,
  SourceNotReadyError,
} from "../../src/publisher/index.js";
import {
  type AlertSink,
  CorrectionRequestError,
  effectiveMethodologyAt,
  type JobDeps,
  MemoryCorrectionQueue,
  MemoryFreezeStore,
  methodologyWithHash,
  runJob,
} from "../../src/runtime/index.js";
import { ledgerWith } from "../helpers/delegate.js";
import { EXAMPLE_ASSET, type FeedEnv, feedEnv } from "../helpers/feed.js";

const FEED = "example-equity";
const SERIES = "example.com/issuers_count";
const DAY2 = new Date("2026-06-03T00:30:00Z");
const DAY4 = new Date("2026-06-05T00:30:00Z");

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

function harness(over: Partial<JobDeps> = {}) {
  const store = new MemoryStore();
  const env: FeedEnv = feedEnv(store);
  const calls: [string, ...unknown[]][] = [];
  const alerts: AlertSink = {
    snapshot: (report) => {
      calls.push(["snapshot", report.asOf, report.revision]);
      // Time passes, so what was published may be corrected.
      env.clock.advance(1_000);
    },
    preview: () => {},
    failed: (what, error) => void calls.push(["failed", what, error]),
    warning: (what, warning) => void calls.push(["warning", what, warning]),
    waiting: (asOf, reason, error) => void calls.push(["waiting", asOf, reason, error]),
  };
  const base = env.ctx.methodology;
  const deps: JobDeps = {
    methodology: base,
    effectiveMethodology: async () => base,
    methodologyFor: async (sha256) => (methodologyHash(base) === sha256 ? base : null),
    context: (methodology: Methodology) => ({ ...env.ctx, methodology }),
    alerts,
    ...over,
  };
  return { store, env, base, deps, calls };
}

/** Replaces the companies count's source. */
function sourceOf(env: FeedEnv, wrap: (inner: MetricSource) => MetricSource["compute"]): void {
  const inner = must(env.ctx.adapters.sources["example.issuers"]);
  env.ctx.adapters.sources = {
    ...env.ctx.adapters.sources,
    "example.issuers": { kinds: ["point"], compute: wrap(inner) },
  };
}

describe("feed job: JobDeps.signal", () => {
  it("stops between days without an alert, and the next run goes on", async () => {
    const stop = new AbortController();
    const h = harness({ signal: stop.signal });
    const { snapshot } = h.deps.alerts;
    h.deps.alerts.snapshot = (...args) => {
      snapshot(...args);
      stop.abort();
    };
    const first = await runJob(h.deps, DAY4);
    expect(first).toMatchObject({ stopped: true, waiting: null, correction: null, preview: null });
    expect(first.snapshots.map((s) => s.asOf)).toEqual(["2026-06-02T00:00:00Z"]);
    expect(h.calls.map((c) => c[0])).toEqual(["snapshot"]);

    const { signal: _stopped, ...rest } = h.deps;
    const second = await runJob(rest, DAY4);
    expect(second.snapshots.map((s) => s.asOf)).toEqual([
      "2026-06-03T00:00:00Z",
      "2026-06-04T00:00:00Z",
      "2026-06-05T00:00:00Z",
    ]);
    expect(second).not.toHaveProperty("stopped");
  });

  it("stops within a day, waiting for a submit, and claims no correction", async () => {
    const stop = new AbortController();
    const h = harness({ signal: stop.signal });
    const queue = new MemoryCorrectionQueue(h.base);
    h.deps.corrections = queue;
    await queue.request({
      feedId: FEED,
      asOf: "2026-06-02T00:00:00Z",
      series: [SERIES],
      reason: "r",
      requestedBy: "a",
    });
    const { ledger } = h.env.ctx.adapters;
    h.env.ctx.adapters.ledger = ledgerWith(ledger, {
      createDeclaration: async (args, id) => {
        stop.abort();
        return ledger.createDeclaration(args, id);
      },
    });
    const result = await runJob(h.deps, DAY2);
    expect(result).toMatchObject({ stopped: true, snapshots: [], correction: null });
    expect(h.calls).toEqual([]);
    const state = must(
      await h.store.loadSnapshot({ feed_id: FEED, as_of: "2026-06-02T00:00:00Z", revision: 1 }),
    );
    expect(state.anchor).toBeDefined();
    expect(state.sign).toBeUndefined();
    expect((await queue.list())[0]?.status).toBe("pending");
  });

  it("leaves a correction it stopped in running", async () => {
    const h = harness();
    await runJob(h.deps, DAY2);
    const queue = new MemoryCorrectionQueue(h.base);
    await queue.request({
      feedId: FEED,
      asOf: "2026-06-02T00:00:00Z",
      series: [SERIES],
      reason: "r",
      requestedBy: "a",
    });
    const stop = new AbortController();
    h.deps.corrections = queue;
    h.deps.signal = stop.signal;
    sourceOf(h.env, () => () => {
      stop.abort();
      return new Promise(() => {});
    });
    const result = await runJob(h.deps, DAY2);
    expect(result).toMatchObject({ stopped: true, correction: { status: "retrying" } });
    expect((await queue.list())[0]).toMatchObject({ status: "running", revision: 2, error: null });
    expect(h.calls.some((c) => c[0] === "failed")).toBe(false);
  });
});

describe("feed job: warnings", () => {
  const late = (h: ReturnType<typeof harness>) => {
    const { ledger } = h.env.ctx.adapters;
    h.env.ctx.adapters.ledger = ledgerWith(ledger, {
      createDeclaration: async (args, id) => ({
        ...(await ledger.createDeclaration(args, id)),
        record_time: "2026-01-01T00:00:00Z",
      }),
    });
  };

  it("reports a published snapshot that needs attention", async () => {
    const h = harness();
    late(h);
    await runJob(h.deps, new Date("2026-06-02T00:30:00Z"));
    expect(h.calls.map((c) => c[0])).toEqual(["snapshot", "warning"]);
    expect(h.calls[1]).toEqual([
      "warning",
      "snapshot 2026-06-02T00:00:00Z",
      expect.any(SnapshotWarning),
    ]);
  });

  it("goes to failed for a sink without warning", async () => {
    const h = harness();
    late(h);
    delete h.deps.alerts.warning;
    const result = await runJob(h.deps, new Date("2026-06-02T00:30:00Z"));
    expect(result.snapshots).toHaveLength(1);
    expect(h.calls[1]).toEqual([
      "failed",
      "snapshot 2026-06-02T00:00:00Z",
      expect.any(SnapshotWarning),
    ]);
  });

  it("hands a waiting day's error to the sink, with its source", async () => {
    const h = harness();
    sourceOf(h.env, () => async () => {
      throw new SourceNotReadyError("later");
    });
    await runJob(h.deps, DAY2);
    const [kind, asOf, , error] = must(h.calls[0]);
    expect([kind, asOf]).toEqual(["waiting", "2026-06-02T00:00:00Z"]);
    expect(errorContext(error)).toMatchObject({
      code: "source_not_ready",
      source: "example.issuers",
    });
  });
});

describe("feed job: a freeze made after a day's cutoff", () => {
  const LATER = new Date("2026-06-03T10:00:00Z");
  const OTHER = "equity-aggregate/valuation_usd";

  /** The companies count's source never answers for 2026-06-03T00:00:00Z and is frozen the next morning. */
  async function stuck(includeCurrent: boolean) {
    const h = harness();
    let at = new Date("2026-06-02T12:00:00Z");
    const freezes = new MemoryFreezeStore(() => at);
    const freeze = (target: string, frozen: boolean, expectedVersion: number) =>
      freezes.record({
        feedId: FEED,
        kind: "series",
        target,
        frozen,
        reason: "source down",
        changedBy: "ops@example.com",
        expectedVersion,
      });
    h.deps.effectiveMethodology = effectiveMethodologyAt(freezes, h.base, { includeCurrent });
    h.deps.methodologyFor = methodologyWithHash(freezes, h.base);
    sourceOf(h.env, (inner) => async (request) => {
      if (request.kind === "point" && request.cutoff.toISOString() > "2026-06-02T12") {
        throw new Error("table missing");
      }
      return inner.compute(request);
    });
    // In force at the stuck day's cutoff, and cleared the next morning.
    await freeze(OTHER, true, 0);
    await expect(runJob(h.deps, DAY2)).rejects.toThrow("table missing");
    at = new Date("2026-06-03T09:00:00Z");
    await freeze(OTHER, false, 1);
    await freeze(SERIES, true, 0);
    const setNow = (t: Date) => {
      at = t;
    };
    return { ...h, freezes, setNow };
  }

  /** Which of the two series are frozen (the example freezes another by its own rule). */
  const frozenIn = (m: Methodology) =>
    m.metrics.filter((x) => x.rule?.freeze && [OTHER, SERIES].includes(x.key)).map((x) => x.key);

  it("does not cover the stuck day by default", async () => {
    const h = await stuck(false);
    await expect(runJob(h.deps, LATER)).rejects.toThrow("table missing");
  });

  it("covers it with includeCurrent, and clearing one does not reach back", async () => {
    const h = await stuck(true);
    const cutoff = await h.deps.effectiveMethodology(new Date("2026-06-03T00:00:00Z"));
    expect(frozenIn(cutoff).sort()).toEqual([OTHER, SERIES].sort());
    expect((await runJob(h.deps, LATER)).snapshots.map((s) => s.asOf)).toEqual([
      "2026-06-03T00:00:00Z",
    ]);
    // The next days have the new freeze only.
    const next = await h.deps.effectiveMethodology(new Date("2026-06-04T00:00:00Z"));
    expect(frozenIn(next)).toEqual([SERIES]);
    expect((await runJob(h.deps, DAY4)).snapshots).toHaveLength(2);
  });

  it("finishes the day under those two sets of freezes after a lost reply", async () => {
    const h = await stuck(true);
    h.env.ledger.loseNextReply = true;
    await expect(runJob(h.deps, LATER)).rejects.toThrow("socket hang up");
    const key = { feed_id: FEED, as_of: "2026-06-03T00:00:00Z", revision: 1 };
    const decided = must((await h.store.loadSnapshot(key))?.compute).methodology_sha256;
    const found = await h.deps.methodologyFor(decided);
    expect(frozenIn(must(found)).sort()).toEqual([OTHER, SERIES].sort());

    // Everything is cleared before the day is finished.
    h.setNow(new Date("2026-06-03T11:00:00Z"));
    await h.freezes.record({
      feedId: FEED,
      kind: "series",
      target: SERIES,
      frozen: false,
      reason: "source is back",
      changedBy: "ops@example.com",
      expectedVersion: 1,
    });
    const resumed = await runJob(h.deps, LATER);
    expect(resumed.snapshots.map((s) => s.asOf)).toEqual(["2026-06-03T00:00:00Z"]);
    expect((await h.store.loadSnapshot(key))?.compute?.methodology_sha256).toBe(decided);
  });
});

describe("feed job: a correction published before its request was completed", () => {
  const NEXT = new Date("2026-06-03T10:00:00Z");

  /** Revision 2 of the first day is published, and the queue does not hear of it. */
  async function published() {
    const h = harness();
    const queue = new MemoryCorrectionQueue(h.base, () => new Date("2026-06-03T01:00:00Z"));
    const complete = queue.complete.bind(queue);
    let down = true;
    queue.complete = async (id, revision) => {
      if (down) throw new Error("queue down");
      return complete(id, revision);
    };
    h.deps.corrections = queue;
    await runJob(h.deps, DAY2);
    await queue.request({
      feedId: FEED,
      asOf: "2026-06-02T00:00:00Z",
      series: [SERIES],
      reason: "source fixed",
      requestedBy: "ops@example.com",
    });
    expect((await runJob(h.deps, DAY2)).correction?.status).toBe("retrying");
    const key = { feed_id: FEED, as_of: "2026-06-02T00:00:00Z", revision: 2 };
    expect((await h.store.loadSnapshot(key))?.publish).toBeDefined();
    down = false;
    return { ...h, queue };
  }

  /** The next run reports the revision as done, and publishes nothing. */
  async function isDone(h: Awaited<ReturnType<typeof published>>) {
    const declarations = h.env.ledger.declarations.length;
    const result = await runJob(h.deps, NEXT);
    expect(result.correction).toMatchObject({ status: "done", revision: 2 });
    expect(await h.queue.running()).toEqual([]);
    expect(h.env.ledger.declarations).toHaveLength(declarations);
  }

  it("is done when its series is frozen since", async () => {
    const h = await published();
    const freezes = new MemoryFreezeStore(() => new Date("2026-06-03T09:00:00Z"));
    await freezes.record({
      feedId: FEED,
      kind: "series",
      target: SERIES,
      frozen: true,
      reason: "source down",
      changedBy: "ops@example.com",
      expectedVersion: 0,
    });
    h.deps.effectiveMethodology = effectiveMethodologyAt(freezes, h.base, { includeCurrent: true });
    h.deps.methodologyFor = methodologyWithHash(freezes, h.base);
    await isDone(h);
  });

  it.each<[string, (m: Methodology) => Methodology["metrics"]]>([
    ["drops the series", (m) => m.metrics.filter((x) => x.key !== SERIES)],
    [
      "gives it another schedule",
      (m) =>
        m.metrics.map((x) =>
          x.key === SERIES
            ? {
                ...x,
                rule: { ...x.rule, schedule: { every: "P3M", from: "2026-01-01T00:00:00Z" } },
              }
            : x,
        ),
    ],
  ])("is done when a new methodology file %s", async (_how, metrics) => {
    const h = await published();
    const next = { ...h.base, name: "example-equity-0.2", metrics: metrics(h.base) };
    h.deps.methodology = next;
    h.deps.effectiveMethodology = async () => next;
    await isDone(h);
  });
});

describe("feed job: a methodology file replaced while a day is unfinished", () => {
  it("finishes the day under the earlier file, freezes included", async () => {
    const h = harness();
    const freezes = new MemoryFreezeStore(() => new Date("2026-06-01T12:00:00Z"));
    await freezes.record({
      feedId: FEED,
      kind: "series",
      target: SERIES,
      frozen: true,
      reason: "r",
      changedBy: "a",
      expectedVersion: 0,
    });
    h.deps.effectiveMethodology = effectiveMethodologyAt(freezes, h.base);
    h.env.ledger.loseNextReply = true;
    await expect(runJob(h.deps, DAY2)).rejects.toThrow("socket hang up");

    const next = { ...h.base, name: "example-equity-0.2" };
    h.deps.methodology = next;
    h.deps.effectiveMethodology = effectiveMethodologyAt(freezes, next);
    h.deps.methodologyFor = methodologyWithHash(freezes, next);
    const error = await runJob(h.deps, DAY2).catch((e: unknown) => e);
    expect(errorContext(error).code).toBe("methodology_mismatch");
    h.deps.methodologyFor = methodologyWithHash(freezes, next, [h.base]);
    const result = await runJob(h.deps, DAY2);
    expect(result.snapshots.map((s) => s.asOf)).toEqual([
      "2026-06-02T00:00:00Z",
      "2026-06-03T00:00:00Z",
    ]);
    expect(await methodologyWithHash(freezes, next, [h.base])(methodologyHash(h.base))).toBe(
      h.base,
    );
  });
});

describe("MemoryCorrectionQueue", () => {
  const REQUEST = {
    feedId: FEED,
    asOf: "2026-06-02T00:00:00Z",
    series: [SERIES],
    reason: " source fixed ",
    requestedBy: "a@example.com",
  };

  it("carries a request from filing to publication", async () => {
    const h = harness();
    await runJob(h.deps, DAY2);
    const queue = new MemoryCorrectionQueue(h.base, () => new Date("2026-06-03T00:00:00Z"));
    h.deps.corrections = queue;
    const filed = await queue.request(REQUEST);
    expect(filed).toMatchObject({
      status: "pending",
      reason: "source fixed",
      createdAt: "2026-06-03T00:00:00.000Z",
      revision: null,
    });
    await expect(queue.request(REQUEST)).rejects.toThrow(CorrectionRequestError);
    const result = await runJob(h.deps, DAY2);
    expect(result.correction).toEqual({ id: filed.id, status: "done", revision: 2 });
    expect(await queue.list()).toEqual([
      {
        ...filed,
        status: "done",
        revision: 2,
        statusChangedBy: "job",
        statusChangedAt: "2026-06-03T00:00:00.000Z",
      },
    ]);
    // The date is free again, and the next request is another revision.
    await queue.request(REQUEST);
    expect((await runJob(h.deps, DAY2)).correction).toMatchObject({ status: "done", revision: 3 });
  });

  it("records why a request was refused", async () => {
    const h = harness();
    const queue = new MemoryCorrectionQueue(h.base);
    h.deps.corrections = queue;
    await queue.request({ ...REQUEST, asOf: "2030-01-02T00:00:00Z" });
    const result = await runJob(h.deps, DAY2).catch(() => null);
    expect(result?.correction ?? { status: "failed" }).toMatchObject({ status: "failed" });
    const [request] = await queue.list();
    expect(request).toMatchObject({ status: "failed" });
    expect(request?.error).toBeTruthy();
  });

  it("allows only the changes a status allows, and repeats of the job's own", async () => {
    const queue = new MemoryCorrectionQueue(harness().base);
    await expect(queue.request({ ...REQUEST, reason: "" })).rejects.toThrow(/needs a reason/);
    const { id } = await queue.request(REQUEST);
    await expect(queue.cancel(id, " ")).rejects.toThrow(/cancelledBy/);
    expect(await queue.cancel(id, "b@example.com")).toMatchObject({
      status: "cancelled",
      statusChangedBy: "b@example.com",
    });
    expect(await queue.claim()).toBeNull();

    const second = await queue.request(REQUEST);
    expect(await queue.claim()).toMatchObject({ id: second.id, asOf: "2026-06-02T00:00:00Z" });
    await expect(queue.cancel(second.id, "b")).rejects.toThrow(/is running, not pending/);
    await queue.assign(second.id, 2);
    await queue.assign(second.id, 2);
    await expect(queue.assign(second.id, 3)).rejects.toThrow(/already runs as revision 2/);
    expect(await queue.running()).toMatchObject([{ id: second.id, revision: 2 }]);
    await queue.complete(second.id, 2);
    await queue.complete(second.id, 2);
    await expect(queue.fail(second.id, "x")).rejects.toThrow(/is done, not running/);
    await expect(queue.assign("none", 2)).rejects.toThrow(/no correction request none/);
  });

  it("continues from the records of an earlier one, and hands out copies", async () => {
    const { base } = harness();
    const first = new MemoryCorrectionQueue(base);
    await first.request(REQUEST);
    const records = await first.list();
    const second = new MemoryCorrectionQueue(base, undefined, records);
    must(records[0]).series.push("changed");
    expect((await second.list())[0]?.series).toEqual([`${SERIES}:${EXAMPLE_ASSET}`]);
    expect((await second.request({ ...REQUEST, asOf: "2026-06-03T00:00:00Z" })).id).toBe(
      "correction-2",
    );
  });
});
