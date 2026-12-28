/**
 * One run of the feed job, called as often as the feed publishes or more. It
 *
 * 1. finishes every snapshot of the publication schedule
 *    (`PublisherConfig.schedule`) up to now that is not complete, oldest first,
 *    a late one still under its own `as_of`, and every other one a run began.
 *    A snapshot whose inputs are not ready yet stops the run, and the next run
 *    retries it;
 * 2. resumes or starts at most one correction a person requested, as the
 *    revision recorded for it before anything is published (so a run that
 *    stopped before `complete` never publishes a second revision for it).
 *    Only a `PublisherError` (a refusal that a retry cannot change) fails the
 *    request; any other error leaves it running for the next sweep. One that
 *    waits until its release time may come (`CorrectionTooEarlyError`) holds
 *    back neither the snapshots nor the next request;
 * 3. sends the restricted preview of a release that is `previewLead` away or
 *    less, once per release (`JobDeps.previews`).
 *
 * A snapshot refused because a release time has not come (`ReleaseTooEarlyError`)
 * does not stop the correction, which may put that time right; the run then
 * throws that error. A snapshot that has its log entry and is not published is
 * finished before the others, since they cannot be anchored while it is not,
 * even when the clock was set back to before its `as_of`.
 *
 * A snapshot's log entry is reserved before its declaration is submitted. No
 * later snapshot can take an entry until that one is anchored, and none may be
 * published before it: readers take a snapshot missing from the pages, while a
 * later one is there, for one the host left out. So a correction left
 * unfinished with its entry reserved or anchored is resumed first, by its own
 * key (with or without its request, under the methodology it was decided
 * with), before any other snapshot, and they wait until it is done; a refusal there
 * is alerted as blocking, never reported to the queue as a failure. They
 * do not wait for one that a published snapshot already went past.
 *
 * Runs of one feed must not overlap: schedule them one at a time or hold a
 * lock around `runJob` (see `Store`). The store refuses a second writer to
 * the log (`Store.appendLog`), so overlapping runs fail rather than fork it.
 *
 * Which metrics exist and how they release is the methodology's business:
 * nothing here names a metric. Operator freezes are applied on top of the
 * methodology as they stood at each snapshot's `as_of` (for a correction, when
 * it was requested), and, if the host chose so, as they stand now
 * (`effectiveMethodologyAt`). A snapshot computed but not yet decided when the
 * methodology changes is computed again under the new one; one already
 * decided finishes only under the methodology it was decided with, which
 * `methodologyFor` finds by its hash (none found fails the run).
 *
 * `JobDeps.signal` stops a run early: between snapshots and before each step, never
 * while a declaration is being submitted. Everything saved is kept, so the
 * next run goes on from there.
 */
import {
  CorrectionTooEarlyError,
  errorContext,
  ReleaseTooEarlyError,
  RunStoppedError,
} from "../publisher/errors.js";
import { RECENT_ENTRIES, snapshotsToFinish } from "../publisher/guards.js";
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
import {
  addDuration,
  nextReleaseAt,
  ruleOf,
  type Schedule,
  secondsBetween,
  seriesKey,
  seriesKeyOf,
  toInstant,
} from "../rules/index.js";
import type { AlertSink } from "./alerts.js";
import type { PreviewLog } from "./previews.js";

/** A request for a correction, as the publisher's correction queue holds it. */
export interface CorrectionTask {
  id: string;
  asOf: string;
  series: string[];
  /** The request withdraws the values and gives none (`CorrectionOptions.withdraw`). Default false. */
  withdraw?: boolean;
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
   * revision instead of correcting the snapshot again.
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
   * (`effectiveMethodologyAt`): `asOf` is a snapshot's cutoff, or when a correction
   * was requested.
   */
  effectiveMethodology(asOf: Date): Promise<Methodology>;
  /**
   * The methodology, freezes included, whose hash is `sha256`, or null
   * (`methodologyWithHash`). A held correction with no running request
   * finishes under it, and so does a snapshot decided but not finished: the
   * methodology or the freezes in force now may differ from those it was
   * decided under. Null blocks that snapshot, alerted as failed.
   * `frozen` is what the snapshot saved about its freezes
   * (`ComputeOutput.frozen`); a host's own function may ignore it.
   */
  methodologyFor(sha256: string, frozen?: ComputeOutput["frozen"]): Promise<Methodology | null>;
  /**
   * The publisher context for a methodology. Adapters and config are fixed
   * for the run: the job reads the store and `config.schedule` from it.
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
  /**
   * Which previews were sent. With it, the job sends one restricted preview of
   * each coming release (`AlertSink.preview`), at least once; without it, none.
   */
  previews?: PreviewLog;
  /**
   * How long before a release its preview is sent, a fixed duration. Metrics
   * that release at least this often have no preview. Default `P7D`.
   */
  previewLead?: string;
  /**
   * Asks the run to stop, for example on SIGTERM: it is read between snapshots and
   * before each step, and a source being waited for is abandoned. A write to
   * the ledger is always waited for. The run then returns what it did with
   * `JobResult.stopped`; nothing is alerted, and the next run resumes. Set on
   * every context (`PublisherContext.signal`).
   */
  signal?: AbortSignal;
}

/** What one run did. */
export interface JobResult {
  /** The instant the run went up to: when it started. */
  through: string;
  /** The snapshots it finished, in order: oldest first, after one that had its log entry already. */
  snapshots: { asOf: string; status: SnapshotResult["status"] }[];
  /** The snapshot whose inputs are not ready; later ones wait for it. `reason` is restricted. */
  waiting: { asOf: string; reason: string } | null;
  /**
   * The correction this run worked on last: `done`, `failed` (refused, the queue
   * was told) or `retrying` (an infrastructure error, or it is too early for
   * it; the next run resumes it).
   */
  correction: { id: string; status: "done" | "failed" | "retrying"; revision?: number } | null;
  /** The `as_of` of the release whose preview the run sent, or null. */
  preview: string | null;
  /** True when `JobDeps.signal` ended the run before it was done; absent otherwise. */
  stopped?: true;
}

/** The release schedule of each series that has one, by series key. */
function schedules(methodology: Methodology): Map<string, Schedule> {
  return new Map(
    methodology.metrics.flatMap((m) => {
      const { schedule } = ruleOf(m);
      return schedule ? [[seriesKey(m), schedule] as const] : [];
    }),
  );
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

/** Whether a snapshot was refused, with nothing of it decided, because a release time has not come. */
function undecidedForNow(error: unknown): boolean {
  return error instanceof ReleaseTooEarlyError && errorContext(error).step === "decide";
}

async function runScheduled(
  deps: JobDeps,
  through: string,
  result: JobResult,
  failure: LateFailure,
): Promise<void> {
  const feedId = deps.methodology.feed_id;
  const base = contextFor(deps, deps.methodology);
  for (const asOf of await snapshotsToFinish(base, through)) {
    if (stopping(deps, result)) return;
    const key = { feed_id: feedId, as_of: asOf, revision: 1 };
    const state = await base.adapters.store.loadSnapshot(key);
    let methodology: Methodology;
    let snapshot: SnapshotResult;
    try {
      methodology = await methodologyOf(deps, new Date(asOf), state, `snapshot ${asOf}`);
      snapshot = await runSnapshot(contextFor(deps, methodology), asOf);
    } catch (error) {
      if (isStop(error, result)) return;
      if (notReady(deps, error)) {
        // Later snapshots' rules read this one's releases, so they wait too.
        result.waiting = { asOf, reason: errorMessage(error) };
        deps.alerts.waiting(asOf, errorMessage(error), error);
        return;
      }
      deps.alerts.failed(`snapshot ${asOf}`, error);
      if (!undecidedForNow(error)) throw error;
      // The next ones wait too, but a correction may be what puts the wrong time right.
      failure.error ??= { cause: error };
      return;
    }
    result.snapshots.push({ asOf, status: snapshot.status });
    deps.alerts.snapshot(snapshotReport(snapshot.state), snapshot.status, schedules(methodology));
    alertWarnings(deps, `snapshot ${asOf}`, snapshot);
  }
}

/** The feed's log, as the store has it. */
async function logOf(deps: JobDeps): Promise<LogRecord[]> {
  const { store } = contextFor(deps, deps.methodology).adapters;
  return store.loadLog(deps.methodology.feed_id);
}

/**
 * Whether the correction of `asOf` r`revision` must be finished: it has an entry
 * in the feed's log, anchored or not, and is not published. (A caller that ran
 * `runCorrection` itself may have published a request's revision with other
 * series; that request is refused.)
 */
async function mustFinish(deps: JobDeps, asOf: string, revision: number | undefined) {
  const entry = (await logOf(deps)).find(
    ({ key }) => key.as_of === asOf && key.revision === revision,
  );
  if (!entry) return false;
  const { store } = contextFor(deps, deps.methodology).adapters;
  return !(await store.loadSnapshot(entry.key))?.publish;
}

/**
 * Works on one correction: one claimed earlier, or else the oldest pending
 * one. One that only waits for its time is passed over, or a clock that once
 * ran far ahead would hold back every other request as long. Requests for one
 * snapshot still run in turn: each takes its next revision.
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
    if (!waiting.has(task.asOf) && !(await waitsAfterRun(deps, queue, task, result))) return;
    waiting.add(task.asOf);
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
      revision = await nextCorrectionRevision(contextFor(deps, deps.methodology), task.asOf);
      await queue.assign(task.id, revision);
    }
    const key = { feed_id: deps.methodology.feed_id, as_of: task.asOf, revision };
    const { store } = contextFor(deps, deps.methodology).adapters;
    const methodology = await methodologyOf(
      deps,
      task.requestedAt,
      await store.loadSnapshot(key),
      `correction ${task.asOf} r${revision}`,
    );
    const ctx = contextFor(deps, methodology);
    const done = await runCorrection(ctx, task.asOf, task.series, {
      revision,
      withdraw: task.withdraw === true,
    });
    await queue.complete(task.id, done.key.revision);
    result.correction = { id: task.id, status: "done", revision: done.key.revision };
    deps.alerts.snapshot(snapshotReport(done.state), done.status, schedules(methodology));
    alertWarnings(deps, `correction ${task.id} of ${task.asOf}`, done);
  } catch (error) {
    if (isStop(error, result)) {
      result.correction = { id: task.id, status: "retrying" };
      return false;
    }
    if (notReady(deps, error)) {
      deps.alerts.waiting(task.asOf, errorMessage(error), error);
      return false;
    }
    deps.alerts.failed(`correction ${task.id} of ${task.asOf}`, error);
    // An infrastructure error (ledger, archive, store) passes. A correction
    // with a log entry must be finished whatever stopped it: before it is
    // anchored no later snapshot can be, and once it is, readers look for it.
    // Either way the task stays running and the next run resumes it.
    if (!(error instanceof PublisherError) || (await mustFinish(deps, task.asOf, revision))) {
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
  /** A later entry is published already, so holding back the others would keep no order. */
  passed: boolean;
}

/**
 * The unfinished corrections near the end of the log, oldest first. This job
 * leaves one only as the newest entry; a few more are searched for one that an
 * earlier version, or a host that publishes itself, went past.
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
 * revision must be finished, and the run says when the others are blocked.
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
    (t) => t.asOf === key.as_of && t.revision === key.revision,
  );
  const held = `correction ${key.as_of} r${key.revision}`;
  try {
    const state = await contextFor(deps, deps.methodology).adapters.store.loadSnapshot(key);
    const methodology = await methodologyOf(deps, task?.requestedAt ?? now, state, held);
    const ctx = contextFor(deps, methodology);
    const series = [...new Set((state?.decide?.items ?? []).map((i) => seriesKeyOf(i)))];
    const withdraw = state?.decide?.items.some((i) => i.withdrawn) === true;
    const done = await runCorrection(ctx, key.as_of, series, { revision: key.revision, withdraw });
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
    result.waiting = { asOf: key.as_of, reason };
    if (notReady(deps, error)) deps.alerts.waiting(key.as_of, reason, error);
    else deps.alerts.failed(`${held}; every later snapshot waits for it`, error);
    return false;
  }
}

/** The releases of the next `lead` for which a person may want to act first, soonest first. */
function comingReleases(methodology: Methodology, now: string, lead: string): string[] {
  const horizon = addDuration(now, lead);
  const wait = secondsBetween(now, horizon);
  const found = new Set<string>();
  for (const metric of methodology.metrics) {
    const rule = ruleOf(metric);
    const at = nextReleaseAt(rule, now);
    if (metric.kind === "flow" || at === null || at > horizon) continue;
    const after = nextReleaseAt(rule, at);
    if (after !== null && secondsBetween(at, after) > wait) found.add(at);
  }
  return [...found].sort();
}

/**
 * Sends the preview of each release that is `previewLead` away or less and
 * was not sent yet. It is recorded as sent only after the sink took it, so a
 * failed one, or one lost to a process that died, goes out with a later run (a
 * crash between the sink and the record sends it twice).
 *
 * A failed preview alerts `failed` and is recorded in `failure`; it never
 * holds back a snapshot or a correction. `runJob` rethrows it at the end.
 */
async function sendPreviews(
  deps: JobDeps,
  now: string,
  result: JobResult,
  failure: LateFailure,
): Promise<void> {
  const { previews: log } = deps;
  if (!log) return;
  const feedId = deps.methodology.feed_id;
  const lead = deps.previewLead ?? "P7D";
  for (const releaseAt of comingReleases(deps.methodology, now, lead)) {
    if (stopping(deps, result)) return;
    try {
      if (await log.sent(feedId, releaseAt)) continue;
      const methodology = await deps.effectiveMethodology(new Date(now));
      const ctx = contextFor(deps, methodology);
      // The values of the newest snapshot: the sources have its data already.
      const asOf = await ctx.adapters.store.latestDecided(feedId);
      if (asOf === null) return;
      const previews = (await previewNextReleases(ctx, asOf)).filter(
        (p) => p.releaseAt === releaseAt,
      );
      if (previews.length > 0) {
        deps.alerts.preview(asOf, previews);
        result.preview = releaseAt;
      }
      // Nothing to preview is settled too: later runs do not ask again.
      await log.markSent(feedId, releaseAt, asOf);
    } catch (error) {
      if (isStop(error, result)) return;
      deps.alerts.failed(`preview of ${releaseAt}`, error);
      failure.error ??= { cause: error };
    }
  }
}

/**
 * One run of the feed job up to `now`: see the module comment.
 */
export async function runJob(deps: JobDeps, now: Date = new Date()): Promise<JobResult> {
  const through = toInstant(now);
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
  await runScheduled(deps, through, result, failure);
  if (!resumed && result.waiting === null && !stopping(deps, result))
    await runNextCorrection(deps, result);
  if (!stopping(deps, result)) await sendPreviews(deps, through, result, failure);
  if (failure.error) throw failure.error.cause;
  return result;
}
