/**
 * Display helpers for served items. They read only what the item itself
 * carries (its value, unit, `release` and `privacy.suppression`), so they
 * show exactly what a public consumer sees.
 */
import type { CadfItem, MethodologyFetch } from "@fairmint/cadf/consumer";
import { assetText } from "@fairmint/cadf/core";

type Methodology = Extract<MethodologyFetch, { ok: true }>["methodology"];

function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** A CADF decimal string, formatted exactly (no float rounding), with its unit. */
export function formatValue(value: string | undefined, unit: string): string {
  // Only a withdrawal gives no value (SPEC 8).
  if (value === undefined) return "Withdrawn";
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (!m) return `${value} ${unit}`;
  const [, sign = "", whole = "0", fraction] = m;
  const number = `${groupThousands(whole)}${fraction ? `.${fraction}` : ""}`;
  switch (unit) {
    case "usd":
      return `${sign}$${number}`;
    case "count":
      return `${sign}${number}`;
    default:
      return `${sign}${number} ${unit}`;
  }
}

const DATE = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const COMPACT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** The UTC day of a `YYYY-MM-DD` date or a timestamp, or null when it is not a real day. */
function utcDay(date: string): Date | null {
  const day = date.slice(0, 10);
  const d = new Date(`${day}T00:00:00Z`);
  // Date rolls 2026-02-31 over to March 3: keep only days that round-trip.
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day ? d : null;
}

/** A `YYYY-MM-DD` date (or a timestamp's date) as `Dec 3, 2026`; anything else unchanged. */
export function formatDate(date: string): string {
  const d = utcDay(date);
  return d ? DATE.format(d) : date;
}

/** An RFC 3339 UTC timestamp as `Dec 4, 2026, 00:30 UTC`; anything else unchanged. */
export function formatTimestamp(timestamp: string): string {
  const m = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})/.exec(timestamp);
  return m ? `${formatDate(timestamp)}, ${m[1]} UTC` : timestamp;
}

/** A date as a short chart label, `Dec 3`; anything else unchanged. */
export function formatDay(date: string): string {
  const d = utcDay(date);
  return d ? DAY.format(d) : date;
}

/** True when an instant is a midnight UTC, the end of a whole day. */
function midnight(instant: string): boolean {
  return /T00:00:00Z$/.test(instant) && utcDay(instant) !== null;
}

function dayBefore(date: Date): Date {
  return new Date(date.getTime() - 86_400_000);
}

/**
 * The instant a value describes, as a reader says it. The instant is exclusive
 * (SPEC 2), so a midnight is the day that ended there: `2027-01-01T00:00:00Z`
 * is `Dec 31, 2026`. Any other instant is shown with its time.
 */
export function formatValueInstant(instant: string): string {
  const d = midnight(instant) ? utcDay(instant) : null;
  return d ? DATE.format(dayBefore(d)) : formatTimestamp(instant);
}

/** `formatValueInstant` as a short chart label: `Dec 31`, or `Dec 31, 14:00`. */
export function formatValueTick(instant: string): string {
  const d = midnight(instant) ? utcDay(instant) : null;
  return d ? DAY.format(dayBefore(d)) : formatStartTick(instant);
}

/** The start of a period as a short chart label: `Dec 31`, or `Dec 31, 14:00`. */
export function formatStartTick(instant: string): string {
  const time = midnight(instant) ? undefined : /T(\d{2}:\d{2})/.exec(instant)?.[1];
  return time ? `${formatDay(instant)}, ${time}` : formatDay(instant);
}

/**
 * A flow period `[start, end)` (SPEC 3.3). Whole days are named by the days
 * covered: `Dec 9, 2026` for one, `Oct 1 – Dec 31, 2026` for several. Any
 * other period is shown with its times.
 */
export function formatPeriod(start: string, end: string): string {
  const first = utcDay(start);
  const after = utcDay(end);
  if (!first || !after) return `${start} – ${end}`;
  if (!midnight(start) || !midnight(end)) {
    const sameDay = first.getTime() === after.getTime();
    const from = formatTimestamp(start).replace(/ UTC$/, "");
    return `${from} – ${sameDay ? `${end.slice(11, 16)} UTC` : formatTimestamp(end)}`;
  }
  const last = dayBefore(after);
  if (last.getTime() <= first.getTime()) return DATE.format(first);
  const from =
    first.getUTCFullYear() === last.getUTCFullYear() ? DAY.format(first) : DATE.format(first);
  return `${from} – ${DATE.format(last)}`;
}

/**
 * What a value is for, in words: a flow's period (SPEC 9.6), or a point's
 * `release.value_as_of`.
 */
export function valueDate(item: CadfItem): string {
  return item.period_start !== undefined && item.period_end !== undefined
    ? formatPeriod(item.period_start, item.period_end)
    : formatValueInstant(item.release.value_as_of);
}

/** A number for a chart axis: `1.2K`, `$3.4M`. */
export function compactValue(n: number, unit: string): string {
  const number = COMPACT.format(n);
  return unit === "usd" ? `$${number}` : number;
}

export interface HeldState {
  /** True when the item repeats an earlier release (SPEC 4.2). */
  readonly held: boolean;
  /** Why, in words; null when the item is a release. */
  readonly reason: string | null;
  /** `release.next_release_not_before` in words, or that the publisher gives none. */
  readonly nextRelease: string;
}

/**
 * SPEC 4.2: a held item repeats its last release, `value_as_of` and
 * `released_at` included. So it is held when it was released before this
 * snapshot's instant, or when an earlier snapshot in `series` carries the same
 * release (a publisher that catches up releases several snapshots late).
 */
export function heldState(item: CadfItem, series: readonly CadfItem[] = []): HeldState {
  const { value_as_of, released_at, next_release_not_before: next } = item.release;
  const asOf = Date.parse(item.as_of);
  const held =
    Date.parse(released_at) < asOf ||
    series.some(
      (other) =>
        Date.parse(other.as_of) < asOf &&
        other.release.value_as_of === value_as_of &&
        other.release.released_at === released_at,
    );
  return {
    held,
    reason: held
      ? `The publisher has released nothing newer: this repeats the value of ${formatTimestamp(released_at)}`
      : null,
    nextRelease:
      next === undefined
        ? "Not stated"
        : `Not before ${midnight(next) ? formatDate(next) : formatTimestamp(next)}`,
  };
}

export interface MetricInfo {
  readonly name: string;
  readonly description: string | null;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * A metric key in words, without the unit its value already shows, for a
 * metric whose methodology gives no name of its own: `example.com/companies_onboarded_count` as `Companies onboarded`.
 */
export function humanizeKey(metric: string): string {
  const name = metric
    .slice(metric.indexOf("/") + 1)
    .replace(/_(count|usd)$/, "")
    .replace(/_/g, " ");
  return capitalize(name);
}

/**
 * A metric's readable name and description from the methodology the item
 * cites. A description that opens with `Name: ` gives the name, and the rest
 * is the description. One key can have an entry per asset and per dimension
 * value (SPEC 3.5): `series` picks the item's own, and without it the first
 * entry of the key answers.
 */
export function describeMetric(
  metric: string,
  methodology: Methodology | null,
  series?: Pick<CadfItem, "asset" | "dimensions">,
): MetricInfo {
  const entries = methodology?.metrics.filter((m) => m.key === metric) ?? [];
  const own = series && entries.find((m) => m.asset && sameSeries(m, series));
  const description = (own ?? entries[0])?.description ?? null;
  const lead = description ? /^([^:.]{3,48}):\s+/.exec(description) : null;
  if (!description || !lead?.[1]) return { name: humanizeKey(metric), description };
  return { name: lead[1], description: capitalize(description.slice(lead[0].length)) || null };
}

function sameSeries(
  entry: Pick<CadfItem, "asset"> & { dimensions?: Readonly<Record<string, string>> },
  item: Pick<CadfItem, "asset" | "dimensions">,
): boolean {
  return (
    assetText(entry.asset) === assetText(item.asset) &&
    dimensionsLabel(entry.dimensions ?? {}) === dimensionsLabel(item.dimensions)
  );
}

/** What a reader calls the asset: its symbol, else its name, else its id. */
export function assetLabel(asset: CadfItem["asset"]): string {
  return asset.symbol ?? asset.name ?? asset.id;
}

/** `key=value` pairs sorted by key, or `all` (the item id's `<dims>`, SPEC 3.6). */
export function dimensionsLabel(dimensions: Readonly<Record<string, string>>): string {
  const keys = Object.keys(dimensions).sort();
  return keys.length === 0 ? "all" : keys.map((k) => `${k}=${dimensions[k] ?? ""}`).join(",");
}

/** A long id or hash with its middle elided. */
export function shorten(value: string, keep = 10): string {
  return value.length <= keep * 2 + 1 ? value : `${value.slice(0, keep)}…${value.slice(-keep)}`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
