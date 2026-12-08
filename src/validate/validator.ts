/**
 * `cadf validate <base-url>`: checks a served CADF feed end to end.
 *
 * 1. Discovery: schema, template, signing keys (each also at `/keys/<id>`).
 * 2. Feed pages: schema, `ETag` and `304`, paging with `since`, publication
 *    order, supersessions; the Atom feed lists the same items.
 * 3. Every item: schema, id grammar, signature against a published key,
 *    inclusion proof against its anchor's root, methodology hash and rule,
 *    release block, profile rules.
 * 4. In a feed with a log, the log document: rebuilt to its head's root, and
 *    extending every head recorded before (`recordedHeads`).
 * 5. Archive for every date seen: revisions, `supersedes` chain, corrections
 *    replacing the latest earlier revision, each root rebuilt from its items
 *    and padding leaves, and each snapshot's entry, history and proofs
 *    against the log.
 * 6. Optionally (`ledger`), on Canton: in a feed with a log, the head is
 *    active and holds the log's root and size, no other active declaration
 *    forks the log, and each archived snapshot is covered by the head;
 *    otherwise each declaration is still active and names the same root,
 *    methodology hash and signing key.
 *
 * Every problem is reported; nothing stops at the first failure.
 */
import type { DiscoveryFeed } from "../core/types.js";
import { checkArchive } from "./check-archive.js";
import { checkDiscovery, loadMethodology } from "./check-discovery.js";
import { checkAtom, walkFeed } from "./check-feed.js";
import { checkItem } from "./check-item.js";
import { checkLedger } from "./check-ledger.js";
import { checkLog, recordVerifiedHeads } from "./check-log.js";
import type { HttpClient } from "./http.js";
import type { DeclarationFetcher } from "./ledger.js";
import type { RecordedHead } from "./log.js";
import type { ProfileDefinition } from "./profiles.js";
import type { ValidationReport } from "./report.js";
import { Session } from "./session.js";

export interface ValidateOptions {
  /** The feed's base URL, or the discovery document's URL. */
  baseUrl: string;
  http?: HttpClient;
  /** Enables the on-ledger check. */
  ledger?: DeclarationFetcher;
  /** Also walk the feed with `?since=` from this cursor (for example a stored one), to the end. */
  since?: string;
  /** Extra archive dates to check, beyond the dates of the items seen. */
  dates?: readonly string[];
  /** Only this feed of the discovery document. Default: every feed. */
  feedId?: string;
  /** Upper bound on pages walked per feed. Default 1000. */
  maxPages?: number;
  /** Extra profiles beyond the bundled ones. */
  profiles?: readonly ProfileDefinition[];
  /** Also list every passed check. */
  verbose?: boolean;
  /**
   * Heads recorded on earlier runs (the report's `heads`). Each feed's log
   * must extend every one of them, and a feed with one must still keep a log.
   * The report adds a feed's head only when that feed passed VERIFY "Check
   * the log" step 4 (`ValidationReport.heads`).
   */
  recordedHeads?: readonly RecordedHead[];
}

/** Validates the feed(s) served at `options.baseUrl`. */
export async function validateFeed(options: ValidateOptions): Promise<ValidationReport> {
  const s = new Session(options);
  const d = await checkDiscovery(s);
  if (d) {
    const feeds = d.feeds.filter(
      (f) => options.feedId === undefined || f.feed_id === options.feedId,
    );
    if (feeds.length === 0)
      s.r.fail("discovery", options.feedId ?? "", "no such feed in discovery");
    for (const feed of feeds) await checkFeed(s, feed);
    if (options.ledger) await checkLedger(s, options.ledger);
    else s.r.skip("ledger", options.baseUrl, "not requested (--ledger)");
    recordVerifiedHeads(s);
  }
  s.stats.items = s.items.size;
  s.stats.declarations = s.declarations.size;
  return {
    target: options.baseUrl,
    ok: !s.r.failed,
    findings: s.r.findings,
    counts: s.r.counts,
    stats: s.stats,
    heads: s.heads,
  };
}

async function checkFeed(s: Session, feed: DiscoveryFeed): Promise<void> {
  const first = s.items.size;
  await loadMethodology(s, feed.methodology_url, feed.feed_id);
  await checkLog(s, feed);
  const { newest, walkOrder } = await walkFeed(s, feed);
  await checkAtom(s, feed, newest);
  const feedItems = () => [...s.items.values()].slice(first);
  const dates = new Set<string>(s.opts.dates ?? []);
  for (const seen of feedItems()) dates.add(seen.item.as_of.slice(0, 10));
  for (const date of [...dates].sort()) await checkArchive(s, feed, date);

  // The newest page carries at least every item of the latest snapshot.
  const last = newest?.items[newest.items.length - 1]?.evidence.anchor?.contract_id;
  const latest = last ? s.declaration(feed.feed_id, last) : undefined;
  if (newest && latest) {
    const ids = new Set(newest.items.map((i) => i.item_id));
    const missing = latest.snapshot.items.filter((i) => !ids.has(i.item_id)).map((i) => i.item_id);
    s.r.expect(
      "feed.paging",
      feed.feed_url,
      missing.map((m) => `the newest page lacks ${m} of the latest snapshot`),
      "newest page holds the latest snapshot",
    );
  }
  // A correction is published after the snapshot it corrects.
  for (const [i, cid] of walkOrder.entries()) {
    const sup = s.declaration(feed.feed_id, cid)?.snapshot.declaration.supersedes;
    const j = sup ? walkOrder.indexOf(sup) : -1;
    if (j > i)
      s.r.fail("feed.paging", cid, "a correction is served before the snapshot it corrects");
  }
  // Archives add items too: check every item this feed's walk and archives served.
  for (const seen of feedItems()) await checkItem(s, seen, feed);
}
