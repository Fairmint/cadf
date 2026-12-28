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
import { seriesKey, seriesKeyOf } from "../rules/engine.js";
import { addSeconds, scheduledBetween } from "../rules/schedule.js";
import {
  correctionErrors,
  itemIdErrors,
  itemPeriodErrors,
  methodologyDocumentErrors,
  methodologyErrors,
  releaseErrors,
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
import { holdsEntry, loadFeedLog, newestDeclaration } from "./log.js";
import {
  archiveMethodologyKey,
  checkMethodologyProfiles,
  holdoutErrors,
  unknownMemberErrors,
} from "./methodology.js";
import { CLOCK_TOLERANCE_MS, latestRelease, releaseTime } from "./release-times.js";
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
 * serves the file; the publisher refuses it too, before it decides a snapshot.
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
 * the snapshot is computed again under whatever file comes next. Any other failure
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
 * The revisions of `asOf` that count for `Store.loadPreviousRelease`, oldest
 * first: a correction only once it is anchored.
 */
async function countedRevisions(
  store: Pick<Store, "loadSnapshot">,
  feedId: string,
  asOf: string,
): Promise<SnapshotState[]> {
  const out: SnapshotState[] = [];
  for (let revision = 1; ; revision++) {
    const state = await store.loadSnapshot({ feed_id: feedId, as_of: asOf, revision });
    if (!state) return out;
    if (revision === 1 || state.anchor) out.push(state);
  }
}

/**
 * Where the methodology changes what `metric`'s series keeps from its last
 * release (VERIFY.md S5); `revisions` are those of the snapshot that released it. The last one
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
    .filter((i) => seriesKeyOf(i) === series)
    .at(-1)?.unit;
  if (unit !== undefined && unit !== metric.unit)
    changes.push(`unit changed from ${unit} to ${metric.unit}`);
  return changes.map(
    (c) => `${series}: ${c}; a series keeps both for good, so publish it under a new key`,
  );
}

/**
 * Refuses a methodology that changes the unit or the kind of a series already
 * released: readers refuse the series from that item on (VERIFY.md S5). After
 * an anchored correction that changed the unit, the corrected unit is the one
 * to keep. Call it when a service starts; the publisher refuses it too, before
 * it computes a snapshot or a correction.
 */
export async function assertSeriesKept(
  store: Pick<Store, "latestDecided" | "loadPreviousRelease" | "loadSnapshot">,
  methodology: Methodology,
): Promise<void> {
  const feedId = methodology.feed_id;
  const latest = await store.latestDecided(feedId);
  if (latest === null) return;
  const problems: string[] = [];
  /** Most series were released in the same snapshot. */
  const released = new Map<string, SnapshotState[]>();
  for (const metric of methodology.metrics) {
    const last = await store.loadPreviousRelease(feedId, seriesKey(metric), addSeconds(latest, 1));
    if (!last) continue;
    const { as_of: asOf } = last;
    const revisions = released.get(asOf) ?? (await countedRevisions(store, feedId, asOf));
    released.set(asOf, revisions);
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
          ...unknownMemberErrors(methodology),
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
      ...releaseErrors(item),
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
 * The snapshots a run through `through` has to finish: every one the feed's
 * schedule names since its first that is not complete, and every one opened
 * and not complete, also after `through` (the clock was set back after it was
 * decided). Those that hold a log entry come first, in the log's order: no
 * other snapshot can enter the log while one of them is not anchored. The
 * others follow, oldest first, since each one's rules read the releases
 * before it. One that a later snapshot went past is left out: it can no
 * longer be decided.
 */
export async function snapshotsToFinish(ctx: PublisherContext, through: string): Promise<string[]> {
  const { store } = ctx.adapters;
  const { feed_id: feedId } = ctx.methodology;
  const { schedule } = ctx.config;
  const latest = await store.latestDecided(feedId);
  const first = schedule?.from ?? EARLIEST;
  const last = latest !== null && latest > through ? latest : through;
  const opened = await store.listSnapshots(feedId, first, last);
  const complete = new Set(opened.flatMap((o) => (o.complete ? [o.as_of] : [])));
  const planned = schedule ? scheduledBetween(schedule, first, through) : [];
  const decided = new Set<string>();
  const unfinished = [...new Set([...opened.map((o) => o.as_of), ...planned])]
    .filter((asOf) => !complete.has(asOf))
    .sort();
  for (const { as_of } of opened) {
    if (complete.has(as_of) || latest === null || as_of > latest) continue;
    if ((await store.loadSnapshot({ feed_id: feedId, as_of, revision: 1 }))?.decide)
      decided.add(as_of);
  }
  const due = unfinished.filter((asOf) => latest === null || asOf > latest || decided.has(asOf));
  const logged = (await store.loadLog(feedId)).flatMap(({ key }) =>
    key.revision === 1 && decided.has(key.as_of) ? [key.as_of] : [],
  );
  return [...new Set([...logged, ...due])];
}

/** Before every instant a feed can name. */
export const EARLIEST = "0000-01-01T00:00:00Z";

/**
 * Refuses to go on with a snapshot that has no log entry while an earlier one
 * is decided with items and has none: its log step failed, or the process
 * stopped there. The log keeps the order of the first revisions' `as_of`
 * (SPEC.md 5.7), so the earlier one must enter it first.
 */
export async function assertEarlierLogged(ctx: PublisherContext, key: SnapshotKey): Promise<void> {
  const { store } = ctx.adapters;
  const { feed_id, as_of: asOf } = key;
  const logged = (await store.loadLog(feed_id)).flatMap((r) =>
    r.key.revision === 1 ? [r.key.as_of] : [],
  );
  // With its own entry it is finished first: every other snapshot waits for it.
  if (logged.includes(asOf)) return;
  const newest = logged
    .filter((d) => d < asOf)
    .sort()
    .at(-1);
  const from = newest === undefined ? EARLIEST : addSeconds(newest, 1);
  for (const earlier of await store.listSnapshots(feed_id, from, addSeconds(asOf, -1))) {
    if (earlier.complete) continue;
    const state = await store.loadSnapshot({ ...key, as_of: earlier.as_of });
    if (state?.decide)
      throw new LogEntryHeldError(
        `snapshot ${earlier.as_of} r1 is decided and not in the feed's log; finish it before ${asOf} r1`,
      );
  }
}

/* ------------------------------------------------------------------ */
/* Store against ledger                                                */
/* ------------------------------------------------------------------ */

/**
 * Refuses to go on from a store that misses entries of the feed's log: a snapshot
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
  const log = await loadFeedLog(store, feedId);
  if (onLedger <= log.length) return;
  const anchored = log.filter((r) => r.contract_id !== null).at(-1);
  if (anchored) {
    const head = newestDeclaration(anchored);
    if (active.some((d) => d.contract_id === head || holdsEntry(d, anchored))) return;
  }
  throw new StoreBehindLedgerError(
    `the ledger is ahead of the store: ${feedId}'s active declaration ${longest.contract_id} commits to ${onLedger} log entries and the store holds ${log.length}, so the store is ${log.length === 0 ? "empty" : "an old copy"}. Restore the newest copy; if there is none, start a new log (docs/troubleshooting.md, "Restoring the store")`,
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
    `snapshot ${key.as_of} r${key.revision}: released_at ${latest} is after the declaration's record time ${anchor.record_time}, so its items fail validation for good; the local clock is ahead of the ledger's`,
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

/** The feed's order of snapshots: publication time, then `as_of`, then revision (SPEC.md 9.2). */
function compareInFeed(a: Published, b: Published): number {
  if (a.at !== b.at) return compareUtcTimestamps(a.at, b.at);
  if (a.key.as_of !== b.key.as_of) return a.key.as_of < b.key.as_of ? -1 : 1;
  return a.key.revision - b.key.revision;
}

/**
 * The published snapshot of the feed that sorts last, other than `key`. Reads
 * the newest published snapshot, and any correction near the end of the log: one
 * can be published after snapshots that entered the log later.
 */
async function newestPublished(ctx: PublisherContext, key: SnapshotKey): Promise<Published | null> {
  const { store } = ctx.adapters;
  let newest: Published | null = null;
  // One more: the snapshot itself is in the log by now.
  for (const record of (await store.loadLog(key.feed_id)).slice(-RECENT_ENTRIES - 1).reverse()) {
    if (record.key.as_of === key.as_of && record.key.revision === key.revision) continue;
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
            `snapshot ${key.as_of} r${key.revision}: published at ${published_at}, not ${now}, to stay after the feed's newest snapshot; the local clock is behind, or was ahead when that one was published. Readers see it from ${published_at} on`,
          ),
  };
}
