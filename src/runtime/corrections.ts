/**
 * Correction requests. Restricted.
 *
 * A person asks for a correction of one snapshot and names the series
 * to correct. That is an input only: the job claims the request through its
 * `CorrectionQueue` and runs `runCorrection`, which recomputes the series and
 * passes them through the same release rules as any other change, or, for a
 * withdrawal, publishes that the values are taken back. Whoever
 * records the request never computes, decides or publishes a value.
 *
 * Where requests are kept is the publisher's business; this module is the
 * check every store applies before recording one, and `MemoryCorrectionQueue`,
 * the queue a persistent one is modelled on.
 */
import type { CadfErrorCode } from "../publisher/errors.js";
import type { Methodology } from "../publisher/types.js";
import { findSeries } from "../rules/engine.js";
import { isInstant } from "../rules/schedule.js";
import type { CorrectionQueue, CorrectionTask } from "./run.js";

/**
 * `pending` until the job claims it, `running` until it is `done` (published)
 * or `failed` (refused); a person may turn a `pending` one `cancelled`.
 */
export type CorrectionStatus = "pending" | "running" | "done" | "failed" | "cancelled";

/** A recorded request, with what became of it. Restricted. */
export interface CorrectionRequest {
  id: string;
  feedId: string;
  asOf: string;
  series: string[];
  /** Whether it withdraws the values instead of publishing new ones. */
  withdraw: boolean;
  reason: string;
  requestedBy: string;
  status: CorrectionStatus;
  statusChangedBy: string | null;
  statusChangedAt: string | null;
  /** The revision it is published as, once a run assigned one. */
  revision: number | null;
  /** Why it was refused. Restricted: it can quote a source's answer. */
  error: string | null;
  createdAt: string;
}

/** What a person asks for. */
export interface NewCorrectionRequest {
  feedId: string;
  asOf: string;
  series: string[];
  /** Withdraw the values and give none, instead of computing them again. Default false. */
  withdraw?: boolean;
  reason: string;
  /** Who asked (the operator's email or another identity). Required. */
  requestedBy: string;
}

/** A request that cannot be recorded, or a change its status does not allow. */
export class CorrectionRequestError extends Error {
  readonly code: CadfErrorCode = "correction_refused";

  constructor(message: string) {
    super(message);
    this.name = "CorrectionRequestError";
  }
}

/**
 * Checks a correction request against the methodology: an author, a reason,
 * a snapshot's `as_of`, the methodology's feed, and at least one series, each
 * known. Throws `CorrectionRequestError` naming every problem; otherwise
 * returns the request with the keys of its series, deduplicated and sorted.
 *
 * Whether the snapshot has a published revision to correct, and whether another
 * request for it is open, are the store's checks.
 */
export function checkCorrectionRequest(
  methodology: Methodology,
  request: NewCorrectionRequest,
): NewCorrectionRequest {
  const problems: string[] = [];
  if (request.requestedBy.trim() === "") problems.push("requestedBy is required");
  if (request.reason.trim() === "") problems.push("a correction needs a reason");
  if (!isInstant(request.asOf)) problems.push("asOf must be YYYY-MM-DDTHH:MM:SSZ");
  if (request.feedId !== methodology.feed_id) {
    problems.push(`feed ${request.feedId} is not the methodology's feed ${methodology.feed_id}`);
  }
  const found = request.series.map((name) => findSeries(methodology.metrics, name));
  const series = [...new Set(found.filter((s) => s !== null))].sort();
  if (request.series.length === 0) problems.push("a correction names at least one series");
  for (const [i, s] of found.entries())
    if (s === null) problems.push(`unknown series ${request.series[i]}`);
  if (problems.length > 0) throw new CorrectionRequestError(problems.join("; "));
  return { ...request, series };
}

/** Who `MemoryCorrectionQueue` records for a status the job changed. */
const JOB = "job";

/**
 * A `CorrectionQueue` in memory: for tests, for a single-process publisher,
 * and as the model for one over a database or file. `request` files a
 * request, `cancel` withdraws one the job has not claimed, and `list` returns
 * every request, which `records` takes back, so a host can keep it in a file.
 *
 * One feed, and at most one open request (pending or running) per snapshot: two
 * would race for the same next revision. Whether that snapshot is
 * published is checked when the job runs it; a host that can read its store
 * should refuse earlier.
 */
export class MemoryCorrectionQueue implements CorrectionQueue {
  private readonly requests: CorrectionRequest[];

  constructor(
    private readonly methodology: Methodology,
    private readonly now: () => Date = () => new Date(),
    records: readonly CorrectionRequest[] = [],
  ) {
    this.requests = records.map(copyOf);
  }

  /** Files a request after `checkCorrectionRequest`. Refuses a second open one for the snapshot. */
  async request(request: NewCorrectionRequest): Promise<CorrectionRequest> {
    const checked = checkCorrectionRequest(this.methodology, request);
    const open = this.requests.find(
      (r) => r.asOf === checked.asOf && (r.status === "pending" || r.status === "running"),
    );
    if (open) {
      throw new CorrectionRequestError(
        `request ${open.id} for ${checked.asOf} is ${open.status}; wait until it is done, or cancel it`,
      );
    }
    // `records` can hold ids of the host's own choice, also of this form.
    const used = new Set(this.requests.map((r) => r.id));
    let n = this.requests.length + 1;
    while (used.has(`correction-${n}`)) n++;
    const created: CorrectionRequest = {
      id: `correction-${n}`,
      feedId: checked.feedId,
      asOf: checked.asOf,
      series: checked.series,
      withdraw: checked.withdraw === true,
      reason: checked.reason.trim(),
      requestedBy: checked.requestedBy.trim(),
      status: "pending",
      statusChangedBy: null,
      statusChangedAt: null,
      revision: null,
      error: null,
      createdAt: this.now().toISOString(),
    };
    this.requests.push(created);
    return copyOf(created);
  }

  /** Withdraws a pending request. One the job claimed is finished, never withdrawn. */
  async cancel(id: string, cancelledBy: string): Promise<CorrectionRequest> {
    if (cancelledBy.trim() === "") throw new CorrectionRequestError("cancelledBy is required");
    return this.change(id, "pending", "cancelled", cancelledBy.trim());
  }

  /** Every request, oldest first. */
  async list(): Promise<CorrectionRequest[]> {
    return this.requests.map(copyOf);
  }

  async running(): Promise<CorrectionTask[]> {
    return this.requests.filter((r) => r.status === "running").map(taskOf);
  }

  async claim(): Promise<CorrectionTask | null> {
    const next = this.requests.find((r) => r.status === "pending");
    if (!next) return null;
    this.change(next.id, "pending", "running", JOB);
    return taskOf(next);
  }

  async assign(id: string, revision: number): Promise<void> {
    const request = this.find(id, "running");
    if (request.revision !== null && request.revision !== revision) {
      throw new CorrectionRequestError(
        `request ${id} already runs as revision ${request.revision}, not ${revision}`,
      );
    }
    request.revision = revision;
  }

  async complete(id: string, revision: number): Promise<void> {
    const done = this.requests.find((r) => r.id === id && r.status === "done");
    // The run that published it may have stopped before it saw this succeed.
    if (done?.revision === revision) return;
    await this.assign(id, revision);
    this.change(id, "running", "done", JOB);
  }

  async fail(id: string, error: string): Promise<void> {
    this.find(id, "running").error = error;
    this.change(id, "running", "failed", JOB);
  }

  private find(id: string, status: CorrectionStatus): CorrectionRequest {
    const request = this.requests.find((r) => r.id === id);
    if (!request) throw new CorrectionRequestError(`no correction request ${id}`);
    if (request.status !== status) {
      throw new CorrectionRequestError(`request ${id} is ${request.status}, not ${status}`);
    }
    return request;
  }

  private change(
    id: string,
    from: CorrectionStatus,
    to: CorrectionStatus,
    by: string,
  ): CorrectionRequest {
    const request = this.find(id, from);
    request.status = to;
    request.statusChangedBy = by;
    request.statusChangedAt = this.now().toISOString();
    return copyOf(request);
  }
}

function copyOf(request: CorrectionRequest): CorrectionRequest {
  // A record from before version 0.22 does not say.
  return { ...request, series: [...request.series], withdraw: request.withdraw === true };
}

function taskOf(request: CorrectionRequest): CorrectionTask {
  return {
    id: request.id,
    asOf: request.asOf,
    series: [...request.series],
    withdraw: request.withdraw,
    requestedAt: new Date(request.createdAt),
    ...(request.revision === null ? {} : { revision: request.revision }),
  };
}
