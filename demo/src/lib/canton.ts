/**
 * What this page does not check: it never asks a Canton participant about a
 * declaration. Every "verified" it shows is checked from what the publisher
 * serves over HTTP, and these strings say so where a result is summed up.
 */
import type { ArchiveDocument, ArchiveVerification } from "@fairmint/cadf/consumer";
import type { RunOutcome } from "./session";

type Declaration = ArchiveDocument["snapshots"][number]["declaration"];

/** The qualifier every summary of a result carries. */
export const SERVED_ONLY = "verified from the served data; not checked on Canton";

/** VERIFY.md's section on reading a declaration on the ledger. */
export const LEDGER_CHECK_URL =
  "https://github.com/Fairmint/cadf/blob/main/spec/VERIFY.md#check-a-declaration-on-canton";

export const NO_CANTON_TEXT =
  "This page checks what the publisher serves over HTTP: signatures, Merkle inclusion, archives, the history log and release rules. It does not check the feed on Canton: a static page has no Canton participant or Ledger JSON API to ask whether the feed's head is on the ledger and still active.";

/** The line under a snapshot's anchor values. */
export const ANCHOR_AS_SERVED =
  "The publisher records one hash of all the items it publishes at one time, the Merkle root, on the Canton ledger. These values are as the publisher serves them: this page has no Canton participant to ask, so it did not check them against the ledger.";

/** How a finished run is announced. `empty`: the feed has published nothing. */
export function runFinishedLine(run: number, outcome: RunOutcome, empty = false): string {
  if (empty && outcome === "ok") return `Run ${run} finished: the feed has no items yet.`;
  if (outcome === "pick-feed") return `Run ${run} finished: pick a feed to verify its items.`;
  const result =
    outcome === "ok"
      ? SERVED_ONLY
      : outcome === "warn"
        ? "some items did not pass or need attention; not checked on Canton"
        : "the run stopped; see the failed step";
  return `Run ${run} finished: ${outcome} (${result}).`;
}

/** Every declaration the read archives serve, by contract id. */
export function declarationsOf(
  archives: Iterable<ArchiveVerification>,
): ReadonlyMap<string, Declaration> {
  const out = new Map<string, Declaration>();
  for (const a of archives)
    for (const s of a.archive?.snapshots ?? []) out.set(s.declaration.contract_id, s.declaration);
  return out;
}

/**
 * Who can check a snapshot's declaration on Canton (VERIFY "Check a
 * declaration on Canton"): a snapshot is checked through the feed's head, the
 * one declaration that stays active. The publisher and its observers read it
 * (route A); any other party needs the head's blob and template id to check it
 * through explicit disclosure (route B).
 */
export const WHO_CAN_CHECK =
  "Through the feed's head, whose log holds this snapshot: publisher and observers, and other parties when the log serves the head's blob";
