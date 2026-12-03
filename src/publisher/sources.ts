/**
 * Generic metric sources any publisher can register. Publisher-specific
 * sources (database queries and the like) live with the publisher.
 */
import { sha256Hex, utf8 } from "../core/bytes.js";
import { type CadfJson, canonicalize } from "../core/canonical-json.js";
import { DATE_RE } from "../core/types.js";
import { dateOfCutoff } from "../rules/dates.js";
import type { Contribution, MetricSource, MetricValue } from "./types.js";

/**
 * `dated_list`: counts the entries of `source_params.entries`
 * (`[{ "id": string, "from": "YYYY-MM-DD" }]`) whose `from` is on or before
 * the value date. For example tokenized securities, each counted from its
 * public launch date. The list lives in the methodology, so its hash covers it.
 */
export const datedListSource: MetricSource = {
  async compute(metricKey, cutoff, params): Promise<MetricValue> {
    const entries = params.entries;
    if (!Array.isArray(entries))
      throw new Error("dated_list: source_params.entries must be a list");
    const day = dateOfCutoff(cutoff);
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
      metric_key: metricKey,
      cutoff: cutoff.toISOString(),
      value: String(count),
      input_hashes: [{ input: "source_params", sha256: sha256Hex(utf8(canonicalize(params))) }],
    };
  },
};

/** A fixture value: a decimal string, or a value with per-contributor parts. */
export type FixtureValue = string | { value: string; contributions?: Contribution[] };

/**
 * A source backed by a function of (metric key, value date, params), for
 * tests, replays of stored history and simulations. Returning `undefined`
 * throws, so a missing fixture never publishes a guess.
 */
export function fixtureSource(
  lookup: (
    metricKey: string,
    date: string,
    params: { [key: string]: CadfJson },
  ) => FixtureValue | undefined,
): MetricSource {
  return {
    async compute(metricKey, cutoff, params): Promise<MetricValue> {
      const date = dateOfCutoff(cutoff);
      const found = lookup(metricKey, date, params);
      if (found === undefined) throw new Error(`no fixture for ${metricKey} on ${date}`);
      const v = typeof found === "string" ? { value: found } : found;
      return {
        metric_key: metricKey,
        cutoff: cutoff.toISOString(),
        value: v.value,
        ...(v.contributions ? { contributions: v.contributions } : {}),
        input_hashes: [
          { input: `fixture:${metricKey}@${date}`, sha256: sha256Hex(utf8(canonicalize(v))) },
        ],
      };
    },
  };
}
