/**
 * Reading effective items as time series. A series is one asset's metric
 * with one set of dimensions in one unit (SPEC.md 3); each of its items is
 * the value at one `as_of`.
 */
import { canonicalize } from "../core/canonical-json.js";
import { compareItemIds } from "../core/item.js";
import type { CadfItem } from "../core/types.js";
import { compareInstants } from "../internal/time.js";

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
 * (`store.items()`), so corrections are already applied.
 */
export function latestBySeries(items: readonly CadfItem[]): CadfItem[] {
  return [...seriesOf(items)]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([, list]) => list.slice(-1));
}
