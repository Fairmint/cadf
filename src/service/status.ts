/** What `/status` tells: whether the feed keeps up, and nothing about its values or its errors. */

import { isoSeconds } from "../internal/time.js";
import { addDays, daysBetween } from "../rules/dates.js";
import { type JobResult, lastFullDay } from "../runtime/run.js";
import type { PublicFeedReader } from "../server/reader.js";

/**
 * How a run ended: `ok` (every day through yesterday is done), `waiting` (a
 * day's inputs are not ready), `stopped` (the service was closing) or `failed`.
 */
export type RunOutcome = "ok" | "waiting" | "failed" | "stopped";

/** The document of `GET /status`. Public: it holds no error text and no waiting reason. */
export interface ServiceStatus {
  feed_id: string;
  started_at: string;
  /** When the run in progress began, or null when none is. */
  running_since: string | null;
  last_run: { started_at: string; finished_at: string; result: RunOutcome } | null;
  /** The newest published snapshot date, or null before the first. */
  newest_published: string | null;
  /** Whole days, through yesterday, that are not published or known to be empty. */
  days_behind: number;
}

/** The document of `GET /status` of a service of several feeds. */
export interface FeedsStatus {
  feeds: ServiceStatus[];
}

function outcomeOf(result: JobResult | null): RunOutcome {
  if (result === null) return "failed";
  if (result.stopped) return "stopped";
  if (result.waiting) return "waiting";
  return result.correction?.status === "retrying" ? "failed" : "ok";
}

/** After every publication there is or will be. */
const END_OF_TIME = "9999-12-31T23:59:59Z";

export class StatusTracker {
  private readonly startedAt: string;
  private runningSince: string | null = null;
  private lastRun: ServiceStatus["last_run"] = null;
  /** The last day a run finished, an empty one included: those are not published. */
  private finished: string | null = null;

  constructor(
    private readonly feed: { feedId: string; feedStart: string; reader: PublicFeedReader },
    private readonly now: () => Date,
  ) {
    this.startedAt = isoSeconds(now());
  }

  begin(): void {
    this.runningSince = isoSeconds(this.now());
  }

  end(result: JobResult | null): void {
    const started_at = this.runningSince ?? isoSeconds(this.now());
    const outcome = outcomeOf(result);
    this.lastRun = { started_at, finished_at: isoSeconds(this.now()), result: outcome };
    this.runningSince = null;
    const done = result && outcome === "ok" ? result.through : result?.snapshots.at(-1)?.date;
    if (done !== undefined && done > (this.finished ?? "")) this.finished = done;
  }

  async status(): Promise<ServiceStatus> {
    const { feedId, feedStart, reader } = this.feed;
    const newest = (await reader.newestSnapshotStart(feedId, END_OF_TIME))?.date ?? null;
    const through = [newest, this.finished, addDays(feedStart, -1)]
      .filter((d) => d !== null)
      .reduce((a, b) => (a > b ? a : b));
    return {
      feed_id: feedId,
      started_at: this.startedAt,
      running_since: this.runningSince,
      last_run: this.lastRun,
      newest_published: newest,
      days_behind: Math.max(0, daysBetween(through, lastFullDay(this.now()))),
    };
  }
}
