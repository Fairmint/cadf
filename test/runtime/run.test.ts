import { describe, expect, it } from "vitest";
import {
  errorContext,
  MemoryStore,
  type Methodology,
  methodologyHash,
  PublisherError,
  ReleaseTooEarlyError,
  runCorrection,
  runSnapshot,
} from "../../src/publisher/index.js";
import { SourceNotReadyError } from "../../src/publisher/source-helpers.js";
import { addDays, type DecisionReport, type ReleasePreview } from "../../src/rules/index.js";
import {
  type AlertSink,
  type CorrectionQueue,
  type CorrectionTask,
  effectiveMethodologyAt,
  type JobDeps,
  lastFullDay,
  logAlertSink,
  MemoryCorrectionQueue,
  MemoryFreezeStore,
  MemoryPreviewLog,
  methodologyWithHash,
  nextQuarterEnd,
  previewLines,
  runJob,
} from "../../src/runtime/index.js";
import { ledgerWith, logMethodsOf, storeWith } from "../helpers/delegate.js";
import { exampleMethodology, FEED_START, type FeedEnv, feedEnv } from "../helpers/feed.js";

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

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
        kinds: ["point"],
        compute: async (request) => {
          if (
            !ready &&
            request.kind === "point" &&
            request.cutoff.toISOString().slice(0, 10) > from
          ) {
            throw notReady("not ingested yet");
          }
          if (!source) throw new Error("missing source");
          return source.compute(request);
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
    methodologyFor: async (sha256) => (methodologyHash(base) === sha256 ? base : null),
    context: (methodology: Methodology) => ({ ...env.ctx, methodology }),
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
    const result = await runJob(h.deps, new Date("2026-07-02T00:30:00Z"));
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
    const again = await runJob(h.deps, new Date("2026-07-02T01:30:00Z"));
    expect(again.snapshots).toEqual([]);
    expect(h.env.ledger.declarations.length).toBe(31);
  }, 60_000);

  it("stops at a day whose inputs are not ingested and resumes on the next sweep", async () => {
    const h = harness({ notReadyFrom: "2026-06-04" });
    const first = await runJob(h.deps, new Date("2026-06-10T00:30:00Z"));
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
    const second = await runJob(h.deps, new Date("2026-06-10T01:30:00Z"));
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
    const first = await runJob(h.deps, new Date("2026-06-10T00:30:00Z"));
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
    const first = await runJob(h.deps, new Date("2026-06-10T00:30:00Z"));
    expect(first.waiting?.reason).toBe("not ingested yet");
    expect(h.kinds()).not.toContain("failed");
  }, 60_000);

  it("fails on any other source error when no isNotReady is given", async () => {
    const h = harness({
      notReadyFrom: "2026-06-04",
      notReadyError: (m) => new Error(m),
      defaultNotReady: true,
    });
    await expect(runJob(h.deps, new Date("2026-06-10T00:30:00Z"))).rejects.toThrow(
      "not ingested yet",
    );
    expect(h.kinds()).toContain("failed");
  }, 60_000);

  it("sends the restricted preview with the snapshot seven days before a quarter ends", async () => {
    const h = harness();
    // Yesterday = 2026-06-23, seven days before 2026-06-30.
    const first = await runJob(h.deps, new Date("2026-06-24T00:30:00Z"));
    expect(first.preview).toBe("2026-06-30");
    const previews = () => h.alerts.filter((a) => a.kind === "preview");
    const lines = previewLines(previews()[0]?.previews ?? []);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => l.includes("on 2026-06-30"))).toBe(true);
    // No contributor id reaches a preview line.
    expect(JSON.stringify(lines)).not.toMatch(/co-\d/);
    // Nor does a value the quarter-start release has not published yet.
    for (const p of previews()[0]?.previews ?? []) {
      const value = p.decision.published_value;
      if (value !== null && value !== undefined) {
        expect(lines.find((l) => l.startsWith(`${p.metricKey} `))).not.toContain(` ${value} `);
      }
    }
    expect(lines.some((l) => /: (hold|release) \[/.test(l))).toBe(true);
    // The day is done, so neither a later sweep nor the next day's run sends it again.
    const sweep = await runJob(h.deps, new Date("2026-06-24T01:30:00Z"));
    expect(sweep.preview).toBeNull();
    const next = await runJob(h.deps, new Date("2026-06-25T00:30:00Z"));
    expect(next.preview).toBeNull();
    expect(previews()).toHaveLength(1);
  }, 60_000);

  it("sends the preview from the sweep that finishes a day the daily run waited on", async () => {
    const h = harness({ notReadyFrom: "2026-06-22" });
    const daily = await runJob(h.deps, new Date("2026-06-24T00:30:00Z"));
    expect(daily.waiting?.date).toBeDefined();
    expect(daily.preview).toBeNull();
    // The inputs catch up; the sweep finishes 2026-06-23 and sends its preview.
    h.ready();
    const sweep = await runJob(h.deps, new Date("2026-06-24T01:30:00Z"));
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
        assign: async () => {},
        complete: async (id, revision) => {
          done.push({ id, revision });
        },
        fail: async (id, error) => {
          throw new Error(`unexpected failure of ${id}: ${error}`);
        },
      },
    });
    const result = await runJob(h.deps, new Date("2026-06-06T00:30:00Z"));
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
        assign: async () => {},
        complete: async () => {},
        fail: async (id) => {
          failed.push(id);
        },
      },
    });
    const result = await runJob(h.deps, new Date("2026-06-05T00:30:00Z"));
    expect(result.correction).toEqual({ id: "req-2", status: "failed" });
    expect(failed).toEqual(["req-2"]);
    expect(h.kinds()).toContain("failed");
  }, 60_000);

  it("does nothing before the feed starts", async () => {
    const h = harness();
    const result = await runJob(h.deps, new Date(`${FEED_START}T00:30:00Z`));
    expect(result.snapshots).toEqual([]);
  });

  it("uses the store's state: a snapshot finished elsewhere is skipped", async () => {
    const h = harness();
    await runSnapshot(h.env.ctx, FEED_START);
    const result = await runJob(h.deps, new Date("2026-06-02T00:30:00Z"));
    expect(result.snapshots).toEqual([]);
  });
});

describe("feed job: preview delivery with a preview log", () => {
  // Yesterday = 2026-06-23, seven days before 2026-06-30.
  const PREVIEW_DAY = "2026-06-23";

  function withLog(h: ReturnType<typeof harness>) {
    const log = new MemoryPreviewLog();
    h.deps.previews = log;
    return log;
  }

  /** Makes the sink's `name` call throw once, when `when` matches its arguments. */
  function throwOnce<K extends "preview" | "snapshot">(
    h: ReturnType<typeof harness>,
    name: K,
    when: (...args: Parameters<AlertSink[K]>) => boolean,
  ): void {
    const sink = h.deps.alerts;
    const original = sink[name].bind(sink) as (...args: Parameters<AlertSink[K]>) => void;
    let thrown = false;
    const wrapped = (...args: Parameters<AlertSink[K]>): void => {
      if (!thrown && when(...args)) {
        thrown = true;
        throw new Error(`${name} sink down`);
      }
      original(...args);
    };
    h.deps.alerts = { ...sink, [name]: wrapped };
  }

  const previews = (h: ReturnType<typeof harness>) => h.alerts.filter((a) => a.kind === "preview");

  it("sends a preview that failed on the next run of the same day", async () => {
    const h = harness();
    const log = withLog(h);
    throwOnce(h, "preview", () => true);
    await expect(runJob(h.deps, new Date("2026-06-24T00:30:00Z"))).rejects.toThrow(
      "preview sink down",
    );
    expect(h.kinds()).toContain("failed");
    expect(await log.sent(h.deps.methodology.feed_id, "2026-06-30")).toBe(false);
    const sweep = await runJob(h.deps, new Date("2026-06-24T01:30:00Z"));
    expect(sweep.snapshots).toEqual([]);
    expect(sweep.preview).toBe("2026-06-30");
    expect(previews(h)).toHaveLength(1);
    expect(await log.sent(h.deps.methodology.feed_id, "2026-06-30")).toBe(true);
  }, 60_000);

  it("sends the preview when the run died after publishing its day", async () => {
    const h = harness();
    withLog(h);
    // The run stops after the preview day is published, before its preview.
    throwOnce(h, "snapshot", (report) => report.date === PREVIEW_DAY);
    await expect(runJob(h.deps, new Date("2026-06-24T00:30:00Z"))).rejects.toThrow(
      "snapshot sink down",
    );
    expect(previews(h)).toHaveLength(0);
    const next = await runJob(h.deps, new Date("2026-06-24T01:30:00Z"));
    expect(next.snapshots).toEqual([]);
    expect(next.preview).toBe("2026-06-30");
    expect(previews(h)).toHaveLength(1);
  }, 60_000);

  it("does not resend a preview once it was sent", async () => {
    const h = harness();
    withLog(h);
    const first = await runJob(h.deps, new Date("2026-06-24T00:30:00Z"));
    expect(first.preview).toBe("2026-06-30");
    for (const now of ["2026-06-24T01:30:00Z", "2026-06-25T00:30:00Z", "2026-06-30T00:30:00Z"]) {
      expect((await runJob(h.deps, new Date(now))).preview).toBeNull();
    }
    expect(previews(h)).toHaveLength(1);
  }, 60_000);

  it("keeps publishing and correcting while the preview fails on every run", async () => {
    const done: string[] = [];
    const pending: CorrectionTask[] = [
      {
        id: "req-3",
        date: "2026-06-03",
        series: ["example.com/companies_onboarded_count"],
        requestedAt: new Date("2026-06-05T10:00:00Z"),
      },
    ];
    const h = harness({
      corrections: {
        running: async () => [],
        claim: async () => pending.shift() ?? null,
        assign: async () => {},
        complete: async (id) => {
          done.push(id);
        },
        fail: async (id, error) => {
          throw new Error(`unexpected failure of ${id}: ${error}`);
        },
      },
    });
    const log = withLog(h);
    h.deps.alerts = {
      ...h.deps.alerts,
      preview: () => {
        throw new Error("preview sink down");
      },
    };
    const published = () =>
      h.alerts.flatMap((a) =>
        a.kind === "snapshot" && a.report.revision === 1 ? [a.report.date] : [],
      );
    const failedPreviews = () =>
      h.alerts.filter((a) => a.kind === "failed" && a.what === `preview ${PREVIEW_DAY}`);

    // The run that completes the preview day fails, after its correction ran.
    await expect(runJob(h.deps, new Date("2026-06-24T00:30:00Z"))).rejects.toThrow(
      "preview sink down",
    );
    expect(published().at(-1)).toBe(PREVIEW_DAY);
    expect(done).toEqual(["req-3"]);
    // Each later run retries the preview, fails, and still publishes its days.
    await expect(runJob(h.deps, new Date("2026-06-25T00:30:00Z"))).rejects.toThrow(
      "preview sink down",
    );
    expect(published().at(-1)).toBe("2026-06-24");
    await expect(runJob(h.deps, new Date("2026-07-01T00:30:00Z"))).rejects.toThrow(
      "preview sink down",
    );
    // The quarter-start release the preview announces is published regardless.
    expect(published().slice(-6)).toEqual([
      "2026-06-25",
      "2026-06-26",
      "2026-06-27",
      "2026-06-28",
      "2026-06-29",
      "2026-06-30",
    ]);
    expect(failedPreviews()).toHaveLength(3);
    expect(await log.sent(h.deps.methodology.feed_id, "2026-06-30")).toBe(false);
    // Once the quarter end is past, the preview is no longer due and the run succeeds.
    const after = await runJob(h.deps, new Date("2026-07-02T00:30:00Z"));
    expect(after.snapshots.map((s) => s.date)).toEqual(["2026-07-01"]);
    expect(after.preview).toBeNull();
    expect(failedPreviews()).toHaveLength(3);
  }, 60_000);

  it("publishes the days after a preview day whose preview failed, then fails the run", async () => {
    const h = harness();
    h.deps.alerts = {
      ...h.deps.alerts,
      preview: () => {
        throw new Error("preview sink down");
      },
    };
    await expect(runJob(h.deps, new Date("2026-06-26T00:30:00Z"))).rejects.toThrow(
      "preview sink down",
    );
    const published = h.alerts.flatMap((a) => (a.kind === "snapshot" ? [a.report.date] : []));
    expect(published.slice(-3)).toEqual([PREVIEW_DAY, "2026-06-24", "2026-06-25"]);
    // Without a log, the next run does not retry it.
    const next = await runJob(h.deps, new Date("2026-06-27T00:30:00Z"));
    expect(next.snapshots.map((s) => s.date)).toEqual(["2026-06-26"]);
  }, 60_000);

  it("sends nothing for a quarter end already past (a backfill), even with a log", async () => {
    const h = harness();
    const log = withLog(h);
    const result = await runJob(h.deps, new Date("2026-07-02T00:30:00Z"));
    expect(result.preview).toBeNull();
    expect(previews(h)).toHaveLength(0);
    expect(await log.sent(h.deps.methodology.feed_id, "2026-06-30")).toBe(false);
    // A later run does not go back for it either.
    expect((await runJob(h.deps, new Date("2026-07-02T01:30:00Z"))).preview).toBeNull();
    expect(previews(h)).toHaveLength(0);
  }, 60_000);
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

describe("feed job: a correction interrupted after publication", () => {
  it("finishes the revision recorded for the request instead of publishing another", async () => {
    const task: CorrectionTask = {
      id: "req-crash",
      date: "2026-06-03",
      series: ["example.com/companies_onboarded_count"],
      requestedAt: new Date("2026-06-05T10:00:00Z"),
    };
    let status: "pending" | "running" | "done" = "pending";
    let assigned: number | undefined;
    const assignments: number[] = [];
    const completed: number[] = [];
    let crash = true;
    const h = harness({
      corrections: {
        running: async () =>
          status === "running"
            ? [{ ...task, ...(assigned === undefined ? {} : { revision: assigned }) }]
            : [],
        claim: async () => {
          if (status !== "pending") return null;
          status = "running";
          return { ...task };
        },
        assign: async (_id, revision) => {
          assigned = revision;
          assignments.push(revision);
        },
        complete: async (_id, revision) => {
          if (crash) {
            crash = false;
            // The worker stops after publishing, before the queue records it.
            throw new Error("worker stopped");
          }
          completed.push(revision);
          status = "done";
        },
        fail: async (id, error) => {
          throw new Error(`unexpected failure of ${id}: ${error}`);
        },
      },
    });
    const now = new Date("2026-06-06T00:30:00Z");
    // The interrupted run: the correction is published but the queue never hears of it.
    await runJob(h.deps, now).catch(() => undefined);
    const afterCrash = h.env.ledger.declarations.map((d) => d.commandId);
    expect(afterCrash.filter((id) => id.startsWith("cadf-example-equity-2026-06-03-"))).toEqual([
      "cadf-example-equity-2026-06-03-r1",
      "cadf-example-equity-2026-06-03-r2",
    ]);
    // The next sweep finds the request still running and finishes revision 2.
    const result = await runJob(h.deps, now);
    expect(result.correction).toEqual({ id: "req-crash", status: "done", revision: 2 });
    expect(h.env.ledger.declarations.map((d) => d.commandId)).toEqual(afterCrash);
    expect(
      await h.store.loadSnapshot({
        feed_id: h.deps.methodology.feed_id,
        date: task.date,
        revision: 3,
      }),
    ).toBeNull();
    expect(assignments).toEqual([2]);
    expect(completed).toEqual([2]);
  }, 60_000);
});

describe("feed job: a correction that hits an infrastructure error", () => {
  it("keeps the request running and finishes the same revision on the next run", async () => {
    const task: CorrectionTask = {
      id: "req-flaky",
      date: "2026-06-03",
      series: ["example.com/companies_onboarded_count"],
      requestedAt: new Date("2026-06-05T10:00:00Z"),
    };
    // Filed once the days are published.
    let status: "none" | "pending" | "running" | "done" = "none";
    let assigned: number | undefined;
    const failed: string[] = [];
    const h = harness({
      corrections: {
        running: async () =>
          status === "running"
            ? [{ ...task, ...(assigned === undefined ? {} : { revision: assigned }) }]
            : [],
        claim: async () => {
          if (status !== "pending") return null;
          status = "running";
          return { ...task };
        },
        assign: async (_id, revision) => {
          assigned = revision;
        },
        complete: async () => {
          status = "done";
        },
        fail: async (id) => {
          failed.push(id);
        },
      },
    });
    const now = new Date("2026-06-06T00:30:00Z");
    await runJob(h.deps, now);
    const ledger = h.env.ctx.adapters.ledger;
    let down = true;
    h.env.ctx.adapters.ledger = ledgerWith(ledger, {
      advanceDeclaration: async (current, next, commandId) => {
        if (next.supersedes !== null && down) {
          down = false;
          throw new Error("ledger timeout");
        }
        return ledger.advanceDeclaration(current, next, commandId);
      },
    });
    status = "pending";
    const first = await runJob(h.deps, now);
    expect(first.correction).toEqual({ id: "req-flaky", status: "retrying" });
    expect(failed).toEqual([]);
    expect(status).toBe("running");
    const key = { feed_id: h.deps.methodology.feed_id, date: task.date, revision: 2 };
    const decided = await h.store.loadSnapshot(key);
    expect(decided?.decide).toBeDefined();
    expect(decided?.publish).toBeUndefined();

    const second = await runJob(h.deps, now);
    expect(second.correction).toEqual({ id: "req-flaky", status: "done", revision: 2 });
    expect((await h.store.loadSnapshot(key))?.publish).toBeDefined();
    expect(failed).toEqual([]);
  }, 60_000);
});

describe("feed job: a correction that holds the log entry", () => {
  const SERIES = "example.com/companies_onboarded_count";
  const now = new Date("2026-06-06T00:30:00Z");
  const later = new Date("2026-06-08T00:30:00Z");

  /** Makes the next correction's anchor fail once with `error`, after its log entry is reserved. */
  function failCorrectionAnchorOnce(h: ReturnType<typeof harness>, error: Error): void {
    const ledger = h.env.ctx.adapters.ledger;
    let armed = true;
    h.env.ctx.adapters.ledger = ledgerWith(ledger, {
      advanceDeclaration: async (current, next, commandId) => {
        if (next.supersedes !== null && armed) {
          armed = false;
          throw error;
        }
        return ledger.advanceDeclaration(current, next, commandId);
      },
    });
  }

  it("keeps a refused request running and resumes it before the days", async () => {
    const task: CorrectionTask = {
      id: "req-held",
      date: "2026-06-03",
      series: [SERIES],
      requestedAt: new Date("2026-06-05T10:00:00Z"),
    };
    let status: "none" | "pending" | "running" | "done" = "none";
    let assigned: number | undefined;
    const failed: string[] = [];
    const h = harness({
      corrections: {
        running: async () =>
          status === "running"
            ? [{ ...task, ...(assigned === undefined ? {} : { revision: assigned }) }]
            : [],
        claim: async () => {
          if (status !== "pending") return null;
          status = "running";
          return { ...task };
        },
        assign: async (_id, revision) => {
          assigned = revision;
        },
        complete: async () => {
          status = "done";
        },
        fail: async (id) => {
          failed.push(id);
        },
      },
    });
    await runJob(h.deps, now);
    status = "pending";
    failCorrectionAnchorOnce(h, new PublisherError("declaration 00x is not active"));
    const first = await runJob(h.deps, now);
    expect(first.correction).toEqual({ id: "req-held", status: "retrying" });
    expect(failed).toEqual([]);

    const second = await runJob(h.deps, later);
    expect(second.correction).toEqual({ id: "req-held", status: "done", revision: 2 });
    expect(second.snapshots.map((x) => x.date)).toEqual(["2026-06-06", "2026-06-07"]);
    expect(status).toBe("done");
  }, 60_000);

  it("resumes it with no correction queue, and alerts while it cannot finish", async () => {
    const h = harness();
    await runJob(h.deps, now);
    failCorrectionAnchorOnce(h, new Error("ledger timeout"));
    const ctx = h.deps.context(h.deps.methodology);
    await expect(runCorrection(ctx, "2026-06-03", [SERIES])).rejects.toThrow(/ledger timeout/);

    failCorrectionAnchorOnce(h, new Error("ledger timeout"));
    const blocked = await runJob(h.deps, later);
    expect(blocked.snapshots).toEqual([]);
    expect(blocked.waiting?.reason).toMatch(/2026-06-03 r2 holds the feed's log entry/);
    expect(h.alerts.at(-1)).toMatchObject({
      kind: "failed",
      what: expect.stringMatching(/r2; every later snapshot waits/),
    });

    const resumed = await runJob(h.deps, later);
    expect(resumed.correction).toMatchObject({ status: "done", revision: 2 });
    expect(resumed.snapshots.map((x) => x.date)).toEqual(["2026-06-06", "2026-06-07"]);
  }, 60_000);
  it("finishes it under the methodology it was decided with after the freezes changed", async () => {
    const h = harness();
    const base = h.deps.methodology;
    const freezes = new MemoryFreezeStore(() => new Date("2026-06-07T12:00:00Z"));
    h.deps.effectiveMethodology = effectiveMethodologyAt(freezes, base);
    h.deps.methodologyFor = methodologyWithHash(freezes, base);
    await runJob(h.deps, now);
    failCorrectionAnchorOnce(h, new Error("ledger timeout"));
    const ctx = h.deps.context(base);
    await expect(runCorrection(ctx, "2026-06-03", [SERIES])).rejects.toThrow(/ledger timeout/);

    // Frozen after the correction was decided: today's methodology hashes differently.
    await freezes.record({
      feedId: base.feed_id,
      kind: "series",
      target: SERIES,
      frozen: true,
      reason: "source under review",
      changedBy: "ops@example.com",
      expectedVersion: 0,
    });
    const resumed = await runJob(h.deps, later);
    expect(resumed.waiting).toBeNull();
    expect(resumed.correction).toMatchObject({ status: "done", revision: 2 });
    expect(resumed.snapshots.map((x) => x.date)).toEqual(["2026-06-06", "2026-06-07"]);
  }, 60_000);

  it("finishes it under the freeze it was decided with after that freeze was lifted", async () => {
    const h = harness();
    const base = h.deps.methodology;
    let at = new Date("2026-06-05T12:00:00Z");
    const freezes = new MemoryFreezeStore(() => at);
    h.deps.effectiveMethodology = effectiveMethodologyAt(freezes, base);
    h.deps.methodologyFor = methodologyWithHash(freezes, base);
    const tag = {
      feedId: base.feed_id,
      kind: "tag" as const,
      target: "customer",
      reason: "incident review",
      changedBy: "ops@example.com",
    };
    await freezes.record({ ...tag, frozen: true, expectedVersion: 0 });
    await runJob(h.deps, now);
    const frozen = await h.deps.effectiveMethodology(now);
    const decided = methodologyHash(frozen);
    expect(decided).not.toBe(methodologyHash(base));
    failCorrectionAnchorOnce(h, new Error("ledger timeout"));
    await expect(runCorrection(h.deps.context(frozen), "2026-06-03", [SERIES])).rejects.toThrow(
      /ledger timeout/,
    );

    at = new Date("2026-06-07T12:00:00Z");
    await freezes.record({ ...tag, frozen: false, expectedVersion: 1 });
    expect(methodologyHash(await h.deps.effectiveMethodology(later))).toBe(methodologyHash(base));
    const found = await h.deps.methodologyFor(decided);
    expect(found && methodologyHash(found)).toBe(decided);

    const resumed = await runJob(h.deps, later);
    expect(resumed.correction).toMatchObject({ status: "done", revision: 2 });
    const key = { feed_id: base.feed_id, date: "2026-06-03", revision: 2 };
    const state = await h.store.loadSnapshot(key);
    expect(state?.publish).toBeDefined();
    expect(state?.compute?.methodology_sha256).toBe(decided);
  }, 60_000);

  it("blocks it, naming the hash, when the freeze history does not reproduce its methodology", async () => {
    const h = harness();
    await runJob(h.deps, now);
    failCorrectionAnchorOnce(h, new Error("ledger timeout"));
    const ctx = h.deps.context(h.deps.methodology);
    await expect(runCorrection(ctx, "2026-06-03", [SERIES])).rejects.toThrow(/ledger timeout/);
    const decided = methodologyHash(h.deps.methodology);
    const today = { ...h.deps.methodology, description: "changed since" };
    h.deps.effectiveMethodology = async () => today;
    h.deps.methodologyFor = async () => null;

    const blocked = await runJob(h.deps, later);
    expect(blocked.snapshots).toEqual([]);
    expect(blocked.correction).toBeNull();
    expect(blocked.waiting?.reason).toContain(
      `decided under methodology ${decided}, which the freeze history does not reproduce`,
    );
    expect(h.alerts.at(-1)).toMatchObject({
      kind: "failed",
      what: expect.stringMatching(/r2; every later snapshot waits/),
    });
  }, 60_000);
});

describe("feed job: a correction anchored but not published", () => {
  const POINT = "example.com/companies_onboarded_count";
  const now = new Date("2026-06-06T00:30:00Z");
  const later = new Date("2026-06-08T00:30:00Z");
  const file = () => ({
    feedId: "example-equity",
    date: "2026-06-03",
    series: [POINT],
    reason: "wrong count",
    requestedBy: "ops@example.com",
  });

  /** Fails every write of a day's archive, which follows its anchor, with `down.error`. */
  function archiveDown(h: ReturnType<typeof harness>): { error: Error | null } {
    const down: { error: Error | null } = { error: null };
    const archive = h.env.archive;
    h.env.ctx.adapters.archive = {
      put: async (key, body, type) => {
        if (down.error && !key.includes("methodology")) throw down.error;
        return archive.put(key, body, type);
      },
    };
    return down;
  }

  const published = (h: ReturnType<typeof harness>) =>
    h.store
      .list("example-equity")
      .filter((s) => s.publish)
      .map((s) => `${s.key.date} r${s.key.revision}`);

  it("is finished before the days, and its request completed", async () => {
    const corrections = new MemoryCorrectionQueue(exampleMethodology());
    const h = harness({ corrections });
    await runJob(h.deps, now);
    await corrections.request(file());
    const down = archiveDown(h);
    // A refusal by the archive: readers find the entry in the log, so it is not failed.
    down.error = new PublisherError("the archive holds other bytes");
    expect((await runJob(h.deps, now)).correction).toMatchObject({ status: "retrying" });
    expect((await corrections.list())[0]?.status).toBe("running");

    const blocked = await runJob(h.deps, later);
    expect(blocked).toMatchObject({ snapshots: [], correction: { status: "retrying" } });
    expect(blocked.waiting?.reason).toMatch(/2026-06-03 r2 is anchored and not published/);

    down.error = null;
    const done = await runJob(h.deps, later);
    expect(done.correction).toMatchObject({ status: "done", revision: 2 });
    expect(done.snapshots.map((x) => x.date)).toEqual(["2026-06-06", "2026-06-07"]);
    expect((await corrections.list())[0]?.status).toBe("done");
  }, 60_000);

  it.each([1, 9])(
    "is finished with no request left, also after %i days published past it",
    async (days) => {
      const h = harness();
      await runJob(h.deps, now);
      const down = archiveDown(h);
      down.error = new Error("archive unavailable");
      const ctx = h.deps.context(h.deps.methodology);
      await expect(runCorrection(ctx, "2026-06-03", [POINT])).rejects.toThrow(
        "archive unavailable",
      );
      down.error = null;
      for (let n = 0; n < days; n++) await runSnapshot(ctx, addDays("2026-06-06", n));
      expect(published(h)).not.toContain("2026-06-03 r2");

      const next = addDays("2026-06-06", days);
      const done = await runJob(h.deps, new Date(`${addDays(next, 1)}T00:30:00Z`));
      expect(done.correction).toMatchObject({ status: "done", revision: 2 });
      expect(done.snapshots.map((x) => x.date)).toEqual([next]);
      expect(published(h)).toContain("2026-06-03 r2");
    },
    60_000,
  );

  it("does not stop the days when it cannot be finished and a later day is published already", async () => {
    const h = harness();
    await runJob(h.deps, now);
    const down = archiveDown(h);
    const ctx = h.deps.context(h.deps.methodology);
    down.error = new PublisherError("the archive holds other bytes");
    await expect(runCorrection(ctx, "2026-06-03", [POINT])).rejects.toThrow("other bytes");
    down.error = null;
    await runSnapshot(ctx, "2026-06-06");
    const { archive } = h.env.ctx.adapters;
    h.env.ctx.adapters.archive = {
      put: async (key, body, type) => {
        if (key.includes("2026-06-03")) throw new PublisherError("the archive holds other bytes");
        return archive.put(key, body, type);
      },
    };

    const result = await runJob(h.deps, later);
    expect(result.waiting).toBeNull();
    expect(result.snapshots.map((s) => s.date)).toEqual(["2026-06-07"]);
    expect(h.alerts.flatMap((a) => (a.kind === "failed" ? [a.what] : []))).toEqual([
      "correction 2026-06-03 r2",
    ]);
  }, 60_000);

  it("a request is refused when a direct call published its revision with other series", async () => {
    const corrections = new MemoryCorrectionQueue(exampleMethodology());
    const h = harness({ corrections });
    await runJob(h.deps, now);
    const { id } = await corrections.request(file());
    await corrections.claim();
    await corrections.assign(id, 2);
    const ctx = h.deps.context(h.deps.methodology);
    await runCorrection(ctx, "2026-06-03", ["example.com/cap_tables_count"]);
    // Kept, it would be refused on every run and hold back every other request.
    expect((await runJob(h.deps, now)).correction).toEqual({ id, status: "failed" });
    expect((await corrections.list())[0]?.status).toBe("failed");
  }, 60_000);
});

describe("feed job: a flow's correction asked for too early", () => {
  const FLOW = "equity/shares_issued";
  const POINT = "example.com/companies_onboarded_count";

  it("waits in the queue, and holds back neither the days nor the next request", async () => {
    const corrections = new MemoryCorrectionQueue(exampleMethodology());
    const h = harness({ corrections });
    // The clock reads an hour ahead on the day that first releases the flow.
    h.env.ctx.config = { ...h.env.ctx.config, feedStart: "2026-12-30" };
    h.env.clock.set("2027-01-01T01:31:00Z");
    await runJob(h.deps, new Date("2027-01-01T00:31:00Z"));
    const ask = (date: string, series: string) =>
      corrections.request({
        feedId: "example-equity",
        date,
        series: [series],
        reason: "wrong",
        requestedBy: "ops@example.com",
      });
    await ask("2026-12-31", FLOW);
    await ask("2026-12-30", POINT);
    const statuses = async () =>
      (await corrections.list()).map((r) => `${r.date} ${r.status}`).sort();
    const failures = () =>
      h.alerts.flatMap((a) =>
        a.kind === "failed" && a.what === "correction correction-1 of 2026-12-31"
          ? [errorContext(a.error).code]
          : [],
      );

    h.env.clock.set("2027-01-01T00:40:00Z");
    const first = await runJob(h.deps, new Date("2027-01-01T00:40:00Z"));
    expect(first.correction).toMatchObject({ status: "done", revision: 2 });
    expect(await statuses()).toEqual(["2026-12-30 done", "2026-12-31 running"]);
    expect(failures()).toEqual(["correction_too_early"]);

    // The next day is published although the correction still waits: it must come a second later.
    h.env.clock.set("2027-01-01T01:31:00Z");
    const second = await runJob(h.deps, new Date("2027-01-02T00:00:00Z"));
    expect(second.snapshots.map((x) => x.date)).toEqual(["2027-01-01"]);
    expect(second.correction).toMatchObject({ status: "retrying" });
    expect(failures()).toEqual(["correction_too_early", "correction_too_early"]);

    h.env.clock.set("2027-01-01T01:31:01Z");
    const third = await runJob(h.deps, new Date("2027-01-02T00:00:00Z"));
    expect(third.correction).toMatchObject({ status: "done", revision: 2 });
    expect(await statuses()).toEqual(["2026-12-30 done", "2026-12-31 done"]);
  }, 60_000);

  it("ends the run when the queue gives out the waiting request again", async () => {
    let claims = 0;
    const h = harness({
      corrections: {
        running: async () => [],
        claim: async () => {
          if (++claims > 10) throw new Error("the run does not end");
          const requestedAt = new Date("2027-01-01T00:35:00Z");
          return { id: "c1", date: "2026-12-31", series: [FLOW], requestedAt, revision: 2 };
        },
        assign: async () => {},
        complete: async () => {},
        fail: async () => {},
      },
    });
    h.env.ctx.config = { ...h.env.ctx.config, feedStart: "2026-12-31" };
    h.env.clock.set("2027-01-01T01:31:00Z");
    await runSnapshot(h.deps.context(h.deps.methodology), "2026-12-31");
    h.env.clock.set("2027-01-01T00:40:00Z");
    const result = await runJob(h.deps, new Date("2027-01-01T00:40:00Z"));
    expect(result.correction).toEqual({ id: "c1", status: "retrying" });
    expect(claims).toBe(2);
  }, 60_000);
});

describe("feed job: a clock that was wrong", () => {
  const request = (corrections: MemoryCorrectionQueue, date: string, ...series: string[]) =>
    corrections.request({
      feedId: "example-equity",
      date,
      series,
      reason: "wrong",
      requestedBy: "ops@example.com",
    });

  it("runs the correction that puts a release time right, though the day is refused", async () => {
    // Without the flow, which no correction can put right.
    const m = exampleMethodology();
    const points = { ...m, metrics: m.metrics.filter((x) => x.kind === "point") };
    const corrections = new MemoryCorrectionQueue(points);
    const h = harness({ corrections });
    h.deps.methodology = points;
    h.deps.effectiveMethodology = async () => points;
    h.env.ctx.config = { ...h.env.ctx.config, feedStart: "2026-12-31" };
    h.env.clock.set("2036-01-01T00:31:00Z");
    await runJob(h.deps, new Date("2027-01-01T00:31:00Z"));

    const next = new Date("2027-01-02T00:31:00Z");
    h.env.clock.set(next);
    await request(corrections, "2026-12-31", "equity/valuation_usd", "equity/holders_count");
    await expect(runJob(h.deps, next)).rejects.toBeInstanceOf(ReleaseTooEarlyError);
    const failed = h.alerts.flatMap((a) =>
      a.kind === "failed" ? [`${a.what}: ${errorContext(a.error).code}`] : [],
    );
    expect(failed).toEqual([
      "snapshot 2027-01-01: release_too_early",
      // Published all the same: `published_at` stays after the first day's.
      "correction correction-1 of 2026-12-31: published_at_moved",
    ]);
    expect((await corrections.list())[0]?.status).toBe("done");

    const after = await runJob(h.deps, next);
    expect(after.snapshots).toEqual([{ date: "2027-01-01", status: "published" }]);
  }, 60_000);

  it("does not hold back other corrections while a decided one waits for its time", async () => {
    const corrections = new MemoryCorrectionQueue(exampleMethodology());
    const h = harness({ corrections });
    const now = new Date("2026-06-04T00:30:00Z");
    h.env.clock.set(now);
    await runJob(h.deps, now);
    const point = "example.com/companies_onboarded_count";
    await request(corrections, "2026-06-01", point);
    await request(corrections, "2026-06-02", point);
    // Decided on a clock a year ahead; the ledger is down before it takes its log entry.
    h.env.clock.set("2027-06-04T00:40:00Z");
    const { ledger } = h.env.ctx.adapters;
    h.env.ctx.adapters.ledger = ledgerWith(ledger, {
      activeDeclarations: async () => {
        throw new Error("ledger down");
      },
    });
    await runJob(h.deps, now);
    h.env.ctx.adapters.ledger = ledger;
    h.env.clock.set("2026-06-04T00:50:00Z");
    expect((await runJob(h.deps, now)).correction).toMatchObject({ status: "done", revision: 2 });
    expect((await corrections.list()).map((r) => `${r.date} ${r.status}`)).toEqual([
      "2026-06-01 running",
      "2026-06-02 done",
    ]);
  }, 60_000);

  it("finishes a day begun after midnight before a correction, though the clock is back before it", async () => {
    const corrections = new MemoryCorrectionQueue(exampleMethodology());
    const h = harness({ corrections });
    await runJob(h.deps, new Date("2026-06-04T00:30:00Z"));
    const { archive } = h.env;
    h.env.ctx.adapters.archive = {
      put: async (key, body, type) => {
        if (key.includes("2026-06-04")) throw new Error("archive unavailable");
        return archive.put(key, body, type);
      },
    };
    await expect(runJob(h.deps, new Date("2026-06-05T00:30:00Z"))).rejects.toThrow("archive");
    await request(corrections, "2026-06-02", "example.com/companies_onboarded_count");

    // Set back by three hours: the job is asked for 2026-06-03 again.
    const back = new Date("2026-06-04T21:30:00Z");
    await expect(runJob(h.deps, back)).rejects.toThrow("archive");
    expect((await corrections.list())[0]?.status).toBe("pending");
    h.env.ctx.adapters.archive = archive;
    const done = await runJob(h.deps, back);
    expect(done.snapshots).toEqual([{ date: "2026-06-04", status: "published" }]);
    expect(done.correction).toMatchObject({ status: "done", revision: 2 });
  }, 60_000);

  it("finishes a day begun before the feed's start, by the clock", async () => {
    const h = harness();
    h.env.ledger.loseNextReply = true;
    await expect(runJob(h.deps, new Date("2026-06-02T00:30:00Z"))).rejects.toThrow("socket");
    const done = await runJob(h.deps, new Date("2026-06-01T21:30:00Z"));
    expect(done.snapshots).toEqual([{ date: "2026-06-01", status: "published" }]);
  }, 60_000);
});

describe("feed job: a day decided but not anchored", () => {
  const DAY = "2026-06-04";
  const first = new Date("2026-06-04T00:30:00Z");
  const failing = new Date("2026-06-05T00:30:00Z");
  const later = new Date("2026-06-06T00:30:00Z");
  const key = (date: string) => ({ feed_id: exampleMethodology().feed_id, date, revision: 1 });

  /** Makes the next declaration fail once, after the snapshot was decided and its log entry reserved. */
  function failNextAnchor(h: ReturnType<typeof harness>): void {
    const ledger = h.env.ctx.adapters.ledger;
    let armed = true;
    const once = () => {
      if (!armed) return;
      armed = false;
      throw new Error("ledger timeout");
    };
    h.env.ctx.adapters.ledger = ledgerWith(ledger, {
      createDeclaration: async (args, id) => {
        once();
        return ledger.createDeclaration(args, id);
      },
      advanceDeclaration: async (current, next, id) => {
        once();
        return ledger.advanceDeclaration(current, next, id);
      },
    });
  }

  /** Publishes through the day before DAY, then decides DAY and fails its anchor. */
  async function decidedUnanchored(h: ReturnType<typeof harness>): Promise<string> {
    await runJob(h.deps, first);
    failNextAnchor(h);
    await expect(runJob(h.deps, failing)).rejects.toThrow(/ledger timeout/);
    const state = must(await h.store.loadSnapshot(key(DAY)));
    expect(state.decide).toBeDefined();
    expect(state.anchor).toBeUndefined();
    return must(state.compute).methodology_sha256;
  }

  it("finishes it under the methodology it was decided with after the methodology changed", async () => {
    const h = harness();
    const base = h.deps.methodology;
    const decided = await decidedUnanchored(h);
    expect(decided).toBe(methodologyHash(base));
    const today = { ...base, name: "example-equity-0.2" };
    h.deps.effectiveMethodology = async () => today;

    const resumed = await runJob(h.deps, later);
    expect(resumed.waiting).toBeNull();
    expect(resumed.snapshots.map((x) => x.date)).toEqual([DAY, "2026-06-05"]);
    const day = must(await h.store.loadSnapshot(key(DAY)));
    expect(day.publish).toBeDefined();
    expect(must(day.compute).methodology_sha256).toBe(decided);
    const next = must(await h.store.loadSnapshot(key("2026-06-05")));
    expect(must(next.compute).methodology_sha256).toBe(methodologyHash(today));
  }, 60_000);

  it("fails the run, naming the hash, when no methodology reproduces it", async () => {
    const h = harness();
    const decided = await decidedUnanchored(h);
    h.deps.effectiveMethodology = async () => ({
      ...h.deps.methodology,
      name: "example-equity-0.2",
    });
    h.deps.methodologyFor = async () => null;

    await expect(runJob(h.deps, later)).rejects.toThrow(
      `snapshot ${DAY} was decided under methodology ${decided}, which the freeze history does not reproduce`,
    );
    expect(h.alerts.at(-1)).toMatchObject({ kind: "failed", what: `snapshot ${DAY}` });
    expect(await h.store.loadSnapshot(key("2026-06-05"))).toBeNull();
    expect((await h.store.loadSnapshot(key(DAY)))?.anchor).toBeUndefined();
  }, 60_000);

  it("computes a day computed but not decided again under the effective methodology", async () => {
    const h = harness();
    await runJob(h.deps, first);
    const inner = h.env.ctx.adapters.store;
    h.env.ctx.adapters.store = storeWith(inner, {
      saveStep: async (k, step, output) => {
        if (step === "decide") throw new Error("injected crash");
        return inner.saveStep(k, step, output);
      },
    });
    await expect(runJob(h.deps, failing)).rejects.toThrow(/injected crash/);
    const computed = must(await h.store.loadSnapshot(key(DAY)));
    expect(computed.decide).toBeUndefined();
    expect(must(computed.compute).methodology_sha256).toBe(methodologyHash(h.deps.methodology));

    h.env.ctx.adapters.store = inner;
    const today = { ...h.deps.methodology, name: "example-equity-0.2" };
    h.deps.effectiveMethodology = async () => today;
    h.deps.methodologyFor = async () => null;
    const resumed = await runJob(h.deps, later);
    expect(resumed.snapshots.map((x) => x.date)).toEqual([DAY, "2026-06-05"]);
    const day = must(await h.store.loadSnapshot(key(DAY)));
    expect(must(day.compute).methodology_sha256).toBe(methodologyHash(today));
  }, 60_000);
});

describe("feed job over a store without incompleteDates", () => {
  it("publishes the same days and still sends a missed preview", async () => {
    const fast = harness();
    const slow = harness();
    const inner = slow.store;
    let reads = 0;
    slow.env.ctx.adapters.store = {
      openSnapshot: (k, s) => inner.openSnapshot(k, s),
      loadSnapshot: (k) => {
        reads++;
        return inner.loadSnapshot(k);
      },
      loadPreviousRelease: (f, m, d) => inner.loadPreviousRelease(f, m, d),
      loadMetricValue: (f, m, d) => inner.loadMetricValue(f, m, d),
      discardCompute: (k) => inner.discardCompute(k),
      latestDecidedDate: (f) => inner.latestDecidedDate(f),
      saveStep: (k, s, o) => inner.saveStep(k, s, o),
      ...logMethodsOf(inner),
    };
    for (const h of [fast, slow]) h.deps.previews = new MemoryPreviewLog();
    const now = new Date("2026-06-24T00:30:00Z");
    const a = await runJob(fast.deps, now);
    const b = await runJob(slow.deps, now);
    expect(b).toEqual(a);
    expect(a.preview).toBe("2026-06-30");
    expect(slow.env.ledger.declarations.map((d) => d.args)).toEqual(
      fast.env.ledger.declarations.map((d) => d.args),
    );
    reads = 0;
    expect((await runJob(slow.deps, new Date("2026-06-25T00:30:00Z"))).snapshots).toHaveLength(1);
    // Every day since the feed's start is read again.
    expect(reads).toBeGreaterThanOrEqual(24);
  }, 60_000);

  it("reads only incomplete days and preview days when the store lists them", async () => {
    const h = harness();
    h.deps.previews = new MemoryPreviewLog();
    await runJob(h.deps, new Date("2026-06-24T00:30:00Z"));
    const read: string[] = [];
    const load = h.store.loadSnapshot.bind(h.store);
    h.store.loadSnapshot = (k) => {
      if (k.revision === 1) read.push(k.date);
      return load(k);
    };
    await runJob(h.deps, new Date("2026-06-25T00:30:00Z"));
    // 06-23 as a day in the log that may not be published, the two days (06-24 again as it is
    // run), then 06-23 as the last release, whose unit is kept, and as the head 06-24 follows:
    // its observers, its published_at.
    expect(read).toEqual([
      "2026-06-23",
      "2026-06-23",
      "2026-06-24",
      "2026-06-24",
      "2026-06-23",
      "2026-06-23",
      "2026-06-23",
    ]);
  }, 60_000);
});

describe("logAlertSink", () => {
  it("logs summaries and preview lines, never decisions, true values or contributors", async () => {
    const lines: { level: string; message: string; data?: Record<string, unknown> }[] = [];
    const log = {
      info: (message: string, data?: Record<string, unknown>) =>
        lines.push({ level: "info", message, ...(data ? { data } : {}) }),
      warn: (message: string, data?: Record<string, unknown>) =>
        lines.push({ level: "warn", message, ...(data ? { data } : {}) }),
      error: (message: string, data?: Record<string, unknown>) =>
        lines.push({ level: "error", message, ...(data ? { data } : {}) }),
    };
    const h = harness();
    h.deps.alerts = logAlertSink(log);
    await runJob(h.deps, new Date("2026-06-24T00:30:00Z"));
    h.deps.alerts.failed("snapshot 2026-06-24", new TypeError("duplicate contributor co-1"));
    h.deps.alerts.waiting("2026-06-24", "contributor co-2 not ingested yet");

    const text = JSON.stringify(lines);
    expect(text).not.toMatch(/co-\d|true_value|counted|held_out"|contributor/);
    const snapshots = lines.filter((l) => l.message === "cadf snapshot");
    expect(snapshots).toHaveLength(23);
    expect(must(snapshots[0]).data).toMatchObject({
      feedId: "example-equity",
      date: "2026-06-01",
      revision: 1,
      status: "published",
    });
    expect(lines.find((l) => l.message === "cadf release preview")?.level).toBe("warn");
    expect(lines.at(-2)).toEqual({
      level: "error",
      message: "cadf snapshot 2026-06-24 failed",
      data: { what: "snapshot 2026-06-24", error: "TypeError" },
    });
    expect(lines.at(-1)).toEqual({
      level: "info",
      message: "cadf inputs not ready",
      data: { date: "2026-06-24" },
    });
  }, 60_000);
});
