/**
 * Asking a metric source for one value: the bounded wait, the check of its
 * answer, and where a failure came from (`errorContext`).
 */
import { isoSeconds } from "../internal/time.js";
import { isRecord } from "../internal/util.js";
import { normalizeDecimal } from "../rules/decimal.js";
import { ruleOf, seriesKey } from "../rules/engine.js";
import { isScheduled } from "../rules/schedule.js";
import {
  attachErrorContext,
  errorContext,
  PublisherError,
  RunStoppedError,
  SourceTimeoutError,
} from "./errors.js";
import { SourceInputMissingError, SourceNotReadyError } from "./source-helpers.js";
import type {
  ComputeRequest,
  MethodologyMetric,
  MetricSource,
  MetricValue,
  PublisherConfig,
} from "./types.js";

/** What a source is asked for: a cutoff, and a flow's period start. */
export interface Wanted {
  cutoff: string;
  period_start?: string;
  /** For a correction of a released value: an answer of another time is refused. */
  exact?: boolean;
}

/** What a source's answer is of: what was asked, or an earlier level or a part of the period. */
export type Answered = Pick<MetricValue, "cutoff" | "period_start">;

/** How long to wait for a source, and what ends the wait early. */
export interface SourceWait {
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

/** `setTimeout` fires at once for a longer delay. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** The configured timeout, or undefined for none. Refuses one the timer cannot hold. */
export function sourceTimeout(config: Pick<PublisherConfig, "sourceTimeoutMs">) {
  const ms = config.sourceTimeoutMs;
  if (ms === undefined) return undefined;
  if (!(ms > 0 && ms <= MAX_TIMEOUT_MS)) {
    throw new PublisherError(
      `config.sourceTimeoutMs must be above 0 and at most ${MAX_TIMEOUT_MS}, not ${ms}`,
      { code: "config_invalid" },
    );
  }
  return ms;
}

/**
 * The source's answer, waited for no longer than `wait` allows. An abandoned
 * call goes on in the background until the source reads its `signal`; computing
 * writes nothing, and a late answer or rejection is dropped.
 */
function boundedCompute(
  source: MetricSource,
  request: ComputeRequest,
  where: string,
  wait: SourceWait,
): Promise<MetricValue | null> {
  const { timeoutMs, signal } = wait;
  if (timeoutMs === undefined && signal === undefined) return source.compute(request);
  const controller = new AbortController();
  return new Promise<MetricValue | null>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (finish: () => void): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      finish();
    };
    const abandon = (error: Error): void => {
      // Reject first: the source may reject at once with an error of its own.
      settle(() => reject(error));
      controller.abort(error);
    };
    const stop = (): void => abandon(new RunStoppedError(`stopped while waiting for ${where}`));
    if (signal?.aborted) return stop();
    signal?.addEventListener("abort", stop, { once: true });
    if (timeoutMs !== undefined) {
      timer = setTimeout(
        () => abandon(new SourceTimeoutError(`${where} did not answer in ${timeoutMs} ms`)),
        timeoutMs,
      );
    }
    // Handles every outcome, so a rejection after the wait ended is never unhandled.
    (async () => source.compute({ ...request, signal: controller.signal }))().then(
      (value) => settle(() => resolve(value)),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}

/** `value` as an instant in whole seconds, whatever its text, or null. */
function instantOf(value: unknown): string | null {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) || ms % 1000 !== 0 ? null : isoSeconds(new Date(ms));
}

/** A decimal as a source may write it: zeros at either end change nothing. */
function isPlainDecimal(value: unknown): value is string {
  return typeof value === "string" && /^-?[0-9]+(\.[0-9]+)?$/.test(value);
}

/**
 * What is wrong with the time of an answer, in words, or null. A source may
 * have less than it was asked for: an earlier level, or a part of the period.
 */
function timeProblem(metric: MethodologyMetric, expected: Wanted, value: Answered) {
  const { cutoff, period_start: start, exact = false } = expected;
  const [end, from] = [instantOf(value.cutoff), instantOf(value.period_start)];
  if (end === null || end > cutoff || (exact && end !== cutoff))
    return `returned cutoff ${String(value.cutoff)}, ${exact ? "not" : "not at or before"} ${cutoff}`;
  const { schedule } = ruleOf(metric);
  if (end !== cutoff && schedule && !isScheduled(schedule, end))
    return `returned cutoff ${end}, which is not on the metric's schedule`;
  if (start === undefined && end !== cutoff && end < (metric.series_start ?? end))
    return `returned cutoff ${end}, before the metric's series_start; return null for no value`;
  if (start === undefined)
    return value.period_start === undefined ? null : "returned a period_start for a point";
  if (from === null || from < start || (exact && from !== start))
    return `returned period_start ${String(value.period_start)}, ${exact ? "not" : "not at or after"} ${start}`;
  return from < end ? null : `returned an empty period, ${from}/${end}; return null for no value`;
}

/** What is wrong with a source's answer, in words, or null. */
function answerProblem(metric: MethodologyMetric, expected: Wanted, value: unknown): string | null {
  if (!isRecord(value)) {
    const got = Array.isArray(value) ? "a list" : typeof value;
    return `returned ${got}, not an object with metric_key, cutoff, value and input_hashes`;
  }
  if (value.metric_key !== metric.key) {
    const dimensioned = value.metric_key === seriesKey(metric);
    return `returned metric ${String(value.metric_key)}${dimensioned ? `: echo the bare key ${metric.key}, without dimensions` : ""}`;
  }
  const time = timeProblem(metric, expected, value as unknown as Answered);
  if (time !== null) return time;
  if (!isPlainDecimal(value.value)) return "returned a non-decimal value";
  const contributions = value.contributions ?? [];
  if (!Array.isArray(contributions)) return "returned contributions that are not a list";
  for (const c of contributions) {
    if (!isRecord(c)) return "returned a contribution that is not an object";
    if (!isPlainDecimal(c.value)) return "returned a non-decimal contribution";
  }
  if (!Array.isArray(value.input_hashes)) {
    return "returned no input_hashes list (hash what was read with hashInput; [] for nothing)";
  }
  for (const h of value.input_hashes) {
    if (!isRecord(h) || typeof h.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(h.sha256)) {
      return "returned a malformed input hash";
    }
  }
  return null;
}

/** The code of an error a source threw. The class stays what it was. */
function codeOf(error: unknown) {
  if (error instanceof SourceTimeoutError || error instanceof RunStoppedError) return error.code;
  if (SourceNotReadyError.is(error)) return "source_not_ready";
  if (error instanceof SourceInputMissingError) return "source_input_missing";
  const own = errorContext(error).code;
  // An error from a source that wraps another says what it was; any other code is not about the source.
  return own?.startsWith("source_") ? own : "source_failed";
}

/**
 * Asks `source` for one value and checks the answer. Whatever fails, the
 * error says which source and series (`errorContext`), and an error the source
 * threw is rethrown as it is, so a host still recognizes its class. Null when
 * the source has no value yet.
 */
export async function askSource(
  source: MetricSource,
  metric: MethodologyMetric,
  request: ComputeRequest,
  expected: Wanted,
  wait: SourceWait,
): Promise<MetricValue | null> {
  const series = seriesKey(metric);
  const where = `source ${metric.source_key} for ${series}`;
  const at = { source: metric.source_key ?? "", series };
  let value: MetricValue | null;
  try {
    value = await boundedCompute(source, request, where, wait);
  } catch (error) {
    attachErrorContext(error, { code: codeOf(error), ...at });
    throw error;
  }
  if (value === null) return null;
  const problem = answerProblem(metric, expected, value);
  if (problem !== null) {
    const error = new PublisherError(`${where} ${problem}`, { code: "source_answer_invalid" });
    attachErrorContext(error, at);
    throw error;
  }
  const { period_start: start } = value;
  return {
    ...value,
    // As this package writes them, whatever form the source gave.
    cutoff: instantOf(value.cutoff) as string,
    ...(start === undefined ? {} : { period_start: instantOf(start) as string }),
    value: normalizeDecimal(value.value),
    ...(value.contributions
      ? {
          contributions: value.contributions.map((c) => ({
            ...c,
            value: normalizeDecimal(c.value),
          })),
        }
      : {}),
  };
}
