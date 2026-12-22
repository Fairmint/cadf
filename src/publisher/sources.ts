/**
 * Generic metric sources any publisher can register. Publisher-specific
 * sources (database queries and the like) live with the publisher.
 */
import { sha256Hex, utf8 } from "../core/bytes.js";
import { type CadfJson, canonicalize } from "../core/canonical-json.js";
import { DATE_RE } from "../core/types.js";
import { addDays, dateOfCutoff, daysBetween } from "../rules/dates.js";
import { decAdd, isDecimal, normalizeDecimal } from "../rules/decimal.js";
import { seriesKey } from "../rules/engine.js";
import { cutoffIso, hashInput, periodLabel } from "./source-helpers.js";
import type {
  ComputeRequest,
  ComputeRequestSeries,
  Contribution,
  MetricSource,
  MetricValue,
  SourceParams,
} from "./types.js";

function wrongKind(source: string, request: ComputeRequest): Error {
  return new Error(
    `${source}: ${request.metric_key} is a ${request.kind}, which it does not compute`,
  );
}

/**
 * `dated_list` (points): counts the entries of `source_params.entries`
 * (`[{ "id": string, "from": "YYYY-MM-DD" }]`) whose `from` is on or before
 * the value date. For example tokenized securities, each counted from its
 * public launch date. The list lives in the methodology, so its hash covers it.
 */
export const datedListSource: MetricSource = {
  kinds: ["point"],
  async compute(request): Promise<MetricValue> {
    if (request.kind !== "point") throw wrongKind("dated_list", request);
    const entries = request.params.entries;
    if (!Array.isArray(entries))
      throw new Error("dated_list: source_params.entries must be a list");
    const day = dateOfCutoff(request.cutoff);
    const ids = new Set<string>();
    let count = 0;
    for (const e of entries) {
      if (e === null || typeof e !== "object" || Array.isArray(e)) {
        throw new Error("dated_list: each entry is an object");
      }
      const { id, from } = e as { [k: string]: CadfJson };
      if (typeof id !== "string" || typeof from !== "string" || !DATE_RE.test(from)) {
        throw new Error("dated_list: each entry needs a string id and a from date");
      }
      if (ids.has(id)) throw new Error(`dated_list: duplicate id ${id}`);
      ids.add(id);
      if (from <= day) count++;
    }
    return {
      metric_key: request.metric_key,
      cutoff: cutoffIso(request.cutoff),
      value: String(count),
      input_hashes: [hashInput("source_params", request.params)],
    };
  },
};

/**
 * What a lookup is told about the series besides its metric key: the
 * dimensions (`{}` for none), the asset, and the request's `signal` when it
 * has one. The key is bare, so a lookup for a metric split by a dimension
 * must read `dimensions`.
 */
export interface LookupSeries extends ComputeRequestSeries {
  readonly dimensions: Readonly<Record<string, string>>;
}

function lookupSeries(request: ComputeRequest): LookupSeries {
  const { dimensions = {}, asset, signal } = request;
  return { dimensions, ...(asset ? { asset } : {}), ...(signal ? { signal } : {}) };
}

/** A fixture value: a decimal string, or a value with per-contributor parts. */
export type FixtureValue = string | { value: string; contributions?: Contribution[] };

/**
 * A point source backed by a function of (metric key, value date, params,
 * series), for tests, replays of stored history and simulations. Returning
 * `undefined` throws, so a missing fixture never publishes a guess. For a
 * flow, use `dailySumSource`.
 */
export function fixtureSource(
  lookup: (
    metricKey: string,
    date: string,
    params: SourceParams,
    series: LookupSeries,
  ) => FixtureValue | undefined,
): MetricSource {
  return {
    kinds: ["point"],
    async compute(request): Promise<MetricValue> {
      if (request.kind !== "point") throw wrongKind("fixture", request);
      const { metric_key: metricKey, cutoff } = request;
      const date = dateOfCutoff(cutoff);
      const series = lookupSeries(request);
      const found = lookup(metricKey, date, request.params, series);
      const name = seriesKey({ key: metricKey, dimensions: series.dimensions });
      if (found === undefined) throw new Error(`no fixture for ${name} on ${date}`);
      const v = typeof found === "string" ? { value: found } : found;
      return {
        metric_key: metricKey,
        cutoff: cutoffIso(cutoff),
        value: v.value,
        ...(v.contributions ? { contributions: v.contributions } : {}),
        input_hashes: [
          { input: `fixture:${name}@${date}`, sha256: sha256Hex(utf8(canonicalize(v))) },
        ],
      };
    },
  };
}

/** One day's amount of a flow, as `dailySumSource`'s lookup returns it. */
export type DayAmount = FixtureValue;

/**
 * A flow source that adds up one amount per UTC day. The amount for a
 * period is the sum of `lookupDay` over each day it covers, and each
 * contributor's part is the sum of its daily parts, so the values of
 * adjacent periods add up to the value of their union (SPEC.md 3.3, edges)
 * by construction. `lookupDay` may be async and may throw
 * `SourceNotReadyError`; returning `undefined` throws, so a missing day never
 * publishes a guess. Its input hash covers every day's amount, labelled
 * `<series>@<start>/<end>`. It stops between days once the request's `signal`
 * is aborted.
 */
export function dailySumSource(
  lookupDay: (
    metricKey: string,
    date: string,
    params: SourceParams,
    series: LookupSeries,
  ) => DayAmount | undefined | Promise<DayAmount | undefined>,
): MetricSource {
  return {
    kinds: ["flow"],
    async compute(request): Promise<MetricValue> {
      if (request.kind !== "flow") throw wrongKind("daily sum", request);
      const { metric_key: metricKey, period } = request;
      const label = periodLabel(period);
      const series = lookupSeries(request);
      const name = seriesKey({ key: metricKey, dimensions: series.dimensions });
      const first = period.start.toISOString().slice(0, 10);
      const days = daysBetween(first, dateOfCutoff(period.end));
      let total = "0";
      const parts = new Map<string, Contribution>();
      let withParts: boolean | null = null;
      const read: { date: string; amount: DayAmount }[] = [];
      for (let i = 0; i <= days; i++) {
        const date = addDays(first, i);
        series.signal?.throwIfAborted();
        const found = await lookupDay(metricKey, date, request.params, series);
        if (found === undefined) throw new Error(`no amount for ${name} on ${date}`);
        const amount = typeof found === "string" ? { value: found } : found;
        if (!isDecimal(amount.value)) {
          throw new Error(`the amount for ${name} on ${date} is not a decimal`);
        }
        if (withParts === null) withParts = amount.contributions !== undefined;
        if (withParts !== (amount.contributions !== undefined)) {
          throw new Error(`${name}: some days have contributions and some do not`);
        }
        total = decAdd(total, amount.value);
        for (const c of amount.contributions ?? []) {
          const before = parts.get(c.contributor_id);
          parts.set(c.contributor_id, {
            contributor_id: c.contributor_id,
            value: before ? decAdd(before.value, c.value) : c.value,
            disclosure: c.disclosure,
          });
        }
        read.push({ date, amount: found });
      }
      return {
        metric_key: metricKey,
        cutoff: cutoffIso(period.end),
        period_start: cutoffIso(period.start),
        value: normalizeDecimal(total),
        ...(withParts ? { contributions: [...parts.values()] } : {}),
        input_hashes: [{ input: `${name}@${label}`, sha256: sha256Hex(utf8(canonicalize(read))) }],
      };
    },
  };
}
