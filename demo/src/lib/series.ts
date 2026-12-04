/**
 * The feed as time series: one series per metric (and set of dimensions), one
 * point per released value (`release.value_as_of`). Every stored record with a
 * readable item becomes a point, flagged `effective` when the store holds it as
 * usable (verified, not in conflict, not replaced by a correction), so a chart
 * shows a value that failed as a gap instead of leaving it out.
 */
import type { CadfItem, MethodologyFetch } from "@fairmint/cadf/consumer";
import { describeMetric, dimensionsLabel } from "./format";
import type { ItemRecord } from "./session";

/** A stored record with its typed item, and whether a consumer may use its value. */
export type Point = ItemRecord & { readonly item: CadfItem; readonly effective: boolean };

export interface Series {
  /** The metric, then its dimensions when it has any. */
  readonly key: string;
  readonly name: string;
  readonly description: string | null;
  readonly unit: string;
  /** One point per `value_as_of`, oldest first. */
  readonly points: readonly Point[];
}

function seriesKey(item: CadfItem): string {
  const dims = dimensionsLabel(item.dimensions);
  return dims === "all" ? item.metric : `${item.metric} ${dims}`;
}

/** True when `a` should stand for its date instead of `b`: a usable value first, then the newer snapshot. */
function wins(a: Point, b: Point): boolean {
  if (a.effective !== b.effective) return a.effective;
  return a.item.as_of > b.item.as_of;
}

export function buildSeries(
  records: readonly ItemRecord[],
  effectiveIds: ReadonlySet<string>,
  methodologies: ReadonlyMap<string, MethodologyFetch>,
): Series[] {
  const groups = new Map<string, Map<string, Point>>();
  for (const record of records) {
    const item = record.verification.item;
    if (!item) continue;
    const point: Point = {
      ...record,
      item,
      effective: record.outcome === "added" && effectiveIds.has(item.item_id),
    };
    const key = seriesKey(item);
    const byDate = groups.get(key) ?? new Map<string, Point>();
    groups.set(key, byDate);
    const date = item.release.value_as_of;
    const held = byDate.get(date);
    if (!held || wins(point, held)) byDate.set(date, point);
  }
  // The methodology's metric order, then by key.
  const order = new Map<string, number>();
  const series = [...groups].map(([key, byDate]): Series => {
    const points = [...byDate.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, p]) => p);
    const first = points[0].item;
    const fetched = methodologies.get(first.evidence.methodology);
    const methodology = fetched?.ok ? fetched.methodology : null;
    const info = describeMetric(first.metric, methodology);
    const dims = dimensionsLabel(first.dimensions);
    const at = methodology?.metrics.findIndex((m) => m.key === first.metric) ?? -1;
    order.set(key, at === -1 ? Number.MAX_SAFE_INTEGER : at);
    return {
      key,
      name: dims === "all" ? info.name : `${info.name} (${dims})`,
      description: info.description,
      unit: first.unit,
      points,
    };
  });
  const rank = (s: Series) => order.get(s.key) ?? Number.MAX_SAFE_INTEGER;
  return series.sort((a, b) => rank(a) - rank(b) || (a.key < b.key ? -1 : 1));
}
