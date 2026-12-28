/**
 * What the verified items of a feed say against each other (VERIFY "Check the
 * series"): above all, a released value that changed with no
 * correction. Each item is genuine, so none is held back; which of them is
 * right only the publisher can say. The checks that need the methodology (S6
 * and S7) are left to `cadf validate`.
 */
import type { CadfItem } from "../core/types.js";
import { parseRevision } from "../validate/checks.js";
import type { FeedLog } from "../validate/log.js";
import { type SeriesFinding, type SeriesSnapshot, seriesProblems } from "../validate/series.js";
import type { ItemStore } from "./store.js";
import type { ArchiveVerification } from "./verify.js";

/** The `as_of` an item id ends in. */
const asOfIn = (itemId: string): string => parseRevision(itemId)?.base.slice(-20) ?? "";

const revisionOf = (itemId: string): string => String(parseRevision(itemId)?.revision ?? 1);

function findingsIn(
  items: readonly CadfItem[],
  entries: FeedLog["entries"],
  unread: ReadonlySet<string>,
): readonly SeriesFinding[] {
  const revisions = new Map<string, Map<string, CadfItem[]>>();
  for (const item of items) {
    const byRevision = revisions.get(item.as_of) ?? new Map<string, CadfItem[]>();
    const revision = revisionOf(item.item_id);
    const held = byRevision.get(revision) ?? [];
    held.push(item);
    byRevision.set(revision, held);
    revisions.set(item.as_of, byRevision);
  }
  const asOfs = new Set<string>();
  const partial = new Set(unread);
  for (const entry of entries) {
    asOfs.add(entry.as_of);
    if (!revisions.get(entry.as_of)?.has(entry.revision)) partial.add(entry.as_of);
  }
  // A snapshot not read in full shows nothing: an item compared with it could be misjudged.
  const archives = new Map<string, SeriesSnapshot[]>();
  for (const [asOf, byRevision] of revisions)
    if (!partial.has(asOf))
      archives.set(
        asOf,
        [...byRevision]
          .sort(([a], [b]) => Number(a) - Number(b))
          .map(([revision, held]) => ({ revision, items: held })),
      );
  return seriesProblems({ archives, asOfs: [...asOfs], methodology: () => null }).errors;
}

/**
 * The problems that `added` (ids verified in this sync) bring to the series of
 * `feedId`, each once: those the items held before had already are left out.
 * `unresolved` are the entries of the log whose snapshot this reader lacks,
 * `archives` those read in this sync: the pages read so far may end in the
 * middle of a snapshot. `knownSize` is the log's size as this reader last
 * recorded it: an entry below it that was read only now was missing before, and
 * may have been the reason that a problem could not be told.
 */
export function newSeriesProblems(
  store: ItemStore,
  feedId: string,
  log: FeedLog,
  unresolved: readonly string[],
  archives: readonly ArchiveVerification[],
  added: ReadonlySet<string>,
  knownSize: number,
): string[] {
  if (added.size === 0) return [];
  // Only the publisher can sign a copy, so a host cannot turn the check off with made-up ones.
  const signed = [...store.pending(), ...store.rejected()].filter((c) => c.signed);
  // A store can hold several feeds, and a feed id has no colon.
  const ofFeed = (id: string) => id.startsWith(`${feedId}:`);
  const unread = new Set([
    ...[...store.compactedIds(), ...store.conflicts(), ...signed.map((c) => c.itemId)]
      .filter(ofFeed)
      .map(asOfIn),
    ...archives
      .filter((a) =>
        a.archive?.snapshots.some((s) => s.items.some((i) => !store.hasVerified(i.item_id))),
      )
      .map((a) => a.asOf),
    ...unresolved.map((i) => log.entries[Number(i)]?.as_of ?? ""),
  ]);
  const items = store
    .verified()
    .map((c) => c.item)
    .filter((i) => i.feed_id === feedId);
  const text = (f: SeriesFinding) => `${f.subject}: ${f.message}`;
  const found = findingsIn(items, log.entries, unread).map(text);
  if (found.length === 0) return [];
  // Whole snapshots: the pages of an earlier sync may have ended in the middle of one.
  const snapshotOf = (id: string) => `${asOfIn(id)} r${revisionOf(id)}`;
  const news = new Set([...added].map(snapshotOf));
  const old = items.filter((i) => !news.has(snapshotOf(i.item_id)));
  // As the log was: a snapshot whose new correction is missing would count as not read.
  const entries = log.entries.filter(
    (e, i) => i < knownSize || !news.has(`${e.as_of} r${e.revision}`),
  );
  const before = new Set(findingsIn(old, entries, unread).map(text));
  return found.filter((f) => !before.has(f));
}
