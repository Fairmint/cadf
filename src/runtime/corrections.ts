/**
 * Correction requests. Restricted.
 *
 * A person asks for a correction of one snapshot date and names the series
 * to correct. That is an input only: the job claims the request through its
 * `CorrectionQueue` and runs `runCorrection`, which recomputes the series and
 * passes them through the same release rules as any other change. Whoever
 * records the request never computes, decides or publishes a value.
 *
 * Where requests are kept is the publisher's business; this module is the
 * check every store applies before recording one.
 */
import type { Methodology } from "../publisher/types.js";
import { seriesKey } from "../rules/engine.js";

export type CorrectionStatus = "pending" | "running" | "done" | "failed" | "cancelled";

export interface CorrectionRequest {
  id: string;
  feedId: string;
  date: string;
  series: string[];
  reason: string;
  requestedBy: string;
  status: CorrectionStatus;
  statusChangedBy: string | null;
  statusChangedAt: string | null;
  revision: number | null;
  error: string | null;
  createdAt: string;
}

export interface NewCorrectionRequest {
  feedId: string;
  date: string;
  series: string[];
  reason: string;
  /** Who asked (the operator's email or another identity). Required. */
  requestedBy: string;
}

export class CorrectionRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorrectionRequestError";
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Checks a correction request against the methodology: an author, a reason,
 * a `YYYY-MM-DD` date, the methodology's feed, and at least one series, each
 * known. Throws `CorrectionRequestError` naming every problem; otherwise
 * returns the request with its series deduplicated and sorted.
 *
 * Whether the date has a published revision to correct, and whether another
 * request for it is open, are the store's checks.
 */
export function checkCorrectionRequest(
  methodology: Methodology,
  request: NewCorrectionRequest,
): NewCorrectionRequest {
  const problems: string[] = [];
  if (request.requestedBy.trim() === "") problems.push("requestedBy is required");
  if (request.reason.trim() === "") problems.push("a correction needs a reason");
  if (!DATE_RE.test(request.date)) problems.push("date must be YYYY-MM-DD");
  if (request.feedId !== methodology.feed_id) {
    problems.push(`feed ${request.feedId} is not the methodology's feed ${methodology.feed_id}`);
  }
  const series = [...new Set(request.series)].sort();
  if (series.length === 0) problems.push("a correction names at least one series");
  const known = new Set(methodology.metrics.map(seriesKey));
  for (const s of series) if (!known.has(s)) problems.push(`unknown series ${s}`);
  if (problems.length > 0) throw new CorrectionRequestError(problems.join("; "));
  return { ...request, series };
}
