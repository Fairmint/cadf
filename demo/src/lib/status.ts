/**
 * What the store holds, in one word: the page's status reads the stored
 * records, not the last run, so a later clean poll does not hide an item that
 * failed or a conflict that is still held.
 */
import { type ConsumerSession, checkCoverage, type Step } from "./session";

export type StoreStatus =
  /** Some items cannot be used: they failed a check, failed their archive, conflict, or have no item_id. */
  | { readonly tone: "fail"; readonly count: number }
  /**
   * Every item passed, but a check did not run on some, a supersession is
   * unsigned, or an archive failed on a snapshot no stored item binds to.
   */
  | { readonly tone: "warn" }
  /** Every item passed every check; `count` values can be used. */
  | { readonly tone: "ok"; readonly count: number };

export function storeStatus(session: ConsumerSession): StoreStatus {
  const { records, store } = session;
  const bad = new Set(
    records
      .filter(
        (r) =>
          !r.verification.ok ||
          r.archiveProblems.length > 0 ||
          store.conflicts().has(String(r.raw.item_id)),
      )
      .map((r) => String(r.raw.item_id)),
  );
  // An item the store could not take (no item_id) is never a record: count
  // those too, so the page cannot say "verified" while one was served.
  const unreadable = session.rejected.size;
  if (bad.size + unreadable > 0) return { tone: "fail", count: bad.size + unreadable };
  const notRun = checkCoverage(records.map((r) => r.verification)).notRun;
  // Kept per date across polls, so a quiet poll does not hide it.
  const archiveFailed = [...session.archives.values()].some((a) => !a.ok);
  if (notRun.length > 0 || store.unconfirmedSupersessions().length > 0 || archiveFailed)
    return { tone: "warn" };
  return { tone: "ok", count: session.effectiveIds().size };
}

/** What to do about the step that stopped a run, in one sentence. */
export function failureAdvice(step: Step, customUrl: boolean): string {
  // No answer at all: from a custom publisher, most often a cross-origin refusal.
  if (step.id === "discovery" && customUrl && step.requests.some((r) => r.status === null))
    return "Check the URL. If it opens in a new tab, the publisher does not allow cross-origin reads (CORS).";
  // No answer, a server error, a timeout (408) or rate limiting (429): waiting helps.
  if (
    step.requests.some(
      (r) => r.status === null || r.status >= 500 || r.status === 408 || r.status === 429,
    )
  )
    return "The publisher did not answer. Try again in a minute.";
  if (step.requests.some((r) => r.status !== null && r.status >= 400))
    return step.id === "discovery" && customUrl
      ? "Check the URL."
      : "The publisher refused a request.";
  return "The publisher served a document that does not pass the checks.";
}
