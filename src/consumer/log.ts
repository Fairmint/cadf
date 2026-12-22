/**
 * A feed's history log, read by a consumer (VERIFY.md "Check the log"): the
 * log document rebuilt to its head's root, checked against the heads the
 * consumer recorded before, and optionally the head confirmed on Canton.
 * Past snapshots are then checked through it (`verifyArchive`).
 */
import type { DiscoveryFeed } from "../core/types.js";
import { errorText } from "../internal/util.js";
import { confirmHead, forkErrors, type HeadCheck, previousCheck } from "../validate/head.js";
import type { DeclarationFetcher } from "../validate/ledger.js";
import {
  type FeedLog,
  type RecordedHead,
  readLogPages,
  recordedHeadErrors,
  verifyLogDocument,
  withRecordedHead,
} from "../validate/log.js";
import { parseDocument } from "../validate/schemas.js";
import type { Discovery } from "./discovery.js";
import { type FetchOptions, getJson } from "./http.js";

export interface LogVerification {
  readonly url: string;
  /** The log, when its document was read and rebuilt to its head's root. */
  readonly log: FeedLog | null;
  /**
   * True when the log rebuilt, extends every recorded head and, with a ledger,
   * its head is confirmed, the head's `previous` (read while the participant
   * holds it, through a fetcher that `readsArchived`) holds a prefix of its
   * log and, when the ledger lists, no active declaration forks it.
   */
  readonly ok: boolean;
  readonly problems: readonly string[];
  /** The head looked up on Canton; null without a ledger or a log. */
  readonly ledger: HeadCheck | null;
  /**
   * The recorded heads, plus this log's head once the log alone verified.
   * Not for persisting: the archive and snapshot checks have not run yet, so
   * keep `SyncResult.heads` (or, calling this directly, record the head only
   * once those checks passed too).
   */
  readonly candidateHeads: readonly RecordedHead[];
}

export interface LogContext extends FetchOptions {
  readonly discovery: Discovery;
  /** Heads recorded on earlier reads; the log must extend every one. */
  readonly heads?: readonly RecordedHead[];
  /**
   * Also confirm the head on Canton (`jsonApiDeclarationFetcher` or
   * `disclosureDeclarationFetcher`); a fetcher that reads archived
   * declarations (route A) also checks the head's `previous` is a prefix of
   * the log, and one that lists active declarations runs the fork check.
   */
  readonly ledger?: DeclarationFetcher;
  /** The log pages read before giving up: a host chooses the size it claims. Default 1000. */
  readonly maxLogPages?: number;
}

/** The log document of `feed`, rebuilt, or why it could not be. */
async function readLog(
  feed: DiscoveryFeed,
  context: LogContext,
): Promise<{ log: FeedLog | null; problems: readonly string[] }> {
  const unread: string[] = [];
  const read = async (page: string) => {
    try {
      const got = await getJson(page, context);
      if (!got) {
        unread.push(`${page} answered 304 to an unconditional request`);
        return null;
      }
      const parsed = parseDocument("log", got.value);
      if (parsed.ok) return parsed.value;
      unread.push(...parsed.problems.map((p) => `${page}: schema: ${p}`));
    } catch (e) {
      unread.push(errorText(e));
    }
    return null;
  };
  const { doc, errors: paging } = await readLogPages(feed.log_url, read, {
    ...(context.maxLogPages !== undefined ? { maxPages: context.maxLogPages } : {}),
  });
  if (!doc) return { log: null, problems: [...unread, ...paging] };
  const { log, errors } = verifyLogDocument(doc, feed.feed_id, context.discovery.document);
  return { log, problems: errors };
}

interface LedgerCheck {
  readonly head: HeadCheck;
  readonly problems: readonly string[];
  /** The ledger shows a newer head than the log's: it may have arrived after the log was read. */
  readonly moved: boolean;
}

/** The head on Canton, its `previous`, and the fork check when the fetcher lists. */
async function checkOnLedger(
  log: FeedLog,
  ledger: DeclarationFetcher,
  context: LogContext,
): Promise<LedgerCheck> {
  const { document } = context.discovery;
  const { signal } = context;
  const head = await confirmHead(ledger, log, document, signal);
  const problems = head.status === "failed" ? [...head.problems] : [];
  if (head.status === "confirmed")
    problems.push(...(await previousCheck(ledger, log, document, signal)).problems);
  let forks: string[] = [];
  if (ledger.listActiveDeclarations) {
    try {
      const listed = await ledger.listActiveDeclarations({
        publisher_party: document.publisher.party_id,
        feed_id: log.feedId,
        ...(signal ? { signal } : {}),
      });
      forks = forkErrors(log, listed);
    } catch (e) {
      problems.push(`listing the active declarations failed: ${errorText(e)}`);
    }
  }
  const moved = (head.status === "failed" && head.maybeMoved === true) || forks.length > 0;
  return { head, problems: [...problems, ...forks], moved };
}

/**
 * Reads and checks the log of `feed` (its discovery `log_url`), every page of
 * it (`next_start`). Never throws
 * for a bad log; an unreadable one fails. An uncheckable head (the ledger's
 * check package is not vetted) does not fail it. When the ledger shows the
 * head archived, or another active declaration, a snapshot may have been
 * published since the log was read: it is read once more, and a new head
 * whose log extends the first one is checked instead.
 */
export async function verifyLog(
  feed: DiscoveryFeed,
  context: LogContext,
): Promise<LogVerification> {
  return verifyLogAfter(feed, context, []);
}

/**
 * `verifyLog` for a caller that reads the log several times. The log must also
 * extend every one in `seen`, the logs read before, and each one it reads is
 * added there. One that failed stays too: were it forgotten, a log that
 * extends only the fork would pass on the next read. A log that extends all
 * the others takes their place, so the list holds one head per history shown.
 */
export async function verifyLogAfter(
  feed: DiscoveryFeed,
  context: LogContext,
  seen: RecordedHead[],
): Promise<LogVerification> {
  const heads = [...(context.heads ?? [])];
  const historyErrors = (log: FeedLog): string[] => {
    const head = log.recorded(new Date().toISOString());
    const forked = recordedHeadErrors(log, seen);
    seen.splice(0, forked.length === 0 ? seen.length : 0, head);
    const rebuilt = recordedHeadErrors(log, heads);
    return rebuilt.length > 0 ? rebuilt : forked;
  };
  const verification = (
    log: FeedLog | null,
    problems: readonly string[],
    ledger: HeadCheck | null = null,
  ): LogVerification => ({
    url: feed.log_url,
    log,
    ok: problems.length === 0,
    problems,
    ledger,
    // A head the ledger refused or that forks is not recorded: it must not bind later reads.
    candidateHeads:
      log && problems.length === 0
        ? withRecordedHead(heads, log.recorded(new Date().toISOString()))
        : heads,
  });
  const { log, problems } = await readLog(feed, context);
  if (!log) return verification(null, problems);
  const rebuilt = historyErrors(log);
  if (rebuilt.length > 0) return verification(log, rebuilt);
  if (!context.ledger) return verification(log, []);
  const first = await checkOnLedger(log, context.ledger, context);
  if (first.moved && !context.signal?.aborted) {
    const { log: again } = await readLog(feed, context);
    if (again && again.head.contract_id !== log.head.contract_id) {
      const extended = historyErrors(again);
      if (extended.length > 0) return verification(again, extended);
      const second = await checkOnLedger(again, context.ledger, context);
      return verification(again, second.problems, second.head);
    }
  }
  return verification(log, first.problems, first.head);
}

/** What `checkIdleHead` found. */
export interface IdleHead {
  /** The log, when the head on Canton gave a reason to read it. */
  readonly log: LogVerification | null;
  readonly stale: string | null;
  /** Problems that are not staleness: a failed lookup, a log that does not verify. */
  readonly problems: readonly string[];
}

/**
 * For a sync that received nothing: whether the feed moved on without the
 * host showing it. The newest head this reader recorded is looked up on
 * Canton. While it is active there is nothing newer, and no log is read. Once
 * it is archived (or pruned) the log is read: the host still showing that
 * head, or listing snapshots its pages do not serve, is stale. A fetcher that
 * cannot read archived declarations reads the log and checks its head.
 */
export async function checkIdleHead(
  feed: DiscoveryFeed,
  recorded: RecordedHead,
  ledger: DeclarationFetcher,
  context: LogContext,
): Promise<IdleHead> {
  if (ledger.readsArchived) {
    try {
      const { status } = await ledger.fetchDeclaration(recorded.contract_id, {
        publisher_party: context.discovery.document.publisher.party_id,
        ...(context.signal ? { signal: context.signal } : {}),
      });
      if (status === "active" || status === "uncheckable")
        return { log: null, stale: null, problems: [] };
    } catch (e) {
      const problem = `the lookup of the head ${recorded.contract_id} failed: ${errorText(e)}`;
      return { log: null, stale: null, problems: [`ledger: ${problem}`] };
    }
  }
  const log = await verifyLog(feed, { ...context, ledger });
  // The ledger no longer holds, or refuses, the very head the host serves: the host is behind.
  const { ledger: head } = log;
  if (log.log && head?.status === "failed" && (head.maybeMoved || head.notFound))
    return {
      log,
      stale: `the host serves ${log.log.head.contract_id} as the head of its log (${log.log.size} entries), and Canton does not show it as active`,
      problems: [],
    };
  if (!log.log || !log.ok)
    return { log, stale: null, problems: log.problems.map((p) => `log: ${p}`) };
  const unserved = log.log.size - Number(recorded.size);
  return {
    log,
    stale:
      unserved > 0
        ? `the log lists ${unserved} snapshot(s) after the newest head this reader recorded, and the feed's pages serve none of them`
        : null,
    problems: [],
  };
}
