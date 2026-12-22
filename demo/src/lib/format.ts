/**
 * Display helpers for served items. They read only what the item itself
 * carries (its value, unit, `release` and `privacy.suppression`), so they
 * show exactly what a public consumer sees.
 */
import type { CadfItem, MethodologyFetch } from "@fairmint/cadf/consumer";

type Methodology = Extract<MethodologyFetch, { ok: true }>["methodology"];

function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** A CADF decimal string, formatted exactly (no float rounding), with its unit. */
export function formatValue(value: string, unit: string): string {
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

/**
 * A flow period `[start, end)` (SPEC 3.3) by the days it covers: `Dec 9, 2026`
 * for one day, `Oct 1 – Dec 31, 2026` for several. The last day is the day
 * before `end`. Anything that is not a period boundary is shown unchanged.
 */
export function formatPeriod(start: string, end: string): string {
  const first = utcDay(start);
  const after = utcDay(end);
  if (!first || !after) return `${start} – ${end}`;
  const last = new Date(after.getTime() - 86_400_000);
  if (last.getTime() <= first.getTime()) return DATE.format(first);
  const from =
    first.getUTCFullYear() === last.getUTCFullYear() ? DAY.format(first) : DATE.format(first);
  return `${from} – ${DATE.format(last)}`;
}

/**
 * The date a value is for, in words: a flow's period (SPEC 9.6), or a point's
 * `release.value_as_of`.
 */
export function valueDate(item: CadfItem): string {
  return item.period_start !== undefined && item.period_end !== undefined
    ? formatPeriod(item.period_start, item.period_end)
    : formatDate(item.release.value_as_of);
}

/** A number for a chart axis: `1.2K`, `$3.4M`. */
export function compactValue(n: number, unit: string): string {
  const number = COMPACT.format(n);
  return unit === "usd" ? `$${number}` : number;
}

/** The UTC date of an RFC 3339 timestamp. */
export function dateOf(timestamp: string): string {
  return timestamp.slice(0, 10);
}

/** `date` plus `days`, or null when either is not a usable date (an invalid date, an extreme lag). */
function addDays(date: string, days: number): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isSafeInteger(days)) return null;
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) return null;
  d.setUTCDate(d.getUTCDate() + days);
  if (Number.isNaN(d.getTime())) return null;
  const out = d.toISOString();
  return /^\d{4}-/.test(out) ? out.slice(0, 10) : null;
}

/** `N` from a `lag_days-N` part of `privacy.suppression` (SPEC 4.3); 0 without one. */
export function lagDaysOf(suppression: string): number {
  const m = /(?:^|; )lag_days-(\d+)(?:;|$)/.exec(suppression);
  return m ? Number(m[1]) : 0;
}

export interface HeldState {
  /**
   * True when the item repeats an earlier release (SPEC 4.2); null when that
   * cannot be computed (an invalid `as_of` or an out-of-range lag).
   */
  readonly held: boolean | null;
  /** Why, in words, from the served `release` and `privacy.suppression`; null when released. */
  readonly reason: string | null;
  /** `release.next_release_not_before`, or a note when it is null. */
  readonly nextRelease: string;
}

/** `N` from a `min_contributors-N` part of `privacy.suppression` (SPEC 4.3); null without one. */
export function minContributorsOf(suppression: string): number | null {
  const m = /(?:^|; )min_contributors-(\d+)(?:;|$)/.exec(suppression);
  return m ? Number(m[1]) : null;
}

/** True when `quarter_start` releases on snapshot day `date`: a quarter's last day (SPEC 4.3). */
function quarterEnd(date: string): boolean {
  return /-(03-31|06-30|09-30|12-31)$/.test(date);
}

/**
 * SPEC 4.2 and 4.4: on a day the rule does not release, the item repeats the
 * last released value with its old `value_as_of`. A release on snapshot day D
 * with a lag of N days has `value_as_of` D - N, so an older one is held, and
 * so is a newer one (a raised lag: nothing after it is releasable yet), and
 * so is a flow whose `released_at` comes before this snapshot's cutoff (a lag
 * raised by exactly the time since its last release). The
 * reason is the one the item's own `release` and `privacy.suppression` give:
 * a freeze, a schedule that does not release on D, a flow's `min_contributors`
 * gate, or a raised lag. `series` is the series' items: for a flow released
 * for this snapshot's value date, only an earlier snapshot carrying the same
 * period tells a hold from a release; without it that state is unknown.
 */
export function heldState(item: CadfItem, series?: readonly CadfItem[]): HeldState {
  const suppression = item.privacy.suppression;
  const lag = lagDaysOf(suppression);
  const snapshot = dateOf(item.as_of);
  const releasedFor = addDays(snapshot, -lag);
  const nextRelease = item.release.next_release_not_before ?? "not scheduled (frozen)";
  if (releasedFor === null)
    return {
      held: null,
      reason: `Whether it is held cannot be computed from as_of ${item.as_of} and ${suppression}`,
      nextRelease,
    };
  const valueAsOf = item.release.value_as_of;
  const flow = item.period_start !== undefined && item.period_end !== undefined;
  // A flow whose lag was raised by exactly the time since its last release
  // has E equal to P (SPEC 4.4): the hold repeats a value_as_of that matches
  // this snapshot's value date. A release on this snapshot is decided once the
  // day has ended, so a released_at before the cutoff is an earlier one; a later
  // released_at proves nothing (a catch-up run publishes late), so an earlier
  // snapshot of the series carrying the same period decides it.
  if (flow && valueAsOf === releasedFor) {
    const cutoff = `${addDays(snapshot, 1)}T00:00:00Z`;
    const early = Date.parse(item.release.released_at) < Date.parse(cutoff);
    const seenBefore = series?.some(
      (other) =>
        other.metric === item.metric &&
        dimensionsLabel(other.dimensions) === dimensionsLabel(item.dimensions) &&
        Date.parse(other.as_of) < Date.parse(item.as_of) &&
        other.period_start === item.period_start &&
        other.period_end === item.period_end,
    );
    if (!early && !seenBefore) {
      if (series === undefined)
        return {
          held: null,
          reason: "Whether this period is new or repeated needs the series' earlier snapshots",
          nextRelease,
        };
      return { held: false, reason: null, nextRelease };
    }
  } else if (valueAsOf === releasedFor) return { held: false, reason: null, nextRelease };
  const since = formatDate(valueAsOf);
  const gate = minContributorsOf(suppression);
  const reason =
    valueAsOf >= releasedFor
      ? `Held at the value as of ${since}: a lag of ${plural(lag, "day")} puts this snapshot's value date at ${formatDate(releasedFor)}, which that value already covers`
      : /(?:^|; )freeze(?:;|$)/.test(suppression)
        ? `Frozen by the publisher at the value as of ${since}`
        : item.release.schedule === "quarter_start" && !quarterEnd(snapshot)
          ? `Released once a quarter; the value as of ${since} is repeated until the next release`
          : flow && gate !== null
            ? `Held by its minimum of ${plural(gate, "contributor")}: a period is released only when at least ${gate} have a non-zero amount in it. Not released since ${since}`
            : `Not released since ${since} (release rule: ${suppression})`;
  return { held: true, reason, nextRelease };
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
 * is the description.
 */
export function describeMetric(metric: string, methodology: Methodology | null): MetricInfo {
  const description = methodology?.metrics.find((m) => m.key === metric)?.description ?? null;
  const lead = description ? /^([^:.]{3,48}):\s+/.exec(description) : null;
  if (!description || !lead?.[1]) return { name: humanizeKey(metric), description };
  return { name: lead[1], description: capitalize(description.slice(lead[0].length)) || null };
}

/** `key=value` pairs sorted by key, or `all` (the item id's `<dims>`, SPEC 3.1). */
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
