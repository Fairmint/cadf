/**
 * The ledger check of a feed (VERIFY "Check a declaration on Canton"): the
 * head is confirmed once, and it must be the feed's one active declaration.
 * Shared by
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
  signatoryErrors,
  templateErrors,
} from "./ledger.js";
import { declarationsOf, type FeedLog } from "./log.js";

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
      /** The ledger does not hold the head: pruned after it was archived, forged, or not visible to the reader. */
      readonly notFound?: true;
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
  signal?: AbortSignal,
): Promise<HeadCheck> {
  const head = log.head;
  let lookup: Awaited<ReturnType<DeclarationFetcher["fetchDeclaration"]>>;
  try {
    lookup = await fetcher.fetchDeclaration(head.contract_id, {
      publisher_party: discovery.publisher.party_id,
      declaration: head,
      ...(signal ? { signal } : {}),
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
      return {
        status: "failed",
        problems: ["the head is not on the ledger (or not visible to the reading party)"],
        notFound: true,
      };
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
  signal?: AbortSignal,
): Promise<{ readonly problems: readonly string[]; readonly skipped?: string }> {
  const previous = log.head.history.previous;
  if (previous === null || !fetcher.readsArchived) return { problems: [] };
  let lookup: DeclarationLookup;
  try {
    lookup = await fetcher.fetchDeclaration(previous, {
      publisher_party: discovery.publisher.party_id,
      ...(signal ? { signal } : {}),
    });
  } catch (e) {
    return { problems: [`ledger lookup failed: ${errorText(e)}`] };
  }
  if ((lookup.status === "active" || lookup.status === "archived") && lookup.declaration) {
    const which = `the head's previous declaration ${previous}`;
    const problems = [
      ...[
        ...templateErrors(lookup.template_id, undefined, discovery),
        ...signatoryErrors(lookup.signatories, discovery.publisher.party_id),
      ].map((e) => `${which}: ${e}`),
      ...prefixErrors(log, previous, lookup.declaration, which),
    ];
    // Advance archives the declaration it follows, so a feed has one active declaration, its head.
    // A fetcher that lists active declarations reports this through the fork check instead.
    if (lookup.status === "active" && !fetcher.listActiveDeclarations)
      problems.push(`${which} is still active; a feed has one active declaration`);
    return { problems };
  }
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
 * VERIFY route A step 4: the head is the feed's one active declaration.
 * Every other active declaration of the feed fails: an earlier declaration
 * of the head's log the publisher has not archived, or one outside the log,
 * which forks it.
 */
export function forkErrors(log: FeedLog, listed: readonly ListedDeclaration[]): string[] {
  const errors: string[] = [];
  const publisher = log.document.publisher.party_id;
  const head = log.head.contract_id;
  for (const l of listed) {
    const x = l.declaration;
    if (x.feedId !== log.feedId || x.publisher !== publisher || l.contract_id === head) continue;
    const index = log.entries.findIndex((e) => declarationsOf(e).includes(l.contract_id));
    errors.push(
      index < 0
        ? `fork: active declaration ${l.contract_id} is not in the head's log`
        : `active declaration ${l.contract_id} (log entry ${index}) is not the head ${head}; a feed has one active declaration`,
    );
  }
  return errors;
}

/**
 * A declaration of the feed other than the head, as the ledger holds it,
 * against the head's log: it is a declaration of its own entry (the one
 * that anchored it or an observer change of it), its root is that entry's,
 * its log is a prefix of the head's, and it declares its entry's `as_of`
 * and revision (`entryMatchErrors`). `which` names it in the problems.
 */
export function prefixErrors(
  log: FeedLog,
  contractId: string,
  x: Pick<LedgerDeclaration, "history" | "merkleRoot" | "asOf" | "revision" | "supersedes">,
  which: string,
): string[] {
  const index = log.entries.findIndex((e) => declarationsOf(e).includes(contractId));
  const h = x.history;
  if (h === null) return [`${which} has no history; every declaration carries one`];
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
 * the root. The declaration's revision must be its entry's (a declaration
 * with none fails); its `supersedes` is none exactly on revision 1, and
 * otherwise names a declaration of the entry of the same `as_of` and the
 * revision before.
 */
export function entryMatchErrors(
  log: FeedLog,
  index: number,
  x: Pick<LedgerDeclaration, "asOf" | "revision" | "supersedes">,
  which: string,
): string[] {
  const entry = log.entries[index];
  if (!entry) return [`${which} has no entry in the head's log`];
  const errors: string[] = [];
  if (!sameInstant(entry.as_of, x.asOf))
    errors.push(`${which} has asOf ${x.asOf}; its entry in the head's log has ${entry.as_of}`);
  if (x.revision === null) errors.push(`${which} has no revision; every declaration carries one`);
  else if (x.revision !== entry.revision)
    errors.push(
      `${which} has revision ${x.revision}; its entry in the head's log has revision ${entry.revision}`,
    );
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
