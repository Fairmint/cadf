/** Runs the feed job, one run at a time. */
import {
  type AlertLog,
  errorLogFields,
  type JobDeps,
  type JobResult,
  runJob,
} from "../runtime/index.js";
import { errnoOf } from "./files.js";
import type { ClaimedRequests } from "./requests.js";
import type { StatusTracker } from "./status.js";

const STILL_RUNNING_MINUTES = 10;

/** Warns every `minutes` for as long as a run goes on; returns how to stop. */
export function watchRun(log: AlertLog, minutes = STILL_RUNNING_MINUTES): () => void {
  let passed = 0;
  const timer = setInterval(() => {
    passed += minutes;
    log.warn("cadf sweep still running", { minutes: passed });
  }, minutes * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

/** Whether `run` ended within `ms`. */
export async function endsWithin(run: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((done) => {
    timer = setTimeout(() => done(false), ms);
  });
  try {
    return await Promise.race([run.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

export interface SweeperOptions {
  deps: JobDeps;
  log: AlertLog;
  errorDetail: boolean;
  tracker: StatusTracker;
  /** Takes up what operators asked for since the last run. */
  takeRequests(): Promise<ClaimedRequests>;
  /** What each run needs before the job; a run it rejects fails. */
  ready?(): Promise<unknown>;
}

export class Sweeper {
  private running: Promise<JobResult | null> | null = null;

  constructor(private readonly options: SweeperOptions) {}

  /**
   * Runs the job. Runs of one feed must not overlap, so a sweep asked for
   * while one runs gets that run's result instead of queueing another: a run
   * slower than the interval would otherwise pile up sweeps without bound.
   */
  sweep(now: Date): Promise<JobResult | null> {
    this.running ??= this.run(now).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Whether no run is in progress `ms` from now, at the latest. */
  async endsWithin(ms: number): Promise<boolean> {
    return this.running === null || endsWithin(this.running, ms);
  }

  private async run(now: Date): Promise<JobResult | null> {
    const { deps, log, errorDetail, tracker, ready } = this.options;
    const unwatch = watchRun(log);
    tracker.begin();
    let result: JobResult | null = null;
    try {
      await this.takeRequests();
      await ready?.();
      result = await runJob(deps, now);
    } catch (error) {
      log.error("cadf job failed", { ...errorLogFields(error, { errorDetail }) });
    } finally {
      unwatch();
      tracker.end(result);
    }
    return result;
  }

  private async takeRequests(): Promise<void> {
    const { log, errorDetail, takeRequests } = this.options;
    try {
      const { taken, refused, unreadable } = await takeRequests();
      for (const request of taken) log.info("cadf operator request taken up", { ...request });
      // Why is in the refused file, for `cadf requests`: it can quote what a person wrote.
      for (const { id } of refused) log.warn("cadf operator request refused", { id });
      for (const file of unreadable)
        log.error("cadf operator request could not be read", { ...file });
    } catch (error) {
      // Requests that cannot be recorded must not stop a snapshot from being published.
      const errno = errnoOf(error);
      log.error("cadf operator requests could not be taken up", {
        ...errorLogFields(error, { errorDetail }),
        ...(errno === null ? {} : { errno }),
      });
    }
  }
}
