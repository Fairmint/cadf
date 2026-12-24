/** What `/status` tells: whether the feed keeps up, and nothing about its values or its errors. */

import { isoSeconds } from "../internal/time.js";
import { addSeconds, type Schedule, scheduledBetween } from "../rules/schedule.js";
import type { JobResult } from "../runtime/run.js";
import type { PublicFeedReader } from "../server/reader.js";

/**
 * How a run ended: `ok` (every snapshot due is done), `waiting` (a
 * snapshot's inputs are not ready), `stopped` (the service was closing) or `failed`.
 */
export type RunOutcome = "ok" | "waiting" | "failed" | "stopped";

/** The document of `GET /status`. Public: it holds no error text and no waiting reason. */
export interface ServiceStatus {
  feed_id: string;
  started_at: string;
  /** When the run in progress began, or null when none is. */
  running_since: string | null;
  last_run: { started_at: string; finished_at: string; result: RunOutcome } | null;
  /** The `as_of` of the newest published snapshot, or null before the first. */
  newest_published: string | null;
  /** Scheduled snapshots whose `as_of` has passed that are not published or known to be empty. */
  snapshots_behind: number;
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
  /** The last instant a run finished, an empty one included: those are not published. */
  private finished: string | null = null;

  constructor(
    private readonly feed: { feedId: string; schedule: Schedule; reader: PublicFeedReader },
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
    const done = result && outcome === "ok" ? result.through : result?.snapshots.at(-1)?.asOf;
    if (done !== undefined && done > (this.finished ?? "")) this.finished = done;
  }

  async status(): Promise<ServiceStatus> {
    const { feedId, schedule, reader } = this.feed;
    const newest = (await reader.newestSnapshotStart(feedId, END_OF_TIME))?.asOf ?? null;
    const done = [newest, this.finished].reduce((a, b) => ((a ?? "") > (b ?? "") ? a : b));
    const next = done === null || done < schedule.from ? schedule.from : addSeconds(done, 1);
    return {
      feed_id: feedId,
      started_at: this.startedAt,
      running_since: this.runningSince,
      last_run: this.lastRun,
      newest_published: newest,
      snapshots_behind: scheduledBetween(schedule, next, isoSeconds(this.now())).length,
    };
  }
}
