/**
 * The feed as time series: one series per metric (and set of dimensions), one
 * point per released value (`release.value_as_of`). Every stored record with a
 * readable item becomes a point, flagged `effective` when the store holds it as
 * usable (verified, not in conflict), so a chart shows a value that failed as a
 * gap instead of leaving it out. A value a usable correction replaced is left
 * out: the correction stands for it, at the correction's own date. A metric
 * whose unit changed (a new methodology version may retune one) is one series
 * per unit, so a chart never plots two units on one axis.
 */

import {
  type CadfItem,
  itemSeriesKey,
  type JsonObject,
  type MethodologyFetch,
} from "@fairmint/cadf/consumer";
import { canonicalize } from "@fairmint/cadf/core";
import { describeMetric, dimensionsLabel, humanizeKey } from "./format";
import { CHECK_NAMES, type ItemRecord } from "./session";

/** A stored record with its typed item, and whether a consumer may use its value. */
export type Point = ItemRecord & {
  readonly item: CadfItem;
  readonly effective: boolean;
  /** Every copy held under this `item_id`: one, or more when it is in conflict. */
  readonly copies: readonly JsonObject[];
};

export interface Series {
  /** `itemSeriesKey` in the series' unit: the asset, metric, dimensions and unit. */
  readonly key: string;
  readonly name: string;
  readonly description: string | null;
  readonly unit: string;
  /** One point per `value_as_of`, oldest first. */
  readonly points: readonly Point[];
}

/** The series key without the unit: one metric across every unit it was served in. */
function metricKey(item: CadfItem): string {
  return itemSeriesKey({ ...item, unit: "" });
}

/**
 * True when `a` corrects `b`: following `replaces` from `a` reaches `b`, or only
 * `a` is a correction. Item ids stay opaque (SPEC 3.1), so the order comes from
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
  const groups = new Map<string, { unit: string; byDate: Map<string, Point> }>();
  for (const record of records) {
    const item = record.verification.item;
    if (!item) continue;
    const point: Point = {
      ...record,
      item,
      effective: isEffective(record.raw),
      copies: copies.get(item.item_id) ?? [record.raw],
    };
    if (!point.effective && point.copies.length === 1 && corrected.has(item.item_id)) continue;
    const unit = unitOf(item, point.effective);
    const key = itemSeriesKey({ ...item, unit });
    const group = groups.get(key) ?? { unit, byDate: new Map<string, Point>() };
    groups.set(key, group);
    const { byDate } = group;
    const date = item.release.value_as_of;
    const held = byDate.get(date);
    if (!held || wins(point, held, replacesOf)) byDate.set(date, point);
  }
  // The methodology's metric order, then by key.
  const order = new Map<string, number>();
  const series = [...groups].map(([key, { unit, byDate }]) => {
    const points = [...byDate.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, p]) => p);
    // The name comes from a usable copy: a failed one may have been tampered with.
    const first = (points.find((p) => p.effective) ?? points[0]).item;
    const fetched = methodologies.get(first.evidence.methodology);
    const methodology = fetched?.ok ? fetched.methodology : null;
    const info = describeMetric(first.metric, methodology);
    const dims = dimensionsLabel(first.dimensions);
    const at = methodology?.metrics.findIndex((m) => m.key === first.metric) ?? -1;
    order.set(key, at === -1 ? Number.MAX_SAFE_INTEGER : at);
    const named = (name: string) => (dims === "all" ? name : `${name} (${dims})`);
    return {
      key,
      metric: first.metric,
      fallbackName: named(humanizeKey(first.metric)),
      name: named(info.name),
      description: info.description,
      unit,
      points,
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
