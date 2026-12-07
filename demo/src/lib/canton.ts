/**
 * What this page does not check: it never asks a Canton participant about a
 * declaration. Every "verified" it shows is checked from what the publisher
 * serves over HTTP, and these strings say so wherever a result is summed up.
 */
import type { RunOutcome } from "./session";

/** The qualifier every summary of a result carries. */
export const SERVED_ONLY = "verified from the served data; not checked on Canton";

/** VERIFY.md's section on reading a declaration on the ledger. */
export const LEDGER_CHECK_URL =
  "https://github.com/Fairmint/cadf/blob/main/spec/VERIFY.md#check-a-declaration-on-canton";

export const NO_CANTON_TITLE = "This page does not check Canton";

export const NO_CANTON_TEXT =
  "Every check here uses what the publisher serves over HTTP: signatures, Merkle inclusion and archives. It does not ask a Canton participant whether each snapshot's declaration contract is on the ledger and still active.";

/** The line under a snapshot's anchor values. */
export const ANCHOR_AS_SERVED =
  "These values are as the publisher serves them. This page did not check them against the ledger.";

/** How a finished run is announced and shown. */
export function runFinishedLine(run: number, outcome: RunOutcome): string {
  if (outcome === "pick-feed") return `Run ${run} finished: pick a feed to verify its items.`;
  const result =
    outcome === "ok"
      ? SERVED_ONLY
      : outcome === "warn"
        ? "some items did not pass or need attention; not checked on Canton"
        : "the run stopped; see the failed step";
  return `Run ${run} finished: ${outcome} (${result}).`;
}
