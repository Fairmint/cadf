/**
 * What the verified items of a feed say against each other (VERIFY "Check the
 * series"): above all, a released value that changed with no
 * correction. Each item is genuine, so none is held back; which of them is
 * right only the publisher can say. The checks that need the methodology (S6
 * and S7) are left to `cadf validate`.
 */
import { verifyItemAnchor } from "../core/item.js";
import type { CadfItem } from "../core/types.js";
import { parseRevision } from "../validate/checks.js";
import type { FeedLog } from "../validate/log.js";
import { parseDocument } from "../validate/schemas.js";
import { type SeriesFinding, type SeriesSnapshot, seriesProblems } from "../validate/series.js";
import type { ItemStore, UnverifiedCopy, VerifiedCopy } from "./store.js";
import type { ArchiveVerification } from "./verify.js";

/** The `as_of` an item id ends in. */
const asOfIn = (itemId: string): string => parseRevision(itemId)?.base.slice(-20) ?? "";

const revisionOf = (itemId: string): string => String(parseRevision(itemId)?.revision ?? 1);

/** An item of a snapshot that the log lists, whether or not its own checks passed. */
interface CommittedItem {
  readonly item: CadfItem;
  /** Its bytes: two items can carry one id. */
  readonly canonical: string | null;
  readonly asOf: string;
  readonly revision: string;
}

const verifiedItem = ({ item, canonical }: VerifiedCopy): CommittedItem => ({
  item,
  canonical,
  asOf: item.as_of,
  revision: revisionOf(item.item_id),
});

const snapshotOf = (i: CommittedItem) => `${i.asOf} r${i.revision}`;
const placeOf = (i: CommittedItem) => `${snapshotOf(i)} ${i.item.evidence.anchor?.leaf_index}`;

/**
 * The rejected copies that the publisher committed to all the same: the root of
 * a snapshot in the log includes them. They say what they say, so they are
 * compared like the others, as `cadf validate` does, unless a verified copy of
 * the same leaf says it already. Any other rejected copy is in no snapshot, and
 * says nothing about the feed.
 */
function committedRejects(
  verified: readonly CommittedItem[],
  rejected: readonly UnverifiedCopy[],
  log: FeedLog,
): CommittedItem[] {
  const places = new Set(verified.map(placeOf));
  const byContract = new Map(log.entries.map((e) => [e.contract_id, e]));
  return rejected.flatMap(({ raw, canonical }) => {
    const parsed = parseDocument("servedItem", raw);
    if (!parsed.ok) return [];
    const item = parsed.value;
    const { anchor } = item.evidence;
    const entry = anchor && byContract.get(anchor.contract_id);
    if (!entry || entry.merkle_root !== anchor.merkle_root || !verifyItemAnchor(item).ok) return [];
    const committed = { item, canonical, asOf: entry.as_of, revision: entry.revision };
    const place = placeOf(committed);
    if (places.has(place)) return [];
    places.add(place);
    return [committed];
  });
}

function findingsIn(
  items: readonly CommittedItem[],
  entries: FeedLog["entries"],
  unread: ReadonlySet<string>,
): readonly SeriesFinding[] {
  const revisions = new Map<string, Map<string, CadfItem[]>>();
  for (const { item, asOf, revision } of items) {
    const byRevision = revisions.get(asOf) ?? new Map<string, CadfItem[]>();
    const held = byRevision.get(revision) ?? [];
    held.push(item);
    byRevision.set(revision, held);
    revisions.set(asOf, byRevision);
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
 * The problems that `added` (the canonical JSON of the copies verified or
 * rejected in this sync) bring to the series of `feedId`, each once: those the items held before had already are left out.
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
  const pending = store.pending().filter((c) => c.signed);
  const verified = store
    .verified()
    .filter((c) => c.item.feed_id === feedId)
    .map(verifiedItem);
  const rejects = committedRejects(
    verified,
    store.rejected().filter((c) => c.signed && c.itemId.startsWith(`${feedId}:`)),
    log,
  );
  const rejectedIds = new Set(rejects.map((r) => r.item.item_id));
  const isRead = (id: string) => store.hasVerified(id) || rejectedIds.has(id);
  // A store can hold several feeds, and a feed id has no colon.
  const ofFeed = (id: string) => id.startsWith(`${feedId}:`);
  const unread = new Set([
    ...[...store.compactedIds(), ...store.conflicts(), ...pending.map((c) => c.itemId)]
      .filter(ofFeed)
      .map(asOfIn),
    ...archives
      .filter((a) => a.archive?.snapshots.some((s) => s.items.some((i) => !isRead(i.item_id))))
      .map((a) => a.asOf),
    ...unresolved.map((i) => log.entries[Number(i)]?.as_of ?? ""),
  ]);
  const items = [...verified, ...rejects];
  const text = (f: SeriesFinding) => `${f.subject}: ${f.message}`;
  const found = findingsIn(items, log.entries, unread).map(text);
  if (found.length === 0) return [];
  // Whole snapshots: the pages of an earlier sync may have ended in the middle of one.
  const isNew = (i: CommittedItem) => i.canonical !== null && added.has(i.canonical);
  const news = new Set(items.filter(isNew).map(snapshotOf));
  const old = items.filter((i) => !news.has(snapshotOf(i)));
  // As the log was: a snapshot whose new correction is missing would count as not read.
  const entries = log.entries.filter(
    (e, i) => i < knownSize || !news.has(`${e.as_of} r${e.revision}`),
  );
  const before = new Set(findingsIn(old, entries, unread).map(text));
  return found.filter((f) => !before.has(f));
}
