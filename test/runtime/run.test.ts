import { describe, expect, it } from "vitest";
import { MemoryStore, type Methodology, runSnapshot } from "../../src/publisher/index.js";
import { SourceNotReadyError } from "../../src/publisher/source-helpers.js";
import type { DecisionReport, ReleasePreview } from "../../src/rules/index.js";
import {
  type AlertSink,
  type CorrectionQueue,
  type CorrectionTask,
  type JobDeps,
  lastFullDay,
  nextQuarterEnd,
  previewLines,
  runJob,
} from "../../src/runtime/index.js";
import { exampleMethodology, FEED_START, type FeedEnv, feedEnv } from "../helpers/feed.js";

class NotReady extends Error {}

type Alert =
  | {
      kind: "snapshot";
      report: DecisionReport;
      status: "published" | "empty";
      schedules: Map<string, string>;
    }
  | { kind: "preview"; date: string; previews: readonly ReleasePreview[] }
  | { kind: "failed"; what: string; error: unknown }
  | { kind: "waiting"; date: string; reason: string };

function recordingAlerts(): AlertSink & { alerts: Alert[] } {
  const alerts: Alert[] = [];
  return {
    alerts,
    snapshot: (report, status, schedules) =>
      alerts.push({ kind: "snapshot", report, status, schedules }),
    preview: (date, previews) => alerts.push({ kind: "preview", date, previews }),
    failed: (what, error) => alerts.push({ kind: "failed", what, error }),
    waiting: (date, reason) => alerts.push({ kind: "waiting", date, reason }),
  };
}

function harness(
  opts: {
    notReadyFrom?: string;
    corrections?: CorrectionQueue;
    notReadyError?: (message: string) => Error;
    defaultNotReady?: boolean;
  } = {},
) {
  const store = new MemoryStore();
  const env: FeedEnv = feedEnv(store);
  const sink = recordingAlerts();
  const base = env.ctx.methodology;
  let ready = false;
  if (opts.notReadyFrom) {
    const source = env.ctx.adapters.sources["example.issuers"];
    const from = opts.notReadyFrom;
    const notReady = opts.notReadyError ?? ((m: string) => new NotReady(m));
    env.ctx.adapters.sources = {
      ...env.ctx.adapters.sources,
      "example.issuers": {
        compute: async (key, cutoff, params) => {
          if (!ready && cutoff.toISOString().slice(0, 10) > from) {
            throw notReady("not ingested yet");
          }
          if (!source) throw new Error("missing source");
          return source.compute(key, cutoff, params);
        },
      },
    };
  }
  const methodologies: Date[] = [];
  const deps: JobDeps = {
    methodology: base,
    effectiveMethodology: async (asOf) => {
      methodologies.push(asOf);
      return base;
    },
    context: (methodology: Methodology) => ({ ...env.ctx, methodology }),
    store,
    feedStart: FEED_START,
    alerts: sink,
    ...(opts.defaultNotReady ? {} : { isNotReady: (e: unknown) => e instanceof NotReady }),
    previewDays: 7,
    ...(opts.corrections ? { corrections: opts.corrections } : {}),
  };
  const kinds = () => sink.alerts.map((a) => a.kind);
  return {
    store,
    env,
    deps,
    alerts: sink.alerts,
    kinds,
    methodologies,
    ready: () => {
      ready = true;
    },
  };
}

describe("feed job", () => {
  it("publishes every missed day through yesterday, oldest first, and reports the quarter-start release", async () => {
    const h = harness();
    const result = await runJob(h.deps, "sweep", new Date("2026-07-02T00:30:00Z"));
    expect(result.through).toBe("2026-07-01");
    expect(result.snapshots.map((s) => s.date)).toEqual(
      Array.from({ length: 31 }, (_, i) =>
        new Date(Date.UTC(2026, 5, 1 + i)).toISOString().slice(0, 10),
      ),
    );
    expect(h.env.ledger.declarations.length).toBe(31);
    const snapshots = h.alerts.filter((a) => a.kind === "snapshot");
    expect(snapshots.length).toBe(31);
    // The quarter-start metrics released on 2026-06-30 (a non-daily schedule).
    const scheduled = snapshots.flatMap((a) =>
      a.report.metrics
        .filter((m) => m.outcomes?.includes("changed"))
        .map((m) => a.schedules.get(m.metric_key) ?? "daily")
        .filter((s) => s !== "daily"),
    );
    expect(scheduled.length).toBeGreaterThan(0);
    expect(scheduled.every((s) => s === "quarter_start")).toBe(true);
    // Freezes are read as of each snapshot's cutoff.
    expect(h.methodologies[0]?.toISOString()).toBe("2026-06-02T00:00:00.000Z");

    // A second run has nothing to do.
    const again = await runJob(h.deps, "sweep", new Date("2026-07-02T01:30:00Z"));
    expect(again.snapshots).toEqual([]);
    expect(h.env.ledger.declarations.length).toBe(31);
  }, 60_000);

  it("stops at a day whose inputs are not ingested and resumes on the next sweep", async () => {
    const h = harness({ notReadyFrom: "2026-06-04" });
    const first = await runJob(h.deps, "sweep", new Date("2026-06-10T00:30:00Z"));
    expect(first.waiting?.date).toBeDefined();
    const waitingDate = first.waiting?.date ?? "";
    expect(first.snapshots.every((s) => s.date < waitingDate)).toBe(true);
    expect(h.kinds()).toContain("waiting");
    // Nothing after the waiting day was decided.
    expect(
      await h.store.loadSnapshot({
        feed_id: h.deps.methodology.feed_id,
        date: "2026-06-09",
        revision: 1,
      }),
    ).toBeNull();
    h.ready();
    const second = await runJob(h.deps, "sweep", new Date("2026-06-10T01:30:00Z"));
    expect(second.waiting).toBeNull();
    expect(second.snapshots[0]?.date).toBe(waitingDate);
  }, 60_000);

  it("treats a SourceNotReadyError as waiting when no isNotReady is given", async () => {
    class ExampleNotReady extends SourceNotReadyError {}
    const h = harness({
      notReadyFrom: "2026-06-04",
      notReadyError: (m) => new ExampleNotReady(m),
      defaultNotReady: true,
    });
    const first = await runJob(h.deps, "sweep", new Date("2026-06-10T00:30:00Z"));
    expect(first.waiting?.reason).toBe("not ingested yet");
    expect(h.kinds()).not.toContain("failed");
  }, 60_000);

  it("treats a SourceNotReadyError from another copy of the package as waiting", async () => {
    // Not an instance of this copy's class: only the Symbol.for brand ties them.
    class OtherCopyNotReady extends Error {
      constructor(message: string) {
        super(message);
        (this as Record<symbol, unknown>)[Symbol.for("cadf.SourceNotReady")] = true;
      }
    }
    const h = harness({
      notReadyFrom: "2026-06-04",
      notReadyError: (m) => new OtherCopyNotReady(m),
      defaultNotReady: true,
    });
    const first = await runJob(h.deps, "sweep", new Date("2026-06-10T00:30:00Z"));
    expect(first.waiting?.reason).toBe("not ingested yet");
    expect(h.kinds()).not.toContain("failed");
  }, 60_000);

  it("fails on any other source error when no isNotReady is given", async () => {
    const h = harness({
      notReadyFrom: "2026-06-04",
      notReadyError: (m) => new Error(m),
      defaultNotReady: true,
    });
    await expect(runJob(h.deps, "sweep", new Date("2026-06-10T00:30:00Z"))).rejects.toThrow(
      "not ingested yet",
    );
    expect(h.kinds()).toContain("failed");
  }, 60_000);

  it("sends the restricted preview with the snapshot seven days before a quarter ends", async () => {
    const h = harness();
    // Yesterday = 2026-06-23, seven days before 2026-06-30.
    const first = await runJob(h.deps, "daily", new Date("2026-06-24T00:30:00Z"));
    expect(first.preview).toBe("2026-06-30");
    const previews = () => h.alerts.filter((a) => a.kind === "preview");
    const lines = previewLines(previews()[0]?.previews ?? []);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => l.includes("on 2026-06-30"))).toBe(true);
    // No contributor id reaches a preview line.
    expect(JSON.stringify(lines)).not.toMatch(/co-\d/);
    // The day is done, so neither a later sweep nor the next day's run sends it again.
    const sweep = await runJob(h.deps, "sweep", new Date("2026-06-24T01:30:00Z"));
    expect(sweep.preview).toBeNull();
    const next = await runJob(h.deps, "daily", new Date("2026-06-25T00:30:00Z"));
    expect(next.preview).toBeNull();
    expect(previews()).toHaveLength(1);
  }, 60_000);

  it("sends the preview from the sweep that finishes a day the daily run waited on", async () => {
    const h = harness({ notReadyFrom: "2026-06-22" });
    const daily = await runJob(h.deps, "daily", new Date("2026-06-24T00:30:00Z"));
    expect(daily.waiting?.date).toBeDefined();
    expect(daily.preview).toBeNull();
    // The inputs catch up; the sweep finishes 2026-06-23 and sends its preview.
    h.ready();
    const sweep = await runJob(h.deps, "sweep", new Date("2026-06-24T01:30:00Z"));
    expect(sweep.waiting).toBeNull();
    expect(sweep.preview).toBe("2026-06-30");
  }, 60_000);

  it("runs a requested correction and records its revision", async () => {
    const done: { id: string; revision: number }[] = [];
    const pending: CorrectionTask[] = [
      {
        id: "req-1",
        date: "2026-06-03",
        series: ["example.com/companies_onboarded_count"],
        requestedAt: new Date("2026-06-05T10:00:00Z"),
      },
    ];
    const h = harness({
      corrections: {
        running: async () => [],
        claim: async () => pending.shift() ?? null,
        complete: async (id, revision) => {
          done.push({ id, revision });
        },
        fail: async (id, error) => {
          throw new Error(`unexpected failure of ${id}: ${error}`);
        },
      },
    });
    const result = await runJob(h.deps, "sweep", new Date("2026-06-06T00:30:00Z"));
    expect(result.correction).toEqual({ id: "req-1", status: "done", revision: 2 });
    expect(done).toEqual([{ id: "req-1", revision: 2 }]);
    const corrected = h.env.ledger.declarations.at(-1);
    expect(corrected?.args.supersedes).not.toBeNull();
    // Freezes for a correction are read as of the request.
    expect(h.methodologies.at(-1)?.toISOString()).toBe("2026-06-05T10:00:00.000Z");
  }, 60_000);

  it("marks a correction failed when the publisher refuses it", async () => {
    const failed: string[] = [];
    const h = harness({
      corrections: {
        running: async () => [],
        claim: async () => ({
          id: "req-2",
          date: "2026-06-03",
          series: ["no/such_series"],
          requestedAt: new Date(),
        }),
        complete: async () => {},
        fail: async (id) => {
          failed.push(id);
        },
      },
    });
    const result = await runJob(h.deps, "sweep", new Date("2026-06-05T00:30:00Z"));
    expect(result.correction).toEqual({ id: "req-2", status: "failed" });
    expect(failed).toEqual(["req-2"]);
    expect(h.kinds()).toContain("failed");
  }, 60_000);

  it("does nothing before the feed starts", async () => {
    const h = harness();
    const result = await runJob(h.deps, "daily", new Date(`${FEED_START}T00:30:00Z`));
    expect(result.snapshots).toEqual([]);
  });

  it("uses the store's state: a snapshot finished elsewhere is skipped", async () => {
    const h = harness();
    await runSnapshot(h.env.ctx, FEED_START);
    const result = await runJob(h.deps, "sweep", new Date("2026-06-02T00:30:00Z"));
    expect(result.snapshots).toEqual([]);
  });
});

describe("job dates", () => {
  it("last full day and next quarter end", () => {
    expect(lastFullDay(new Date("2027-01-01T00:30:00Z"))).toBe("2026-12-31");
    expect(nextQuarterEnd("2026-12-24")).toBe("2026-12-31");
    expect(nextQuarterEnd("2026-12-31")).toBe("2026-12-31");
  });

  it("uses the example methodology's feed id", () => {
    expect(exampleMethodology().feed_id).toBe("example-equity");
  });
});
