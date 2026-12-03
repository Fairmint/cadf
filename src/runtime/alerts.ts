/**
 * Where the feed job reports what happened. A publisher implements
 * `AlertSink` on its own observability path (metrics, logs, chat); the job
 * calls it and never names a metric.
 *
 * What reaches a sink is restricted-safe by construction: the decision
 * report's summary (one line per metric, naming no contributor, never a true
 * value) and the release preview's published values and held-out counts.
 */
import type { DecisionReport, ReleasePreview } from "../rules/index.js";

/** A structured logger, as most logging libraries offer it. */
export interface AlertLog {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export interface AlertSink {
  /** A snapshot was decided; `schedules` maps each series key to its release schedule. */
  snapshot(
    report: DecisionReport,
    status: "published" | "empty",
    schedules: Map<string, string>,
  ): void;
  /** The restricted preview of the next quarter-start release. */
  preview(date: string, previews: readonly ReleasePreview[]): void;
  failed(what: string, error: unknown): void;
  /** A day's inputs are not ready yet; the next sweep retries it. */
  waiting(date: string, reason: string): void;
}

/** Preview lines: what would be published, and how many contributors would be held out. */
export function previewLines(previews: readonly ReleasePreview[]): string[] {
  return previews.map((p) => {
    const d = p.decision;
    const held = d.held_out?.length ? `, ${d.held_out.length} held out` : "";
    return `${p.metric_key} on ${p.release_date}: ${d.action} ${d.published_value ?? "(absent)"} [${(d.outcomes ?? []).join(", ")}${held}]`;
  });
}
