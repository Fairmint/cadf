/**
 * A feed's history log, read by a consumer (VERIFY.md "Check the log"): the
 * log document rebuilt to its head's root, checked against the heads the
 * consumer recorded before, and optionally the head confirmed on Canton.
 * Past snapshots are then checked through it (`verifyArchive`).
 */
import type { DiscoveryFeed } from "../core/types.js";
import { errorText } from "../internal/util.js";
import { confirmHead, type HeadCheck } from "../validate/head.js";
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
  /** True when the log rebuilt, extends every recorded head and, with a ledger, its head is confirmed. */
  readonly ok: boolean;
  readonly problems: readonly string[];
  /** The head looked up on Canton; null without a ledger or a log. */
  readonly ledger: HeadCheck | null;
  /** The recorded heads, plus this log's head once it verified. Keep them for the next read. */
  readonly heads: readonly RecordedHead[];
}

export interface LogContext extends FetchOptions {
  readonly discovery: Discovery;
  /** Heads recorded on earlier reads; the log must extend every one. */
  readonly heads?: readonly RecordedHead[];
  /** Also confirm the head on Canton (`jsonApiDeclarationFetcher` or `disclosureDeclarationFetcher`). */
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
    heads,
  });
  if (feed.history !== "log" || feed.log_url === undefined)
    return failed([`feed ${feed.feed_id} keeps no log`]);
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
  const ok = problems.length === 0;
  return {
    url,
    log,
    ok,
    problems,
    ledger,
    // A head the ledger refused is not recorded: it must not bind later reads.
    heads: ok ? withRecordedHead(heads, log.recorded(new Date().toISOString())) : heads,
  };
}
