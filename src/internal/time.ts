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
 * True when two RFC 3339 times name the same instant: at full precision for
 * the UTC form, else by `Date.parse` (false when either does not parse).
 */
export function sameInstant(a: string, b: string): boolean {
  if (isUtcTimestamp(a) && isUtcTimestamp(b)) return compareUtcTimestamps(a, b) === 0;
  const x = Date.parse(a);
  return !Number.isNaN(x) && x === Date.parse(b);
}
