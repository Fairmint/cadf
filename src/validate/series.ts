/**
 * VERIFY.md "Check the release rules" for flows (SPEC 4.4): each flow series
 * over consecutive snapshots, as pure functions of the archives read.
 *
 * - S1: the series' first release starts at its `series_start`.
 * - S2: each next item is a hold or a release. A hold keeps the period and
 *   repeats `value`, `value_as_of` and `released_at` of an item of that
 *   period recorded at or before it (its release, a correction, an earlier
 *   hold). A release starts where the previous period ended: no gap, no
 *   overlap.
 * - S3: a release ends at E, the end of its value date (the snapshot date
 *   minus `lag_days`), under its methodology.
 * - S4: a release happens only on a snapshot its rule releases on: never
 *   while frozen, and under `quarter_start` only on a quarter's last day.
 *
 * Only snapshots that were read are compared. Two read snapshots with an
 * unread one between them are reported as not checked, never as a gap.
 */
import { canonicalize } from "../core/canonical-json.js";
import type { ArchiveDeclaration, ArchiveSnapshot, HashedItem } from "../core/types.js";
import { PERIOD_BOUNDARY_RE } from "../core/types.js";
import { compareUtcTimestamps, isCalendarDate } from "../internal/time.js";
import type { Methodology, MethodologyMetric } from "../publisher/types.js";
import { addDays, isReleaseDay, lagDays } from "../rules/dates.js";
import { isFrozen } from "../rules/engine.js";

/** What the series checks read of a snapshot. An `ArchiveSnapshot` is one. */
export interface SeriesSnapshot {
  readonly revision: ArchiveSnapshot["revision"];
  readonly declaration: Pick<ArchiveDeclaration, "record_time">;
  readonly items: readonly HashedItem[];
}

export interface SeriesInput {
  /** The snapshots read, by archive date (`YYYY-MM-DD`), in revision order. An empty list is a date not read. */
  readonly archives: ReadonlyMap<string, readonly SeriesSnapshot[]>;
  /**
   * Every snapshot date the feed has, when known (from its verified log). Two
   * read dates are consecutive when no date of it lies between them. Without
   * it, only adjacent calendar days are.
   */
  readonly snapshotDates?: readonly string[];
  /** The methodology an item cites, by URL, when it was read and checked; null otherwise. */
  readonly methodology: (url: string) => Methodology | null;
}

export interface SeriesFinding {
  /** The item the finding is about, or the series for a warning. */
  readonly subject: string;
  readonly message: string;
}

export interface SeriesProblems {
  readonly errors: readonly SeriesFinding[];
  readonly warnings: readonly SeriesFinding[];
}

interface Observed {
  readonly item: HashedItem;
  readonly recordTime: string;
}

/** How findings name a series: its metric, then its dimensions when it has any. */
export function seriesName(item: Pick<HashedItem, "metric" | "dimensions">): string {
  return Object.keys(item.dimensions).length === 0
    ? item.metric
    : `${item.metric} ${canonicalize(item.dimensions)}`;
}

function onGrid(boundary: string | undefined): boundary is string {
  return (
    boundary !== undefined &&
    PERIOD_BOUNDARY_RE.test(boundary) &&
    isCalendarDate(boundary.slice(0, 10))
  );
}

/** True when the item carries a period the item checks (I2) accept. */
function validPeriod(item: HashedItem): boolean {
  return (
    onGrid(item.period_start) && onGrid(item.period_end) && item.period_start < item.period_end
  );
}

function samePeriod(a: HashedItem, b: HashedItem): boolean {
  return a.period_start === b.period_start && a.period_end === b.period_end;
}

function sameRelease(a: HashedItem, b: HashedItem): boolean {
  return (
    a.value === b.value &&
    a.release.value_as_of === b.release.value_as_of &&
    a.release.released_at === b.release.released_at
  );
}

function periodText(item: HashedItem): string {
  return `${item.period_start}/${item.period_end}`;
}

function entryOf(
  item: HashedItem,
  methodology: SeriesInput["methodology"],
): { m: Methodology; entry: MethodologyMetric } | null {
  const m = methodology(item.evidence.methodology);
  const dims = canonicalize(item.dimensions);
  const entry = m?.metrics.find(
    (x) => x.key === item.metric && canonicalize(x.dimensions) === dims,
  );
  return m && entry ? { m, entry } : null;
}

/** S3 and S4 for a release on `date`: its end is E, and its rule releases on that snapshot. */
function releaseRuleErrors(
  item: HashedItem,
  date: string,
  methodology: SeriesInput["methodology"],
): string[] {
  const found = entryOf(item, methodology);
  if (!found) return [];
  const { m, entry } = found;
  const series = seriesName(item);
  const errors: string[] = [];
  const end = `${addDays(date, 1 - lagDays(entry.rule))}T00:00:00Z`;
  if (item.period_end !== end)
    errors.push(
      `flow ${series} released ${periodText(item)} on ${date}, but its rule ends that period at ${end}`,
    );
  if (isFrozen(m, entry))
    errors.push(`flow ${series} released ${periodText(item)} on ${date} while frozen`);
  else if (!isReleaseDay(entry.rule.schedule, date))
    errors.push(
      `flow ${series} released ${periodText(item)} on ${date}, which its schedule ${entry.rule.schedule} does not release on`,
    );
  return errors;
}

/**
 * S1 to S4 over the archives read, for every flow series they hold. Items
 * whose period fails the item checks (I1, I2) are left to them.
 */
export function flowSeriesProblems(input: SeriesInput): SeriesProblems {
  const errors: SeriesFinding[] = [];
  const warnings: SeriesFinding[] = [];
  const read = [...input.archives.entries()]
    .filter(([date, snapshots]) => snapshots.length > 0 && isCalendarDate(date))
    .map(([date]) => date)
    .sort();
  const known = input.snapshotDates ? [...new Set(input.snapshotDates)].sort() : null;
  const consecutive = (a: string, b: string): boolean =>
    known ? !known.some((d) => d > a && d < b) : addDays(a, 1) === b;

  // Per date and series: the revision 1 item, and every revision's item with its record time.
  const first = new Map<string, Map<string, HashedItem>>();
  const published = new Map<string, Observed[]>();
  const names = new Set<string>();
  for (const date of read) {
    const byName = new Map<string, HashedItem>();
    first.set(date, byName);
    for (const s of input.archives.get(date) ?? []) {
      for (const item of s.items) {
        if (item.period_start === undefined && item.period_end === undefined) continue;
        const name = seriesName(item);
        names.add(name);
        if (s.revision === "1") byName.set(name, item);
        const list = published.get(name) ?? [];
        list.push({ item, recordTime: s.declaration.record_time });
        published.set(name, list);
      }
    }
  }

  for (const name of [...names].sort()) {
    // Periods whose release this read saw, so a hold of them that repeats an unseen value fails.
    const released = new Set<string>();
    let seen = false;
    for (const [i, date] of read.entries()) {
      const cur = first.get(date)?.get(name);
      const prevDate = i > 0 ? read[i - 1] : undefined;
      const prev = prevDate === undefined ? undefined : first.get(prevDate)?.get(name);
      const before = seen;
      if (cur) seen = true;
      if (!cur || !validPeriod(cur)) continue;
      const atFeedStart = known !== null && known[0] === date;
      if (prevDate === undefined || !consecutive(prevDate, date)) {
        if (!before && atFeedStart) checkFirst(cur, date);
        else if (prevDate !== undefined)
          warnings.push({
            subject: name,
            message: `series ${name} not checked between ${prevDate} and ${date}`,
          });
        continue;
      }
      if (!prev) {
        // Absent from the snapshot before: the series' first release, unless it was present earlier.
        if (!before) checkFirst(cur, date);
        continue;
      }
      if (!validPeriod(prev)) continue;
      if (samePeriod(cur, prev)) checkHold(cur, prev, prevDate, date);
      else if (cur.period_start === prev.period_end) release(cur, date);
      // A wrong period that repeats the last release is a hold that moved; any other is a release.
      else if (cur.release.released_at === prev.release.released_at)
        errors.push({ subject: cur.item_id, message: `held flow ${name} changed its period` });
      else {
        errors.push({
          subject: cur.item_id,
          message: `flow ${name} released ${periodText(cur)} but the previous period ended ${prev.period_end}`,
        });
        release(cur, date);
      }
    }

    function release(item: HashedItem, date: string): void {
      released.add(periodText(item));
      for (const message of releaseRuleErrors(item, date, input.methodology))
        errors.push({ subject: item.item_id, message });
    }

    function checkFirst(item: HashedItem, date: string): void {
      const found = entryOf(item, input.methodology);
      const start = found?.entry.series_start;
      if (start !== undefined && item.period_start !== `${start}T00:00:00Z`)
        errors.push({
          subject: item.item_id,
          message: `flow ${name} first released ${periodText(item)}, not from its series_start ${start}`,
        });
      release(item, date);
    }

    function checkHold(cur: HashedItem, prev: HashedItem, prevDate: string, date: string): void {
      const curTime = (published.get(name) ?? []).find((o) => o.item === cur)?.recordTime;
      const revisions = (published.get(name) ?? []).filter(
        (o) =>
          o.item !== cur &&
          samePeriod(o.item, cur) &&
          (curTime === undefined || compareUtcTimestamps(o.recordTime, curTime) <= 0),
      );
      if (sameRelease(cur, prev) || revisions.some((o) => sameRelease(o.item, cur))) return;
      if (released.has(periodText(cur)))
        errors.push({
          subject: cur.item_id,
          message: `held flow ${name} repeats a value never published for ${periodText(cur)}`,
        });
      // Without the period's release, a correction of it may be in an archive not read.
      else
        warnings.push({
          subject: name,
          message: `series ${name} not checked between ${prevDate} and ${date}`,
        });
    }
  }
  return { errors, warnings };
}
