/**
 * VERIFY "Check the series" (SPEC 3.3 and 4): what the items of one series
 * say together, as a pure function of the archives read.
 *
 * - S1: items with the same `value_as_of` and `released_at` are one release
 *   and carry the same value and period.
 * - S2: `value_as_of` never goes back from one snapshot to the next.
 * - S3: the periods of a flow do not overlap. A gap says nothing.
 * - S4: a released value changes only through a correction: an item with an
 *   earlier item's `value_as_of` has its `released_at`, or a correction's.
 * - S5: a series keeps its kind and its unit.
 * - S6: a new release keeps its methodology's rule: `value_as_of` is on the
 *   `schedule`, at least `lag` before `as_of` and not before `series_start`,
 *   and nothing is released while frozen.
 * - S7: a new release is a multiple of `round_down`, or an earlier value; under
 *   `never_decrease` it is not below the release before it.
 *
 * What a reader has not read breaks no rule: S4, S6 and S7 are left out for
 * an item whose release could be in a snapshot that was not read.
 */
import { canonicalize } from "../core/canonical-json.js";
import type { ArchiveSnapshot, HashedItem } from "../core/types.js";
import type { Methodology } from "../publisher/types.js";
import { decCmp, decRoundDown } from "../rules/decimal.js";
import { isFrozen, ruleOf } from "../rules/engine.js";
import { durationSeconds, isInstant, isScheduled, secondsBetween } from "../rules/schedule.js";
import { methodologyEntry, parseRevision } from "./checks.js";

/** What the series checks read of a snapshot. An `ArchiveSnapshot` is one. */
export interface SeriesSnapshot {
  readonly revision: ArchiveSnapshot["revision"];
  readonly items: readonly HashedItem[];
}

export interface SeriesInput {
  /** The snapshots read, by `as_of`, in revision order. An empty list is one not read. */
  readonly archives: ReadonlyMap<string, readonly SeriesSnapshot[]>;
  /**
   * The `as_of` of every snapshot the feed has, when known (from its verified
   * log). Without it, S4, S6 and S7 are not checked.
   */
  readonly asOfs?: readonly string[];
  /** The methodology an item cites, by URL, when it was read and checked; null otherwise. */
  readonly methodology: (url: string) => Methodology | null;
}

export interface SeriesFinding {
  /** The item the finding is about. */
  readonly subject: string;
  readonly message: string;
}

export interface SeriesProblems {
  readonly errors: readonly SeriesFinding[];
  /** How many items were compared with an earlier one of their series. */
  readonly compared: number;
}

/** How findings name a series: its metric, then its dimensions when it has any. */
export function seriesName(item: Pick<HashedItem, "metric" | "dimensions">): string {
  return Object.keys(item.dimensions).length === 0
    ? item.metric
    : `${item.metric} ${canonicalize(item.dimensions)}`;
}

function isCorrection(item: HashedItem): boolean {
  return (parseRevision(item.item_id)?.revision ?? 1) > 1;
}

function kindOf(item: HashedItem): "point" | "flow" {
  return item.period_start === undefined ? "point" : "flow";
}

/** Items whose instants are real; the item checks report the others. */
function readable(item: HashedItem): boolean {
  return [item.as_of, item.release.value_as_of, item.period_start, item.period_end].every(
    (t) => t === undefined || isInstant(t),
  );
}

/** One release of a series: every item with its `value_as_of`, by `released_at`. */
interface ReleaseItems {
  first: HashedItem;
  byReleasedAt: Map<string, HashedItem>;
}

/** Checks S1 to S7 on every series of the archives read. */
export function seriesProblems(input: SeriesInput): SeriesProblems {
  const errors: SeriesFinding[] = [];
  const bySeries = new Map<string, HashedItem[]>();
  const read = [...input.archives.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [, snapshots] of read)
    for (const item of snapshots.flatMap((s) => s.items)) {
      if (!readable(item)) continue;
      const items = bySeries.get(seriesName(item)) ?? [];
      items.push(item);
      bySeries.set(seriesName(item), items);
    }
  const unread = input.asOfs?.filter((asOf) => !input.archives.get(asOf)?.length).sort();
  let compared = 0;
  for (const items of bySeries.values()) {
    compared += items.length - 1;
    errors.push(...checkSeries(items, unread, input.methodology));
  }
  return { errors, compared };
}

function checkSeries(
  items: readonly HashedItem[],
  unread: readonly string[] | undefined,
  methodology: SeriesInput["methodology"],
): SeriesFinding[] {
  const errors: SeriesFinding[] = [];
  const fail = (item: HashedItem, message: string): void => {
    errors.push({ subject: item.item_id, message });
  };
  /** Whether an unread snapshot could hold an earlier item with this item's `value_as_of`. */
  const originUnread = (item: HashedItem): boolean =>
    unread === undefined ||
    unread.some((asOf) => asOf >= item.release.value_as_of && asOf < item.as_of);

  const releases = new Map<string, ReleaseItems>();
  const values: string[] = [];
  let last: HashedItem | undefined;
  /** The release with the latest `value_as_of` so far. */
  let newest: ReleaseItems | undefined;
  for (const item of items) {
    const { value_as_of: valueAsOf, released_at: releasedAt } = item.release;
    const correction = isCorrection(item);
    if (last !== undefined) {
      if (kindOf(item) !== kindOf(last))
        fail(item, `is a ${kindOf(item)}, and the series is a ${kindOf(last)}`);
      if (item.unit !== last.unit) fail(item, `has unit ${item.unit}, and the series ${last.unit}`);
      if (!correction && valueAsOf < last.release.value_as_of)
        fail(
          item,
          `value_as_of ${valueAsOf} goes back from ${last.release.value_as_of} in ${last.item_id}`,
        );
    }
    last = item;

    const known = releases.get(valueAsOf);
    if (known === undefined) {
      if (!correction && !originUnread(item))
        for (const message of ruleErrors(item, newest, values, unread, methodology))
          fail(item, message);
      const release = {
        first: item,
        byReleasedAt: new Map([[releasedAt, item]]),
      };
      releases.set(valueAsOf, release);
      newest = release;
    } else {
      const same = known.byReleasedAt.get(releasedAt);
      if (same === undefined) {
        if (!correction && !originUnread(item))
          fail(
            item,
            `restates ${known.first.item_id} with another released_at, and no correction does`,
          );
      } else if (
        same.value !== item.value ||
        same.period_start !== item.period_start ||
        same.period_end !== item.period_end
      )
        fail(item, `repeats the release of ${same.item_id} with another value or period`);
      if (same === undefined) known.byReleasedAt.set(releasedAt, item);
    }
    values.push(item.value);
  }
  return [...errors, ...overlapErrors([...releases.values()])];
}

/** S3, over the distinct periods of the series. */
function overlapErrors(releases: readonly ReleaseItems[]): SeriesFinding[] {
  const flows = releases
    .map((r) => r.first)
    .filter((i) => i.period_start !== undefined && i.period_end !== undefined)
    .sort((a, b) => ((a.period_end as string) < (b.period_end as string) ? -1 : 1));
  return flows.flatMap((item, i) => {
    const before = flows[i - 1];
    return before && (item.period_start as string) < (before.period_end as string)
      ? [
          {
            subject: item.item_id,
            message: `period ${item.period_start}/${item.period_end} overlaps ${before.period_start}/${before.period_end} in ${before.item_id}`,
          },
        ]
      : [];
  });
}

/** S6 and S7, for an item known to be a new release. */
function ruleErrors(
  item: HashedItem,
  before: ReleaseItems | undefined,
  values: readonly string[],
  unread: readonly string[] | undefined,
  methodology: SeriesInput["methodology"],
): string[] {
  const m = methodology(item.evidence.methodology);
  const entry = m && methodologyEntry(item, m);
  if (!m || !entry) return [];
  const rule = ruleOf(entry);
  const { value_as_of: valueAsOf } = item.release;
  const errors: string[] = [];
  if (isFrozen(m, entry)) errors.push("is released while its methodology freezes it");
  if (rule.schedule && !isScheduled(rule.schedule, valueAsOf))
    errors.push(
      `value_as_of ${valueAsOf} is not on the schedule ${rule.schedule.every} from ${rule.schedule.from}`,
    );
  if (rule.lag !== undefined && secondsBetween(valueAsOf, item.as_of) < durationSeconds(rule.lag))
    errors.push(`value_as_of ${valueAsOf} is less than ${rule.lag} before as_of ${item.as_of}`);
  const start = item.period_start ?? valueAsOf;
  if (entry.series_start !== undefined && start < entry.series_start)
    errors.push(`describes ${start}, before series_start ${entry.series_start}`);
  // The release before it is known only when every snapshot since was read.
  const from = before?.first.as_of ?? "";
  if (unread?.some((asOf) => asOf > from && asOf < item.as_of)) return errors;
  if (
    rule.round_down !== undefined &&
    decCmp(decRoundDown(item.value, rule.round_down), item.value) !== 0 &&
    !values.some((v) => decCmp(v, item.value) === 0)
  )
    errors.push(`value ${item.value} is not a multiple of round_down ${rule.round_down}`);
  const earlier = [...(before?.byReleasedAt.values() ?? [])].map((i) => i.value);
  if (
    rule.never_decrease === true &&
    earlier.length > 0 &&
    earlier.every((v) => decCmp(item.value, v) < 0)
  )
    errors.push(`value ${item.value} is below ${earlier.at(-1)} before it, under never_decrease`);
  return errors;
}
