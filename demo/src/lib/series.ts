/**
 * The feed as time series: one series per metric (and set of dimensions), one
 * point per released value: per `release.value_as_of` for a point metric, per
 * distinct period for a flow (SPEC 9.6, through `flowPeriods`, so a held period
 * counts once and its latest revision stands for it). Every stored record with a
 * readable item becomes a point, flagged `effective` when the store holds it as
 * usable (verified, not in conflict), so a chart shows a value that failed as a
 * gap instead of leaving it out. A value a usable correction replaced is left
 * out: the correction stands for it, at the correction's own date. A metric
 * whose unit changed (a new methodology version may retune one) is one series
 * per unit, so a chart never plots two units on one axis.
 */

import {
  type CadfItem,
  flowPeriods,
  itemSeriesKey,
  type JsonObject,
  type MethodologyFetch,
  withoutWithdrawn,
} from "@fairmint/cadf/consumer";
import { assetText, canonicalize } from "@fairmint/cadf/core";
import {
  assetLabel,
  describeMetric,
  dimensionsLabel,
  formatPeriod,
  formatValueInstant,
  heldState,
  humanizeKey,
  valueDate,
} from "./format";
import { CHECK_NAMES, type ItemRecord } from "./session";

/** A stored record with its typed item, and whether a consumer may use its value. */
export type Point = ItemRecord & {
  readonly item: CadfItem;
  readonly effective: boolean;
  /** Every copy held under this `item_id`: one, or more when it is in conflict. */
  readonly copies: readonly JsonObject[];
  /** The items a correction replaced, newest first: each `replaces` link followed; empty for an original. */
  readonly replaced: readonly CadfItem[];
};

/** The number to chart: null for a value that cannot be used or was withdrawn (SPEC 8). */
export function chartValue({ effective, item }: Point): number | null {
  return effective && item.value !== undefined ? Number(item.value) : null;
}

export interface Series {
  /** `itemSeriesKey` in the series' unit: the asset, metric, dimensions and unit. */
  readonly key: string;
  /** `flow` when its items carry a period (SPEC 3.3), else `point`. */
  readonly kind: "point" | "flow";
  readonly name: string;
  readonly description: string | null;
  readonly unit: string;
  /** One point per `value_as_of` (a flow: per period), oldest first. */
  readonly points: readonly Point[];
  /**
   * Every usable item of the series, each snapshot's included, oldest first:
   * `points` keeps one per period, so whether a flow's period was already
   * released (a hold) is read here.
   */
  readonly snapshots: readonly CadfItem[];
}

/** A flow's period as `<start>/<end>`, or null for a point item. */
export function periodKey(item: CadfItem): string | null {
  return item.period_start !== undefined && item.period_end !== undefined
    ? `${item.period_start}/${item.period_end}`
    : null;
}

/** The series key without the unit: one metric across every unit it was served in. */
function metricKey(item: CadfItem): string {
  return itemSeriesKey({ ...item, unit: "" });
}

/**
 * True when `a` corrects `b`: following `replaces` from `a` reaches `b`, or only
 * `a` is a correction. Item ids stay opaque (SPEC 3.6), so the order comes from
 * `replaces`; following the chain keeps it when a link in between is unusable.
 */
function corrects(a: CadfItem, b: CadfItem, replacesOf: ReadonlyMap<string, string>): boolean {
  if (a.replaces === undefined) return false;
  const seen = new Set<string>();
  for (let id: string | undefined = a.replaces; id && !seen.has(id); id = replacesOf.get(id)) {
    if (id === b.item_id) return true;
    seen.add(id);
  }
  return b.replaces === undefined;
}

/**
 * True when `a` should stand for its date instead of `b`: a usable value
 * first, then the newer snapshot, then a correction over what it corrects.
 */
function wins(a: Point, b: Point, replacesOf: ReadonlyMap<string, string>): boolean {
  if (a.effective !== b.effective) return a.effective;
  if (a.item.as_of !== b.item.as_of) return a.item.as_of > b.item.as_of;
  return corrects(a.item, b.item, replacesOf);
}

export function buildSeries(
  records: readonly ItemRecord[],
  effectiveCopies: ReadonlySet<string>,
  methodologies: ReadonlyMap<string, MethodologyFetch>,
): Series[] {
  // Effective per copy, not per id: a tampered copy held beside the verified
  // one shares its id but may name another asset, and must never chart as usable.
  const isEffective = (raw: JsonObject): boolean => {
    try {
      return effectiveCopies.has(canonicalize(raw));
    } catch {
      return false;
    }
  };
  const copies = new Map<unknown, JsonObject[]>();
  for (const { raw } of records) {
    const held = copies.get(raw.item_id);
    if (held) held.push(raw);
    else copies.set(raw.item_id, [raw]);
  }
  // Every `replaces` link, to order points; only links a copy that passed every
  // check signed retire a value (as ItemStore does): a failed copy's is unsigned.
  const replacesOf = new Map<string, string>();
  const signedReplacesOf = new Map<string, string>();
  for (const { verification, archiveProblems } of records) {
    const item = verification.item;
    if (item?.replaces === undefined) continue;
    replacesOf.set(item.item_id, item.replaces);
    if (verification.ok && archiveProblems.length === 0)
      signedReplacesOf.set(item.item_id, item.replaces);
  }
  // Values a usable correction replaced, along its chain of signed links: not
  // failures, and their correction stands for them.
  const corrected = new Set<string>();
  for (const { verification, raw } of records) {
    const item = verification.item;
    if (!item || !isEffective(raw)) continue;
    for (
      let id = item.replaces;
      id !== undefined && !corrected.has(id);
      id = signedReplacesOf.get(id)
    )
      corrected.add(id);
  }
  // A corrected item stays in the feed and in the store: the correction leads back to it.
  const itemsById = new Map<string, CadfItem>();
  for (const { verification } of records) {
    const item = verification.item;
    if (item && (verification.ok || !itemsById.has(item.item_id)))
      itemsById.set(item.item_id, item);
  }
  const replacedBy = (item: CadfItem): CadfItem[] => {
    const chain: CadfItem[] = [];
    let id = item.replaces;
    while (id !== undefined) {
      const earlier = itemsById.get(id);
      if (!earlier || chain.includes(earlier)) break;
      chain.push(earlier);
      id = earlier.replaces;
    }
    return chain;
  };
  // The units each metric's usable values use, with their dates, oldest first;
  // and the first unit seen, for a metric with no usable value.
  const usableUnits = new Map<string, { unit: string; date: string }[]>();
  const firstUnit = new Map<string, string>();
  for (const { verification, raw } of records) {
    const item = verification.item;
    if (!item) continue;
    const base = metricKey(item);
    if (!firstUnit.has(base)) firstUnit.set(base, item.unit);
    if (!isEffective(raw)) continue;
    const units = usableUnits.get(base) ?? [];
    units.push({ unit: item.unit, date: item.release.value_as_of });
    usableUnits.set(base, units);
  }
  for (const units of usableUnits.values()) units.sort((a, b) => (a.date < b.date ? -1 : 1));
  // A usable value keeps its unit. A failed copy's unit may have been tampered
  // with, so it never starts a series: it joins the series of its own unit, else
  // the one in use on its date (the earliest before any), else the metric's only one.
  const unitOf = (item: CadfItem, effective: boolean): string => {
    const base = metricKey(item);
    const units = usableUnits.get(base) ?? [];
    if (effective || units.some((u) => u.unit === item.unit)) return item.unit;
    if (units.length === 0) return firstUnit.get(base) ?? item.unit;
    const date = item.release.value_as_of;
    return (units.filter((u) => u.date <= date).at(-1) ?? units[0]).unit;
  };
  // Every candidate for each value: per value_as_of for a point, per period for a flow.
  const groups = new Map<string, { unit: string; byDate: Map<string, Point[]> }>();
  for (const record of records) {
    const item = record.verification.item;
    if (!item) continue;
    const point: Point = {
      ...record,
      item,
      effective: isEffective(record.raw),
      copies: copies.get(item.item_id) ?? [record.raw],
      replaced: replacedBy(item),
    };
    if (!point.effective && point.copies.length === 1 && corrected.has(item.item_id)) continue;
    const unit = unitOf(item, point.effective);
    const key = itemSeriesKey({ ...item, unit });
    const group = groups.get(key) ?? { unit, byDate: new Map<string, Point[]>() };
    groups.set(key, group);
    const date = periodKey(item) ?? item.release.value_as_of;
    group.byDate.set(date, [...(group.byDate.get(date) ?? []), point]);
  }
  // A usable flow value is its period's latest revision (the latest
  // `released_at`), as a consumer reads it (SPEC 9.6); otherwise the candidate that `wins`.
  // Of the items that carry that revision (it, or holds repeating it), the newest
  // snapshot stands, so the card shows the period as held and its next release.
  // A withdrawal stands for the value it took back, holds of later snapshots included.
  const standing = (all: readonly Point[]): Point => {
    const stated = new Set<CadfItem>(
      withoutWithdrawn(all.filter((p) => p.effective).map((p) => p.item)),
    );
    const withdrawal = all.find((p) => p.effective && p.item.withdrawn);
    if (withdrawal && stated.size === 0) return withdrawal;
    const candidates = all.filter((p) => !p.effective || stated.has(p.item));
    const usable = candidates.filter((p) => p.effective);
    if (usable.length > 0 && periodKey(usable[0].item) !== null) {
      const chosen = flowPeriods(usable.map((p) => p.item))[0]?.item;
      const same = usable.filter(
        ({ item }) =>
          chosen !== undefined &&
          item.value === chosen.value &&
          item.release.released_at === chosen.release.released_at &&
          item.release.value_as_of === chosen.release.value_as_of,
      );
      const newest = same.reduce<Point | undefined>(
        (best, p) => (!best || Date.parse(p.item.as_of) > Date.parse(best.item.as_of) ? p : best),
        undefined,
      );
      if (newest) return newest;
    }
    return candidates.reduce((held, p) => (wins(p, held, replacesOf) ? p : held));
  };
  // The assets each metric is served for, usable copies only: a failed one may name another.
  const assetsOf = new Map<string, Set<string>>();
  for (const { byDate } of groups.values()) {
    for (const { item, effective } of [...byDate.values()].flat()) {
      if (!effective) continue;
      const assets = assetsOf.get(item.metric) ?? new Set<string>();
      assetsOf.set(item.metric, assets.add(assetText(item.asset)));
    }
  }
  // The methodology's metric order, then by key.
  const order = new Map<string, number>();
  const series = [...groups].map(([key, { unit, byDate }]) => {
    const points = [...byDate.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([, candidates]) => standing(candidates));
    const snapshots = [...byDate.values()]
      .flat()
      .filter((p) => p.effective)
      .map((p) => p.item)
      .sort((a, b) => Date.parse(a.as_of) - Date.parse(b.as_of));
    // The name comes from a usable copy: a failed one may have been tampered with.
    const first = (points.find((p) => p.effective) ?? points[0]).item;
    const fetched = methodologies.get(first.evidence.methodology);
    const methodology = fetched?.ok ? fetched.methodology : null;
    const info = describeMetric(first.metric, methodology, first);
    const dims = dimensionsLabel(first.dimensions);
    const at = methodology?.metrics.findIndex((m) => m.key === first.metric) ?? -1;
    order.set(key, at === -1 ? Number.MAX_SAFE_INTEGER : at);
    // One metric of several assets (SPEC 3.5): the name says which asset.
    const parts = [
      ...((assetsOf.get(first.metric)?.size ?? 0) > 1 ? [assetLabel(first.asset)] : []),
      ...(dims === "all" ? [] : [dims]),
    ];
    const named = (name: string) => (parts.length === 0 ? name : `${name} (${parts.join(", ")})`);
    return {
      key,
      kind: periodKey(first) === null ? ("point" as const) : ("flow" as const),
      metric: first.metric,
      fallbackName: named(humanizeKey(first.metric)),
      name: named(info.name),
      description: info.description,
      unit,
      points,
      snapshots,
    };
  });
  const shared = (s: { name: string }) => series.filter((o) => o.name === s.name).length > 1;
  // Two metrics whose descriptions start alike: their keys tell them apart.
  const clashing = series.filter(
    (s) => shared(s) && series.some((o) => o.name === s.name && o.metric !== s.metric),
  );
  for (const s of clashing) s.name = s.fallbackName;
  // A metric served in more than one unit: its names say which.
  for (const s of series.filter(shared)) s.name = `${s.name} (${s.unit})`;
  const rank = (s: Series) => order.get(s.key) ?? Number.MAX_SAFE_INTEGER;
  return series
    .map(({ metric: _m, fallbackName: _f, ...s }): Series => s)
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || (a.key < b.key ? -1 : 1));
}

/** The series' newest usable value; a withdrawal gives none. */
export function latestValue(series: Series): Point["item"] | undefined {
  return series.points.filter((p) => p.effective && !p.item.withdrawn).at(-1)?.item;
}

/**
 * The card's date line for a series' newest usable value, or null when it says
 * nothing: the value is held, or it is older than the feed's newest
 * snapshot `feedLatest` (no longer served, or another unit). A flow always
 * names its period (SPEC 9.6).
 */
export function heldLine(series: Series, feedLatest: string | undefined): string | null {
  const latest = latestValue(series);
  if (!latest) return null;
  const held = heldState(latest, series.snapshots).held;
  const stale = feedLatest !== undefined && Date.parse(latest.as_of) < Date.parse(feedLatest);
  if (series.kind === "flow") {
    return `${valueDate(latest)}${held ? " · held" : ""}${stale ? ` · as of ${formatValueInstant(latest.as_of)}` : ""}`;
  }
  if (held) return `Held since ${valueDate(latest)}`;
  return stale ? `As of ${valueDate(latest)}` : null;
}

/** True when the series' newest usable value repeats an earlier release. */
export function heldNow(series: Series): boolean {
  const latest = latestValue(series);
  return latest !== undefined && heldState(latest, series.snapshots).held === true;
}

/**
 * Why a value cannot be used, or a check that did not run on it: one line per
 * reason, empty when every check passed and the value is usable.
 */
export function pointProblems(point: Point): string[] {
  const lines = CHECK_NAMES.flatMap((name) => {
    const check = point.verification.checks[name];
    if (check.status === "pass") return [];
    return [`${name}: ${check.status === "skipped" ? "not run" : (check.problems[0] ?? "failed")}`];
  });
  if (!point.archiveChecked) lines.push("archive: not checked");
  lines.push(...point.archiveProblems);
  if (lines.length === 0 && !point.effective)
    lines.push(
      point.copies.length > 1
        ? "conflict: another copy was served with other bytes"
        : "replaced by a correction",
    );
  return lines;
}

/**
 * A y-axis domain with zero on it, so a small change in a large value looks small:
 * zero bounds the side the values do not reach, and "auto" on the other keeps round ticks.
 */
export function zeroBasedDomain(values: readonly number[]): [number | "auto", number | "auto"] {
  const negative = values.some((v) => v < 0);
  const positive = values.some((v) => v > 0);
  if (negative && positive) return ["auto", "auto"];
  return negative ? ["auto", 0] : [0, "auto"];
}

/** One row of a flow chart: one step of time, or a whole period when steps cannot be drawn. */
export interface FlowBarRow {
  /** The x value: the instant the step starts, or `<start>/<end>` when drawn one row per period. */
  readonly date: string;
  /** The period's value on the first row it covers, null on its other rows and where none is usable. */
  readonly value: number | null;
  /** The exact decimal, for the tooltip (`Number()` rounds large values); null where none is usable. */
  readonly exact: string | null;
  /** How many rows the bar starting here spans. */
  readonly span: number;
  /** The period this row is in, in words; null for time no period covers. */
  readonly period: string | null;
}

/** Beyond this many steps a chart draws one row per period. */
const MAX_STEPS = 4_000;

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/**
 * A flow series as bars (SPEC 9.6): one bar per distinct period, as wide as the
 * time it covers, so a long period is one wide bar and time no period covers is
 * a gap. The step is the longest one that every period starts and ends on: an
 * hour for hourly periods, a day for monthly ones. Periods that overlap (an
 * invalid feed) or need too many steps to draw are one row each instead.
 */
export function flowBars(
  points: readonly Point[],
  label: (start: string, end: string) => string,
): FlowBarRow[] {
  const periods = points.flatMap((p) => {
    const { period_start: start, period_end: end } = p.item;
    const from = start === undefined ? Number.NaN : Date.parse(start);
    const to = end === undefined ? Number.NaN : Date.parse(end);
    if (start === undefined || end === undefined || !(from < to)) return [];
    return [{ point: p, start, end, from, to, period: label(start, end) }];
  });
  const row = (date: string, p: (typeof periods)[number], first: boolean, span: number) => {
    const { value } = p.point.item;
    return {
      date,
      value: first ? chartValue(p.point) : null,
      exact: (p.point.effective ? value : undefined) ?? null,
      span,
      period: p.period,
    };
  };
  const first = periods[0];
  const last = periods.at(-1);
  if (!first || !last) return [];
  const overlap = periods.some((p, i) => i > 0 && p.from < (periods[i - 1]?.to ?? 0));
  const step = periods.reduce((s, p) => gcd(gcd(s, p.from - first.from), p.to - p.from), 0);
  if (overlap || (last.to - first.from) / step > MAX_STEPS) {
    return periods.map((p) => row(`${p.start}/${p.end}`, p, true, 1));
  }
  const instant = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
  const rows: FlowBarRow[] = [];
  let at = first.from;
  for (const p of periods) {
    for (; at < p.from; at += step)
      rows.push({ date: instant(at), value: null, exact: null, span: 1, period: null });
    const span = (p.to - p.from) / step;
    for (let n = 0; n < span; n++, at += step) rows.push(row(instant(at), p, n === 0, span));
  }
  return rows;
}

/**
 * A card's sparkline, drawn like the metric's chart: a point series one value
 * per point; a flow one value per step of its chart, each period's amount on
 * every step it covers (`flowBars`), so a long period is a plateau, not a
 * spike. A value that cannot be used and time no period covers are gaps (null).
 */
export function sparklineValues(series: Series): (number | null)[] {
  if (series.kind === "flow")
    return flowBars(series.points, formatPeriod).map((r) =>
      r.exact === null ? null : Number(r.exact),
    );
  return series.points.map(chartValue);
}
