/** Items as an aligned text table, for a terminal. */
import type { CadfItem } from "../core/types.js";

interface Column {
  readonly title: string;
  readonly of: (item: CadfItem) => string;
  /** Left out when it says nothing: one asset, no dimensions, no flows. */
  readonly when?: (items: readonly CadfItem[]) => boolean;
}

/** UTC midnights read better as dates. */
const day = (instant: string): string => instant.replace(/T00:00:00Z$/, "");

const COLUMNS: readonly Column[] = [
  {
    title: "asset",
    of: (i) => i.asset.id,
    when: (items) => new Set(items.map((i) => i.asset.id)).size > 1,
  },
  { title: "metric", of: (i) => i.metric },
  {
    title: "dimensions",
    of: (i) =>
      Object.entries(i.dimensions)
        .map(([k, v]) => `${k}=${v}`)
        .join(","),
    when: (items) => items.some((i) => Object.keys(i.dimensions).length > 0),
  },
  { title: "value", of: (i) => i.value },
  { title: "unit", of: (i) => i.unit },
  {
    title: "period",
    of: (i) =>
      i.period_start && i.period_end ? `${day(i.period_start)}/${day(i.period_end)}` : "",
    when: (items) => items.some((i) => i.period_start !== undefined),
  },
  { title: "as_of", of: (i) => i.as_of },
  { title: "value_as_of", of: (i) => i.release.value_as_of },
];

/** Control characters shown as `?`: a feed's text must not steer the terminal it is printed on. */
function printable(text: string): string {
  return text.replace(/\p{Cc}|\p{Cf}/gu, "?");
}

/** The items one per line under a header. A flow's value is the amount over its period. */
export function itemTable(items: readonly CadfItem[]): string {
  const columns = COLUMNS.filter((c) => c.when?.(items) ?? true);
  const rows = [
    columns.map((c) => c.title),
    ...items.map((i) => columns.map((c) => printable(c.of(i)))),
  ];
  const widths = columns.map((_, n) => rows.reduce((w, r) => Math.max(w, (r[n] ?? "").length), 0));
  return rows
    .map(
      (r) =>
        `${r
          .map((cell, n) => cell.padEnd(widths[n] ?? 0))
          .join("  ")
          .trimEnd()}\n`,
    )
    .join("");
}
