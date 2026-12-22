/**
 * Whether the feed's pages served everything the feed published. A page is
 * not signed as a whole, so a host can leave an item or a correction out of
 * it; the log commits to every snapshot, and the archive holds all of its
 * items. A sync compares the log with what it received and takes what is
 * missing from the archive.
 */
import type { JsonValue } from "../core/canonical-json.js";
import type { FeedLog } from "../validate/log.js";
import type { PollState } from "./poll.js";
import type { ItemStore, StoredItem } from "./store.js";
import type { ArchiveVerification, ItemVerification } from "./verify.js";

/** The log entries a sync compared with the items it received. */
export interface LogComparison {
  /** The first entry compared. */
  readonly from: number;
  /** The last one: the newest snapshot received. -1 when nothing was compared. */
  readonly upTo: number;
  /** The oldest entry this reader follows: nothing older is taken from an archive. */
  readonly floor: number;
  /** The dates of entries in the range none of whose items was ever received. */
  readonly missingDates: readonly string[];
}

/** The declaration an item says anchors its snapshot. */
function contractOf(copy: StoredItem): string | null {
  if (copy.status === "verified") return copy.item.evidence.anchor?.contract_id ?? null;
  const { evidence } = copy.raw as { evidence?: { anchor?: { contract_id?: unknown } } };
  const id = evidence?.anchor?.contract_id;
  return typeof id === "string" ? id : null;
}

/**
 * Compares `log` with the items received now (`verifications`) and held.
 * The range starts where the last comparison ended (`state.compared`), at the
 * log's first entry for a reader that started from it, or else at the oldest
 * entry held: a reader that starts from a stored cursor is not sent the whole
 * history. It ends at the newest snapshot received: a newer one may not be in
 * the pages yet. Pages are in publication order, which is not the log's order
 * for two snapshots published in the same second, so an unfinished walk
 * (`complete` false) compares nothing. Only items whose own checks pass count
 * as received: anyone can serve one that names a declaration.
 */
export function compareWithLog(
  log: FeedLog,
  store: ItemStore,
  verifications: readonly ItemVerification[],
  state: PollState | null,
  complete: boolean,
): LogComparison {
  const index = new Map(log.entries.map((e, i) => [e.contract_id, i]));
  const entriesOf = (contracts: Iterable<string | null>): Set<number> => {
    const out = new Set<number>();
    for (const id of contracts) {
      const i = id === null ? undefined : index.get(id);
      if (i !== undefined) out.add(i);
    }
    return out;
  };
  const received = entriesOf(
    verifications.map((v) => (v.ok ? (v.item?.evidence.anchor?.contract_id ?? null) : null)),
  );
  const held = entriesOf(
    [...store.verified(), ...store.pending().filter((c) => c.signed)].map(contractOf),
  );
  let oldest = Number.POSITIVE_INFINITY;
  let newest = -1;
  for (const i of [...received]) {
    oldest = Math.min(oldest, i);
    newest = Math.max(newest, i);
  }
  for (const i of held) oldest = Math.min(oldest, i);
  const from = comparedOf(state) ?? oldest;
  const upTo = complete ? newest : -1;
  const missing = new Set<string>();
  for (let i = from; i <= upTo; i++)
    if (!received.has(i) && !held.has(i)) missing.add((log.entries[i]?.as_of ?? "").slice(0, 10));
  missing.delete("");
  return { from, upTo, floor: Math.min(from, oldest), missingDates: [...missing] };
}

/** Where a comparison starts: 0 for a reader at the feed's start, null for a cursor never compared. */
export function comparedOf(state: PollState | null): number | null {
  if (state === null) return 0;
  if (state.compared !== undefined) return Number(state.compared);
  return state.cursor === "start" ? 0 : null;
}

/** A verified archived item that was not received. */
export interface ArchivedItem {
  readonly raw: JsonValue;
  readonly verification: ItemVerification;
  /** True when the pages should have served it: its snapshot is in the range compared. */
  readonly unserved: boolean;
}

/**
 * The verified items of archives that passed, without those the store holds
 * verified and those received in this sync (`received`, by canonical JSON).
 */
export function itemsNotReceived(
  archives: readonly ArchiveVerification[],
  comparison: LogComparison,
  store: ItemStore,
  received: ReadonlySet<string>,
  receivedIds: ReadonlySet<string>,
): ArchivedItem[] {
  const out: ArchivedItem[] = [];
  for (const a of archives)
    for (const [i, s] of (a.archive?.snapshots ?? []).entries()) {
      const at = Number(s.declaration.log_index);
      if (at < comparison.floor || a.problems.length > 0) continue;
      const checked = a.snapshots[i];
      if (!checked || checked.snapshotProblems.length > 0) continue;
      for (const [k, verification] of checked.items.entries()) {
        const { itemId, canonical, ok } = verification;
        if (!ok || itemId === null || canonical === null || received.has(canonical)) continue;
        const holds = store
          .copiesOf(itemId)
          .some((c) => c.status === "verified" && c.canonical === canonical);
        if (holds) continue;
        out.push({
          raw: s.items[k] as unknown as JsonValue,
          verification,
          unserved: at >= comparison.from && at <= comparison.upTo && !receivedIds.has(itemId),
        });
      }
    }
  return out;
}
