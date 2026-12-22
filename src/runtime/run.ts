/**
 * One run of the feed job: the daily run (00:30 UTC) and the hourly sweep
 * call the same function. It
 *
 * 1. finishes every snapshot from the feed's start through yesterday that is
 *    not complete, oldest first (a late run still publishes the missed day
 *    under that day's `as_of`); a day whose inputs are not ingested yet stops
 *    the run, and the next sweep retries it. With the snapshot of the day
 *    `previewDays` before a quarter ends, it sends the restricted preview of
 *    what that quarter-start release would publish, from whichever run
 *    completes that day (with a `PreviewLog`, at least once: a later run
 *    sends a preview a failed or interrupted run did not);
 * 2. resumes or starts at most one correction a person requested, as the
 *    revision recorded for it before anything is published (so a run that
 *    stopped before `complete` never publishes a second revision for it).
 *    Only a `PublisherError` (a refusal that a retry cannot change) fails the
 *    request; any other error leaves it running for the next sweep. One that
 *    waits until its release time may come (`CorrectionTooEarlyError`) holds
 *    back neither the days nor the next request.
 *
 * A day refused because a release time has not come (`ReleaseTooEarlyError`)
 * does not stop the correction, which may put that time right; the run then
 * throws the day's error. A day anchored and not published is finished first
 * even when the clock was set back to before its end.
 *
 * A snapshot's log entry is reserved before its declaration is submitted. No
 * later snapshot can take an entry until that one is anchored, and none may be
 * published before it: readers take a snapshot missing from the pages, while a
 * later one is there, for one the host left out. So a correction left
 * unfinished with its entry reserved or anchored is resumed first, by its own
 * key (with or without its request, under the methodology it was decided
 * with), before any day, and the days wait until it is done; a refusal there
 * is alerted as blocking, never reported to the queue as a failure. The days
 * do not wait for one that a published snapshot already went past.
 *
 * Runs of one feed must not overlap: schedule them one at a time or hold a
 * lock around `runJob` (see `Store`). The store refuses a second writer to
 * the log (`Store.appendLog`), so overlapping runs fail rather than fork it.
 *
 * Which metrics exist and how they release is the methodology's business:
 * nothing here names a metric. Operator freezes are applied on top of the
 * methodology as they stood at each snapshot's cutoff (for a correction, when
 * it was requested), and, if the host chose so, as they stand now
 * (`effectiveMethodologyAt`). A snapshot computed but not yet decided when the
 * methodology changes is computed again under the new one; one already
 * decided finishes only under the methodology it was decided with, which
 * `methodologyFor` finds by its hash (none found fails the run).
 *
 * `JobDeps.signal` stops a run early: between days and before each step, never
 * while a declaration is being submitted. Everything saved is kept, so the
 * next run goes on from there.
 */
import {
  CorrectionTooEarlyError,
  errorContext,
  ReleaseTooEarlyError,
  RunStoppedError,
} from "../publisher/errors.js";
import { RECENT_ENTRIES } from "../publisher/guards.js";
import {
  type ComputeOutput,
  isSnapshotComplete,
  type LogRecord,
  type Methodology,
  methodologyHash,
  nextCorrectionRevision,
  type PublisherContext,
  PublisherError,
  previewNextReleases,
  runCorrection,
  runSnapshot,
  type SnapshotKey,
  type SnapshotResult,
  type SnapshotState,
  snapshotReport,
} from "../publisher/index.js";
import { SourceNotReadyError } from "../publisher/source-helpers.js";
import { addDays, dayCutoff, daysBetween, isQuarterEnd, seriesKey } from "../rules/index.js";
import type { AlertSink } from "./alerts.js";
import type { PreviewLog } from "./previews.js";

/** A request for a correction, as the publisher's correction queue holds it. */
export interface CorrectionTask {
  id: string;
  date: string;
  series: string[];
  /** When it was requested: the operator freezes in force then apply. */
  requestedAt: Date;
  /** The revision `assign` recorded for it, once a run assigned one. */
  revision?: number;
}

/**
 * Where people's correction requests wait for the job. One request is worked
 * on at a time: `claim` (pending to running), `assign`, then `complete` or
 * `fail`; a run that stopped in between finds it in `running`. One that must
 * wait (`CorrectionTooEarlyError`) stays running, and the next is claimed
 * meanwhile, so several can be running. Keep it in your own database, beside
 * the audit trail of who asked and why; `MemoryCorrectionQueue` models it. How
 * a request is filed and checked is up to the host (`checkCorrectionRequest`).
 */
export interface CorrectionQueue {
  /** Requests claimed earlier and not finished (a crashed run), oldest first. */
  running(): Promise<CorrectionTask[]>;
  /** Claims the oldest pending request, or null. */
  claim(): Promise<CorrectionTask | null>;
  /**
   * Records the revision a claimed request runs as, before anything is
   * published; `running` returns it as `CorrectionTask.revision`. A run that
   * stopped after publishing but before `complete` then finishes that same
   * revision instead of correcting the date again.
   */
  assign(id: string, revision: number): Promise<void>;
  /** The correction is published as `revision`. A run that stopped just after may call it again. */
  complete(id: string, revision: number): Promise<void>;
  /** Called only for a `PublisherError`: a refusal that running again cannot change. */
  fail(id: string, error: string): Promise<void>;
}

/**
 * What a publisher gives the feed job: the methodology and how freezes change
 * it, the publisher's adapters, and where alerts, corrections and previews go.
 * Only `corrections`, `previews` and the settings below them are optional.
 */
export interface JobDeps {
  /** The methodology file, before operator freezes. */
  methodology: Methodology;
  /**
   * The methodology with the operator freezes in force at `asOf` applied
   * (`effectiveMethodologyAt`): `asOf` is a day's cutoff, or when a correction
   * was requested.
   */
  effectiveMethodology(asOf: Date): Promise<Methodology>;
  /**
   * The methodology, freezes included, whose hash is `sha256`, or null
   * (`methodologyWithHash`). A held correction with no running request
   * finishes under it, and so does a day decided but not finished: the
   * methodology or the freezes in force now may differ from those it was
   * decided under. Null blocks that correction or day, alerted as failed.
   * `frozen` is what the snapshot saved about its freezes
   * (`ComputeOutput.frozen`); a host's own function may ignore it.
   */
  methodologyFor(sha256: string, frozen?: ComputeOutput["frozen"]): Promise<Methodology | null>;
  /**
   * The publisher context for a methodology. Adapters and config are fixed
   * for the run: the job reads the store and `config.feedStart` from it.
   */
  context(methodology: Methodology): PublisherContext;
  /** Where the job reports. What reaches it is restricted (`AlertSink`). */
  alerts: AlertSink;
  /** The correction requests. Without it the job runs none. */
  corrections?: CorrectionQueue;
  /**
   * Errors that mean "inputs not ready yet, retry on the next sweep".
   * Default: a `SourceNotReadyError` (`SourceNotReadyError.is`, which also
   * recognizes one from another copy of the package).
   */
  isNotReady?(error: unknown): boolean;
  /** Days before a quarter's last day on which the daily run sends the preview. Default 7. */
  previewDays?: number;
  /**
   * Which previews were sent. With it, a preview that failed or was never
   * reached after its day completed is sent by the next run (at least once);
   * without it, only the run that completes the day sends it (at most once).
   */
  previews?: PreviewLog;
  /**
   * Asks the run to stop, for example on SIGTERM: it is read between days and
   * before each step, and a source being waited for is abandoned. A write to
   * the ledger is always waited for. The run then returns what it did with
   * `JobResult.stopped`; nothing is alerted, and the next run resumes. Set on
   * every context (`PublisherContext.signal`).
   */
  signal?: AbortSignal;
}

/** What one run did. */
export interface JobResult {
  /** The last date the run was asked for: the last full UTC day. */
  through: string;
  /** The snapshots it finished, oldest first. */
  snapshots: { date: string; status: SnapshotResult["status"] }[];
  /** The day whose inputs are not ready; later days wait for it. `reason` is restricted. */
  waiting: { date: string; reason: string } | null;
  /**
   * The correction this run worked on last: `done`, `failed` (refused, the queue
   * was told) or `retrying` (an infrastructure error, or it is too early for
   * it; the next run resumes it).
   */
  correction: { id: string; status: "done" | "failed" | "retrying"; revision?: number } | null;
  /** The quarter end whose release preview the run sent, or null. */
  preview: string | null;
  /** True when `JobDeps.signal` ended the run before it was done; absent otherwise. */
  stopped?: true;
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

function schedules(methodology: Methodology): Map<string, string> {
  return new Map(methodology.metrics.map((m) => [seriesKey(m), m.rule.schedule]));
}

function notReady(deps: JobDeps, error: unknown): boolean {
  return deps.isNotReady ? deps.isNotReady(error) : SourceNotReadyError.is(error);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The host's context for `methodology`, stopped by the job's signal. */
function contextFor(deps: JobDeps, methodology: Methodology): PublisherContext {
  const context = deps.context(methodology);
  return deps.signal ? { ...context, signal: deps.signal } : context;
}

/** Whether `error` only says that the run was asked to stop; records it in `result`. */
function isStop(error: unknown, result: JobResult): boolean {
  if (!(error instanceof RunStoppedError)) return false;
  result.stopped = true;
  return true;
}

/** Whether the run was asked to stop; records it in `result`. */
function stopping(deps: JobDeps, result: JobResult): boolean {
  if (deps.signal?.aborted) result.stopped = true;
  return result.stopped === true;
}

/** Alerts what a run found wrong with a snapshot it published all the same. */
function alertWarnings(deps: JobDeps, what: string, snapshot: SnapshotResult): void {
  for (const warning of snapshot.warnings ?? []) {
    if (deps.alerts.warning) deps.alerts.warning(what, warning);
    // A sink with no `warning` still hears of it.
    else deps.alerts.failed(what, warning);
  }
}

/**
 * The methodology a snapshot runs under: the one in force at `asOf`, or, once
 * it is decided, the one it was decided with, whatever changed since (the
 * freezes, the methodology file). Only that one may finish it.
 */
async function methodologyOf(
  deps: JobDeps,
  asOf: Date,
  state: SnapshotState | null,
  what: string,
): Promise<Methodology> {
  const methodology = await deps.effectiveMethodology(asOf);
  // A finished one is only reported, and needs no methodology to be found.
  if (isSnapshotComplete(state)) return methodology;
  // One computed but not decided is computed again under the effective methodology.
  const decided = state?.decide ? state.compute?.methodology_sha256 : undefined;
  if (decided === undefined || methodologyHash(methodology) === decided) return methodology;
  const found = await deps.methodologyFor(decided, state?.compute?.frozen);
  if (found === null) {
    throw new PublisherError(
      `${what} was decided under methodology ${decided}, which the freeze history does not reproduce; bring back the methodology file it was decided with until it is finished`,
      { code: "methodology_mismatch" },
    );
  }
  return found;
}

/** A run's first failure that does not stop its corrections, rethrown once they ran. */
interface LateFailure {
  error?: { cause: unknown };
}

/**
 * Preview days from `feedStart` through `through` whose preview may still be
 * due: the day `previewDays` before each quarter end on or after `through`.
 */
function previewDaysIn(deps: JobDeps, feedStart: string, through: string): string[] {
  const out: string[] = [];
  const lead = deps.previewDays ?? 7;
  for (let q = nextQuarterEnd(through); ; q = nextQuarterEnd(addDays(q, 1))) {
    const day = addDays(q, -lead);
    if (day > through) return out;
    if (day >= feedStart && previewDue(deps, day, through)) out.push(day);
  }
}

/**
 * The dates the run must look at, oldest first: with `Store.incompleteDates`,
 * only the incomplete days and the preview days; otherwise every day.
 */
async function datesToVisit(
  deps: JobDeps,
  ctx: PublisherContext,
  feedStart: string,
  through: string,
): Promise<string[]> {
  const { store } = ctx.adapters;
  if (!store.incompleteDates) {
    return Array.from({ length: daysBetween(feedStart, through) + 1 }, (_, i) =>
      addDays(feedStart, i),
    );
  }
  const incomplete = await store.incompleteDates(ctx.methodology.feed_id, feedStart, through);
  const previews = deps.previews ? previewDaysIn(deps, feedStart, through) : [];
  return [...new Set([...incomplete, ...previews])].sort();
}

/** Whether a day was refused, with nothing of it decided, because a release time has not come. */
function undecidedForNow(error: unknown): boolean {
  return error instanceof ReleaseTooEarlyError && errorContext(error).step === "decide";
}

/**
 * Days after `through` that have their log entry and are not published: the
 * clock was set back over midnight after they were decided. They are finished
 * like any other day, so that no correction is published before them.
 */
async function daysBegunAfter(deps: JobDeps, through: string): Promise<string[]> {
  const { store } = contextFor(deps, deps.methodology).adapters;
  const dates: string[] = [];
  for (const { key } of (await logOf(deps)).slice(-RECENT_ENTRIES)) {
    if (key.revision !== 1 || key.date <= through) continue;
    if (!(await store.loadSnapshot(key))?.publish) dates.push(key.date);
  }
  return dates.sort();
}

async function runDays(
  deps: JobDeps,
  through: string,
  result: JobResult,
  failure: LateFailure,
): Promise<void> {
  const feedId = deps.methodology.feed_id;
  const base = contextFor(deps, deps.methodology);
  const feedStart = base.config.feedStart;
  if (!feedStart) {
    throw new PublisherError("config.feedStart is required to run the feed job", {
      code: "config_invalid",
    });
  }
  const due = through < feedStart ? [] : await datesToVisit(deps, base, feedStart, through);
  for (const date of [...due, ...(await daysBegunAfter(deps, through))]) {
    if (stopping(deps, result)) return;
    const key = { feed_id: feedId, date, revision: 1 };
    const state = await base.adapters.store.loadSnapshot(key);
    if (isSnapshotComplete(state)) {
      // A preview its day's run did not get to send (failed, or the process died).
      if (deps.previews && previewDue(deps, date, through)) {
        await sendPreview(deps, date, through, result, failure);
      }
      continue;
    }
    let methodology: Methodology;
    let snapshot: SnapshotResult;
    try {
      methodology = await methodologyOf(deps, dayCutoff(date), state, `snapshot ${date}`);
      snapshot = await runSnapshot(contextFor(deps, methodology), date);
    } catch (error) {
      if (isStop(error, result)) return;
      if (notReady(deps, error)) {
        // Later days' rules read this day's release, so they wait too.
        result.waiting = { date, reason: errorMessage(error) };
        deps.alerts.waiting(date, errorMessage(error), error);
        return;
      }
      deps.alerts.failed(`snapshot ${date}`, error);
      if (!undecidedForNow(error)) throw error;
      // The next days wait too, but a correction may be what puts the wrong time right.
      failure.error ??= { cause: error };
      return;
    }
    result.snapshots.push({ date, status: snapshot.status });
    deps.alerts.snapshot(snapshotReport(snapshot.state), snapshot.status, schedules(methodology));
    alertWarnings(deps, `snapshot ${date}`, snapshot);
    await sendPreview(deps, date, through, result, failure);
  }
}

/** The feed's log, as the store has it. */
async function logOf(deps: JobDeps): Promise<LogRecord[]> {
  const { store } = contextFor(deps, deps.methodology).adapters;
  return store.loadLog(deps.methodology.feed_id);
}

/**
 * Whether the correction `date` r`revision` must be finished: it has an entry
 * in the feed's log, anchored or not, and is not published. (A caller that ran
 * `runCorrection` itself may have published a request's revision with other
 * series; that request is refused.)
 */
async function mustFinish(deps: JobDeps, date: string, revision: number | undefined) {
  const entry = (await logOf(deps)).find(
    ({ key }) => key.date === date && key.revision === revision,
  );
  if (!entry) return false;
  const { store } = contextFor(deps, deps.methodology).adapters;
  return !(await store.loadSnapshot(entry.key))?.publish;
}

/**
 * Works on one correction: one claimed earlier, or else the oldest pending
 * one. One that only waits for its time is passed over, or a clock that once
 * ran far ahead would hold back every other request as long. Requests for one
 * date still run in turn: each takes the date's next revision.
 */
async function runNextCorrection(deps: JobDeps, result: JobResult): Promise<void> {
  const queue = deps.corrections;
  if (!queue) return;
  const waiting = new Set<string>();
  const seen = new Set<string>();
  const claimed = [...(await queue.running())];
  let task = claimed.shift() ?? (await queue.claim());
  // A queue that gives out the same request again has no other.
  while (task && !seen.has(task.id)) {
    seen.add(task.id);
    if (!waiting.has(task.date) && !(await waitsAfterRun(deps, queue, task, result))) return;
    waiting.add(task.date);
    if (stopping(deps, result)) return;
    task = claimed.shift() ?? (await queue.claim());
  }
}

/** Runs `task`; true when it is too early for it, and nothing of it is in the feed's log. */
async function waitsAfterRun(
  deps: JobDeps,
  queue: CorrectionQueue,
  task: CorrectionTask,
  result: JobResult,
): Promise<boolean> {
  let revision = task.revision;
  try {
    if (revision === undefined) {
      revision = await nextCorrectionRevision(contextFor(deps, deps.methodology), task.date);
      await queue.assign(task.id, revision);
    }
    const key = { feed_id: deps.methodology.feed_id, date: task.date, revision };
    const { store } = contextFor(deps, deps.methodology).adapters;
    const methodology = await methodologyOf(
      deps,
      task.requestedAt,
      await store.loadSnapshot(key),
      `correction ${task.date} r${revision}`,
    );
    const ctx = contextFor(deps, methodology);
    const done = await runCorrection(ctx, task.date, task.series, { revision });
    await queue.complete(task.id, done.key.revision);
    result.correction = { id: task.id, status: "done", revision: done.key.revision };
    deps.alerts.snapshot(snapshotReport(done.state), done.status, schedules(methodology));
    alertWarnings(deps, `correction ${task.id} of ${task.date}`, done);
  } catch (error) {
    if (isStop(error, result)) {
      result.correction = { id: task.id, status: "retrying" };
      return false;
    }
    if (notReady(deps, error)) {
      deps.alerts.waiting(task.date, errorMessage(error), error);
      return false;
    }
    deps.alerts.failed(`correction ${task.id} of ${task.date}`, error);
    // An infrastructure error (ledger, archive, store) passes. A correction
    // with a log entry must be finished whatever stopped it: before it is
    // anchored no later snapshot can be, and once it is, readers look for it.
    // Either way the task stays running and the next run resumes it.
    if (!(error instanceof PublisherError) || (await mustFinish(deps, task.date, revision))) {
      result.correction = { id: task.id, status: "retrying" };
      return error instanceof CorrectionTooEarlyError || error instanceof ReleaseTooEarlyError;
    }
    // A refusal stays failed: a person files a new request after fixing the cause.
    await queue.fail(task.id, errorMessage(error));
    result.correction = { id: task.id, status: "failed" };
  }
  return false;
}

/** A correction with a log entry that is not published yet. */
interface Unfinished {
  key: SnapshotKey;
  anchored: boolean;
  /** A later entry is published already, so holding back the days would keep no order. */
  passed: boolean;
}

/**
 * The unfinished corrections near the end of the log, oldest first. This job
 * leaves one only as the newest entry; a few more are searched for one that an
 * earlier version, or a host that publishes days itself, went past.
 */
async function unfinishedCorrections(deps: JobDeps): Promise<Unfinished[]> {
  const { store } = contextFor(deps, deps.methodology).adapters;
  const recent = (await logOf(deps)).slice(-RECENT_ENTRIES);
  const found: Unfinished[] = [];
  for (const [i, { key, contract_id }] of recent.entries()) {
    if (key.revision === 1) continue;
    const anchored = contract_id !== null;
    const state = await store.loadSnapshot(key);
    if (anchored && (!state || state.publish)) continue;
    let passed = false;
    for (const later of recent.slice(i + 1))
      passed ||= !!(await store.loadSnapshot(later.key))?.publish;
    found.push({ key, anchored, passed });
  }
  return found;
}

/**
 * Resumes a correction that has its log entry, whichever request it came
 * from: every later snapshot waits for it, unless one is published already
 * (`Unfinished.passed`). Its request, when the queue still runs one for this
 * revision, gives the freezes in force and is completed; otherwise, or when
 * those do not give the methodology its decision names, it finishes under the
 * methodology `methodologyFor` finds by that hash, and none found blocks it. A failure is never reported to the queue as a refusal: the
 * revision must be finished, and the run says when the days are blocked.
 * Returns whether it is finished.
 */
async function resumeCorrection(
  deps: JobDeps,
  { key, anchored, passed }: Unfinished,
  now: Date,
  result: JobResult,
): Promise<boolean> {
  const queue = deps.corrections;
  const task = (await queue?.running())?.find(
    (t) => t.date === key.date && t.revision === key.revision,
  );
  const held = `correction ${key.date} r${key.revision}`;
  try {
    const state = await contextFor(deps, deps.methodology).adapters.store.loadSnapshot(key);
    const methodology = await methodologyOf(deps, task?.requestedAt ?? now, state, held);
    const ctx = contextFor(deps, methodology);
    const series = [
      ...new Set(
        (state?.decide?.items ?? []).map((i) =>
          seriesKey({ key: i.metric, dimensions: i.dimensions }),
        ),
      ),
    ];
    const done = await runCorrection(ctx, key.date, series, { revision: key.revision });
    if (task && queue) await queue.complete(task.id, done.key.revision);
    result.correction = { id: task?.id ?? held, status: "done", revision: done.key.revision };
    deps.alerts.snapshot(snapshotReport(done.state), done.status, schedules(methodology));
    alertWarnings(deps, held, done);
    return true;
  } catch (error) {
    if (isStop(error, result)) {
      if (task) result.correction = { id: task.id, status: "retrying" };
      return false;
    }
    const where = anchored
      ? "is anchored and not published"
      : "holds the feed's log entry and is not anchored";
    const reason = `${held} ${where}: ${errorMessage(error)}`;
    if (task) result.correction = { id: task.id, status: "retrying" };
    if (passed) {
      deps.alerts.failed(held, error);
      return false;
    }
    result.waiting = { date: key.date, reason };
    if (notReady(deps, error)) deps.alerts.waiting(key.date, reason, error);
    else deps.alerts.failed(`${held}; every later snapshot waits for it`, error);
    return false;
  }
}

/** Whether `date` is a preview day whose quarter end is not past `through`. */
function previewDue(deps: JobDeps, date: string, through: string): boolean {
  const quarterEnd = nextQuarterEnd(date);
  return daysBetween(date, quarterEnd) === (deps.previewDays ?? 7) && quarterEnd >= through;
}

/**
 * The week-before release alert. It goes out after the snapshot of the day
 * `previewDays` before a quarter ends, from whichever run (daily or sweep)
 * completes that day, so a waiting or failed daily run delays it instead of
 * dropping it. With `deps.previews` it is delivered at least once: it is
 * recorded as sent only after the sink took it, and every run checks the
 * completed preview day again until it is recorded, so a failed preview or a
 * process that died after publishing the day is sent by a later run (a crash
 * between the sink and the record sends it twice). Without a log it goes out
 * only from the run that completes the day, at most once. A quarter end
 * already past `through` (a backfill) sends nothing.
 *
 * A failed preview alerts `failed` and is recorded in `failure`; it never
 * stops the run's later days or its correction (a preview that keeps failing
 * must not hold back the release it announces). `runJob` rethrows it at the end.
 */
async function sendPreview(
  deps: JobDeps,
  date: string,
  through: string,
  result: JobResult,
  failure: LateFailure,
): Promise<void> {
  if (!previewDue(deps, date, through)) return;
  const quarterEnd = nextQuarterEnd(date);
  const feedId = deps.methodology.feed_id;
  try {
    if (deps.previews && (await deps.previews.sent(feedId, quarterEnd))) return;
    const methodology = await deps.effectiveMethodology(dayCutoff(date));
    const previews = (await previewNextReleases(contextFor(deps, methodology), date)).filter(
      (p) => p.releaseDate === quarterEnd,
    );
    const quarterly = schedules(methodology);
    const relevant = previews.filter((p) => (quarterly.get(p.metricKey) ?? "daily") !== "daily");
    if (relevant.length > 0) {
      deps.alerts.preview(date, relevant);
      result.preview = quarterEnd;
    }
    // Nothing to preview is settled too: later runs do not ask again.
    await deps.previews?.markSent(feedId, quarterEnd, date);
  } catch (error) {
    if (isStop(error, result)) return;
    // The snapshot is already published; a failed preview alerts, the run goes
    // on, and runJob fails it once the days and the correction ran.
    deps.alerts.failed(`preview ${date}`, error);
    failure.error ??= { cause: error };
  }
}

/**
 * One run of the feed job through the last full UTC day before `now`. The
 * daily run and the hourly sweep are the same call.
 */
export async function runJob(deps: JobDeps, now: Date = new Date()): Promise<JobResult> {
  const through = lastFullDay(now);
  const result: JobResult = {
    through,
    snapshots: [],
    waiting: null,
    correction: null,
    preview: null,
  };
  const failure: LateFailure = {};
  if (stopping(deps, result)) return result;
  let resumed = false;
  for (const unfinished of await unfinishedCorrections(deps)) {
    if (await resumeCorrection(deps, unfinished, now, result)) resumed = true;
    else if (!unfinished.passed || result.stopped) return result;
  }
  await runDays(deps, through, result, failure);
  if (!resumed && result.waiting === null && !stopping(deps, result))
    await runNextCorrection(deps, result);
  if (failure.error) throw failure.error.cause;
  return result;
}
