/**
 * Strict UTC date and time checks for values that arrive in requests (an
 * archive date, a cursor's fields) before a reader sees them.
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
