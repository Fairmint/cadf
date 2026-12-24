/**
 * Checks of `released_at` against the clocks, before a snapshot is decided and
 * before it is anchored. An item's release time can never be changed, and
 * readers compare it with its declaration's record time (SPEC.md 4.1) and with
 * the item it corrects (SPEC.md 8). A clock that is behind, or once ran ahead,
 * breaks both for good.
 */
import type { HashedItem } from "../core/types.js";
import { compareUtcTimestamps } from "../internal/time.js";
import {
  CorrectionTooEarlyError,
  PublisherError,
  ReleaseTooEarlyError,
  SnapshotWarning,
} from "./errors.js";
import type { PublisherContext } from "./run.js";
import type { PreviousRelease, SnapshotKey, SnapshotState, Store } from "./types.js";

/**
 * How far the local clock may be ahead of the ledger's. Twice the resolution
 * of an HTTP `Date` header, which cuts the ledger's time to the second. For
 * the skew check only: a release time already fixed is compared exactly.
 */
export const CLOCK_TOLERANCE_MS = 2_000;

/**
 * How long a wrong release time is waited for. A clock is mostly wrong by
 * minutes or a whole number of hours, so a longer wait would not end soon.
 */
const LONGEST_WAIT_MS = 86_400_000;

const FAR_OFF = 'see docs/troubleshooting.md, "Clocks"';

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
  return Math.max(ahead, 0);
}

/**
 * Whether `item` states a release more than `LONGEST_WAIT_MS` after `now`
 * that is itself wrong: later than its own declaration was recorded.
 */
async function wrongAndFarOff(store: Store, item: HashedItem, now: string): Promise<boolean> {
  const { released_at } = item.release;
  if (Date.parse(released_at) - Date.parse(now) <= LONGEST_WAIT_MS) return false;
  for (let revision = 1; ; revision++) {
    const state = await store.loadSnapshot({ feed_id: item.feed_id, as_of: item.as_of, revision });
    if (!state) return false;
    if (state.decide?.items.some((i) => i.item_id === item.item_id))
      return (
        state.anchor !== undefined &&
        compareUtcTimestamps(released_at, state.anchor.record_time) > 0
      );
  }
}

/**
 * Refuses a correction whose `releasedAt` is not after that of every item it
 * replaces, since readers take the latest release: to be tried again, or for
 * good when that time is wrong and far off. The request would otherwise stay
 * open as long, and no other series of the snapshot could be corrected.
 */
export async function assertReleasedLater(
  store: Store,
  replaced: readonly HashedItem[],
  releasedAt: string,
): Promise<void> {
  const early = replaced.filter(
    (item) => compareUtcTimestamps(releasedAt, item.release.released_at) <= 0,
  );
  const [first] = early;
  if (first === undefined) return;
  for (const item of early) {
    if (await wrongAndFarOff(store, item, releasedAt))
      throw new PublisherError(
        `${item.item_id} says it was released at ${item.release.released_at}, after its own declaration was recorded; it is corrected only after that time. Correct the snapshot's other series without it, and this one then`,
        { code: "correction_refused" },
      );
  }
  throw new CorrectionTooEarlyError(
    `${first.item_id} was released at ${first.release.released_at}, and the clock reads ${releasedAt}; an item is corrected only after that time. Nothing was decided; a run after that time goes on`,
  );
}

/** A series about to be held at the release before it. */
export interface HeldItem {
  /** Its `seriesKey`. */
  series: string;
  previous: PreviousRelease;
}

/**
 * Refuses to decide `held` while the clock is behind the releases it repeats:
 * an item must not be recorded before the time it states. Returns the series
 * whose time is wrong and more than a day off: the snapshot goes on without
 * them (`releaseAheadWarning`) and does not wait for that time.
 */
export async function assertHoldsReleased(
  ctx: PublisherContext,
  held: readonly HeldItem[],
): Promise<Set<string>> {
  if (held.length === 0) return new Set();
  // Asked once, however many items are held.
  const there = await ledgerTime(ctx);
  const ahead = held.map((h) => ({ ...h, by: aheadOfRecord(ctx, there, h.previous.released_at) }));
  const problems = ahead
    .filter(({ by }) => by > 0 && by <= LONGEST_WAIT_MS)
    .map(
      ({ series, previous: { as_of, released_at } }) =>
        `${series} is held at its release of ${as_of}, which says it was released at ${released_at}; an item recorded before that time is refused by readers for good`,
    );
  if (problems.length === 0)
    return new Set(ahead.filter(({ by }) => by > 0).map(({ series }) => series));
  throw new ReleaseTooEarlyError(
    `${problems.join("; ")}. Check the clock (NTP). Nothing was decided; a run after that time goes on`,
  );
}

/** The series a snapshot left out because their last release states a time far ahead, or null. */
export function releaseAheadWarning({ key, decide }: SnapshotState): SnapshotWarning | null {
  const out = (decide?.decisions ?? []).filter((d) => d.outcomes?.includes("release_time_ahead"));
  if (out.length === 0) return null;
  return new SnapshotWarning(
    "release_time_ahead",
    `snapshot ${key.as_of} r${key.revision} leaves out ${out.map((d) => d.metric_key).join(", ")}: the last release states a released_at more than a day ahead, which no item may repeat before that time; ${FAR_OFF}`,
  );
}

/** Whether the snapshot has its entry in the feed's log: its declaration may have been submitted. */
export async function hasLogEntry(store: Store, key: SnapshotKey): Promise<boolean> {
  return (await store.loadLog(key.feed_id)).some(
    (r) => r.key.as_of === key.as_of && r.key.revision === key.revision,
  );
}

/** The latest `released_at` of a snapshot's items. */
export function latestRelease(items: readonly HashedItem[]): string {
  return items
    .map((i) => i.release.released_at)
    .reduce((a, b) => (compareUtcTimestamps(a, b) >= 0 ? a : b), "0000-01-01T00:00:00Z");
}

/**
 * Before a snapshot decided by an earlier run is anchored: its items must not
 * say they were released later than now, which stays wrong for good once
 * anchored.
 *
 * A decision is never taken back by the publisher (`Store`). Without a log
 * entry nothing of it was submitted, so a person may remove the snapshot from
 * the store and it is decided again. With one, the declaration may be on the
 * ledger already and every later snapshot waits for it: a time more than a day
 * off is then anchored as it is, and reported (`releasedAfterRecord`).
 */
export async function assertAnchorable(ctx: PublisherContext, state: SnapshotState): Promise<void> {
  const { key, decide } = state;
  if (!decide) return;
  const latest = latestRelease(decide.items);
  const ahead = aheadOfRecord(ctx, await ledgerTime(ctx), latest);
  if (ahead === 0) return;
  const entered = state.log !== undefined || (await hasLogEntry(ctx.adapters.store, key));
  if (entered && ahead > LONGEST_WAIT_MS) return;
  const name = `snapshot ${key.as_of} r${key.revision}`;
  const remove = `; when that is too long, remove ${name} from the store and it is decided again (docs/troubleshooting.md, "Clocks")`;
  throw new ReleaseTooEarlyError(
    `${name} says it was released at ${latest}, and that time has not come: the clock ran ahead when it was decided. Anchored now, readers would refuse it for good. A run after that time goes on${entered ? "" : remove}`,
  );
}
