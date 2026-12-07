/**
 * What the store holds, in one word: the page's status reads the stored
 * records, not the last run, so a later clean poll does not hide an item that
 * failed or a conflict that is still held.
 */
import { type ConsumerSession, checkCoverage, type Step } from "./session";

export type StoreStatus =
  /** Some items cannot be used: they failed a check, failed their archive, or conflict. */
  | { readonly tone: "fail"; readonly count: number }
  /** Every item passed, but a check did not run on some, or a supersession is unsigned. */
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
  if (bad.size > 0) return { tone: "fail", count: bad.size };
  const notRun = checkCoverage(records.map((r) => r.verification)).notRun;
  if (notRun.length > 0 || store.unconfirmedSupersessions().length > 0) return { tone: "warn" };
  return { tone: "ok", count: session.effectiveIds().size };
}

/** What to do about the step that stopped a run, in one sentence. */
export function failureAdvice(step: Step, customUrl: boolean): string {
  // No answer at all: from a custom publisher, most often a cross-origin refusal.
  if (step.id === "discovery" && customUrl && step.requests.some((r) => r.status === null))
    return "Check the URL. If it opens in a new tab, the publisher does not allow cross-origin reads (CORS).";
  if (step.requests.some((r) => r.status === null || r.status >= 500))
    return "The publisher did not answer. Try again in a minute.";
  if (step.requests.some((r) => r.status !== null && r.status >= 400))
    return step.id === "discovery" && customUrl
      ? "Check the URL."
      : "The publisher refused a request.";
  return "The publisher served a document that does not pass the checks.";
}
