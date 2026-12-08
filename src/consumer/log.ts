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
}

/**
 * Reads and checks the log of `feed` (its discovery `log_url`), every page of
 * it (`next_start`). Never throws
 * for a bad log; an unreadable one fails. An uncheckable head (the ledger's
 * check package is not vetted) does not fail it.
 */
export async function verifyLog(
  feed: DiscoveryFeed,
  context: LogContext,
): Promise<LogVerification> {
  const heads = [...(context.heads ?? [])];
  const url = feed.log_url ?? "";
  const failed = (problems: string[], log: FeedLog | null = null): LogVerification => ({
    url,
    log,
    ok: false,
    problems,
    ledger: null,
    candidateHeads: heads,
  });
  if (feed.history !== "log" || feed.log_url === undefined) {
    const recorded = heads.filter((h) => h.feed_id === feed.feed_id);
    const newest = recorded.reduce((m, h) => Math.max(m, Number(h.size)), 0);
    return failed([
      recorded.length > 0
        ? `feed ${feed.feed_id} keeps no log, but its log was recorded at size ${newest}: a feed moves to a log once and its log never shrinks`
        : `feed ${feed.feed_id} keeps no log`,
    ]);
  }
  const unread: string[] = [];
  const { doc, errors: paging } = await readLogPages(url, async (page) => {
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
  });
  if (!doc) return failed([...unread, ...paging]);
  const { log, errors } = verifyLogDocument(doc, feed.feed_id, context.discovery.document);
  if (!log) return failed([...errors]);
  const rebuilt = recordedHeadErrors(log, heads);
  if (rebuilt.length > 0) return failed(rebuilt, log);
  const ledger = context.ledger
    ? await confirmHead(context.ledger, log, context.discovery.document)
    : null;
  const problems = ledger?.status === "failed" ? [...ledger.problems] : [];
  if (context.ledger && ledger?.status === "confirmed")
    problems.push(
      ...(await previousCheck(context.ledger, log, context.discovery.document)).problems,
    );
  if (context.ledger?.listActiveDeclarations) {
    try {
      const listed = await context.ledger.listActiveDeclarations({
        publisher_party: context.discovery.document.publisher.party_id,
        feed_id: feed.feed_id,
      });
      problems.push(...forkErrors(log, listed));
    } catch (e) {
      problems.push(`listing the active declarations failed: ${errorText(e)}`);
    }
  }
  const ok = problems.length === 0;
  return {
    url,
    log,
    ok,
    problems,
    ledger,
    // A head the ledger refused or that forks is not recorded: it must not bind later reads.
    candidateHeads: ok ? withRecordedHead(heads, log.recorded(new Date().toISOString())) : heads,
  };
}
