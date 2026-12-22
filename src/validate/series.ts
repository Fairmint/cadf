/**
 * VERIFY "Check the release rules" (SPEC 4): each series over consecutive
 * snapshots, as pure functions of the archives read. `flowSeriesProblems`
 * checks flows (S1 to S9), `pointSeriesWarnings` checks points (P1 to P6).
 *
 * - S1: a flow series' first release starts at its `series_start`. A series
 *   is known to be new only when every snapshot from the feed's first one was
 *   read; one that first appears later is checked only as far as the read
 *   snapshots allow, so a series a methodology dropped and listed again is
 *   never mistaken for a new one.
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
 * - S8: a flow correction corrects a release, never a hold, and passes the
 *   release rule of the methodology it cites (not frozen, a release day).
 * - S9: a series keeps its kind and its unit, in a correction too.
 *
 * Points, each a warning (a feed that breaks one still validates):
 *
 * - P1: a release under `round_down-S` is a multiple of S, unless
 *   `never_decrease` or `min_contributors` kept the value before it.
 * - P2: a release's `value_as_of` is the snapshot date minus `lag_days`.
 * - P3: a release happens only on a snapshot its rule releases on.
 * - P4: under `never_decrease` a release is not below the one before it.
 * - P5: any other item is a hold, and repeats `value`, `value_as_of` and
 *   `released_at` of the latest revision of the series' last release.
 * - P6: `next_release_not_before` is null exactly while frozen.
 *
 * Only snapshots that were read are compared. For a flow, two read snapshots
 * with an unread one between them are reported as not checked, never as a
 * gap; for a point, a check that needs the unread one is left out.
 */
import { canonicalize } from "../core/canonical-json.js";
import type { ArchiveDeclaration, ArchiveSnapshot, HashedItem } from "../core/types.js";
import { PERIOD_BOUNDARY_RE } from "../core/types.js";
import { compareUtcTimestamps, isCalendarDate } from "../internal/time.js";
import type { Methodology, MethodologyMetric } from "../publisher/types.js";
import { addDays, isReleaseDay, lagDays } from "../rules/dates.js";
import { decCmp, decRoundDown } from "../rules/decimal.js";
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

/** The same for two items exactly when they are the `sameRelease`. */
function releaseKey({ value, release }: HashedItem): string {
  return `${value} ${release.value_as_of} ${release.released_at}`;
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

/**
 * True when the item ends where a release on `date` ends (S3). A hold can end
 * there too (after a new methodology raised `lag_days`), so this alone never
 * makes an item a release.
 */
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

interface ReadOrder {
  /** The dates read, in order. */
  readonly read: readonly string[];
  /** Every snapshot date of the feed, in order; null when not known. */
  readonly known: readonly string[] | null;
  /** True when the feed has no snapshot between two dates. */
  readonly consecutive: (a: string, b: string) => boolean;
  /** The read dates in the unbroken run of consecutive snapshots from the feed's first one. */
  readonly fromFeedStart: ReadonlySet<string>;
}

function readOrder(input: SeriesInput): ReadOrder {
  const read = [...input.archives.entries()]
    .filter(([date, snapshots]) => snapshots.length > 0 && isCalendarDate(date))
    .map(([date]) => date)
    .sort();
  const known = input.snapshotDates ? [...new Set(input.snapshotDates)].sort() : null;
  const position = new Map(known?.map((d, i) => [d, i]));
  const consecutive = (a: string, b: string): boolean => {
    if (!known) return addDays(a, 1) === b;
    const [i, j] = [position.get(a), position.get(b)];
    if (i !== undefined && j !== undefined) return j - i <= 1;
    return !known.some((d) => d > a && d < b);
  };
  const fromFeedStart = new Set<string>();
  if (known !== null && read[0] === known[0]) {
    for (const [i, date] of read.entries()) {
      const prevDate = read[i - 1];
      if (i > 0 && (prevDate === undefined || !consecutive(prevDate, date))) break;
      fromFeedStart.add(date);
    }
  }
  return { read, known, consecutive, fromFeedStart };
}

/**
 * S1 to S9 over the archives read, for every series they hold. Items whose
 * period fails the item checks (I1, I2), or disagrees with their kind, are
 * left to them.
 */
export function flowSeriesProblems(input: SeriesInput): SeriesProblems {
  const errors: SeriesFinding[] = [];
  const warnings: SeriesFinding[] = [];
  let compared = 0;
  const { read, known, consecutive, fromFeedStart } = readOrder(input);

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

  /** True when the item is a flow item with a period the item checks accept. */
  const flowWithPeriod = (item: HashedItem): boolean => {
    const kind =
      entryOf(item, input.methodology)?.entry.kind ?? (isFlowItem(item) ? "flow" : "point");
    return kind === "flow" && isFlowItem(item) && validPeriod(item);
  };
  /** The snapshot date before `date`: from the log, else the day before. */
  const dateBefore = (date: string): string =>
    (known ? known.filter((d) => d < date).at(-1) : undefined) ?? addDays(date, -1);
  /** Per series and read date: whether its revision 1 item was found to be a release or a hold. */
  const classified = new Map<string, Map<string, "release" | "hold">>();

  for (const name of [...names].sort()) {
    const classes = new Map<string, "release" | "hold">();
    classified.set(name, classes);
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
        if (lastAny) checkKindAndUnit(cur.item, lastAny);
        seen = true;
        lastAny = cur.item;
      }
      const revisions = all.get(date)?.get(name) ?? [];
      for (const [k, prev] of revisions.entries()) {
        const next = revisions[k + 1];
        if (next) checkKindAndUnit(next.item, prev.item);
      }
      if (!linked) {
        last = undefined;
        inRun = cur !== undefined;
        if (!cur || !flowWithPeriod(cur.item)) continue;
        if (!before && fromFeedStart.has(date)) checkFirst(cur, date);
        else if (prevDate !== undefined)
          warnings.push({
            subject: name,
            message: `series ${name} not checked between ${prevDate} and ${date}`,
          });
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
      inRun = true;
      if (!flowWithPeriod(cur.item)) {
        last = undefined;
        continue;
      }
      if (!last) {
        // A series not seen before is new when every earlier snapshot was read, or
        // when the snapshot before lists it (S6: once released, it would be there).
        // Otherwise a methodology may have dropped it and listed it again (SPEC 4.4).
        if (!before) {
          // A period from series_start that ends at E is the first release, whatever listed it
          // before; one ending elsewhere may hold that opening period, so it is not checked.
          if (
            fromFeedStart.has(date) ||
            (prevDate !== undefined && entryIn(methodologyOn(prevDate), cur.item)) ||
            (startsAtSeriesStart(cur.item) && endsAtE(cur.item, date, input.methodology))
          )
            checkFirst(cur, date);
          else
            warnings.push({
              subject: name,
              message: `series ${name} not checked between ${known?.[0] ?? read[0]} and ${date}`,
            });
        }
        last = { ...cur, date };
        continue;
      }
      compared++;
      compare(cur, last, date);
      last = { ...cur, date };
    }

    function checkKindAndUnit(item: HashedItem, prev: HashedItem): void {
      const a = entryOf(prev, input.methodology)?.entry.kind;
      const b = entryOf(item, input.methodology)?.entry.kind;
      if (a !== undefined && b !== undefined && a !== b)
        errors.push({
          subject: item.item_id,
          message: `series ${name} changed its kind from ${a} to ${b}`,
        });
      if (prev.unit !== item.unit)
        errors.push({
          subject: item.item_id,
          message: `series ${name} changed its unit from ${prev.unit} to ${item.unit}`,
        });
    }

    function startsAtSeriesStart(item: HashedItem): boolean {
      const start = entryOf(item, input.methodology)?.entry.series_start;
      return start !== undefined && item.period_start === `${start}T00:00:00Z`;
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
      else if (item.release.released_at === p.release.released_at) {
        classes.set(date, "hold");
        errors.push({ subject: item.item_id, message: `held flow ${name} changed its period` });
      } else {
        errors.push({
          subject: item.item_id,
          message: `flow ${name} released ${periodText(item)} but the previous period ended ${p.period_end}`,
        });
        release(item, date, p);
      }
    }

    function release(item: HashedItem, date: string, prev?: HashedItem): void {
      classes.set(date, "release");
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
      classes.set(date, "hold");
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

  // S8: a correction replaces a release, and passes the release rule it cites.
  for (const date of read) {
    for (const [name, observed] of all.get(date) ?? []) {
      const r1 = first.get(date)?.get(name);
      const corrections = observed.filter((o) => o.revision > 1 && isFlowItem(o.item));
      if (!r1 || corrections.length === 0 || !validPeriod(r1.item)) continue;
      const found = classified.get(name)?.get(date);
      // Unclassified (the snapshot before was not read): an item that does not
      // end at E is no release; one that does may still be a hold after a raised lag.
      const held =
        found === "hold" ||
        (found === undefined &&
          entryOf(r1.item, input.methodology) !== null &&
          !endsAtE(r1.item, date, input.methodology));
      if (found === undefined && !held && entryOf(r1.item, input.methodology) !== null)
        warnings.push({
          subject: name,
          message: `series ${name} not checked between ${dateBefore(date)} and ${date}`,
        });
      for (const correction of corrections) {
        const id = correction.item.item_id;
        if (held)
          errors.push({
            subject: id,
            message: `correction ${id} corrects the held item ${r1.item.item_id}`,
          });
        const rule = entryOf(correction.item, input.methodology);
        if (!rule) continue;
        // Its period is the release's (I5), whose end S3 checked under the release's
        // methodology; a correction citing a later version may have another lag.
        if (isFrozen(rule.m, rule.entry))
          errors.push({
            subject: id,
            message: `correction ${id} of ${name} was published while frozen`,
          });
        else if (!isReleaseDay(rule.entry.rule.schedule, date))
          errors.push({
            subject: id,
            message: `correction ${id} of ${name} is on ${date}, which its schedule ${rule.entry.rule.schedule} does not release on`,
          });
      }
    }
  }
  const unique = new Set<string>();
  const dedupedWarnings = warnings.filter((w) => {
    const k = `${w.subject}\n${w.message}`;
    if (unique.has(k)) return false;
    unique.add(k);
    return true;
  });
  return { errors, warnings: dedupedWarnings, compared };
}

/**
 * What a revision 1 point item was found to be. `either`: it repeats the last
 * release and also carries the value date its rule releases, which a hold does
 * after a new methodology raised `lag_days`. `unknown`: its methodology was
 * not read.
 */
type PointClass = "release" | "hold" | "either" | "unknown";

interface PointDay {
  /** Every revision of the series on this date, in revision order. */
  readonly revisions: Observed[];
  /** For each of `revisions`: when the first later one was recorded; null for the last. */
  replacedAt?: readonly (string | null)[];
  found: PointClass;
  /** The index before this day and the uncorrected holds that end with it: none of them is a release. */
  before?: number;
  /** The days found `either` that this one ends or is among, when none of them was corrected. */
  chain?: Chain;
}

/** The revisions a hold may repeat, and `never_decrease` may compare with: what the checks ask of them. */
class Candidates {
  private readonly releases = new Set<string>();
  private readonly times = new Set<string>();
  private readonly dates = new Set<string>();
  private readonly values = new Map<string, { all: Set<string>; lowest: string }>();

  add({ item }: Observed): void {
    this.releases.add(releaseKey(item));
    this.times.add(item.release.released_at);
    this.dates.add(item.release.value_as_of);
    const values = this.values.get(item.unit) ?? { all: new Set(), lowest: item.value };
    this.values.set(item.unit, values);
    values.all.add(item.value);
    if (decCmp(item.value, values.lowest) < 0) values.lowest = item.value;
  }

  /** True when `item` repeats one of them. */
  repeats(item: HashedItem): boolean {
    return this.releases.has(releaseKey(item));
  }

  /** True when `item` has the `released_at` or the `value_as_of` of one of them. */
  sharesDate({ release }: HashedItem): boolean {
    return this.times.has(release.released_at) || this.dates.has(release.value_as_of);
  }

  hasValue({ unit, value }: HashedItem): boolean {
    return this.values.get(unit)?.all.has(value) ?? false;
  }

  lowest(unit: string): string | null {
    return this.values.get(unit)?.lowest ?? null;
  }
}

/**
 * Days that can each be a release or a hold, with nothing but holds between
 * them. No later item can tell which was the last release, so all stay
 * candidates: kept together, a long history that was read in part is not
 * walked again for every item.
 */
interface Chain {
  readonly candidates: Candidates;
  readonly first: number;
  last: number;
  /** When the last one was recorded, and none of them after it. */
  recordTime: string;
}

interface EarlierReleases {
  readonly candidates: readonly Candidates[];
  /** False when an item that was not read could be the last release. */
  readonly settled: boolean;
}

/** The releases of the dates before an item, corrections included, by when each was last recorded. */
class RecordTimes {
  private readonly newest = new Map<string, string>();

  add({ item, recordTime }: Observed): void {
    const key = releaseKey(item);
    const newest = this.newest.get(key);
    if (newest === undefined || compareUtcTimestamps(recordTime, newest) > 0)
      this.newest.set(key, recordTime);
  }

  /** True when `item` repeats one that was recorded only after it: it cannot have read that (SPEC 4.2). */
  repeatsLater({ item, recordTime }: Observed): boolean {
    const newest = this.newest.get(releaseKey(item));
    return newest !== undefined && compareUtcTimestamps(newest, recordTime) > 0;
  }
}

/** True when a part of the rule can release the value published before again, rounded or not. */
function canKeepValue(entry: MethodologyMetric): boolean {
  return entry.rule.never_decrease || entry.rule.min_contributors !== null;
}

/** The value date a release on `date` publishes; null when the lag leaves the calendar. */
function ruleValueDate(entry: MethodologyMetric, date: string): string | null {
  try {
    return addDays(date, -lagDays(entry.rule));
  } catch {
    return null;
  }
}

/**
 * `PointDay.replacedAt`, in one pass from the last revision back: a host that
 * alters archives can put any number of revisions on one date.
 */
function replacedAt(day: PointDay): readonly (string | null)[] {
  if (day.replacedAt) return day.replacedAt;
  const times: (string | null)[] = [];
  let [later, sameOrLater]: (string | null)[] = [null, null];
  for (const [k, o] of [...day.revisions.entries()].reverse()) {
    // An altered archive may give two items one revision: neither replaces the other.
    if (o.revision !== day.revisions[k + 1]?.revision) later = sameOrLater ?? null;
    times[k] = later ?? null;
    if (!sameOrLater || compareUtcTimestamps(o.recordTime, sameOrLater) < 0)
      sameOrLater = o.recordTime;
  }
  day.replacedAt = times;
  return times;
}

/**
 * How many corrected dates that decide nothing one item is walked back over.
 * A correction ends the shared `Chain`, so without a limit a host that
 * corrects every date would make the walk of each item as long as the feed.
 */
const LONGEST_UNDECIDED = 20;

/**
 * The releases one point item can follow: walks back from `days[last]` to
 * `days[first]`, the start of the run of consecutive snapshots, to the newest
 * release. Holds and dates without the series are passed over.
 *
 * SPEC 8 names one revision: the latest recorded before the item. The item was
 * decided earlier than it was recorded, though, so a correction recorded after
 * the snapshot before it (`since`) may or may not have been there to read.
 * Both revisions are candidates then, and a check fails only when it fails for
 * every candidate.
 */
function earlierReleases(
  days: readonly (PointDay | undefined)[],
  range: { first: number; last: number; fromFeedStart: boolean },
  recorded: { at: string; since: string },
): EarlierReleases {
  const own = new Candidates();
  const candidates = [own];
  let undecided = 0;
  for (let i = range.last; i >= range.first; i--) {
    const day = days[i];
    if (!day) continue;
    if (day.before !== undefined) {
      i = day.before + 1;
      continue;
    }
    const { chain } = day;
    if (chain?.last === i && compareUtcTimestamps(chain.recordTime, recorded.at) <= 0) {
      candidates.push(chain.candidates);
      i = chain.first;
      continue;
    }
    const replaced = replacedAt(day);
    const readable = day.revisions.filter((o, k) => {
      const next = replaced[k] ?? null;
      return (
        compareUtcTimestamps(o.recordTime, recorded.at) <= 0 &&
        (next === null || compareUtcTimestamps(next, recorded.since) >= 0)
      );
    });
    let decided = readable.length > 0;
    let unknown = false;
    for (const o of readable) {
      // A correction is always a release: the rule refuses one it would hold.
      const found = o.revision > 1 ? "release" : day.found;
      if (found === "unknown") unknown = true;
      else if (found !== "hold") own.add(o);
      if (found !== "release") decided = false;
    }
    if (unknown) return { candidates, settled: false };
    if (decided) return { candidates, settled: true };
    if (++undecided > LONGEST_UNDECIDED) return { candidates, settled: false };
  }
  return { candidates, settled: range.fromFeedStart };
}

/** Puts `day`, at `i`, in the chain that ends before it, or starts one. */
function chainDay(
  days: readonly (PointDay | undefined)[],
  range: { first: number; last: number },
  i: number,
  day: PointDay,
): void {
  const [o] = day.revisions;
  if (!o || day.revisions.length > 1 || o.revision !== 1 || day.found !== "either") return;
  const before = days[range.last]?.before ?? range.last;
  const chain = before >= range.first ? days[before]?.chain : undefined;
  if (chain && compareUtcTimestamps(chain.recordTime, o.recordTime) <= 0) {
    chain.last = i;
    chain.recordTime = o.recordTime;
    day.chain = chain;
  } else {
    day.chain = { candidates: new Candidates(), first: i, last: i, recordTime: o.recordTime };
  }
  day.chain.candidates.add(o);
}

/** P1, P2 and P4 for a point item that is a release. */
function pointReleaseWarnings(
  item: HashedItem,
  date: string,
  entry: MethodologyMetric,
  { candidates, settled }: EarlierReleases,
): string[] {
  const series = seriesName(item);
  const { round_down: step, never_decrease: neverDecrease } = entry.rule;
  const warnings: string[] = [];
  const valueDate = ruleValueDate(entry, date);
  if (valueDate !== null && item.release.value_as_of !== valueDate)
    warnings.push(
      `point ${series} released the value of ${item.release.value_as_of} on ${date}, but its rule releases the value of ${valueDate}`,
    );
  if (step !== null && decCmp(decRoundDown(item.value, step), item.value) !== 0) {
    const kept = canKeepValue(entry) && (!settled || candidates.some((c) => c.hasValue(item)));
    if (!kept)
      warnings.push(
        `point ${series} released ${item.value} on ${date}, which is not a multiple of ${step}`,
      );
  }
  const lowest = candidates
    .flatMap((c) => c.lowest(item.unit) ?? [])
    .reduce<string | null>((low, v) => (low === null || decCmp(v, low) < 0 ? v : low), null);
  if (neverDecrease && settled && lowest !== null && decCmp(item.value, lowest) < 0)
    warnings.push(
      `point ${series} released ${item.value} on ${date}, below the ${lowest} released before it, but its rule never decreases`,
    );
  return warnings;
}

/** Why a rule does not release on `date`, as the end of a sentence; null when it does. */
function noReleaseReason(m: Methodology, entry: MethodologyMetric, date: string): string | null {
  if (isFrozen(m, entry)) return "while frozen";
  if (isReleaseDay(entry.rule.schedule, date)) return null;
  return `which its schedule ${entry.rule.schedule} does not release on`;
}

function notRepeated(series: string): string {
  return `held point ${series} does not repeat the latest revision of its last release published before it`;
}

/**
 * P1 to P5 for one point item: what it is, and what is wrong with it. An item
 * whose last release was not read is judged only as far as the item itself
 * tells.
 */
function judgePoint(
  o: Observed,
  date: string,
  rule: { m: Methodology; entry: MethodologyMetric },
  earlier: EarlierReleases,
  recordTimes: RecordTimes,
): { found: PointClass; warnings: string[] } {
  const { item } = o;
  const series = seriesName(item);
  const reason = noReleaseReason(rule.m, rule.entry, date);
  const release = (first: string[]) => ({
    found: "release" as const,
    warnings: [...first, ...pointReleaseWarnings(item, date, rule.entry, earlier)],
  });
  if (o.revision > 1) {
    const text = `correction ${item.item_id} of ${series}`;
    if (reason === null) return release([]);
    return release([
      reason === "while frozen"
        ? `${text} was published while frozen`
        : `${text} is on ${date}, ${reason}`,
    ]);
  }
  const { candidates, settled } = earlier;
  const releasesToday =
    reason === null && item.release.value_as_of === ruleValueDate(rule.entry, date);
  if (candidates.some((c) => c.repeats(item)))
    return { found: releasesToday ? "either" : "hold", warnings: [] };
  // Two snapshots made in one catch-up run can share a released_at, so an item with the
  // value date of today's release is one, whatever else it shares with the last release.
  // Unless a release, or its correction, was not read: a hold of it reaches this value date
  // after a new methodology raised `lag_days`.
  if (releasesToday)
    return settled || lagDays(rule.entry.rule) === 0
      ? release([])
      : { found: "either", warnings: [] };
  if (!settled) return { found: "hold", warnings: [] };
  const holds = recordTimes.repeatsLater(o) || candidates.some((c) => c.sharesDate(item));
  if (holds) return { found: "hold", warnings: [notRepeated(series)] };
  if (reason === null) return release([]);
  return release([
    `point ${series} released on ${date}${reason === "while frozen" ? " " : ", "}${reason}`,
  ]);
}

/** P6 for one item. */
function nextReleaseWarnings(item: HashedItem, frozen: boolean): string[] {
  const next = item.release.next_release_not_before;
  if (frozen === (next === null)) return [];
  return [
    frozen
      ? `next_release_not_before is ${next}, but the metric is frozen`
      : "next_release_not_before is null, but the metric is not frozen",
  ];
}

/**
 * P1 to P6 over the archives read, for every point series they hold. Every
 * finding is a warning: the documents broke these rules before a tool checked
 * them, and a feed that breaks one still validates. Each item is judged under
 * the methodology it cites. An item whose methodology was not read, or that
 * lists it as a flow, is left out.
 */
export function pointSeriesWarnings(input: SeriesInput): SeriesFinding[] {
  const { read, consecutive, fromFeedStart } = readOrder(input);
  const warnings: SeriesFinding[] = [];
  const series = new Map<string, (PointDay | undefined)[]>();
  /** Per read date: the record time of its revision 1. */
  const recordedAt: string[] = [];
  /** Per read date: the index of the first date of its run of consecutive snapshots. */
  const runStart: number[] = [];
  for (const [i, date] of read.entries()) {
    const prev = read[i - 1];
    runStart.push(prev !== undefined && consecutive(prev, date) ? (runStart[i - 1] ?? i) : i);
    const snapshots = [...(input.archives.get(date) ?? [])].sort(
      (a, b) => Number(a.revision) - Number(b.revision),
    );
    recordedAt.push(snapshots[0]?.declaration.record_time ?? "");
    for (const s of snapshots) {
      for (const item of s.items) {
        const name = seriesName(item);
        const days = series.get(name) ?? [];
        series.set(name, days);
        const o = { item, recordTime: s.declaration.record_time, revision: Number(s.revision) };
        const day = days[i];
        if (day) day.revisions.push(o);
        else days[i] = { revisions: [o], found: "unknown" };
      }
    }
  }
  for (const name of [...series.keys()].sort()) {
    const days = series.get(name) ?? [];
    const recordTimes = new RecordTimes();
    for (const [i, day] of days.entries()) {
      const date = read[i] as string;
      const first = runStart[i] as number;
      const range = { first, last: i - 1, fromFeedStart: fromFeedStart.has(date) };
      let since = recordedAt[i - 1] ?? "";
      for (const o of day?.revisions ?? []) {
        const rule = entryOf(o.item, input.methodology);
        const at = o.recordTime;
        if (day && rule?.entry.kind === "point" && !isFlowItem(o.item)) {
          const earlier = earlierReleases(days, range, { at, since });
          const judged = judgePoint(o, date, rule, earlier, recordTimes);
          if (o.revision === 1) day.found = judged.found;
          if (day.found === "hold" && day.revisions.length === 1) {
            const last = days[i - 1];
            day.before = last?.before ?? i - 1;
          }
          const next = nextReleaseWarnings(o.item, isFrozen(rule.m, rule.entry));
          for (const message of [...judged.warnings, ...next])
            warnings.push({ subject: o.item.item_id, message });
        }
        since = at;
      }
      if (!day) continue;
      chainDay(days, range, i, day);
      for (const o of day.revisions) if (o.revision > 1 || day.found !== "hold") recordTimes.add(o);
    }
  }
  return warnings;
}
