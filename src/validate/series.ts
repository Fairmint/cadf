/**
 * VERIFY "Check the series" (SPEC 3.3 and 4): what the items of one series
 * say together, as a pure function of the archives read.
 *
 * The items with one `value_as_of` and one `released_at` are one version of a
 * release: the item that released it and those that repeat it. The version
 * with the latest `released_at` stands, unless it is a withdrawal: then the
 * release has no value until an item gives it one again. An item is a new
 * release when none of its `value_as_of` stood when it was released.
 *
 * - S1: the items of one version carry the same value and period.
 * - S3: the periods of a flow that stand do not overlap. A gap says nothing.
 * - S4: a released value changes only through a correction that names what it
 *   replaces. A correction with another `value_as_of` than the item it
 *   replaces replaces one that repeated an earlier release.
 * - S5: a series keeps its kind and its unit, withdrawn releases aside.
 * - S6: a new release keeps its methodology's rule: `value_as_of` is on the
 *   `schedule`, at least `lag` before `as_of` and not before `series_start`,
 *   and nothing is released while frozen.
 * - S7: a new release is a multiple of `round_down`, or the value of the
 *   release before it; under `never_decrease` it is not below that value. The
 *   release before it is taken as it stood when the item was released.
 *
 * What a reader has not read breaks no rule: S4, S6 and S7 are left out for
 * an item whose release could be in a snapshot that was not read.
 */
import type { ArchiveSnapshot, HashedItem } from "../core/types.js";
import { compareInstants } from "../internal/time.js";
import type { Methodology } from "../publisher/types.js";
import { decCmp, decRoundDown } from "../rules/decimal.js";
import { isFrozen, ruleOf, seriesKeyOf } from "../rules/engine.js";
import { durationSeconds, isInstant, isScheduled, secondsBetween } from "../rules/schedule.js";
import { methodologyEntry } from "./checks.js";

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
  /** The methodology an item cites, by its URL and hash, when it was read and checked; null otherwise. */
  readonly methodology: (url: string, sha256: string) => Methodology | null;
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

function kindOf(item: HashedItem): "point" | "flow" {
  return item.period_start === undefined ? "point" : "flow";
}

/** Items whose instants are real; the item checks report the others. */
function readable(item: HashedItem): boolean {
  return [item.as_of, item.release.value_as_of, item.period_start, item.period_end].every(
    (t) => t === undefined || isInstant(t),
  );
}

/** The items of a series with one `value_as_of` and one `released_at`, in the order read. */
interface Version {
  readonly first: HashedItem;
  readonly items: HashedItem[];
}

/** The versions of each release of a series by `value_as_of`, oldest first, each list oldest `released_at` first. */
type Releases = ReadonlyMap<string, readonly Version[]>;

/** Checks S1 and S3 to S7 on every series of the archives read. */
export function seriesProblems(input: SeriesInput): SeriesProblems {
  const errors: SeriesFinding[] = [];
  const bySeries = new Map<string, HashedItem[]>();
  const read = [...input.archives.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [, snapshots] of read)
    for (const item of snapshots.flatMap((s) => s.items)) {
      if (!readable(item)) continue;
      const key = seriesKeyOf(item);
      const items = bySeries.get(key) ?? [];
      items.push(item);
      bySeries.set(key, items);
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

  const releases = releasesOf(items);
  const byId = new Map(items.map((i) => [i.item_id, i]));
  const versionOf = (item: HashedItem): Version | undefined =>
    releases
      .get(item.release.value_as_of)
      ?.find((v) => v.first.release.released_at === item.release.released_at);

  let last: HashedItem | undefined;
  for (const item of items) {
    const { value_as_of: valueAsOf } = item.release;
    if (!isTakenBack(item, releases)) {
      if (last !== undefined) {
        if (kindOf(item) !== kindOf(last))
          fail(item, `is a ${kindOf(item)}, and the series is a ${kindOf(last)}`);
        if (item.unit !== last.unit)
          fail(item, `has unit ${item.unit}, and the series ${last.unit}`);
      }
      last = item;
    }
    const replaced = item.replaces === undefined ? undefined : byId.get(item.replaces);
    if (
      replaced !== undefined &&
      replaced.release.value_as_of !== valueAsOf &&
      !originUnread(replaced) &&
      versionOf(replaced)?.first === replaced
    )
      fail(
        item,
        `replaces the release of ${replaced.release.value_as_of} in ${replaced.item_id} with one of ${valueAsOf}`,
      );
    const same = versionOf(item)?.first;
    if (
      same !== undefined &&
      (same.value !== item.value ||
        same.period_start !== item.period_start ||
        same.period_end !== item.period_end)
    )
      fail(item, `repeats the release of ${same.item_id} with another value or period`);
  }

  /** Whether an item of `version` is a correction of an item with the same `value_as_of`. */
  const isCorrection = (version: Version): boolean =>
    version.items.some(({ replaces, release }) => {
      if (replaces === undefined) return false;
      const replaced = byId.get(replaces);
      return replaced === undefined || replaced.release.value_as_of === release.value_as_of;
    });
  const inOrder = [...releases.values()];
  for (const [n, versions] of inOrder.entries())
    for (const [i, version] of versions.entries()) {
      const item = version.first;
      const before = versions[i - 1];
      if (originUnread(item)) continue;
      if (before === undefined || before.first.withdrawn) {
        if (item.withdrawn) continue;
        const before = () => releaseBefore(item, inOrder, n);
        for (const message of ruleErrors(item, before, unread, methodology)) fail(item, message);
      } else if (!isCorrection(version))
        fail(
          item,
          `restates ${before.first.item_id} with another released_at, and no correction does`,
        );
    }
  return [...errors, ...overlapErrors(releases)];
}

function releasesOf(items: readonly HashedItem[]): Releases {
  const releases = new Map<string, Map<string, Version>>();
  for (const item of items) {
    const { value_as_of: valueAsOf, released_at: releasedAt } = item.release;
    const versions = releases.get(valueAsOf) ?? new Map<string, Version>();
    releases.set(valueAsOf, versions);
    const version = versions.get(releasedAt);
    if (version) version.items.push(item);
    else versions.set(releasedAt, { first: item, items: [item] });
  }
  return new Map(
    [...releases]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([valueAsOf, versions]) => [
        valueAsOf,
        [...versions.values()].sort((a, b) => releasedOrder(a.first, b.first)),
      ]),
  );
}

/** Negative when `a` was released before `b`, 0 when at the same time. */
function releasedOrder(a: HashedItem, b: HashedItem): number {
  return compareInstants(a.release.released_at, b.release.released_at) ?? 0;
}

/** Whether `item` is a withdrawal, or one took it back: it was released no later. */
function isTakenBack(item: HashedItem, releases: Releases): boolean {
  return (releases.get(item.release.value_as_of) ?? []).some(
    ({ first }) => first.withdrawn && releasedOrder(item, first) <= 0,
  );
}

/** The release before `item`'s, as it stood when `item` was released. */
interface ReleaseBefore {
  /** Its value. A correction released in the same second may count or not, so there can be more. */
  readonly values: readonly string[];
  /** The `as_of` of the first snapshot read that holds it; null when there is none. */
  readonly asOf: string | null;
}

/** `releases` is the series, oldest first, and `item` is of the one at `index`. */
function releaseBefore(
  item: HashedItem,
  releases: readonly (readonly Version[])[],
  index: number,
): ReleaseBefore {
  const values: string[] = [];
  let asOf: string | null = null;
  for (let i = index - 1; i >= 0; i--) {
    const versions = releases[i] ?? [];
    const then = versions.filter((v) => releasedOrder(v.first, item) <= 0);
    if (then.length === 0) continue;
    const standing = then.filter((v) => releasedOrder(v.first, item) < 0).at(-1);
    const could = then.filter((v) => v === standing || releasedOrder(v.first, item) === 0);
    for (const { first } of could) if (first.value !== undefined) values.push(first.value);
    asOf = versions.map((v) => v.first.as_of).sort()[0] ?? null;
    // Whether the release before is this one, or the next one back because this was withdrawn.
    if (could.every((v) => !v.first.withdrawn)) break;
  }
  return { values, asOf };
}

/** S3, over the periods of the series that stand. */
function overlapErrors(releases: Releases): SeriesFinding[] {
  const flows = [...releases.values()]
    .flatMap((versions) => versions.at(-1)?.first ?? [])
    .filter((i) => !i.withdrawn && i.period_start !== undefined && i.period_end !== undefined)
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
  releaseBeforeIt: () => ReleaseBefore,
  unread: readonly string[] | undefined,
  methodology: SeriesInput["methodology"],
): string[] {
  const m = methodology(item.evidence.methodology, item.evidence.methodology_sha256);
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
  if (rule.round_down === undefined && rule.never_decrease !== true) return errors;
  const { value } = item;
  if (value === undefined) return errors;
  // The release before it is known only when every snapshot since was read.
  const before = releaseBeforeIt();
  const from = before.asOf ?? "";
  if (unread?.some((asOf) => asOf > from && asOf < item.as_of)) return errors;
  if (
    rule.round_down !== undefined &&
    decCmp(decRoundDown(value, rule.round_down), value) !== 0 &&
    !before.values.some((v) => decCmp(v, value) === 0)
  )
    errors.push(`value ${value} is not a multiple of round_down ${rule.round_down}`);
  if (
    rule.never_decrease === true &&
    before.values.length > 0 &&
    before.values.every((v) => decCmp(value, v) < 0)
  )
    errors.push(`value ${value} is below ${before.values.at(-1)} before it, under never_decrease`);
  return errors;
}
