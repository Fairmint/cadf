/**
 * VERIFY "Check the release rules" for flows (SPEC 4 and 4.4): each series
 * over consecutive snapshots, as pure functions of the archives read.
 *
 * - S1: a flow series' first release starts at its `series_start`.
 * - S2: each next flow item is a hold or a release. A hold keeps the period
 *   and repeats `value`, `value_as_of` and `released_at` of the latest
 *   revision of that period's release recorded at or before it. A release
 *   starts where the previous period ended (no gap, no overlap), with a
 *   `released_at` not before the previous item's.
 * - S3: a release ends at E, the end of its value date (the snapshot date
 *   minus `lag_days`), under its methodology.
 * - S4: a release happens only on a snapshot its rule releases on: never
 *   while frozen, and under `quarter_start` only on a quarter's last day.
 * - S5: a hold happens only for a reason the rule allows: not a release
 *   day, frozen, a `min_contributors` gate, or E not after the period's end.
 * - S6: a series, point or flow, is in every snapshot after its first, while
 *   the snapshot's methodology lists it.
 * - S7: a flow's `series_start` never changes once it is released.
 * - S8: a flow correction corrects a release, never a hold.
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
  /** The item the finding is about, or the series when no item is. */
  readonly subject: string;
  readonly message: string;
}

export interface SeriesProblems {
  readonly errors: readonly SeriesFinding[];
  readonly warnings: readonly SeriesFinding[];
  /** How many pairs of consecutive flow items read were compared. */
  readonly compared: number;
}

interface Observed {
  readonly item: HashedItem;
  readonly recordTime: string;
  readonly revision: number;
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

function isFlowItem(item: HashedItem): boolean {
  return item.period_start !== undefined || item.period_end !== undefined;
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

function entryIn(
  m: Methodology | null,
  item: Pick<HashedItem, "metric" | "dimensions">,
): MethodologyMetric | undefined {
  const dims = canonicalize(item.dimensions);
  return m?.metrics.find((x) => x.key === item.metric && canonicalize(x.dimensions) === dims);
}

function entryOf(
  item: HashedItem,
  methodology: SeriesInput["methodology"],
): { m: Methodology; entry: MethodologyMetric } | null {
  const m = methodology(item.evidence.methodology);
  const entry = entryIn(m, item);
  return m && entry ? { m, entry } : null;
}

/** E for a snapshot of `date` under `entry`: the start of the day after its value date. */
function releaseEnd(entry: MethodologyMetric, date: string): string {
  return `${addDays(date, 1 - lagDays(entry.rule))}T00:00:00Z`;
}

/** True when the item ends where a release on `date` ends (S3), so it is that period's release. */
function endsAtE(item: HashedItem, date: string, methodology: SeriesInput["methodology"]): boolean {
  const found = entryOf(item, methodology);
  return found !== null && item.period_end === releaseEnd(found.entry, date);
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
  const end = releaseEnd(entry, date);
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

/** S5 for a hold on `date`: its rule did not release a new period on that snapshot. */
function holdRuleErrors(
  item: HashedItem,
  date: string,
  methodology: SeriesInput["methodology"],
): string[] {
  const found = entryOf(item, methodology);
  if (!found) return [];
  const { m, entry } = found;
  const end = releaseEnd(entry, date);
  const releases =
    !isFrozen(m, entry) &&
    isReleaseDay(entry.rule.schedule, date) &&
    entry.rule.min_contributors === null &&
    (item.period_end as string) < end;
  return releases
    ? [
        `flow ${seriesName(item)} held ${periodText(item)} on ${date}, but its rule releases a period ending ${end} on that snapshot`,
      ]
    : [];
}

/**
 * S1 to S8 over the archives read, for every series they hold. Items whose
 * period fails the item checks (I1, I2) are left to them.
 */
export function flowSeriesProblems(input: SeriesInput): SeriesProblems {
  const errors: SeriesFinding[] = [];
  const warnings: SeriesFinding[] = [];
  let compared = 0;
  const read = [...input.archives.entries()]
    .filter(([date, snapshots]) => snapshots.length > 0 && isCalendarDate(date))
    .map(([date]) => date)
    .sort();
  const known = input.snapshotDates ? [...new Set(input.snapshotDates)].sort() : null;
  const consecutive = (a: string, b: string): boolean =>
    known ? !known.some((d) => d > a && d < b) : addDays(a, 1) === b;

  // Per date and series: the revision 1 item, and every revision's item with its record time.
  const first = new Map<string, Map<string, Observed>>();
  const all = new Map<string, Map<string, Observed[]>>();
  const names = new Set<string>();
  for (const date of read) {
    const firstByName = new Map<string, Observed>();
    const allByName = new Map<string, Observed[]>();
    first.set(date, firstByName);
    all.set(date, allByName);
    for (const s of input.archives.get(date) ?? []) {
      const revision = Number(s.revision);
      for (const item of s.items) {
        const name = seriesName(item);
        names.add(name);
        const o = { item, recordTime: s.declaration.record_time, revision };
        if (revision === 1) firstByName.set(name, o);
        allByName.set(name, [...(allByName.get(name) ?? []), o]);
      }
    }
  }

  /** The methodology a snapshot of `date` follows, read from its first item that cites a known one. */
  const methodologyOn = (date: string): Methodology | null => {
    for (const o of first.get(date)?.values() ?? []) {
      const m = input.methodology(o.item.evidence.methodology);
      if (m) return m;
    }
    return null;
  };

  for (const name of [...names].sort()) {
    /** The read date of each period's release, by period. */
    const releasedOn = new Map<string, string>();
    /** The series' last flow item in the current run of consecutive read snapshots. */
    let last: (Observed & { date: string }) | undefined;
    /** The series' last item of any kind, and whether the current run holds it. */
    let lastAny: HashedItem | undefined;
    let inRun = false;
    let seen = false;
    for (const [i, date] of read.entries()) {
      const cur = first.get(date)?.get(name);
      const prevDate = i > 0 ? read[i - 1] : undefined;
      const linked = prevDate !== undefined && consecutive(prevDate, date);
      const before = seen;
      if (cur) {
        seen = true;
        lastAny = cur.item;
      }
      if (!linked) {
        last = undefined;
        inRun = cur !== undefined;
        if (!cur || !isFlowItem(cur.item) || !validPeriod(cur.item)) continue;
        if (!before && known !== null && known[0] === date) checkFirst(cur, date);
        else {
          if (prevDate !== undefined)
            warnings.push({
              subject: name,
              message: `series ${name} not checked between ${prevDate} and ${date}`,
            });
          if (endsAtE(cur.item, date, input.methodology))
            releasedOn.set(periodText(cur.item), date);
        }
        last = { ...cur, date };
        continue;
      }
      if (!cur) {
        // S6: once in the run, the series stays while the methodology lists it.
        if (inRun && lastAny && entryIn(methodologyOn(date), lastAny))
          errors.push({
            subject: name,
            message: `series ${name} is missing from the snapshot of ${date}`,
          });
        continue;
      }
      const wasInRun = inRun;
      inRun = true;
      if (!isFlowItem(cur.item)) continue;
      if (!validPeriod(cur.item)) {
        last = undefined;
        continue;
      }
      if (!last) {
        if (!wasInRun && !before) checkFirst(cur, date);
        else if (endsAtE(cur.item, date, input.methodology))
          releasedOn.set(periodText(cur.item), date);
        last = { ...cur, date };
        continue;
      }
      compared++;
      compare(cur, last, date);
      last = { ...cur, date };
    }

    function compare(cur: Observed, prev: Observed & { date: string }, date: string): void {
      const item = cur.item;
      const p = prev.item;
      const a = entryOf(item, input.methodology)?.entry.series_start;
      const b = entryOf(p, input.methodology)?.entry.series_start;
      if (a !== undefined && b !== undefined && a !== b)
        errors.push({
          subject: item.item_id,
          message: `flow ${name} changed its series_start from ${b} to ${a}`,
        });
      if (samePeriod(item, p)) checkHold(cur, prev, date);
      else if (item.period_start === p.period_end) release(item, date, p);
      // A wrong period that repeats the last release is a hold that moved; any other is a release.
      else if (item.release.released_at === p.release.released_at)
        errors.push({ subject: item.item_id, message: `held flow ${name} changed its period` });
      else {
        errors.push({
          subject: item.item_id,
          message: `flow ${name} released ${periodText(item)} but the previous period ended ${p.period_end}`,
        });
        release(item, date, p);
      }
    }

    function release(item: HashedItem, date: string, prev?: HashedItem): void {
      releasedOn.set(periodText(item), date);
      // Not before: snapshots released in one catch-up run may share a released_at.
      if (prev && compareUtcTimestamps(item.release.released_at, prev.release.released_at) < 0)
        errors.push({
          subject: item.item_id,
          message: `flow ${name} released ${periodText(item)} at ${item.release.released_at}, before the previous release at ${prev.release.released_at}`,
        });
      for (const message of releaseRuleErrors(item, date, input.methodology))
        errors.push({ subject: item.item_id, message });
    }

    function checkFirst(cur: Observed, date: string): void {
      const start = entryOf(cur.item, input.methodology)?.entry.series_start;
      if (start !== undefined && cur.item.period_start !== `${start}T00:00:00Z`)
        errors.push({
          subject: cur.item.item_id,
          message: `flow ${name} first released ${periodText(cur.item)}, not from its series_start ${start}`,
        });
      release(cur.item, date);
    }

    function checkHold(cur: Observed, prev: Observed & { date: string }, date: string): void {
      const releaseDate = releasedOn.get(periodText(cur.item));
      // The release's archive holds every revision of the period: the release and its corrections.
      const revisions =
        releaseDate === undefined
          ? []
          : (all.get(releaseDate)?.get(name) ?? []).filter(
              (o) =>
                samePeriod(o.item, cur.item) &&
                compareUtcTimestamps(o.recordTime, cur.recordTime) <= 0,
            );
      const latest = revisions.reduce<Observed | undefined>(
        (best, o) =>
          !best ||
          compareUtcTimestamps(o.recordTime, best.recordTime) > 0 ||
          (o.recordTime === best.recordTime && o.revision > best.revision)
            ? o
            : best,
        undefined,
      );
      if (releaseDate !== undefined) {
        if (!latest || !sameRelease(cur.item, latest.item))
          errors.push({
            subject: cur.item.item_id,
            message: `held flow ${name} does not repeat the latest revision of ${periodText(cur.item)} published before it`,
          });
      } else if (!sameRelease(cur.item, prev.item))
        // Without the period's release, a correction of it may be in an archive not read.
        warnings.push({
          subject: name,
          message: `series ${name} not checked between ${prev.date} and ${date}`,
        });
      for (const message of holdRuleErrors(cur.item, date, input.methodology))
        errors.push({ subject: cur.item.item_id, message });
    }
  }

  // S8: a correction replaces a release. The release ends at E for its own date; a hold does not.
  for (const date of read) {
    for (const [name, observed] of all.get(date) ?? []) {
      const r1 = first.get(date)?.get(name);
      const correction = observed.find((o) => o.revision > 1 && isFlowItem(o.item));
      if (!r1 || !correction || !validPeriod(r1.item)) continue;
      if (entryOf(r1.item, input.methodology) && !endsAtE(r1.item, date, input.methodology))
        errors.push({
          subject: correction.item.item_id,
          message: `correction ${correction.item.item_id} corrects the held item ${r1.item.item_id}`,
        });
    }
  }
  return { errors, warnings, compared };
}
