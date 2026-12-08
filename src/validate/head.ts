/**
 * The ledger check of a feed with a log (VERIFY "Check a declaration on
 * Canton"): the head is confirmed once, and every other active declaration of
 * the feed a reader sees must be a prefix of the head's log. Shared by
 * `cadf validate --ledger` and the consumer.
 */
import type { DiscoveryDocument } from "../core/types.js";
import { errorText } from "../internal/util.js";
import {
  type ActiveDeclaration,
  type DeclarationFetcher,
  headMatchErrors,
  type LedgerDeclaration,
  type ListedDeclaration,
} from "./ledger.js";
import type { FeedLog } from "./log.js";

export type HeadCheck =
  | {
      readonly status: "confirmed";
      /** The head as the ledger returned it. */
      readonly found: ActiveDeclaration;
      readonly warnings: readonly string[];
    }
  | {
      readonly status: "failed";
      readonly problems: readonly string[];
      /** The head is archived: a new one usually arrived after the log was read. */
      readonly archived?: true;
    }
  /** Not checkable this way through no fault of the feed (an unvetted check package). */
  | { readonly status: "uncheckable"; readonly reason: string };

/**
 * Looks the log's head up on the ledger: it must be active and match the
 * log document's `head` (`headMatchErrors`). An archived head usually means a
 * new one arrived after the log was read: read the log again.
 */
export async function confirmHead(
  fetcher: DeclarationFetcher,
  log: FeedLog,
  discovery: DiscoveryDocument,
): Promise<HeadCheck> {
  const head = log.head;
  const failed = (problem: string): HeadCheck => ({ status: "failed", problems: [problem] });
  let lookup: Awaited<ReturnType<DeclarationFetcher["fetchDeclaration"]>>;
  try {
    lookup = await fetcher.fetchDeclaration(head.contract_id, {
      publisher_party: discovery.publisher.party_id,
      declaration: head,
    });
  } catch (e) {
    return failed(`ledger lookup failed: ${errorText(e)}`);
  }
  switch (lookup.status) {
    case "not_found":
      return failed("the head is not on the ledger (or not visible to the reading party)");
    case "archived":
      return {
        status: "failed",
        problems: ["the head is archived: a new head may have arrived since the log was read"],
        archived: true,
      };
    case "rejected":
      return failed(`the head: ${lookup.reason}`);
    case "uncheckable":
      return { status: "uncheckable", reason: lookup.reason };
    case "active": {
      const problems = headMatchErrors(lookup, head, log.feedId, discovery);
      return problems.length === 0
        ? { status: "confirmed", found: lookup, warnings: lookup.warnings ?? [] }
        : { status: "failed", problems };
    }
  }
}

/**
 * VERIFY route A step 4: every active declaration of the feed other than the
 * head is in the head's log. One with a history is the declaration of its
 * own entry and its log is a prefix of the head's (the last declaration a
 * dropped observer sees); one without is a declaration from before the feed
 * moved to a log, with an entry. Anything else forks the log.
 */
export function forkErrors(log: FeedLog, listed: readonly ListedDeclaration[]): string[] {
  const errors: string[] = [];
  const publisher = log.document.publisher.party_id;
  for (const l of listed) {
    const x = l.declaration;
    if (
      x.feedId !== log.feedId ||
      x.publisher !== publisher ||
      l.contract_id === log.head.contract_id
    )
      continue;
    errors.push(
      ...prefixErrors(log, l.contract_id, x, `fork: active declaration ${l.contract_id}`),
    );
  }
  return errors;
}

/**
 * A declaration of the feed other than the head, as the ledger holds it,
 * against the head's log: one with a history is the declaration of its own
 * entry, its root is that entry's, and its log is a prefix of the head's;
 * one without is a declaration from before the feed moved to a log, with an
 * entry. `which` names it in the problems.
 */
export function prefixErrors(
  log: FeedLog,
  contractId: string,
  x: Pick<LedgerDeclaration, "history" | "merkleRoot">,
  which: string,
): string[] {
  const index = log.entries.findIndex((e) => e.contract_id === contractId);
  const h = x.history;
  if (h === null)
    return index < 0 ? [`${which} has no history and no entry in the head's log`] : [];
  const size = Number(h.size);
  const prefix =
    size <= log.size &&
    index === size - 1 &&
    log.entries[index]?.merkle_root === x.merkleRoot &&
    log.rootAt(size) === h.root;
  return prefix
    ? []
    : [`${which} (log size ${h.size}, root ${h.root}) is not a prefix of the head's log`];
}
