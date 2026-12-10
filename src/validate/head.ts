/**
 * The ledger check of a feed with a log (VERIFY "Check a declaration on
 * Canton"): the head is confirmed once, and every other active declaration of
 * the feed a reader sees must be a prefix of the head's log. Shared by
 * `cadf validate --ledger` and the consumer.
 */
import type { DiscoveryDocument } from "../core/types.js";
import { sameInstant } from "../internal/time.js";
import { errorText } from "../internal/util.js";
import {
  type ActiveDeclaration,
  type DeclarationFetcher,
  type DeclarationLookup,
  headMatchErrors,
  type LedgerDeclaration,
  type ListedDeclaration,
} from "./ledger.js";
import { declarationsOf, type FeedLog, newestDeclarationOf } from "./log.js";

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
      /**
       * The ledger says the head is archived (route A), or refused the check
       * (route B, which cannot tell archived from forged): a new head usually
       * arrived after the log was read.
       */
      readonly maybeMoved?: true;
      /**
       * The lookup itself failed (a transport or RPC error): the ledger could
       * not be read, so nothing is known about the head.
       */
      readonly lookupFailed?: true;
    }
  /** Not checkable this way through no fault of the feed (an unvetted check package). */
  | { readonly status: "uncheckable"; readonly reason: string };

/**
 * Looks the log's head up on the ledger: it must be active, match the log
 * document's `head` (`headMatchErrors`) and declare the `as_of` and revision
 * of its own entry, the log's last (`entryMatchErrors`). An archived or
 * refused head may mean a new one arrived after the log was read: read the
 * log again.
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
    return {
      status: "failed",
      problems: [`ledger lookup failed: ${errorText(e)}`],
      lookupFailed: true,
    };
  }
  switch (lookup.status) {
    case "not_found":
      return failed("the head is not on the ledger (or not visible to the reading party)");
    case "archived":
      return {
        status: "failed",
        problems: ["the head is archived: a new head may have arrived since the log was read"],
        maybeMoved: true,
      };
    case "rejected":
      // Route B reports an archived declaration as a refusal.
      return { status: "failed", problems: [`the head: ${lookup.reason}`], maybeMoved: true };
    case "uncheckable":
      return { status: "uncheckable", reason: lookup.reason };
    case "active": {
      const problems = [
        ...headMatchErrors(lookup, head, log.feedId, discovery),
        ...entryMatchErrors(log, log.size - 1, lookup.declaration, "the head"),
      ];
      return problems.length === 0
        ? { status: "confirmed", found: lookup, warnings: lookup.warnings ?? [] }
        : { status: "failed", problems };
    }
  }
}

/**
 * VERIFY route A step 3: the head's `previous`, read through a fetcher that
 * reads archived declarations while the participant still holds it, must hold
 * a prefix of the head's log (Advance does not check the root, so this is
 * Canton's own evidence the log was not rebuilt). A predecessor the
 * participant no longer holds, or cannot show, is `skipped` with the reason.
 * Shared by `cadf validate --ledger` and the consumer.
 */
export async function previousCheck(
  fetcher: DeclarationFetcher,
  log: FeedLog,
  discovery: DiscoveryDocument,
): Promise<{ readonly problems: readonly string[]; readonly skipped?: string }> {
  const previous = log.head.history.previous;
  if (previous === null || !fetcher.readsArchived) return { problems: [] };
  let lookup: DeclarationLookup;
  try {
    lookup = await fetcher.fetchDeclaration(previous, {
      publisher_party: discovery.publisher.party_id,
    });
  } catch (e) {
    return { problems: [`ledger lookup failed: ${errorText(e)}`] };
  }
  if ((lookup.status === "active" || lookup.status === "archived") && lookup.declaration)
    return {
      problems: prefixErrors(
        log,
        previous,
        lookup.declaration,
        `the head's previous declaration ${previous}`,
      ),
    };
  return { problems: [], skipped: notReadable(lookup) };
}

/** Why a declaration looked up on the ledger cannot be checked. */
export function notReadable(lookup: DeclarationLookup): string {
  if (lookup.status === "not_found")
    return "the participant no longer holds it (pruned) or does not show it to the reading party";
  if (lookup.status === "rejected" || lookup.status === "uncheckable") return lookup.reason;
  return "the ledger returned no create for it";
}

/**
 * VERIFY route A step 4: every active declaration of the feed other than the
 * head is in the head's log. One with a history is the newest declaration of
 * its own entry and its log is a prefix of the head's (a head a 0.4.0 extend
 * left active, which the publisher has yet to archive); one without is a declaration from before the feed
 * moved to a log, with an entry committing its root, `as_of` and revision.
 * Anything else forks the log.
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
    const which = `fork: active declaration ${l.contract_id}`;
    errors.push(...prefixErrors(log, l.contract_id, x, which));
    // An observer change consumes the declaration it replaces, so one still active beside its copy
    // was created again directly: two declarations of one entry are active.
    const entry = log.entries.find((e) => declarationsOf(e).includes(l.contract_id));
    if (x.history !== null && entry && newestDeclarationOf(entry) !== l.contract_id)
      errors.push(
        `${which} is active, but an observer change replaced it with ${newestDeclarationOf(entry)}`,
      );
  }
  return errors;
}

/**
 * A declaration of the feed other than the head, as the ledger holds it,
 * against the head's log: one with a history is a declaration of its own
 * entry (the one that anchored it or an observer change of it), its root is
 * that entry's, and its log is a prefix of the head's; one without is a
 * declaration from before the feed moved to a log. Either way it declares
 * its entry's `as_of` and revision (`entryMatchErrors`). `which` names it in
 * the problems.
 */
export function prefixErrors(
  log: FeedLog,
  contractId: string,
  x: Pick<LedgerDeclaration, "history" | "merkleRoot" | "asOf" | "supersedes">,
  which: string,
): string[] {
  const index = log.entries.findIndex((e) => declarationsOf(e).includes(contractId));
  const h = x.history;
  if (h === null) {
    const entry = index < 0 ? undefined : log.entries[index];
    if (!entry) return [`${which} has no history and no entry in the head's log`];
    const errors: string[] = [];
    if (entry.merkle_root !== x.merkleRoot)
      errors.push(
        `${which} has no history and its entry in the head's log commits root ${entry.merkle_root}, not its root ${x.merkleRoot}`,
      );
    return [...errors, ...entryMatchErrors(log, index, x, which)];
  }
  const size = Number(h.size);
  const prefix =
    size <= log.size &&
    index === size - 1 &&
    log.entries[index]?.merkle_root === x.merkleRoot &&
    log.rootAt(size) === h.root;
  return prefix
    ? entryMatchErrors(log, index, x, which)
    : [`${which} (log size ${h.size}, root ${h.root}) is not a prefix of the head's log`];
}

/**
 * The `as_of` and revision a declaration declares against those its entry at
 * `index` commits. The log leaf hashes neither the contract id nor the
 * declaration's own fields, so this is what ties the entry to it besides
 * the root. A declaration carries no revision: its `supersedes` is none
 * exactly on revision 1, and otherwise names a declaration of the entry of
 * the same `as_of` and the revision before.
 */
export function entryMatchErrors(
  log: FeedLog,
  index: number,
  x: Pick<LedgerDeclaration, "asOf" | "supersedes">,
  which: string,
): string[] {
  const entry = log.entries[index];
  if (!entry) return [`${which} has no entry in the head's log`];
  const errors: string[] = [];
  if (!sameInstant(entry.as_of, x.asOf))
    errors.push(`${which} has asOf ${x.asOf}; its entry in the head's log has ${entry.as_of}`);
  const corrects = x.supersedes;
  if ((entry.revision === "1") !== (corrects === null)) {
    errors.push(
      `${which} ${corrects === null ? "corrects nothing" : `corrects ${corrects}`}; its entry in the head's log has revision ${entry.revision}`,
    );
  } else if (corrects !== null) {
    const corrected = log.entries.find((e) => declarationsOf(e).includes(corrects));
    if (!corrected)
      errors.push(`${which} corrects ${corrects}, which has no entry in the head's log`);
    else if (
      !sameInstant(corrected.as_of, entry.as_of) ||
      Number(corrected.revision) !== Number(entry.revision) - 1
    )
      errors.push(
        `${which} corrects ${corrects}, whose entry is ${corrected.as_of} revision ${corrected.revision}, not the revision before its own (${entry.as_of} revision ${entry.revision})`,
      );
  }
  return errors;
}
