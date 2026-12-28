/**
 * Reading effective items as time series. A series is one asset's metric
 * with one set of dimensions in one unit (SPEC.md 3); each of its items is
 * the value at one `as_of`. A flow's amounts are read by period, never by
 * `as_of` (SPEC.md 9.6): `flowPeriods` and `sumFlow`.
 */
import { canonicalize } from "../core/canonical-json.js";
import { compareItemIds } from "../core/item.js";
import type { CadfItem, ValueItem } from "../core/types.js";
import { compareInstants } from "../internal/time.js";
import { decSum } from "../rules/decimal.js";
import { seriesKeyOf } from "../rules/engine.js";
import { isInstant } from "../rules/schedule.js";
import { parseRevision } from "../validate/checks.js";

/**
 * The series an item belongs to: metric, asset (id scheme, id and admin),
 * dimensions and unit, as one string. An id is only unique within its scheme.
 */
export function itemSeriesKey(item: CadfItem): string {
  return canonicalize([
    item.asset.id_scheme,
    item.asset.id,
    item.asset.admin ?? null,
    item.metric,
    item.dimensions,
    item.unit,
  ]);
}

function byAsOf(a: CadfItem, b: CadfItem): number {
  return (
    (a.as_of < b.as_of ? -1 : a.as_of > b.as_of ? 1 : 0) || compareItemIds(a.item_id, b.item_id)
  );
}

/** Compares the `released_at` of two items: negative when `a` was released first. */
function byReleasedAt(a: CadfItem, b: CadfItem): number {
  const x = a.release.released_at;
  const y = b.release.released_at;
  return compareInstants(x, y) ?? (x < y ? -1 : x > y ? 1 : 0);
}

/**
 * The items that state a value which still stands. It leaves out each
 * withdrawal and what it took back (SPEC.md 8): every item of the same series
 * and `value_as_of` released no later than it, the holds of later snapshots
 * included. `store.items()` has done this already.
 *
 * What a withdrawal took back stays so when a later correction gives the value
 * again. When `items` no longer holds such an earlier withdrawal, pass it in
 * `withdrawals`.
 */
export function withoutWithdrawn(
  items: readonly CadfItem[],
  withdrawals: readonly CadfItem[] = [],
): ValueItem[] {
  const isTakenBack = takenBackBy([...items, ...withdrawals]);
  return items.filter((i): i is ValueItem => i.value !== undefined && !isTakenBack(i));
}

/** Tells the values that a withdrawal among `items` took back. */
export function takenBackBy(items: readonly CadfItem[]): (item: CadfItem) => boolean {
  // One release of a series, whatever unit it was stated in.
  const releaseOf = (i: CadfItem) => `${seriesKeyOf(i)} ${i.release.value_as_of}`;
  const withdrawals = new Map<string, CadfItem>();
  for (const item of items) {
    if (item.withdrawn !== true) continue;
    const key = releaseOf(item);
    const other = withdrawals.get(key);
    if (!other || byReleasedAt(other, item) < 0) withdrawals.set(key, item);
  }
  return (item) => {
    if (item.value === undefined || withdrawals.size === 0) return false;
    const withdrawal = withdrawals.get(releaseOf(item));
    return withdrawal !== undefined && byReleasedAt(item, withdrawal) <= 0;
  };
}

/** Items grouped by `itemSeriesKey`, each series oldest `as_of` first. */
export function seriesOf<T extends CadfItem>(items: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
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
 * The latest value of each series, in `itemSeriesKey` order: the item with the
 * newest `value_as_of` at its latest `released_at` (SPEC.md 9.6), from the
 * newest snapshot that carries it. Pass effective items (`store.items()`), so
 * corrections are already applied. A snapshot newer than the item's may have
 * left the metric out, which says nothing about its value. A withdrawn value
 * is passed over for the one before it.
 */
export function latestBySeries(items: readonly CadfItem[]): ValueItem[] {
  return [...seriesOf(withoutWithdrawn(items))]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([, list]) => {
      const newest = list.reduce((a, b) => (b.release.value_as_of > a.release.value_as_of ? b : a))
        .release.value_as_of;
      const release = list.filter((i) => i.release.value_as_of === newest).sort(releasePick)[0];
      const same = list.filter(
        (i) =>
          i.release.value_as_of === newest &&
          i.release.released_at === release?.release.released_at &&
          i.value === release.value,
      );
      return same.at(-1) ?? [];
    });
}

/** A flow's amount over one period (SPEC.md 9.6). */
export interface FlowPeriod {
  /** Included. */
  readonly period_start: string;
  /** Excluded. */
  readonly period_end: string;
  /** The amount over `[period_start, period_end)`. */
  readonly value: string;
  /** The item the amount is read from: the latest revision held, or a hold that repeats it. */
  readonly item: ValueItem;
}

/**
 * Orders the items of one `value_as_of`, the one to read first: the latest
 * `released_at`. A correction is released after the item it replaces, and a
 * hold repeats the `released_at` of its release, so this is the latest revision
 * the reader holds, directly or through a hold. Ties carry the same amount:
 * the highest revision, then the earliest snapshot (the release itself).
 */
function releasePick(a: CadfItem, b: CadfItem): number {
  const released = byReleasedAt(b, a);
  if (released !== 0) return released;
  const revision =
    (parseRevision(b.item_id)?.revision ?? 1) - (parseRevision(a.item_id)?.revision ?? 1);
  return revision || a.as_of.localeCompare(b.as_of);
}

/**
 * One amount per distinct period of a flow series, oldest period first
 * (SPEC.md 9.6). Each period counts once, however many holds and corrections
 * repeat it, at the amount of its item with the latest `release.released_at`.
 * A withdrawn period is not in it: it has no stated amount.
 *
 * Pass the items of one series (`seriesOf`), every snapshot the reader holds
 * (`store.items()`). Throws when an item has no period (a point) or the items
 * belong to more than one series.
 */
export function flowPeriods(items: readonly CadfItem[]): FlowPeriod[] {
  const series = new Set(items.map(itemSeriesKey));
  if (series.size > 1) throw new Error("flowPeriods takes the items of one series");
  const byPeriod = new Map<string, ValueItem>();
  for (const item of items)
    if (item.period_start === undefined || item.period_end === undefined)
      throw new Error(`${item.item_id} has no period: ${item.metric} is not a flow`);
  for (const item of withoutWithdrawn(items)) {
    const key = `${item.period_start}/${item.period_end}`;
    const held = byPeriod.get(key);
    if (!held || releasePick(item, held) < 0) byPeriod.set(key, item);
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
 * periods in it (SPEC.md 9.6). `from` and `to` are UTC instants in whole
 * seconds, `YYYY-MM-DDTHH:MM:SSZ`.
 *
 * Throws when the range is empty, when either end falls inside
 * a period (periods are never split), when two periods overlap, or when no
 * period covers part of the range: that time is not yet released (or is before
 * the series starts), which is never zero.
 */
export function sumFlow(items: readonly CadfItem[], from: string, to: string): string {
  for (const edge of [from, to]) {
    if (!isInstant(edge)) throw new Error(`${edge} is not an instant (YYYY-MM-DDTHH:MM:SSZ)`);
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
