/**
 * Instants, durations and release schedules (SPEC.md 3.1 and 4.3). An
 * instant is UTC text in whole seconds (`2027-01-01T00:00:00Z`), so string
 * order is time order.
 */
import { INSTANT_RE } from "../core/types.js";
import { isoSeconds, isUtcTimestamp } from "../internal/time.js";

/**
 * A regular series of instants: `from`, `from + every`, `from + 2 × every`
 * and so on. Months and years are UTC calendar ones, counted from `from`; a
 * day the month does not have becomes its last day.
 */
export interface Schedule {
  /** One ISO 8601 unit: `P1D`, `PT1H`, `P1W`, `P3M`, `P1Y`. */
  every: string;
  /** The first instant. */
  from: string;
}

const SECONDS = { S: 1, M: 60, H: 3600, D: 86_400, W: 604_800 } as const;
const FIXED_RE = /^P(?:([1-9][0-9]*)([DW])|T([1-9][0-9]*)([HMS]))$/;
const CALENDAR_RE = /^P([1-9][0-9]*)([YM])$/;

/** Epoch seconds of an instant; throws on any other text. */
function epochSeconds(instant: string): number {
  if (!INSTANT_RE.test(instant) || !isUtcTimestamp(instant))
    throw new Error(`not a UTC instant in whole seconds: ${instant}`);
  return Date.parse(instant) / 1000;
}

function fromEpochSeconds(seconds: number): string {
  const instant = isoSeconds(new Date(seconds * 1000));
  if (!INSTANT_RE.test(instant)) throw new Error("the instant is out of range");
  return instant;
}

/** True for a real UTC instant in whole seconds. */
export function isInstant(text: string): boolean {
  return INSTANT_RE.test(text) && isUtcTimestamp(text);
}

/** The instant a clock time falls in, cut to the second. */
export function toInstant(time: Date): string {
  return isoSeconds(time);
}

/** Seconds of a fixed duration (`P1D`, `PT6H`); throws on months and years. */
export function durationSeconds(duration: string): number {
  const m = FIXED_RE.exec(duration);
  const count = Number(m?.[1] ?? m?.[3]);
  const unit = (m?.[2] ?? m?.[4]) as keyof typeof SECONDS | undefined;
  const seconds = unit === undefined ? Number.NaN : count * SECONDS[unit];
  if (Number.isNaN(seconds)) throw new Error(`not a fixed duration: ${duration}`);
  return seconds;
}

/** `instant` moved by `seconds`, back when negative. */
export function addSeconds(instant: string, seconds: number): string {
  return fromEpochSeconds(epochSeconds(instant) + seconds);
}

/** `instant` plus a fixed duration. */
export function addDuration(instant: string, duration: string): string {
  return addSeconds(instant, durationSeconds(duration));
}

/** Seconds from `a` to `b`, positive when `b` is later. */
export function secondsBetween(a: string, b: string): number {
  return epochSeconds(b) - epochSeconds(a);
}

/** Calendar months of an interval, or null for a fixed one. */
function calendarMonths(every: string): number | null {
  const m = CALENDAR_RE.exec(every);
  return m ? Number(m[1]) * (m[2] === "Y" ? 12 : 1) : null;
}

function addMonths(from: string, months: number): string {
  const start = new Date(epochSeconds(from) * 1000);
  const month = start.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(start.getUTCFullYear(), month + 1, 0)).getUTCDate();
  const time = Date.UTC(
    start.getUTCFullYear(),
    month,
    Math.min(start.getUTCDate(), lastDay),
    start.getUTCHours(),
    start.getUTCMinutes(),
    start.getUTCSeconds(),
  );
  return fromEpochSeconds(time / 1000);
}

/** The schedule's instant number `n`, 0 for `from`. */
function pointAt(schedule: Schedule, n: number): string {
  if (n === 0) return schedule.from;
  const months = calendarMonths(schedule.every);
  return months === null
    ? addSeconds(schedule.from, n * durationSeconds(schedule.every))
    : addMonths(schedule.from, n * months);
}

/** The number of the schedule's latest instant at or before `at`, or -1 when `at` is before `from`. */
function indexAt(schedule: Schedule, at: string): number {
  const elapsed = secondsBetween(schedule.from, at);
  if (elapsed < 0) return -1;
  const months = calendarMonths(schedule.every);
  if (months === null) return Math.floor(elapsed / durationSeconds(schedule.every));
  const [a, b] = [new Date(schedule.from), new Date(at)];
  const between =
    (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth();
  const n = Math.floor(between / months);
  return pointAt(schedule, n) <= at ? n : n - 1;
}

/** The schedule's latest instant at or before `at`, or null when `at` is before its first. */
export function latestScheduled(schedule: Schedule, at: string): string | null {
  const n = indexAt(schedule, at);
  return n < 0 ? null : pointAt(schedule, n);
}

/** The schedule's first instant after `at`. */
export function nextScheduled(schedule: Schedule, at: string): string {
  return pointAt(schedule, indexAt(schedule, at) + 1);
}

/** True when `at` is one of the schedule's instants. */
export function isScheduled(schedule: Schedule, at: string): boolean {
  return latestScheduled(schedule, at) === at;
}

/** The number of the schedule's first instant at or after `at`. */
function indexFrom(schedule: Schedule, at: string): number {
  const before = indexAt(schedule, at);
  return before >= 0 && pointAt(schedule, before) === at ? before : before + 1;
}

/** How many instants `scheduledBetween` lists, without listing them. */
export function countScheduled(schedule: Schedule, first: string, last: string): number {
  return Math.max(0, indexAt(schedule, last) - indexFrom(schedule, first) + 1);
}

/** The schedule's instants from `first` through `last`, both included, in order. */
export function scheduledBetween(schedule: Schedule, first: string, last: string): string[] {
  const out: string[] = [];
  let n = indexFrom(schedule, first);
  for (let at = pointAt(schedule, n); at <= last; at = pointAt(schedule, ++n)) out.push(at);
  return out;
}

/** What the rule helpers read of a release rule. */
export interface ScheduleRule {
  schedule?: Schedule;
  lag?: string;
}

/**
 * The instant whose data a snapshot at `asOf` releases under `rule`: the
 * latest one the schedule allows, at least `lag` before `asOf`. Without a
 * schedule every instant is allowed. Null before the schedule's first.
 */
export function valueInstant(rule: ScheduleRule, asOf: string): string | null {
  const latest = rule.lag === undefined ? asOf : addSeconds(asOf, -durationSeconds(rule.lag));
  return rule.schedule ? latestScheduled(rule.schedule, latest) : latest;
}

/** The first `as_of` after `asOf` at which `rule` allows a newer value, or null without a schedule. */
export function nextReleaseAt(rule: ScheduleRule, asOf: string): string | null {
  if (!rule.schedule) return null;
  const lag = rule.lag === undefined ? 0 : durationSeconds(rule.lag);
  return addSeconds(nextScheduled(rule.schedule, addSeconds(asOf, -lag)), lag);
}
