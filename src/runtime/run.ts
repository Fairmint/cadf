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
 *    request; any other error leaves it running for the next sweep.
 *
 * In a feed with a log, a snapshot's log entry is reserved before its
 * declaration is submitted, and no later snapshot can take an entry until
 * that one is anchored. So a correction left unfinished with its entry
 * reserved is resumed first, by its own key (with or without its request,
 * under the methodology it was decided with), before any day, and the days
 * wait until it is done; a refusal there is alerted as blocking, never
 * reported to the queue as a failure.
 *
 * Runs of one feed must not overlap: schedule them one at a time or hold a
 * lock around `runJob` (see `Store`). The store refuses a second writer to
 * the log (`Store.appendLog`), so overlapping runs fail rather than fork it.
 *
 * Which metrics exist and how they release is the methodology's business:
 * nothing here names a metric. Operator freezes are applied on top of the
 * methodology as they stood at each snapshot's cutoff (for a correction, when
 * it was requested). A snapshot computed but not yet decided when the
 * methodology changes is computed again under the new one; one already
 * decided finishes only under the methodology it was decided with, which
 * `methodologyFor` finds by its hash (none found fails the run).
 */
import {
  isSnapshotComplete,
  type Methodology,
  methodologyHash,
  nextCorrectionRevision,
  type PublisherContext,
  PublisherError,
  pendingLogEntry,
  previewNextReleases,
  runCorrection,
  runSnapshot,
  type SnapshotKey,
  type SnapshotResult,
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
  complete(id: string, revision: number): Promise<void>;
  /** Called only for a `PublisherError`: a refusal that running again cannot change. */
  fail(id: string, error: string): Promise<void>;
}

export interface JobDeps {
  /** The methodology file, before operator freezes. */
  methodology: Methodology;
  /** The methodology with the operator freezes in force at `asOf` applied. */
  effectiveMethodology(asOf: Date): Promise<Methodology>;
  /**
   * The methodology, freezes included, whose hash is `sha256`, or null
   * (`methodologyWithHash`). A held correction with no running request
   * finishes under it, and so does a day decided but not finished: the
   * methodology or the freezes in force now may differ from those it was
   * decided under. Null blocks that correction or day, alerted as failed.
   */
  methodologyFor(sha256: string): Promise<Methodology | null>;
  /**
   * The publisher context for a methodology. Adapters and config are fixed
   * for the run: the job reads the store and `config.feedStart` from it.
   */
  context(methodology: Methodology): PublisherContext;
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
  /**
   * Which previews were sent. With it, a preview that failed or was never
   * reached after its day completed is sent by the next run (at least once);
   * without it, only the run that completes the day sends it (at most once).
   */
  previews?: PreviewLog;
}

export interface JobResult {
  through: string;
  snapshots: { date: string; status: SnapshotResult["status"] }[];
  waiting: { date: string; reason: string } | null;
  /**
   * The correction this run worked on: `done`, `failed` (refused, the queue
   * was told) or `retrying` (an infrastructure error; the next run resumes it).
   */
  correction: { id: string; status: "done" | "failed" | "retrying"; revision?: number } | null;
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

function schedules(methodology: Methodology): Map<string, string> {
  return new Map(methodology.metrics.map((m) => [seriesKey(m), m.rule.schedule]));
}

function notReady(deps: JobDeps, error: unknown): boolean {
  return deps.isNotReady ? deps.isNotReady(error) : SourceNotReadyError.is(error);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The first preview failure of a run, rethrown once the days and the correction ran. */
interface PreviewFailure {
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

async function runDays(
  deps: JobDeps,
  through: string,
  result: JobResult,
  failure: PreviewFailure,
): Promise<void> {
  const feedId = deps.methodology.feed_id;
  const base = deps.context(deps.methodology);
  const feedStart = base.config.feedStart;
  if (!feedStart) throw new PublisherError("config.feedStart is required to run the feed job");
  if (through < feedStart) return;
  for (const date of await datesToVisit(deps, base, feedStart, through)) {
    const key = { feed_id: feedId, date, revision: 1 };
    const state = await base.adapters.store.loadSnapshot(key);
    if (isSnapshotComplete(state)) {
      // A preview its day's run did not get to send (failed, or the process died).
      if (deps.previews && previewDue(deps, date, through)) {
        await sendPreview(deps, date, through, result, failure);
      }
      continue;
    }
    let methodology = await deps.effectiveMethodology(dayCutoff(date));
    let snapshot: SnapshotResult;
    try {
      // Decided but not finished (its anchor failed, say): only the
      // methodology the decision used may finish it, as far as methodologyFor
      // can give it (the service's resolves freeze changes; a host that bundles
      // earlier methodology files can resolve those too). One computed but not
      // decided is computed again under the effective methodology instead.
      const decided = state?.decide ? state.compute?.methodology_sha256 : undefined;
      if (decided !== undefined && methodologyHash(methodology) !== decided) {
        const found = await deps.methodologyFor(decided);
        if (found === null)
          throw new PublisherError(
            `snapshot ${date} was decided under methodology ${decided}, which the freeze history does not reproduce`,
          );
        methodology = found;
      }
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
    await sendPreview(deps, date, through, result, failure);
  }
}

/** Whether the correction `date` r`revision` holds the feed's reserved, unanchored log entry. */
async function holdsLogEntry(deps: JobDeps, date: string, revision: number | undefined) {
  const pending = await pendingLogEntry(deps.context(deps.methodology));
  return pending !== null && pending.date === date && pending.revision === revision;
}

async function runOneCorrection(deps: JobDeps, result: JobResult): Promise<void> {
  const queue = deps.corrections;
  if (!queue) return;
  const task = (await queue.running())[0] ?? (await queue.claim());
  if (!task) return;
  let revision = task.revision;
  try {
    const methodology = await deps.effectiveMethodology(task.requestedAt);
    const ctx = deps.context(methodology);
    if (revision === undefined) {
      revision = await nextCorrectionRevision(ctx, task.date);
      await queue.assign(task.id, revision);
    }
    const done = await runCorrection(ctx, task.date, task.series, { revision });
    await queue.complete(task.id, done.key.revision);
    result.correction = { id: task.id, status: "done", revision: done.key.revision };
    deps.alerts.snapshot(snapshotReport(done.state), done.status, schedules(methodology));
  } catch (error) {
    if (notReady(deps, error)) {
      deps.alerts.waiting(task.date, errorMessage(error));
      return;
    }
    deps.alerts.failed(`correction ${task.id} of ${task.date}`, error);
    // An infrastructure error (ledger, archive, store): once decided, the
    // revision already counts for later days' rules, so it must be finished,
    // not abandoned. A correction holding its log entry must be finished
    // whatever stopped it, or no later snapshot can be anchored. Either way the
    // task stays running and the next run resumes it.
    if (!(error instanceof PublisherError) || (await holdsLogEntry(deps, task.date, revision))) {
      result.correction = { id: task.id, status: "retrying" };
      return;
    }
    // A refusal stays failed: a person files a new request after fixing the cause.
    await queue.fail(task.id, errorMessage(error));
    result.correction = { id: task.id, status: "failed" };
  }
}

/**
 * Resumes the correction that holds the feed's reserved log entry, whichever
 * request it came from: every later snapshot waits for it. Its request, when
 * the queue still runs one for this revision, gives the freezes in force and
 * is completed; otherwise, or when those do not give the methodology its
 * decision names, it finishes under the methodology `methodologyFor` finds by
 * that hash, and none found blocks it. A failure is never reported to the
 * queue as a refusal: the entry is reserved, so the revision must be
 * finished, and the run says the days are blocked.
 */
async function resumeHeldCorrection(
  deps: JobDeps,
  key: SnapshotKey,
  now: Date,
  result: JobResult,
): Promise<void> {
  const queue = deps.corrections;
  const task = (await queue?.running())?.find(
    (t) => t.date === key.date && t.revision === key.revision,
  );
  const held = `correction ${key.date} r${key.revision}`;
  try {
    const state = await deps.context(deps.methodology).adapters.store.loadSnapshot(key);
    let methodology = await deps.effectiveMethodology(task?.requestedAt ?? now);
    const decided = state?.compute?.methodology_sha256;
    if (decided !== undefined && methodologyHash(methodology) !== decided) {
      const found = await deps.methodologyFor(decided);
      if (found === null)
        throw new PublisherError(
          `the held correction was decided under methodology ${decided}, which the freeze history does not reproduce`,
        );
      methodology = found;
    }
    const ctx = deps.context(methodology);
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
  } catch (error) {
    const reason = `${held} holds the feed's log entry and is not anchored: ${errorMessage(error)}`;
    result.waiting = { date: key.date, reason };
    if (task) result.correction = { id: task.id, status: "retrying" };
    if (notReady(deps, error)) deps.alerts.waiting(key.date, reason);
    else deps.alerts.failed(`${held}; every later snapshot waits for it`, error);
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
  failure: PreviewFailure,
): Promise<void> {
  if (!previewDue(deps, date, through)) return;
  const quarterEnd = nextQuarterEnd(date);
  const feedId = deps.methodology.feed_id;
  try {
    if (deps.previews && (await deps.previews.sent(feedId, quarterEnd))) return;
    const methodology = await deps.effectiveMethodology(dayCutoff(date));
    const previews = (await previewNextReleases(deps.context(methodology), date)).filter(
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
  const failure: PreviewFailure = {};
  const pending = await pendingLogEntry(deps.context(deps.methodology));
  if (pending !== null && pending.revision > 1) {
    await resumeHeldCorrection(deps, pending, now, result);
    if (result.correction?.status === "done") await runDays(deps, through, result, failure);
  } else {
    await runDays(deps, through, result, failure);
    if (result.waiting === null) await runOneCorrection(deps, result);
  }
  if (failure.error) throw failure.error.cause;
  return result;
}
