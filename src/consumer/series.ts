/**
 * Reading effective items as time series. A series is one asset's metric
 * with one set of dimensions in one unit (SPEC.md 3); each of its items is
 * the value at one `as_of`. A flow's amounts are read by period, never by
 * `as_of` (SPEC.md 9.6): `flowPeriods` and `sumFlow`.
 */
import { canonicalize } from "../core/canonical-json.js";
import { compareItemIds } from "../core/item.js";
import { type CadfItem, PERIOD_BOUNDARY_RE } from "../core/types.js";
import { compareInstants, isCalendarDate } from "../internal/time.js";
import { decSum } from "../rules/decimal.js";
import { parseRevision } from "../validate/checks.js";

/**
 * The series an item belongs to: asset (id scheme and id), metric, dimensions
 * and unit, as one string. An id is only unique within its scheme.
 */
export function itemSeriesKey(item: CadfItem): string {
  return canonicalize([
    item.asset.id_scheme,
    item.asset.id,
    item.metric,
    item.dimensions,
    item.unit,
  ]);
}

function byAsOf(a: CadfItem, b: CadfItem): number {
  return (
    (compareInstants(a.as_of, b.as_of) ?? Date.parse(a.as_of) - Date.parse(b.as_of)) ||
    compareItemIds(a.item_id, b.item_id)
  );
}

/** Items grouped by `itemSeriesKey`, each series oldest `as_of` first. */
export function seriesOf(items: readonly CadfItem[]): Map<string, CadfItem[]> {
  const out = new Map<string, CadfItem[]>();
  for (const item of items) {
    const key = itemSeriesKey(item);
    const list = out.get(key);
    if (list) list.push(item);
    else out.set(key, [item]);
  }
  for (const list of out.values()) list.sort(byAsOf);
  return out;
}

/**
 * The newest item of each series, in `itemSeriesKey` order. Pass effective items
 * (`store.items()`), so corrections are already applied. A point's is the item
 * with the newest `as_of`. A flow's is its newest period at the latest
 * `released_at` (SPEC.md 9.6): a hold published before a correction of its
 * period has a newer `as_of` but repeats the replaced value. Among items that
 * carry that same release (the release and its holds), the newest snapshot.
 */
export function latestBySeries(items: readonly CadfItem[]): CadfItem[] {
  return [...seriesOf(items)]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([, list]) => {
      const newest = list.at(-1);
      if (newest?.period_start === undefined || newest.period_end === undefined) {
        return newest ? [newest] : [];
      }
      const flows = list.filter((i) => i.period_start !== undefined && i.period_end !== undefined);
      const chosen = flowPeriods(flows).at(-1)?.item ?? newest;
      const same = flows.filter(
        (i) =>
          i.period_start === chosen.period_start &&
          i.period_end === chosen.period_end &&
          i.value === chosen.value &&
          i.release.released_at === chosen.release.released_at &&
          i.release.value_as_of === chosen.release.value_as_of,
      );
      return [same.at(-1) ?? chosen];
    });
}

/** A flow's amount over one period (SPEC.md 9.6). */
export interface FlowPeriod {
  /** Included, UTC midnight. */
  readonly period_start: string;
  /** Excluded, UTC midnight. */
  readonly period_end: string;
  /** The amount over `[period_start, period_end)`. */
  readonly value: string;
  /** The item the amount is read from: the latest revision held, or a hold that repeats it. */
  readonly item: CadfItem;
}

/**
 * The item that carries a period's amount first: the latest `released_at`.
 * A correction is released after the item it replaces, and a hold repeats
 * the `released_at` of the revision it repeats, so this is the latest
 * revision the reader holds, whether it holds the revision itself or only a
 * hold of it. Ties (a release and its holds) carry the same amount; the
 * highest revision, then the earliest snapshot (the release itself), breaks
 * them.
 */
function periodPick(a: CadfItem, b: CadfItem): number {
  const x = a.release.released_at;
  const y = b.release.released_at;
  const released = compareInstants(y, x) ?? (x < y ? 1 : x > y ? -1 : 0);
  if (released !== 0) return released;
  const revision =
    (parseRevision(b.item_id)?.revision ?? 1) - (parseRevision(a.item_id)?.revision ?? 1);
  return revision || a.as_of.slice(0, 10).localeCompare(b.as_of.slice(0, 10));
}

/**
 * One amount per distinct period of a flow series, oldest period first
 * (SPEC.md 9.6). Holds repeat a period under new item ids, and corrections
 * publish new revisions of it; each period counts once, at the amount of its
 * item with the latest `release.released_at` (its latest revision the reader
 * holds, directly or through a hold).
 *
 * Pass the items of one series (`seriesOf`), every snapshot the reader holds
 * (`store.items()`). Throws when an item has no period (a point) or the items
 * belong to more than one series.
 */
export function flowPeriods(items: readonly CadfItem[]): FlowPeriod[] {
  const series = new Set(items.map(itemSeriesKey));
  if (series.size > 1) throw new Error("flowPeriods takes the items of one series");
  const byPeriod = new Map<string, CadfItem>();
  for (const item of items) {
    const { period_start: start, period_end: end } = item;
    if (start === undefined || end === undefined) {
      throw new Error(`${item.item_id} has no period: ${item.metric} is not a flow`);
    }
    const key = `${start}/${end}`;
    const held = byPeriod.get(key);
    if (!held || periodPick(item, held) < 0) byPeriod.set(key, item);
  }
  return [...byPeriod.values()]
    .map((item) => ({
      period_start: item.period_start as string,
      period_end: item.period_end as string,
      value: item.value,
      item,
    }))
    .sort(
      (a, b) =>
        a.period_start.localeCompare(b.period_start) || a.period_end.localeCompare(b.period_end),
    );
}

/**
 * The amount of a flow series over `[from, to)`: the sum of the distinct
 * periods in it (SPEC.md 9.6). `from` and `to` are period boundaries,
 * `YYYY-MM-DDT00:00:00Z`.
 *
 * Throws when the range is not on the grid or is empty, when either end falls
 * inside a period (periods are never split), when two periods overlap, or when
 * part of the range is covered by no period: that time is not yet released
 * (or is before the series starts), which is never zero.
 */
export function sumFlow(items: readonly CadfItem[], from: string, to: string): string {
  for (const edge of [from, to]) {
    if (!PERIOD_BOUNDARY_RE.test(edge) || !isCalendarDate(edge.slice(0, 10))) {
      throw new Error(`${edge} is not a period boundary (YYYY-MM-DDT00:00:00Z)`);
    }
  }
  if (from >= to) throw new Error(`range ${from}/${to} is empty or reversed`);
  const values: string[] = [];
  let cursor = from;
  for (const p of flowPeriods(items)) {
    if (p.period_end <= from || p.period_start >= to) continue;
    if (p.period_start < from || p.period_end > to) {
      throw new Error(`range ${from}/${to} splits the period ${p.period_start}/${p.period_end}`);
    }
    if (p.period_start < cursor) {
      throw new Error(`period ${p.period_start}/${p.period_end} overlaps one before it`);
    }
    if (p.period_start > cursor)
      throw new Error(`${cursor}/${p.period_start} has no released period`);
    values.push(p.value);
    cursor = p.period_end;
  }
  if (cursor < to) throw new Error(`${cursor}/${to} has no released period`);
  return decSum(values);
}
