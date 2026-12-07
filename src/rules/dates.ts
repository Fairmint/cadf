/**
 * UTC calendar helpers for snapshot dates (`YYYY-MM-DD`) and release schedules.
 */
import { DATE_RE } from "../core/types.js";
import type { Schedule } from "../publisher/types.js";

const DAY_MS = 86_400_000;

function toEpochDay(date: string): number {
  if (!DATE_RE.test(date)) throw new Error(`not a date: ${date}`);
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== date) {
    throw new Error(`not a calendar date: ${date}`);
  }
  return ms / DAY_MS;
}

function fromEpochDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return fromEpochDay(toEpochDay(date) + days);
}

/** Whole days from `a` to `b` (positive when `b` is later). */
export function daysBetween(a: string, b: string): number {
  return toEpochDay(b) - toEpochDay(a);
}

/** The snapshot's `as_of`: the end of day D, `D T23:59:59Z`. */
export function snapshotAsOf(date: string): string {
  toEpochDay(date);
  return `${date}T23:59:59Z`;
}

/** The exclusive cutoff of a day's data: the start of D+1. */
export function dayCutoff(date: string): Date {
  return new Date((toEpochDay(date) + 1) * DAY_MS);
}

/** The UTC date a cutoff closes (the day before the cutoff instant's date, for midnight cutoffs). */
export function dateOfCutoff(cutoff: string | Date): string {
  const ms = typeof cutoff === "string" ? Date.parse(cutoff) : cutoff.getTime();
  if (Number.isNaN(ms)) throw new Error(`not a cutoff time: ${String(cutoff)}`);
  return fromEpochDay(Math.ceil(ms / DAY_MS) - 1);
}

/** True for the last day of a calendar quarter: 31 Mar, 30 Jun, 30 Sep, 31 Dec. */
export function isQuarterEnd(date: string): boolean {
  toEpochDay(date);
  const md = date.slice(5);
  return md === "03-31" || md === "06-30" || md === "09-30" || md === "12-31";
}

/** True when the schedule allows a release in the snapshot for `date`. */
export function isReleaseDay(schedule: Schedule, date: string): boolean {
  switch (schedule) {
    case "daily":
      return true;
    case "quarter_start":
      return isQuarterEnd(date);
    default: {
      const never: never = schedule;
      throw new Error(`unknown schedule ${String(never)}`);
    }
  }
}

/** The first snapshot date after `date` on which the schedule allows a release. */
export function nextReleaseDate(schedule: Schedule, date: string): string {
  switch (schedule) {
    case "daily":
      return addDays(date, 1);
    case "quarter_start": {
      const y = Number(date.slice(0, 4));
      const ends = [`${y}-03-31`, `${y}-06-30`, `${y}-09-30`, `${y}-12-31`, `${y + 1}-03-31`];
      const next = ends.find((e) => e > date);
      if (!next) throw new Error(`no quarter end after ${date}`);
      return next;
    }
    default: {
      const never: never = schedule;
      throw new Error(`unknown schedule ${String(never)}`);
    }
  }
}

/**
 * `release.next_release_not_before`: the snapshot for the next release day is
 * produced the day after it, so this is that day plus one.
 */
export function nextReleaseNotBefore(schedule: Schedule, date: string): string {
  return addDays(nextReleaseDate(schedule, date), 1);
}
