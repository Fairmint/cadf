/**
 * Checks of `released_at` against the clocks, before a snapshot is decided and
 * before it is anchored. An item's release time can never be changed, and
 * readers compare it with its declaration's record time (SPEC.md 4.1), with
 * the flow release before it (VERIFY.md S2) and with the flow item it corrects
 * (SPEC.md 8). A clock that is behind, or once ran ahead, breaks each of these
 * for good.
 */
import type { HashedItem } from "../core/types.js";
import { compareUtcTimestamps } from "../internal/time.js";
import { seriesKey } from "../rules/engine.js";
import { CorrectionTooEarlyError, PublisherError, ReleaseTooEarlyError } from "./errors.js";
import type { PublisherContext } from "./run.js";
import type { DecideOutput, PreviousRelease, SnapshotKey, SnapshotState, Store } from "./types.js";

/**
 * How far the local clock may be ahead of the ledger's. Twice the resolution
 * of an HTTP `Date` header, which cuts the ledger's time to the second. For
 * the skew check only: a release time already fixed is compared exactly.
 */
export const CLOCK_TOLERANCE_MS = 2_000;

/**
 * How long a wrong release time is waited for. A clock is mostly wrong by
 * minutes or a whole number of hours, and a feed publishes once a day, so a
 * wait this long costs a day at most.
 */
const LONGEST_WAIT_MS = 86_400_000;

const FAR_OFF = 'see docs/operating.md, "Clocks"';

/** The `seriesKey` of an item. */
export function itemSeries(item: Pick<HashedItem, "metric" | "dimensions">): string {
  return seriesKey({ key: item.metric, dimensions: item.dimensions });
}

/** The ledger's time, or null when it cannot tell it. */
async function ledgerTime(ctx: PublisherContext): Promise<number | null> {
  const { ledger } = ctx.adapters;
  const time = (await ledger.now?.().catch(() => null))?.getTime();
  // An invalid `Date` (a header that does not parse) has the time NaN.
  return time === undefined || Number.isNaN(time) ? null : time;
}

/**
 * The time that a snapshot decided now states as its release: the earlier of
 * the local clock and the ledger's, so that a difference within the tolerance
 * puts no release after its record time. The local time is read before the
 * ledger is asked, so a slow answer never makes the local clock look `ahead`.
 */
export async function releaseTime(ctx: PublisherContext): Promise<{ at: Date; ahead: number }> {
  const local = ctx.adapters.clock.now().getTime();
  const ledger = (await ledgerTime(ctx)) ?? local;
  return { at: new Date(Math.min(local, ledger)), ahead: local - ledger };
}

/**
 * How far `time` is ahead of when a declaration submitted now is recorded, in
 * milliseconds; 0 when it is not. By the ledger's clock (`there`) when it told the time.
 * That time may be cut to the second, so it is never later than the record time.
 */
function aheadOfRecord(ctx: PublisherContext, there: number | null, time: string): number {
  const ahead = Date.parse(time) - (there ?? ctx.adapters.clock.now().getTime());
  return ahead > 0 ? ahead : 0;
}

/**
 * Whether a release of `series` states a time more than `LONGEST_WAIT_MS`
 * after `now` that is itself wrong: later than its own declaration was recorded.
 */
async function wrongAndFarOff(
  store: Store,
  feedId: string,
  series: string,
  { date, released_at }: Pick<PreviousRelease, "date" | "released_at">,
  now: string,
): Promise<boolean> {
  if (Date.parse(released_at) - Date.parse(now) <= LONGEST_WAIT_MS) return false;
  // The last revision that states it: a correction may be right with the time that was wrong before.
  let wrong = false;
  for (let revision = 1; ; revision++) {
    const state = await store.loadSnapshot({ feed_id: feedId, date, revision });
    if (!state) return wrong;
    const stated = state.decide?.items.some(
      (i) => itemSeries(i) === series && i.release.released_at === released_at,
    );
    if (stated && state.anchor)
      wrong = compareUtcTimestamps(released_at, state.anchor.record_time) > 0;
  }
}

/** The flow items of `replaced` that a correction released at `releasedAt` is not later than. */
function notLater(replaced: readonly HashedItem[], releasedAt: string): HashedItem[] {
  return replaced.filter(
    (item) =>
      item.period_start !== undefined &&
      compareUtcTimestamps(releasedAt, item.release.released_at) <= 0,
  );
}

/**
 * Refuses a correction whose `releasedAt` is not after that of every flow item
 * it replaces: to be tried again, or for good when that time is wrong and far
 * off. The date's request would otherwise stay open as long, and no other
 * series of the date could be corrected meanwhile.
 */
export async function assertReleasedLater(
  store: Store,
  replaced: readonly HashedItem[],
  releasedAt: string,
): Promise<void> {
  const early = notLater(replaced, releasedAt);
  const [first] = early;
  if (first === undefined) return;
  for (const item of early) {
    const { released_at } = item.release;
    const release = { date: item.as_of.slice(0, 10), released_at };
    if (await wrongAndFarOff(store, item.feed_id, itemSeries(item), release, releasedAt))
      throw new PublisherError(
        `${item.item_id} says it was released at ${released_at}, after its own declaration was recorded; a flow is corrected only after that time. Correct the date's other series without it, and this one then`,
        { code: "correction_refused" },
      );
  }
  throw new CorrectionTooEarlyError(
    `${first.item_id} was released at ${first.release.released_at}, and the clock reads ${releasedAt}; a flow is corrected only after that time. Nothing was decided; a run after that time goes on`,
  );
}

/** A series about to be decided, and the release before it. */
export interface NextItem {
  /** Its `seriesKey`. */
  series: string;
  previous: PreviousRelease;
  /** Whether the item repeats that release, `released_at` included. */
  hold: boolean;
}

/** Why a held item cannot be recorded now, or null. */
function heldTooEarly(
  ctx: PublisherContext,
  there: number | null,
  { series, previous }: NextItem,
): string | null {
  const { date, period_end, released_at: last } = previous;
  if (aheadOfRecord(ctx, there, last) === 0) return null;
  const remedy = period_end === undefined ? `correct ${series} on ${date}` : FAR_OFF;
  return `${series} is held at its release of ${date}, which says it was released at ${last}; an item recorded before that time is refused by readers for good (if that time is wrong, ${remedy})`;
}

/** A flow released on a day, and the date of its release before that. */
interface FlowRelease {
  series: string;
  released_at: string;
  previousDate: string;
}

/**
 * The first of `flows`, released on `date`, that is earlier than the flow's
 * last item in the log, and that item's time. Readers compare the two
 * (VERIFY.md S2, S6), whatever a correction has said since. The last item is
 * in the day before, unless a methodology did not list the flow meanwhile. Not
 * after a release whose own time is wrong and far off.
 */
async function releasedBeforeLast(
  store: Store,
  { feed_id, date }: Pick<SnapshotKey, "feed_id" | "date">,
  flows: readonly FlowRelease[],
): Promise<{ flow: FlowRelease; last: string } | null> {
  if (flows.length === 0) return null;
  const left = new Map(flows.map((flow) => [flow.series, flow]));
  const earliest = flows.map((f) => f.previousDate).sort()[0] as string;
  const days = (await store.loadLog(feed_id))
    .flatMap(({ key }) => (key.revision === 1 ? [key.date] : []))
    .filter((d) => d < date && d >= earliest)
    .sort()
    .reverse();
  for (const day of days) {
    if (left.size === 0) break;
    const state = await store.loadSnapshot({ feed_id, date: day, revision: 1 });
    for (const item of state?.decide?.items ?? []) {
      const flow = left.get(itemSeries(item));
      if (flow === undefined) continue;
      left.delete(flow.series);
      const last = item.release.released_at;
      if (compareUtcTimestamps(flow.released_at, last) >= 0) continue;
      const release = { date: flow.previousDate, released_at: last };
      if (!(await wrongAndFarOff(store, feed_id, flow.series, release, flow.released_at)))
        return { flow, last };
    }
  }
  return null;
}

/** Why the flows of `next` cannot be released on `key` at `releasedAt`. */
async function releasedTooEarly(
  store: Store,
  key: SnapshotKey,
  next: readonly NextItem[],
  releasedAt: string,
): Promise<string[]> {
  const tooEarly = (series: string, last: string) =>
    `${series} was last released at ${last}, and a flow is not released before its last release`;
  const problems: string[] = [];
  const flows: FlowRelease[] = [];
  for (const { series, previous } of next) {
    const { date, released_at } = previous;
    if (
      compareUtcTimestamps(releasedAt, released_at) < 0 &&
      !(await wrongAndFarOff(store, key.feed_id, series, previous, releasedAt))
    )
      problems.push(tooEarly(series, released_at));
    else flows.push({ series, released_at: releasedAt, previousDate: date });
  }
  // All at once: this reads the log, and the days back to the last that has each of them.
  const before = await releasedBeforeLast(store, key, flows);
  return before ? [...problems, tooEarly(before.flow.series, before.last)] : problems;
}

/**
 * Refuses to decide `next` while the clock is behind the release before it. A
 * flow's release must not be earlier than its last one; an item that repeats a
 * release must not be recorded before the time it states. A point's release
 * replaces that time, whatever it was.
 *
 * One case goes on: a flow's release after one whose time was itself wrong,
 * by more than a day. The item of that date is refused by readers already, a
 * correction of it would have to wait as long, and every other series would
 * stop meanwhile. The new item is valid, and the series check reports the one
 * step back in time.
 */
export async function assertNotBeforeLastRelease(
  ctx: PublisherContext,
  key: SnapshotKey,
  next: readonly NextItem[],
  releasedAt: string,
): Promise<void> {
  const held = next.filter((item) => item.hold);
  // Asked once, however many items are held.
  const there = held.length > 0 ? await ledgerTime(ctx) : null;
  const flows = next.filter((item) => !item.hold && item.previous.period_end !== undefined);
  const problems = [
    ...held.flatMap((item) => heldTooEarly(ctx, there, item) ?? []),
    ...(await releasedTooEarly(ctx.adapters.store, key, flows, releasedAt)),
  ];
  if (problems.length === 0) return;
  throw new ReleaseTooEarlyError(
    `the clock reads ${releasedAt}: ${problems.join("; ")}. Check the clock (NTP). Nothing was decided; a run after that time goes on`,
  );
}

/** Whether the snapshot has its entry in the feed's log: its declaration may have been submitted. */
export async function hasLogEntry(store: Store, key: SnapshotKey): Promise<boolean> {
  return (await store.loadLog(key.feed_id)).some(
    (r) => r.key.date === key.date && r.key.revision === key.revision,
  );
}

/** The latest `released_at` of a snapshot's items. */
export function latestRelease(items: readonly HashedItem[]): string {
  return items
    .map((i) => i.release.released_at)
    .reduce((a, b) => (compareUtcTimestamps(a, b) >= 0 ? a : b), "0000-01-01T00:00:00Z");
}

/** The items of a decision that release a value, or that repeat a release. */
function itemsOf(decide: DecideOutput, action: "release" | "hold"): HashedItem[] {
  const series = new Set(
    decide.decisions.flatMap((d) => (d.action === action ? [d.metric_key] : [])),
  );
  return decide.items.filter((i) => series.has(itemSeries(i)));
}

/**
 * The first held item of a decided day that does not repeat its series' last
 * release as it is now (SPEC.md 4.2, 4.4): a version before 0.16 could decide
 * a day while a correction's declaration was submitted and its reply lost.
 */
async function staleHold(
  store: Store,
  { feed_id, date }: SnapshotKey,
  decide: DecideOutput,
): Promise<HashedItem | null> {
  for (const item of itemsOf(decide, "hold")) {
    const last = await store.loadPreviousRelease(feed_id, itemSeries(item), date);
    if (!last) continue;
    const { released_at, value_as_of } = item.release;
    if (
      last.published_value !== item.value ||
      last.released_at !== released_at ||
      last.value_as_of !== value_as_of
    )
      return item;
  }
  return null;
}

/** The flows that a decided day releases, each with a release before it. */
async function flowReleases(
  store: Store,
  { feed_id, date }: SnapshotKey,
  decide: DecideOutput,
): Promise<FlowRelease[]> {
  const flows: FlowRelease[] = [];
  for (const item of itemsOf(decide, "release")) {
    if (item.period_end === undefined) continue;
    const series = itemSeries(item);
    const previous = await store.loadPreviousRelease(feed_id, series, date);
    const { released_at } = item.release;
    if (previous) flows.push({ series, released_at, previousDate: previous.date });
  }
  return flows;
}

/**
 * Before a snapshot decided by an earlier run is anchored: its items must not
 * say they were released later than now. A flow's correction must be later
 * than the item it replaces (`replaced`), which a version before 0.15 did not
 * check. A flow's release must not be earlier than the one before it, and a
 * held item must repeat its release as last corrected, which a version before
 * 0.16 did not check. All stay wrong for good once anchored.
 *
 * A decision is never taken back by the publisher (`Store`). Without a log
 * entry nothing of it was submitted, so a person may remove the snapshot from
 * the store and the date is decided again. With one, the declaration may be on
 * the ledger already and every later snapshot waits for it: a time more than a
 * day off is then anchored as it is, and reported (`releasedAfterRecord`). So
 * is a day that a later one in the log went past: it can never be decided again.
 */
export async function assertAnchorable(
  ctx: PublisherContext,
  state: SnapshotState,
  replaced: readonly HashedItem[],
): Promise<void> {
  const { key, decide } = state;
  if (!decide) return;
  const name = `snapshot ${key.date} r${key.revision}`;
  const { store } = ctx.adapters;
  const entered =
    state.log !== undefined ||
    (await hasLogEntry(store, key)) ||
    (key.revision === 1 &&
      (await store.loadLog(key.feed_id)).some(
        (r) => r.key.revision === 1 && r.key.date > key.date,
      ));
  const later = key.revision === 1 ? ", and any later day without a log entry," : "";
  const remove = `remove ${name}${later} from the store (docs/operating.md, "Clocks") and it is decided again`;
  const latest = latestRelease(decide.items);
  const [early] = entered ? [] : notLater(replaced, latest);
  if (early !== undefined)
    throw new PublisherError(
      `${name} was decided by an earlier version, no later than ${early.item_id} was released (${early.release.released_at}); readers would refuse it and every item after it. Nothing was submitted: ${remove}`,
      { code: "correction_refused" },
    );
  const day = entered || key.revision > 1 ? null : decide;
  const stale = day && (await staleHold(store, key, day));
  if (stale)
    throw new PublisherError(
      `${name} was decided by an earlier version while a correction was on its way: it holds ${itemSeries(stale)} at a release that was corrected since; readers would refuse that for good. Nothing was submitted: ${remove}`,
    );
  const back = day && (await releasedBeforeLast(store, key, await flowReleases(store, key, day)));
  if (back)
    throw new PublisherError(
      `${name} was decided by an earlier version with the clock behind: it releases ${back.flow.series} at ${back.flow.released_at}, before the release before it (${back.last}); readers would refuse that for good. Nothing was submitted: ${remove}`,
      { code: "release_too_early" },
    );
  const ahead = aheadOfRecord(ctx, await ledgerTime(ctx), latest);
  if (ahead === 0 || (entered && ahead > LONGEST_WAIT_MS)) return;
  throw new ReleaseTooEarlyError(
    `${name} says it was released at ${latest}, and that time has not come: the clock ran ahead when it was decided. Anchored now, readers would refuse it for good. A run after that time goes on${entered ? "" : `; when that is too long, ${remove}`}`,
  );
}
