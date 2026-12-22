/**
 * Strict UTC date and time checks and comparisons: for values that arrive
 * in requests (an archive date, a cursor's fields) and for the timestamps of
 * items and keys, which carry up to nanoseconds that `Date.parse` drops.
 */

/** True for a `YYYY-MM-DD` that names a real calendar date. */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** True for an RFC 3339 UTC time whose date and clock fields are all in range. */
export function isUtcTimestamp(value: string): boolean {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/.exec(value);
  if (!m?.[1] || !isCalendarDate(m[1])) return false;
  return Number(m[2]) <= 23 && Number(m[3]) <= 59 && Number(m[4]) <= 59;
}

/**
 * Chronological order of two UTC timestamps in the `YYYY-MM-DDTHH:MM:SS[.f]Z`
 * form `isUtcTimestamp` accepts: negative, zero or positive. Fractional digits
 * compare at full precision (no rounding to milliseconds), and an absent
 * fraction or trailing fractional zeros name the same instant, so
 * `…:00Z`, `…:00.0Z` and `…:00.000000Z` are equal and `…:00.5Z` is after `…:00Z`.
 * Plain string order is wrong here: `.` sorts before `Z`.
 */
export function compareUtcTimestamps(a: string, b: string): number {
  const [aSeconds, aFraction] = splitTimestamp(a);
  const [bSeconds, bFraction] = splitTimestamp(b);
  if (aSeconds !== bSeconds) return aSeconds < bSeconds ? -1 : 1;
  const width = Math.max(aFraction.length, bFraction.length);
  const af = aFraction.padEnd(width, "0");
  const bf = bFraction.padEnd(width, "0");
  return af < bf ? -1 : af > bf ? 1 : 0;
}

/** Whole-second part and fractional digits (without trailing zeros). */
function splitTimestamp(value: string): [string, string] {
  const body = value.endsWith("Z") ? value.slice(0, -1) : value;
  const dot = body.indexOf(".");
  if (dot === -1) return [body, ""];
  return [body.slice(0, dot), body.slice(dot + 1).replace(/0+$/, "")];
}

/**
 * Chronological order of two RFC 3339 times with any offset (`Z` or
 * `±HH:MM`), at full fractional precision: negative, zero or positive, or
 * null when either is not an RFC 3339 time. `Date.parse` alone would round
 * both to milliseconds, so times a microsecond apart would compare equal.
 */
export function compareInstants(a: string, b: string): number | null {
  const x = instantOf(a);
  const y = instantOf(b);
  if (!x || !y) return null;
  if (x.seconds !== y.seconds) return x.seconds < y.seconds ? -1 : 1;
  const width = Math.max(x.fraction.length, y.fraction.length);
  const af = x.fraction.padEnd(width, "0");
  const bf = y.fraction.padEnd(width, "0");
  return af < bf ? -1 : af > bf ? 1 : 0;
}

/** True when two RFC 3339 times name the same instant, at full precision. */
export function sameInstant(a: string, b: string): boolean {
  return compareInstants(a, b) === 0;
}

/** Epoch milliseconds of the whole second, and the fractional digits without trailing zeros. */
function instantOf(value: string): { seconds: number; fraction: string } | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/i.exec(value);
  if (!m?.[1] || !m[3] || !isUtcTimestamp(`${m[1].toUpperCase()}Z`)) return null;
  const seconds = Date.parse(`${m[1]}${m[3].toUpperCase()}`);
  if (Number.isNaN(seconds)) return null;
  return { seconds, fraction: (m[2] ?? "").replace(/0+$/, "") };
}

/**
 * The same instant as `YYYY-MM-DDTHH:MM:SS[.f]Z`, keeping every fractional
 * digit; null when the value is not an RFC 3339 time.
 */
export function toUtcTimestamp(value: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.exec(value);
  const instant = instantOf(value);
  if (!m || !instant) return null;
  return `${new Date(instant.seconds).toISOString().slice(0, 19)}${m[2] ?? ""}Z`;
}

/** RFC 3339 UTC, whole seconds (`2026-12-02T00:31:04Z`): the time cut, not rounded. */
export function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.[0-9]{3}Z$/, "Z");
}
