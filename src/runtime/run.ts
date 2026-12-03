/**
 * One run of the feed job: the daily run (00:30 UTC) and the hourly sweep
 * call the same function. It
 *
 * 1. finishes every snapshot from the feed's start through yesterday that is
 *    not complete, oldest first (a late run still publishes the missed day
 *    under that day's `as_of`); a day whose inputs are not ingested yet stops
 *    the run, and the next sweep retries it. With the snapshot of the day
 *    `previewDays` before a quarter ends, it sends the restricted preview of
 *    what that quarter-start release would publish, once, from whichever run
 *    completes that day;
 * 2. resumes or starts at most one correction a person requested.
 *
 * Which metrics exist and how they release is the methodology's business:
 * nothing here names a metric. Operator freezes are applied on top of the
 * methodology as they stood at each snapshot's cutoff (for a correction, when
 * it was requested). A snapshot computed but not yet decided when the
 * methodology changes is computed again under the new one; one already
 * decided finishes only under the methodology it was decided with.
 */
import {
  type Methodology,
  type PublisherContext,
  previewNextReleases,
  runCorrection,
  runSnapshot,
  type SnapshotResult,
  type SnapshotState,
  type Store,
  snapshotReport,
} from "../publisher/index.js";
import { SourceNotReadyError } from "../publisher/source-helpers.js";
import { addDays, dayCutoff, daysBetween, isQuarterEnd, seriesKey } from "../rules/index.js";
import type { AlertSink } from "./alerts.js";

/** A request for a correction, as the publisher's correction queue holds it. */
export interface CorrectionTask {
  id: string;
  date: string;
  series: string[];
  /** When it was requested: the operator freezes in force then apply. */
  requestedAt: Date;
}

export interface CorrectionQueue {
  /** Requests claimed earlier and not finished (a crashed run), oldest first. */
  running(): Promise<CorrectionTask[]>;
  /** Claims the oldest pending request, or null. */
  claim(): Promise<CorrectionTask | null>;
  complete(id: string, revision: number): Promise<void>;
  fail(id: string, error: string): Promise<void>;
}

export interface JobDeps {
  /** The methodology file, before operator freezes. */
  methodology: Methodology;
  /** The methodology with the operator freezes in force at `asOf` applied. */
  effectiveMethodology(asOf: Date): Promise<Methodology>;
  /** The publisher context for a methodology (adapters and config are fixed for the run). */
  context(methodology: Methodology): PublisherContext;
  store: Store;
  /** First snapshot date of the feed. */
  feedStart: string;
  alerts: AlertSink;
  corrections?: CorrectionQueue;
  /**
   * Errors that mean "inputs not ready yet, retry on the next sweep".
   * Default: a `SourceNotReadyError` (`SourceNotReadyError.is`, which also
   * recognizes one from another copy of the package).
   */
  isNotReady?(error: unknown): boolean;
  /** Days before a quarter's last day on which the daily run sends the preview. Default 7. */
  previewDays?: number;
}

export type JobKind = "daily" | "sweep";

export interface JobResult {
  through: string;
  snapshots: { date: string; status: SnapshotResult["status"] }[];
  waiting: { date: string; reason: string } | null;
  correction: { id: string; status: "done" | "failed"; revision?: number } | null;
  preview: string | null;
}

/** The UTC date before `now`: the last full day. */
export function lastFullDay(now: Date): string {
  return addDays(now.toISOString().slice(0, 10), -1);
}

/** The next quarter's last day on or after `date`. */
export function nextQuarterEnd(date: string): string {
  let d = date;
  while (!isQuarterEnd(d)) d = addDays(d, 1);
  return d;
}

function isDone(state: SnapshotState | null): boolean {
  return !!state && (!!state.publish || (!!state.decide && state.decide.items.length === 0));
}

function schedules(methodology: Methodology): Map<string, string> {
  return new Map(methodology.metrics.map((m) => [seriesKey(m), m.rule.schedule]));
}

function notReady(deps: JobDeps, error: unknown): boolean {
  return deps.isNotReady ? deps.isNotReady(error) : SourceNotReadyError.is(error);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runDays(deps: JobDeps, through: string, result: JobResult): Promise<void> {
  const feedId = deps.methodology.feed_id;
  if (through < deps.feedStart) return;
  for (let i = 0; i <= daysBetween(deps.feedStart, through); i++) {
    const date = addDays(deps.feedStart, i);
    const key = { feed_id: feedId, date, revision: 1 };
    if (isDone(await deps.store.loadSnapshot(key))) continue;
    const methodology = await deps.effectiveMethodology(dayCutoff(date));
    let snapshot: SnapshotResult;
    try {
      snapshot = await runSnapshot(deps.context(methodology), date);
    } catch (error) {
      if (notReady(deps, error)) {
        // Later days' rules read this day's release, so they wait too.
        result.waiting = { date, reason: errorMessage(error) };
        deps.alerts.waiting(date, errorMessage(error));
        return;
      }
      deps.alerts.failed(`snapshot ${date}`, error);
      throw error;
    }
    result.snapshots.push({ date, status: snapshot.status });
    deps.alerts.snapshot(snapshotReport(snapshot.state), snapshot.status, schedules(methodology));
    await sendPreview(deps, date, through, result);
  }
}

async function runOneCorrection(deps: JobDeps, result: JobResult): Promise<void> {
  const queue = deps.corrections;
  if (!queue) return;
  const task = (await queue.running())[0] ?? (await queue.claim());
  if (!task) return;
  try {
    const methodology = await deps.effectiveMethodology(task.requestedAt);
    const done = await runCorrection(deps.context(methodology), task.date, task.series);
    await queue.complete(task.id, done.key.revision);
    result.correction = { id: task.id, status: "done", revision: done.key.revision };
    deps.alerts.snapshot(snapshotReport(done.state), done.status, schedules(methodology));
  } catch (error) {
    if (notReady(deps, error)) {
      deps.alerts.waiting(task.date, errorMessage(error));
      return;
    }
    // A failed request stays failed: a person files a new one after fixing the cause.
    await queue.fail(task.id, errorMessage(error));
    result.correction = { id: task.id, status: "failed" };
    deps.alerts.failed(`correction ${task.id} of ${task.date}`, error);
  }
}

/**
 * The week-before release alert. It goes out with the snapshot of the day
 * `previewDays` before a quarter ends, from whichever run (daily or sweep)
 * completes that day, so a waiting or failed daily run delays it instead of
 * dropping it. Each day's snapshot completes once, so it goes out once. A
 * quarter end already past `through` (a backfill) sends nothing.
 */
async function sendPreview(
  deps: JobDeps,
  date: string,
  through: string,
  result: JobResult,
): Promise<void> {
  const quarterEnd = nextQuarterEnd(date);
  if (daysBetween(date, quarterEnd) !== (deps.previewDays ?? 7) || quarterEnd < through) return;
  try {
    const methodology = await deps.effectiveMethodology(dayCutoff(date));
    const previews = (await previewNextReleases(deps.context(methodology), date)).filter(
      (p) => p.release_date === quarterEnd,
    );
    const quarterly = schedules(methodology);
    const relevant = previews.filter((p) => (quarterly.get(p.metric_key) ?? "daily") !== "daily");
    if (relevant.length === 0) return;
    deps.alerts.preview(date, relevant);
    result.preview = quarterEnd;
  } catch (error) {
    // The snapshot is already published; a failed preview alerts and the run still fails.
    deps.alerts.failed(`preview ${date}`, error);
    throw error;
  }
}

export async function runJob(deps: JobDeps, _kind: JobKind, now: Date): Promise<JobResult> {
  const through = lastFullDay(now);
  const result: JobResult = {
    through,
    snapshots: [],
    waiting: null,
    correction: null,
    preview: null,
  };
  await runDays(deps, through, result);
  if (result.waiting === null) await runOneCorrection(deps, result);
  return result;
}
