/**
 * The feed as time series: one series per metric (and set of dimensions), one
 * point per snapshot date. It reads the items the store holds as effective
 * (verified, not in conflict, not replaced by a correction), so a chart shows
 * exactly what a consumer would use.
 */
import type { CadfItem, MethodologyFetch } from "@fairmint/cadf/consumer";
import { dateOf, describeMetric, dimensionsLabel } from "./format";
import type { ItemRecord } from "./session";

/** A stored record with its typed item. */
export type Point = ItemRecord & { readonly item: CadfItem };

export interface Series {
  /** The metric, then its dimensions when it has any. */
  readonly key: string;
  readonly name: string;
  readonly description: string | null;
  readonly unit: string;
  /** One point per date, oldest first. */
  readonly points: readonly Point[];
}

/** The metric, its dimensions and its unit: one chart never mixes units. */
export function seriesKey(item: CadfItem): string {
  const dims = dimensionsLabel(item.dimensions);
  return `${dims === "all" ? item.metric : `${item.metric} ${dims}`} [${item.unit}]`;
}

export function buildSeries(
  points: readonly Point[],
  methodologies: ReadonlyMap<string, MethodologyFetch>,
): Series[] {
  const groups = new Map<string, Map<string, Point>>();
  for (const point of points) {
    const key = seriesKey(point.item);
    const byDate = groups.get(key) ?? new Map<string, Point>();
    groups.set(key, byDate);
    // One value per date: a correction (it carries `replaces`) wins.
    const date = dateOf(point.item.as_of);
    if (!byDate.has(date) || point.item.replaces !== undefined) byDate.set(date, point);
  }
  const series = [...groups].map(([key, byDate]): Series & { name: string; order: number } => {
    const sorted = [...byDate.values()].sort((a, b) => (a.item.as_of < b.item.as_of ? -1 : 1));
    const first = (sorted[0] as Point).item;
    const fetched = methodologies.get(first.evidence.methodology);
    const methodology = fetched?.ok ? fetched.methodology : null;
    const info = describeMetric(first.metric, methodology);
    const dims = dimensionsLabel(first.dimensions);
    const order = methodology?.metrics.findIndex((m) => m.key === first.metric) ?? -1;
    return {
      key,
      name: dims === "all" ? info.name : `${info.name} (${dims})`,
      description: info.description,
      unit: first.unit,
      points: sorted,
      order: order === -1 ? Number.MAX_SAFE_INTEGER : order,
    };
  });
  // A metric served in more than one unit: its names say which.
  const names = series.map((s) => s.name);
  for (const s of series)
    if (names.filter((n) => n === s.name).length > 1) s.name = `${s.name} (${s.unit})`;
  // The methodology's order, then by key.
  return series
    .sort((a, b) => a.order - b.order || (a.key < b.key ? -1 : 1))
    .map(({ order: _, ...s }) => s);
}
