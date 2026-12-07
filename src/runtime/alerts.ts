/**
 * Where the feed job reports what happened. A publisher implements
 * `AlertSink` on its own observability path (metrics, logs, chat); the job
 * calls it and never names a metric.
 *
 * What reaches a sink is restricted. `snapshot` receives the whole
 * `DecisionReport` and `preview` the whole `ReleasePreview`s: their
 * decisions carry true values, counted contributor values and held-out
 * contributor ids. A sink must not log or forward those objects as they are.
 * For an ordinary channel it selects the restricted-safe lines instead:
 * `report.summary` and `previewLines(previews)` (one line per metric, naming
 * no contributor and no true value: published values, outcomes and
 * held-out counts). `logAlertSink` does exactly that over a structured logger.
 */
import type { DecisionReport, ReleasePreview } from "../rules/index.js";

/** A structured logger, as most logging libraries offer it. */
export interface AlertLog {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export interface AlertSink {
  /**
   * A snapshot was decided; `schedules` maps each series key to its release
   * schedule. `report` is restricted (true values, contributors): log
   * `report.summary`, not the report.
   */
  snapshot(
    report: DecisionReport,
    status: "published" | "empty",
    schedules: Map<string, string>,
  ): void;
  /**
   * The restricted preview of the next quarter-start release. `previews` hold
   * true values and contributors: log `previewLines(previews)`, not them.
   */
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
    return `${p.metricKey} on ${p.releaseDate}: ${d.action} ${d.published_value ?? "(absent)"} [${(d.outcomes ?? []).join(", ")}${held}]`;
  });
}

/** Outcomes worth a warning rather than an info line. */
const WARN_OUTCOMES = new Set(["held_out", "decrease_held", "rule_input_missing"]);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * An `AlertSink` that writes restricted-safe lines to a structured logger
 * (`console` works). It logs `report.summary` and `previewLines`, never the
 * report, the previews or their decisions.
 */
export function logAlertSink(log: AlertLog): AlertSink {
  return {
    snapshot(report, status) {
      const warn = report.metrics.some((m) => m.outcomes?.some((o) => WARN_OUTCOMES.has(o)));
      (warn ? log.warn : log.info).call(log, "cadf snapshot", {
        feedId: report.feedId,
        date: report.date,
        revision: report.revision,
        status,
        summary: [...report.summary],
      });
    },
    preview(date, previews) {
      log.warn("cadf release preview", { date, preview: previewLines(previews) });
    },
    failed(what, error) {
      log.error(`cadf ${what} failed`, { what, error: errorText(error) });
    },
    waiting(date, reason) {
      log.info("cadf inputs not ready", { date, reason });
    },
  };
}
