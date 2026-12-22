/**
 * Checks around the steps of a snapshot that stop a mistake while it can
 * still be undone (a reused methodology name, a store that is an old copy, a
 * clock ahead of the ledger), and the ones that only report it.
 *
 * What is decided and anchored is permanent, so each check runs before the
 * step that would make its problem so.
 */
import { utf8 } from "../core/bytes.js";
import { canonicalize } from "../core/canonical-json.js";
import type { HashedItem } from "../core/types.js";
import { compareUtcTimestamps, isoSeconds } from "../internal/time.js";
import { addDays } from "../rules/dates.js";
import {
  ClockSkewError,
  CorrectionTooEarlyError,
  errorContext,
  LogEntryHeldError,
  PublisherError,
  RunStoppedError,
  SnapshotWarning,
  StoreBehindLedgerError,
} from "./errors.js";
import { holdsEntry, newestDeclaration } from "./log.js";
import { archiveMethodologyKey } from "./methodology.js";
import type { PublisherContext } from "./run.js";
import type {
  ActiveDeclaration,
  ArchiveWriter,
  Methodology,
  SnapshotKey,
  SnapshotState,
} from "./types.js";

/** Throws `RunStoppedError` once the run's signal is aborted. */
export function assertRunning(ctx: Pick<PublisherContext, "signal">, before: string): void {
  if (ctx.signal?.aborted) throw new RunStoppedError(`stopped before ${before}`);
}

/* ------------------------------------------------------------------ */
/* Methodology name                                                    */
/* ------------------------------------------------------------------ */

function nameReused(methodology: Methodology, cause?: unknown): PublisherError {
  return new PublisherError(
    `methodology ${methodology.name} was already published with different content; give the changed file a new name, or restore the published one`,
    { code: "methodology_name_reused", cause },
  );
}

/**
 * Refuses a methodology whose name the archive already holds with different
 * content. A name is published once: every item decided under it names it with
 * the hash of what it held then. Call it when a service starts, before it
 * serves the file; the publisher refuses it too, before it decides a day.
 */
export async function assertMethodologyName(
  archive: Pick<Required<ArchiveWriter>, "get">,
  methodology: Methodology,
): Promise<void> {
  const held = await archive.get(archiveMethodologyKey(methodology));
  if (held !== null && held !== canonicalize(methodology)) throw nameReused(methodology);
}

/** Whether `put` failed because the archive holds other bytes, whatever error the writer uses. */
async function isConflict(
  archive: ArchiveWriter,
  key: string,
  text: string,
  error: unknown,
): Promise<boolean> {
  if (errorContext(error).code === "archive_conflict") return true;
  if (error instanceof Error && error.name === "ArchiveConflictError") return true;
  // The writer said nothing we know: ask it, if it can be asked. A failure here says nothing either.
  const held = await archive.get?.(key).catch(() => null);
  return typeof held === "string" && held !== text;
}

/**
 * Archives the methodology before the first decision under it is saved, so a
 * name reused for different content is refused while nothing depends on it:
 * the day is computed again under whatever file comes next. Any other failure
 * of the archive is thrown as it is, and the next run tries again.
 */
export async function archiveMethodology(ctx: PublisherContext): Promise<void> {
  const { archive } = ctx.adapters;
  const key = archiveMethodologyKey(ctx.methodology);
  const text = canonicalize(ctx.methodology);
  try {
    await archive.put(key, utf8(text), "application/json");
  } catch (error) {
    if (await isConflict(archive, key, text, error)) throw nameReused(ctx.methodology, error);
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Store against ledger                                                */
/* ------------------------------------------------------------------ */

/**
 * Refuses to go on from a store that misses entries of the feed's log: a day
 * computed again gets new salts and another release time, so it can never
 * match the declaration the ledger holds.
 *
 * An entry reserved whose anchor reply was lost is in the store already, so
 * that legitimate case is not "ahead". Nor is a declaration outside this log
 * (made by hand, or under a retired release) while the store's own head is
 * still active: the log has not moved past what the store knows. The head
 * counts as active under other observers too: an observer change whose reply
 * was lost left a copy the store does not know yet, and the next plan records
 * it (`changeObservers` in log.ts).
 */
export async function assertStoreNotBehind(ctx: PublisherContext, feedId: string): Promise<void> {
  const { ledger, store } = ctx.adapters;
  // A host's partial client: nothing to compare with.
  if (typeof ledger.activeDeclarations !== "function") return;
  const active = await ledger.activeDeclarations(feedId);
  const sizeOf = (d: ActiveDeclaration) => Number(d.history?.size ?? 0);
  const longest = active.reduce<ActiveDeclaration | null>(
    (a, b) => (sizeOf(b) > (a ? sizeOf(a) : 0) ? b : a),
    null,
  );
  if (longest === null) return;
  const onLedger = sizeOf(longest);
  const log = await store.loadLog(feedId);
  if (onLedger <= log.length) return;
  const anchored = log.filter((r) => r.contract_id !== null).at(-1);
  if (anchored) {
    const head = newestDeclaration(anchored);
    if (active.some((d) => d.contract_id === head || holdsEntry(d, anchored))) return;
  }
  throw new StoreBehindLedgerError(
    `the ledger is ahead of the store: ${feedId}'s active declaration ${longest.contract_id} commits to ${onLedger} log entries and the store holds ${log.length}, so the store is ${log.length === 0 ? "empty" : "an old copy"}. Restore the newest copy; if there is none, start a new log (docs/operating.md, "Restoring the store")`,
  );
}

/* ------------------------------------------------------------------ */
/* Clocks                                                              */
/* ------------------------------------------------------------------ */

/**
 * How far the local clock may be ahead. Twice the resolution of an HTTP
 * `Date` header, which cuts the ledger's time to the second.
 */
const CLOCK_TOLERANCE_MS = 2_000;

/**
 * Refuses to compute or decide while the local clock is ahead of the ledger's. The local
 * time is read before the ledger is asked, so a slow answer never makes the
 * local clock look ahead. A ledger that cannot tell the time, or a failed
 * call, skips the check: it is an aid, and `releasedAfterRecord` still reports
 * the damage.
 */
export async function assertClockNotAhead(ctx: PublisherContext): Promise<void> {
  const { ledger, clock } = ctx.adapters;
  if (!ledger.now) return;
  const local = clock.now().getTime();
  const there = await ledger.now().catch(() => null);
  const ahead = local - (there?.getTime() ?? Number.NaN);
  if (!(ahead > CLOCK_TOLERANCE_MS)) return;
  throw new ClockSkewError(
    `the local clock is ${(ahead / 1000).toFixed(1)} s ahead of the ledger's; an item released now would state a release after its declaration's record time. Correct the clock (NTP); nothing was decided`,
  );
}

/**
 * Refuses to go on with a correction while a later day is decided and has no
 * log entry. That day may repeat the value from before the correction, and a
 * hold recorded after a correction must repeat the corrected one (SPEC.md 4.2,
 * 4.4), so the day enters the log first. A day decided with no items never
 * enters it. A correction with an entry of its own goes on: the day waits for
 * it.
 */
export async function assertNoDecidedDayAhead(
  ctx: PublisherContext,
  key: SnapshotKey,
): Promise<void> {
  const { store } = ctx.adapters;
  const { feed_id, date, revision } = key;
  const latest = await store.latestDecidedDate(feed_id);
  if (latest === null || latest <= date) return;
  const logged = new Set(
    (await store.loadLog(feed_id)).map((r) => `${r.key.date} r${r.key.revision}`),
  );
  if (logged.has(`${date} r${revision}`)) return;
  for (let day = addDays(date, 1); day <= latest; day = addDays(day, 1)) {
    if (logged.has(`${day} r1`)) continue;
    const state = await store.loadSnapshot({ feed_id, date: day, revision: 1 });
    if (state?.decide && state.decide.items.length > 0)
      throw new LogEntryHeldError(
        `snapshot ${day} is decided and not anchored; finish it before correcting ${date}`,
      );
  }
}

/** Refuses a correction whose `releasedAt` is not after that of every flow item it replaces. */
export function assertReleasedLater(replaced: readonly HashedItem[], releasedAt: string): void {
  for (const { item_id, period_start, release } of replaced) {
    if (period_start === undefined) continue;
    if (compareUtcTimestamps(releasedAt, release.released_at) > 0) continue;
    throw new CorrectionTooEarlyError(
      `${item_id} was released at ${release.released_at}, and the clock reads ${releasedAt}; a flow is corrected only after that time. Nothing was decided; a run after that time goes on`,
    );
  }
}

/** Warns when an item says it was released after its declaration was recorded (SPEC.md 4.1). */
export function releasedAfterRecord(state: SnapshotState): SnapshotWarning | null {
  const { decide, anchor, key } = state;
  if (!decide || !anchor) return null;
  const latest = decide.items
    .map((i) => i.release.released_at)
    .reduce((a, b) => (compareUtcTimestamps(a, b) >= 0 ? a : b), "0000-01-01T00:00:00Z");
  if (compareUtcTimestamps(latest, anchor.record_time) <= 0) return null;
  return new SnapshotWarning(
    "released_after_record",
    `snapshot ${key.date} r${key.revision}: released_at ${latest} is after the declaration's record time ${anchor.record_time}, so its items fail validation for good; the local clock is ahead of the ledger's`,
  );
}

/**
 * How many of the newest log entries are searched for a snapshot that was not
 * finished in its turn. The job resumes a correction among them, the service
 * refuses another signing key while one of them needs the old one, and a new
 * `published_at` follows theirs, so all three must look equally far back.
 */
export const RECENT_ENTRIES = 10;
/** A published time moved further than this is worth a warning. */
const MOVED_WARNING_MS = 60_000;

interface Published {
  at: string;
  key: SnapshotKey;
}

/** The feed's order of snapshots: publication time, then date, then revision (SPEC.md 9.2). */
function compareInFeed(a: Published, b: Published): number {
  if (a.at !== b.at) return compareUtcTimestamps(a.at, b.at);
  if (a.key.date !== b.key.date) return a.key.date < b.key.date ? -1 : 1;
  return a.key.revision - b.key.revision;
}

/**
 * The published snapshot of the feed that sorts last, other than `key`. Reads
 * the newest published day, and any correction near the end of the log: one
 * can be published after days that entered the log later.
 */
async function newestPublished(ctx: PublisherContext, key: SnapshotKey): Promise<Published | null> {
  const { store } = ctx.adapters;
  let newest: Published | null = null;
  // One more: the snapshot itself is in the log by now.
  for (const record of (await store.loadLog(key.feed_id)).slice(-RECENT_ENTRIES - 1).reverse()) {
    if (record.key.date === key.date && record.key.revision === key.revision) continue;
    if (newest !== null && record.key.revision === 1) continue;
    const at = (await store.loadSnapshot(record.key))?.publish?.published_at;
    if (at === undefined) continue;
    const found = { at, key: record.key };
    if (newest === null || compareInFeed(found, newest) > 0) newest = found;
  }
  return newest;
}

/**
 * The snapshot's `published_at`: now, or, when the local clock is behind the
 * newest published snapshot, that snapshot's time (a second later when the two
 * would otherwise sort the wrong way round). A reader polls from the last
 * position it read, so a snapshot sorted before it would never be read.
 */
export async function publicationTime(
  ctx: PublisherContext,
  key: SnapshotKey,
): Promise<{ published_at: string; warning: SnapshotWarning | null }> {
  const now = isoSeconds(ctx.adapters.clock.now());
  const newest = await newestPublished(ctx, key);
  if (newest === null || compareInFeed({ at: now, key }, newest) > 0)
    return { published_at: now, warning: null };
  const floor = Date.parse(newest.at);
  const published_at =
    compareInFeed({ at: newest.at, key }, newest) > 0
      ? newest.at
      : isoSeconds(new Date(floor + 1_000));
  const moved = Date.parse(published_at) - Date.parse(now);
  return {
    published_at,
    warning:
      moved <= MOVED_WARNING_MS
        ? null
        : new SnapshotWarning(
            "published_at_moved",
            `snapshot ${key.date} r${key.revision}: published at ${published_at}, not ${now}, to stay after the feed's newest snapshot; the local clock is behind, or was ahead when that one was published. Readers see it from ${published_at} on`,
          ),
  };
}
