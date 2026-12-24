/**
 * What the store holds, in one word: the page's status reads the stored
 * records, not the last run, so a later clean poll does not hide an item that
 * failed or a conflict that is still held.
 */
import { plural } from "./format";
import { type ConsumerSession, checkCoverage, type Step } from "./session";
import type { SourceKind } from "./source";

export type StoreStatus =
  /** The feed has published nothing: there is nothing to call verified, and nothing failed. */
  | { readonly tone: "empty" }
  /** Some items cannot be used: they failed a check, failed their archive, conflict, or have no item_id. */
  | { readonly tone: "fail"; readonly count: number }
  /**
   * Every item passed, but a check did not run on some, two of
   * them contradict each other, the feed's pages left items out, or an archive
   * failed on a snapshot no stored item binds to.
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
  if (records.length === 0) return { tone: "empty" };
  const notRun = checkCoverage(records.map((r) => r.verification)).notRun;
  // Kept per date across polls, so a quiet poll does not hide it.
  const archiveFailed = [...session.archives.values()].some((a) => !a.ok);
  if (
    notRun.length > 0 ||
    session.unserved.size > 0 ||
    session.seriesProblems.size > 0 ||
    archiveFailed
  )
    return { tone: "warn" };
  return { tone: "ok", count: session.effectiveIds().size };
}

/**
 * What a sync could not settle, for a reader: a sentence that says what it
 * means, and the reasons as the consumer gave them. Null when nothing is held
 * back. This page has no Canton node to ask, so `SyncResult.stale` says only
 * that the feed's own log is ahead of its pages.
 */
export interface Notice {
  readonly title: string;
  readonly text: string;
  readonly reasons: readonly string[];
}

export function syncNotice(session: ConsumerSession): Notice | null {
  const { sync, unserved, seriesProblems } = session;
  if (sync && !sync.ok)
    return {
      title: sync.pending > 0 ? "Some values are held back" : "Part of this feed failed a check",
      text:
        sync.pending > 0
          ? `${plural(sync.pending, "item")} could not be checked in full yet, so ${sync.pending === 1 ? "its value is" : "their values are"} not used. A new check may settle it. If it does not, only the publisher can.`
          : "The values shown passed their checks earlier. What failed now is not used.",
      reasons: sync.blocked,
    };
  if (seriesProblems.size > 0)
    return {
      title: "The publisher's own values disagree",
      text: "It signed a value again with another number, and no correction said why at the time. Unless one has since, only the publisher can say which is right.",
      reasons: [...seriesProblems],
    };
  if (unserved.size > 0)
    return {
      title: "The feed left items out",
      text: `${plural(unserved.size, "item")} missing from the feed's pages ${unserved.size === 1 ? "was" : "were"} found through its history log. Only those that passed every check are used. A correct publisher leaves none out, so tell this one.`,
      reasons: [...unserved],
    };
  if (sync?.stale)
    return {
      title: "The feed's pages are behind",
      text: "Its history log lists a newer snapshot than its pages have served. For a few minutes after a publication that is normal. If it stays, tell the publisher.",
      reasons: [sync.stale],
    };
  return null;
}

const SERVED_VERSION = /serves spec_version (\S+); this consumer reads (\S+)/;
const OTHER_VERSION = /\$\.spec_version does not match/;

/** Dotted numeric versions compared part by part; null when either is not one. */
function compareVersions(a: string, b: string): number | null {
  if (!/^\d+(\.\d+)*$/.test(a) || !/^\d+(\.\d+)*$/.test(b)) return null;
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The version mismatch that stopped a step, in words; null when that is not the cause. */
export function versionMismatch(step: Step): string | null {
  const text = [step.summary, ...step.details].join("\n");
  const served = SERVED_VERSION.exec(text);
  if (served) {
    const [, feed, reader] = served;
    const order = compareVersions(feed, reader);
    const who =
      order === null
        ? ""
        : order < 0
          ? ", so the publisher must upgrade first"
          : ", so this page must upgrade first";
    return `The feed serves CADF spec version ${feed} and this page reads ${reader} and the later versions of the same major${who}.`;
  }
  return OTHER_VERSION.test(text)
    ? "The feed serves a document of a CADF spec version this page cannot read."
    : null;
}

/** What to do about the step that stopped a run, in one sentence. */
export function failureAdvice(step: Step, source: SourceKind): string {
  if (source === "sample")
    return "The sample feed could not run in this browser. Try again, or pick another feed above.";
  const customUrl = source === "custom";
  const version = versionMismatch(step);
  if (version) return version;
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
