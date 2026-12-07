/**
 * The page's one-line verdict. It reads what the store holds now, not only
 * the last run: a later poll that brings nothing new still reports items that
 * never verified, unreadable items an earlier run received (the store keeps
 * none of them), ids in conflict and checks that did not run.
 */
import { plural } from "./format";
import { type ConsumerSession, checkCoverage } from "./session";

export interface FeedStatus {
  readonly color: "gray" | "teal" | "yellow" | "red";
  readonly label: string;
}

export function feedStatus(session: ConsumerSession | null, busy: boolean): FeedStatus {
  if (busy) return { color: "gray", label: "Verifying…" };
  const lastRun = session?.runs.at(-1);
  if (!session || !lastRun || lastRun.outcome === "pick-feed")
    return { color: "gray", label: "Verification" };
  const unverified = session.store.pending().length + session.store.rejected().length;
  if (unverified > 0) return { color: "red", label: `${plural(unverified, "item")} not verified` };
  if (session.runs.some((r) => r.counts.invalid > 0))
    return { color: "red", label: "Unreadable items received" };
  if (lastRun.outcome === "fail" || lastRun.steps.some((s) => s.status === "fail"))
    return { color: "red", label: "Verification failed" };
  const warned =
    lastRun.outcome === "warn" ||
    lastRun.steps.some((s) => s.status === "warn") ||
    session.store.conflicts().size > 0 ||
    session.store.unconfirmedSupersessions().length > 0 ||
    checkCoverage(session.records.map((r) => r.verification)).notRun.length > 0;
  if (warned) return { color: "yellow", label: "Verified with warnings" };
  return { color: "teal", label: `${plural(session.records.length, "item")} verified` };
}
