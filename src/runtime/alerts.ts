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
 * `report.summary` (the snapshot's published values) and
 * `previewLines(previews)` (metric, release time, action, outcomes and
 * held-out count: no value, since the release is not out yet). Error
 * messages and waiting reasons can quote private inputs, so they are
 * restricted too: log `errorLogFields(error)`, which says what failed and
 * where with no value. `logAlertSink` does exactly that over a structured logger;
 * a sink for a restricted channel reads the objects themselves, for example
 * `p.decision.published_value` of each preview or the error it was given.
 */
import { type ErrorContext, errorContext, type SnapshotWarning } from "../publisher/errors.js";
import type { SnapshotStatus } from "../publisher/run.js";
import type { DecisionReport, ReleasePreview, Schedule } from "../rules/index.js";

/** A structured logger, as most logging libraries offer it. */
export interface AlertLog {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

/**
 * Where the job reports: implement it on your metrics, log or chat, or use
 * `logAlertSink`. The job calls it and does not wait; a method that throws
 * fails the run.
 */
export interface AlertSink {
  /**
   * A snapshot was decided; `schedules` maps the key of each series
   * that has a release schedule to it. `report` is restricted (true values, contributors): log
   * `report.summary`, not the report.
   */
  snapshot(
    report: DecisionReport,
    status: SnapshotStatus,
    schedules: ReadonlyMap<string, Schedule>,
  ): void;
  /**
   * The restricted preview of the next scheduled release. `previews` hold
   * true values, contributors and values not yet released: log
   * `previewLines(previews)`, not them.
   */
  preview(asOf: string, previews: readonly ReleasePreview[]): void;
  /** `error` is restricted: its message can quote a source's private input. */
  failed(what: string, error: unknown): void;
  /**
   * Optional. The snapshot was published, but something about it needs a
   * person: `released_after_record` (its items fail validation) or
   * `published_at_moved` (a clock was wrong). The message holds times only. Without this method `failed` is called instead.
   */
  warning?(what: string, warning: SnapshotWarning): void;
  /**
   * A snapshot's inputs are not ready yet; the next run retries it. `reason` is
   * restricted, and so is `error`, which `errorContext` reads the source and
   * series from.
   */
  waiting(asOf: string, reason: string, error?: unknown): void;
}

/**
 * Preview lines: each metric's release time, action and outcomes, and how many
 * contributors would be held out. No value: the release is not out yet.
 */
export function previewLines(previews: readonly ReleasePreview[]): string[] {
  return previews.map((p) => {
    const d = p.decision;
    const held = d.held_out?.length ? `, ${d.held_out.length} held out` : "";
    return `${p.metricKey} at ${p.releaseAt}: ${d.action} [${(d.outcomes ?? []).join(", ")}${held}]`;
  });
}

/** Outcomes worth a warning rather than an info line. */
const WARN_OUTCOMES = new Set(["held_out", "decrease_held", "rule_input_missing"]);

/** What `errorLogFields` and `logAlertSink` may write besides the safe facts. */
export interface ErrorDetailOptions {
  /**
   * Also log each error's message and its chain of causes, and waiting
   * reasons. RESTRICTED: a source's message can quote private input (a
   * contributor, a query, an answer), so turn it on only where the log is as
   * restricted as the source data, for example to find a problem locally.
   * Default false.
   */
  errorDetail?: boolean;
}

/** How deep a chain of causes is followed: enough for any real one, and it ends a loop. */
const MAX_CAUSES = 8;

/** `Name: message` of an error; for an `AggregateError` with no message, of what it holds. */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts =
    error.message === "" && error instanceof AggregateError
      ? error.errors.map((e) => (e instanceof Error ? e.message : String(e))).join(", ")
      : error.message;
  return `${error.name}: ${parts}`;
}

function causesOf(error: unknown): string[] {
  const out: string[] = [];
  let cause = error instanceof Error ? error.cause : undefined;
  while (cause !== undefined && cause !== null && out.length < MAX_CAUSES) {
    out.push(describeError(cause));
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return out;
}

/**
 * What a log may say about an error: `error` (its class name), and, when the
 * publisher knows them, `code` (`CadfErrorCode`), `step`, `source` and
 * `series`. None quotes a message. `errorDetail` adds `errorMessage` and
 * `causes`, which are restricted. No member is named `message`: a logger that
 * merges the fields into its line would lose the line's own.
 */
export function errorLogFields(
  error: unknown,
  options: ErrorDetailOptions = {},
): ErrorContext & { error: string; errorMessage?: string; causes?: string[] } {
  const causes = options.errorDetail ? causesOf(error) : [];
  return {
    error: error instanceof Error ? error.name : typeof error,
    ...errorContext(error),
    ...(options.errorDetail
      ? { errorMessage: error instanceof Error ? error.message : String(error) }
      : {}),
    ...(causes.length > 0 ? { causes } : {}),
  };
}

/**
 * An `AlertSink` that writes restricted-safe lines to a structured logger
 * (`console` works). It logs `report.summary`, `previewLines` and
 * `errorLogFields` of a failure (its class name, code, step, source and
 * series), never the report, the previews, error messages or waiting reasons,
 * unless `errorDetail` asks for the last two.
 */
export function logAlertSink(log: AlertLog, options: ErrorDetailOptions = {}): AlertSink {
  return {
    snapshot(report, status) {
      const warn = report.metrics.some((m) => m.outcomes?.some((o) => WARN_OUTCOMES.has(o)));
      (warn ? log.warn : log.info).call(log, "cadf snapshot", {
        feedId: report.feedId,
        asOf: report.asOf,
        revision: report.revision,
        status,
        summary: [...report.summary],
      });
    },
    preview(asOf, previews) {
      log.warn("cadf release preview", { asOf, preview: previewLines(previews) });
    },
    failed(what, error) {
      log.error(`cadf ${what} failed`, { what, ...errorLogFields(error, options) });
    },
    warning(what, warning) {
      log.warn(`cadf ${what} needs attention`, { what, ...errorLogFields(warning, options) });
    },
    waiting(asOf, reason, error) {
      const { code, source, series } = errorContext(error);
      log.info("cadf inputs not ready", {
        asOf,
        ...(code ? { code } : {}),
        ...(source ? { source } : {}),
        ...(series ? { series } : {}),
        ...(options.errorDetail ? { reason } : {}),
      });
    },
  };
}
