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
import { addDays, daysBetween } from "../rules/dates.js";
import { seriesKey } from "../rules/engine.js";
import {
  correctionErrors,
  itemIdErrors,
  itemPeriodErrors,
  methodologyDocumentErrors,
  methodologyErrors,
  releaseProblems,
} from "../validate/checks.js";
import { bundledProfiles } from "../validate/profiles.js";
import { schemaProblem, validateDocument } from "../validate/schemas.js";
import {
  ClockSkewError,
  errorContext,
  LogEntryHeldError,
  PublisherError,
  RunStoppedError,
  SnapshotWarning,
  StoreBehindLedgerError,
} from "./errors.js";
import { holdsEntry, newestDeclaration } from "./log.js";
import { archiveMethodologyKey, checkMethodologyProfiles, holdoutErrors } from "./methodology.js";
import { CLOCK_TOLERANCE_MS, hasLogEntry, latestRelease, releaseTime } from "./release-times.js";
import type { PublisherContext } from "./run.js";
import type {
  ActiveDeclaration,
  ArchiveWriter,
  Methodology,
  MethodologyMetric,
  PreviousRelease,
  SnapshotKey,
  SnapshotState,
  Store,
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
/* Methodology content                                                 */
/* ------------------------------------------------------------------ */

/**
 * The revisions of `date` that count for `Store.loadPreviousRelease`, oldest
 * first: a correction only once it is anchored.
 */
async function countedRevisions(
  store: Pick<Store, "loadSnapshot">,
  feedId: string,
  date: string,
): Promise<SnapshotState[]> {
  const out: SnapshotState[] = [];
  for (let revision = 1; ; revision++) {
    const state = await store.loadSnapshot({ feed_id: feedId, date, revision });
    if (!state) return out;
    if (revision === 1 || state.anchor) out.push(state);
  }
}

/**
 * Where the methodology changes what `metric`'s series keeps from its last
 * release (S7, S9); `revisions` are those of that release's date. The last one
 * with an item of the series holds the item in effect.
 */
function seriesChanges(
  metric: MethodologyMetric,
  last: PreviousRelease,
  revisions: readonly SnapshotState[],
): string[] {
  const series = seriesKey(metric);
  const was = last.period_start === undefined ? "point" : "flow";
  const changes: string[] = [];
  if (was !== metric.kind) changes.push(`kind changed from ${was} to ${metric.kind}`);
  const unit = revisions
    .flatMap((state) => state.decide?.items ?? [])
    .filter((i) => seriesKey({ key: i.metric, dimensions: i.dimensions }) === series)
    .at(-1)?.unit;
  if (unit !== undefined && unit !== metric.unit)
    changes.push(`unit changed from ${unit} to ${metric.unit}`);
  const problems = changes.map(
    (c) => `${series}: ${c}; a series keeps both for good, so publish it under a new key`,
  );
  if (was === "point" || metric.kind === "point") return problems;
  const first = last.first_period_start;
  if (first === undefined)
    throw new PublisherError(
      `${series}: the store returned a flow release without its first_period_start`,
      { code: "store_invalid" },
    );
  if (first !== `${metric.series_start}T00:00:00Z`)
    problems.push(
      `${series}: series_start ${metric.series_start} differs from its first released period, which starts ${first}; a released flow keeps its series_start`,
    );
  return problems;
}

/**
 * Refuses a methodology that changes the unit or the kind of a series already
 * released, or a released flow's `series_start`: readers refuse the series for
 * good from that item on (VERIFY.md S7 and S9). After an anchored correction
 * that changed the unit, the corrected unit is the one to keep: a held item
 * repeats the corrected value. Call it when a service starts; the publisher
 * refuses it too, before it computes a day or a correction.
 */
export async function assertSeriesKept(
  store: Pick<Store, "latestDecidedDate" | "loadPreviousRelease" | "loadSnapshot">,
  methodology: Methodology,
): Promise<void> {
  const feedId = methodology.feed_id;
  const latest = await store.latestDecidedDate(feedId);
  if (latest === null) return;
  const problems: string[] = [];
  /** Most series were released on the same day. */
  const days = new Map<string, SnapshotState[]>();
  for (const metric of methodology.metrics) {
    const last = await store.loadPreviousRelease(feedId, seriesKey(metric), addDays(latest, 1));
    if (!last) continue;
    const { date } = last;
    const revisions = days.get(date) ?? (await countedRevisions(store, feedId, date));
    days.set(date, revisions);
    problems.push(...seriesChanges(metric, last, revisions));
  }
  if (problems.length > 0)
    throw new PublisherError(problems.join("; "), { code: "methodology_invalid" });
}

/**
 * Refuses a methodology that readers would refuse, with every item decided
 * under it: its schema, its rules and, when the host gives
 * `PublisherConfig.profiles`, its profiles' rules. Those are the bundled
 * profiles' as well as the given ones': a reader without the host's profiles
 * checks the bundled ones, also when the host has its own copy of one. Also
 * one whose holdout steps the rule engine would select wrongly.
 * `parseMethodology` checks all but the profiles of a file; this covers one
 * built in code.
 */
export function assertMethodologyReadable(ctx: PublisherContext): void {
  const { methodology, config } = ctx;
  const { profiles } = config;
  const schema = validateDocument("methodology", methodology).map(schemaProblem);
  const problems =
    schema.length > 0
      ? schema
      : [
          ...methodologyDocumentErrors(methodology),
          ...holdoutErrors(methodology),
          ...(profiles ? [bundledProfiles(), profiles] : []).flatMap(
            (known) => checkMethodologyProfiles(methodology, known).errors,
          ),
        ];
  if (problems.length === 0) return;
  throw new PublisherError(
    `methodology ${methodology.name} is refused, since its items would be wrong or fail validation: ${[...new Set(problems)].join("; ")}`,
    { code: "methodology_invalid" },
  );
}

/**
 * Refuses decided items that fail a reader's check of a single item, before
 * the decision is saved. The checks above leave little: a methodology URL that
 * is not one, or a store that returned another release than it saved.
 */
export function assertItemsReadable(methodology: Methodology, items: readonly HashedItem[]): void {
  const problems = items.flatMap((item) =>
    [
      ...validateDocument("item", item).map(schemaProblem),
      ...itemIdErrors(item, methodology.feed_id),
      ...(correctionErrors(item) ?? []),
      ...methodologyErrors(item, methodology),
      ...itemPeriodErrors(item, methodology),
      ...releaseProblems(item).errors,
    ].map((problem) => `${item.item_id}: ${problem}`),
  );
  if (problems.length === 0) return;
  throw new PublisherError(
    `items that readers would refuse; nothing was decided: ${[...new Set(problems)].join("; ")}`,
  );
}

/* ------------------------------------------------------------------ */
/* Order of snapshots                                                  */
/* ------------------------------------------------------------------ */

/**
 * The dates from `from` through `through` whose snapshot may not be complete:
 * all of them for a store without `Store.incompleteDates`.
 */
export async function datesToFinish(
  store: Store,
  feedId: string,
  from: string,
  through: string,
): Promise<string[]> {
  if (store.incompleteDates) return store.incompleteDates(feedId, from, through);
  return Array.from({ length: daysBetween(from, through) + 1 }, (_, i) => addDays(from, i));
}

/**
 * Refuses to start a correction while a later day is decided and not
 * published. A held item of that day repeats the release as it was when the
 * day was decided, so a correction recorded before it would make it wrong for
 * good (SPEC.md 4.2, 4.4), and a correction published before it leaves readers
 * a gap. Every later day is looked at: a host that runs days itself can publish
 * one while the day before it is anchored and not published. A day decided
 * with no items is never published. A correction that has its log entry already
 * is finished first instead, since the day waits for it.
 */
export async function assertLaterDaysPublished(
  ctx: PublisherContext,
  key: SnapshotKey,
): Promise<void> {
  const { store } = ctx.adapters;
  const { feed_id, date, revision } = key;
  const newest = await store.latestDecidedDate(feed_id);
  if (newest === null || newest <= date) return;
  if (await hasLogEntry(store, key)) return;
  for (const day of await datesToFinish(store, feed_id, addDays(date, 1), newest)) {
    const state = await store.loadSnapshot({ feed_id, date: day, revision: 1 });
    if (state?.decide?.items.length && !state.publish)
      throw new LogEntryHeldError(
        `snapshot ${day} r1 is decided and not published; finish it before the correction ${date} r${revision}`,
      );
  }
}

/** Per store and feed, the dates among which `assertEarlierDaysLogged` found nothing. */
const settledDays = new WeakMap<Store, Map<string, { from: string; through: string }>>();

/**
 * Before the day `key` is decided. Settled days are decided for good, unless
 * someone removed them from the store: then this one can end without an entry.
 */
export function forgetSettled(store: Store, { feed_id, date }: SnapshotKey): void {
  const settled = settledDays.get(store);
  if ((settled?.get(feed_id)?.through ?? "") >= date) settled?.delete(feed_id);
}

/**
 * Where to start looking for a day that is decided and not in the log: after
 * `newest`, the newest day before `key` in the log, since that one went past
 * the days before it, which can no longer be put right. With no such day, at
 * the feed's start, or at the earliest date known to be decided when that is
 * earlier: without `feedStart`, a day is known by a series still listed.
 */
async function firstUnloggedDate(
  ctx: PublisherContext,
  { feed_id, date }: SnapshotKey,
  newest: string | undefined,
  latest: string,
): Promise<string> {
  if (newest !== undefined) return addDays(newest, 1);
  const dates = [ctx.config.feedStart ?? latest, latest];
  for (const metric of ctx.methodology.metrics) {
    const last = await ctx.adapters.store.loadPreviousRelease(feed_id, seriesKey(metric), date);
    if (last) dates.push(last.date);
  }
  return dates.sort()[0] as string;
}

/**
 * Refuses to go on with a day that has no log entry while an earlier one is
 * decided with items and has none: its log step failed, or the process stopped
 * there. This day may hold what that one released and would be recorded before
 * it, which readers refuse for good (SPEC.md 4.2, 4.4). A day decided already
 * waits too: a version before 0.16 decided it without this check. It looks at
 * earlier days only, so the earliest one can always be finished. The day it
 * names may itself wait for an earlier one.
 */
export async function assertEarlierDaysLogged(
  ctx: PublisherContext,
  key: SnapshotKey,
  latest: string,
): Promise<void> {
  const { store } = ctx.adapters;
  const { feed_id, date } = key;
  const logged = (await store.loadLog(feed_id)).flatMap((r) =>
    r.key.revision === 1 ? [r.key.date] : [],
  );
  // With its own entry it is finished first: every other snapshot waits for it.
  if (logged.includes(date)) return;
  const newest = logged
    .filter((d) => d < date)
    .sort()
    .at(-1);
  const dayBefore = addDays(date, -1);
  // The usual case: the day before is in the log.
  if (newest === dayBefore) return;
  const settled = settledDays.get(store) ?? new Map<string, { from: string; through: string }>();
  settledDays.set(store, settled);
  const first = await firstUnloggedDate(ctx, key, newest, latest);
  const done = settled.get(feed_id);
  const known = done !== undefined && done.from <= first && first <= done.through;
  const from = known ? addDays(done.through, 1) : first;
  if (from <= dayBefore)
    for (const day of await datesToFinish(store, feed_id, from, dayBefore)) {
      const state = await store.loadSnapshot({ ...key, date: day });
      if (state?.decide?.items.length)
        throw new LogEntryHeldError(
          `snapshot ${day} r1 is decided and not in the feed's log; finish it before ${date} r1`,
        );
    }
  // No day up to the latest decided one can be decided any more; a later one can.
  const through = latest < dayBefore ? latest : dayBefore;
  if (through >= from) settled.set(feed_id, { from: known ? done.from : first, through });
}

/**
 * `dates`, the days a run through `through` looks at, with the logged days that
 * are not published first, in the log's order. No other day can enter the log
 * while one of them is not anchored, and none may be published before it. One
 * that a published day went past holds up nothing, so it comes after those, and
 * before the days without an entry: one of these may have been left out for
 * good. A day after `through` is among them when the clock was set back over
 * midnight after it was decided.
 */
export async function loggedDaysFirst(
  store: Store,
  feedId: string,
  dates: readonly string[],
  through: string,
): Promise<string[]> {
  const log = await store.loadLog(feedId);
  const newest = log.length === 0 ? null : await store.latestDecidedDate(feedId);
  const later =
    newest === null || newest <= through
      ? []
      : await datesToFinish(store, feedId, addDays(through, 1), newest);
  const asked = new Set([...dates, ...later]);
  const begun: string[] = [];
  const wentPast: string[] = [];
  let passed = false;
  for (const { key } of log.slice().reverse()) {
    const { date, revision } = key;
    // Without `incompleteDates` every day is asked for: those up to `through` are not all read here too.
    const looked = asked.has(date) && (date > through || store.incompleteDates !== undefined);
    if (revision !== 1 || (passed && !looked)) continue;
    if ((await store.loadSnapshot(key))?.publish) passed = true;
    else if (asked.has(date)) (passed ? wentPast : begun).unshift(date);
  }
  return [...new Set([...begun, ...wentPast, ...dates])];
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
 * Refuses to compute or decide while the local clock is ahead of the ledger's.
 * A ledger that cannot tell the time, or a failed call, skips the check: it is
 * an aid, and `releasedAfterRecord` still reports the damage. Returns the time
 * to release at.
 */
export async function assertClockNotAhead(ctx: PublisherContext): Promise<Date> {
  const { at, ahead } = await releaseTime(ctx);
  if (ahead <= CLOCK_TOLERANCE_MS) return at;
  throw new ClockSkewError(
    `the local clock is ${(ahead / 1000).toFixed(1)} s ahead of the ledger's; an item released now would state a release after its declaration's record time. Correct the clock (NTP); nothing was decided`,
  );
}

/** Warns when an item says it was released after its declaration was recorded (SPEC.md 4.1). */
export function releasedAfterRecord(state: SnapshotState): SnapshotWarning | null {
  const { decide, anchor, key } = state;
  if (!decide || !anchor) return null;
  const latest = latestRelease(decide.items);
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
