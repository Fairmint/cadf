/** Times around the midnights most test feeds snapshot at. */
import { addSeconds, secondsBetween } from "../../src/rules/schedule.js";

/** `instant` moved by whole days. */
export const addDays = (instant: string, days: number): string =>
  addSeconds(instant, days * 86_400);

/** Days from `a` to `b`. */
export const daysBetween = (a: string, b: string): number => secondsBetween(a, b) / 86_400;

/** A time of the day that starts at `midnight`: `at("2027-01-02T00:00:00Z", "00:31:00")`. */
export const at = (midnight: string, time: string): string => `${midnight.slice(0, 11)}${time}Z`;
