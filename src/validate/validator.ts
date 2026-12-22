/**
 * `cadf validate <base-url>`: checks a served CADF feed end to end.
 *
 * 1. Discovery: schema, template, signing keys (each also at `/keys/<id>`).
 * 2. Feed pages: schema, `ETag` and `304`, paging with `since`, publication
 *    order, supersessions; the Atom feed lists the same items.
 * 3. Every item: schema, id grammar, signature against a published key,
 *    inclusion proof against its anchor's root, methodology hash and rule,
 *    release block, profile rules.
 * 4. The log document: rebuilt to its head's root, and
 *    extending every head recorded before (`recordedHeads`).
 * 5. Archive for every date seen: revisions, `supersedes` chain, corrections
 *    replacing the latest earlier revision, each root rebuilt from its items
 *    and padding leaves, and each snapshot's entry, history and proofs
 *    against the log.
 * 6. Flow series over consecutive snapshots read: each item a hold or a
 *    release, periods contiguous from `series_start` (`flowSeriesProblems`).
 *    Point series against their rule parts, as warnings (`pointSeriesWarnings`).
 * 7. Optionally (`ledger`), on Canton: the head is active, holds the log's
 *    root and size and is the feed's one active declaration, and each
 *    archived snapshot is covered by the head.
 *
 * Every problem is reported; nothing stops at the first failure.
 */
import type { DiscoveryFeed } from "../core/types.js";
import { SPEC_VERSION } from "../core/types.js";
import { PACKAGE_VERSION } from "../internal/version.js";
import { checkArchive, recheckMovedDates } from "./check-archive.js";
import {
  checkCnsBinding,
  checkDiscovery,
  checkExpected,
  checkRecordedKeys,
  loadMethodology,
  resolveCns,
} from "./check-discovery.js";
import { checkAtom, walkFeed } from "./check-feed.js";
import { checkItems } from "./check-item.js";
import { checkLedger } from "./check-ledger.js";
import { checkLog, recordVerifiedHeads, reportNoLog } from "./check-log.js";
import { checkUnserved, unservedDates } from "./check-unserved.js";
import type { ExpectedPublisher } from "./expect.js";
import type { HttpClient, ValidateFetch } from "./http.js";
import type { RecordedKey } from "./keys.js";
import type { DeclarationFetcher } from "./ledger.js";
import type { RecordedHead } from "./log.js";
import type { ProfileDefinition } from "./profiles.js";
import type { FeedCoverage, ValidationReport } from "./report.js";
import { flowSeriesProblems, pointSeriesWarnings, type SeriesInput } from "./series.js";
import { Session } from "./session.js";

export interface ValidateOptions {
  /** The feed's base URL, or the discovery document's URL. Exactly one of `baseUrl` and `cns`. */
  baseUrl?: string;
  /**
   * Start from a CNS name instead (SPEC.md 9.1): its entry is read from the
   * Scan API at `scanUrl`, its `url` is the discovery URL, and the discovery
   * document must name the entry's owner as its publisher.
   */
  cns?: { name: string; scanUrl: string };
  /**
   * The HTTP client. Default `fetchHttpClient()`, which tries a request that
   * got no answer again; pass one for other limits (`retries`, `timeoutMs`).
   */
  http?: HttpClient;
  /** The `fetch` the default client uses. Default `globalThis.fetch`; not used with `http`. */
  fetch?: ValidateFetch;
  /**
   * Stops the run: `validateFeed` then throws the signal's reason instead of
   * returning a report, so nothing is recorded from a run cut short.
   */
  signal?: AbortSignal;
  /**
   * The publisher's party and network, when you know them: a discovery
   * document that names others fails, and none of its heads are recorded. It
   * proves the publisher only together with `ledger`.
   */
  expect?: ExpectedPublisher;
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
  /** Upper bound on log pages read per feed; a longer log fails. Default 1000 (10 million entries). */
  maxLogPages?: number;
  /** Extra profiles beyond the bundled ones. */
  profiles?: readonly ProfileDefinition[];
  /** Also list every passed check. */
  verbose?: boolean;
  /**
   * Heads recorded on earlier runs (the report's `heads`). Each feed's log
   * must extend every one of them, and a feed with one must still keep a log.
   * In the report, a feed's new head takes the place of its earlier ones once
   * the feed passed VERIFY "Check the log" step 4 (`ValidationReport.heads`).
   */
  recordedHeads?: readonly RecordedHead[];
  /**
   * Keys recorded on earlier runs (the report's `keys`): a discovery document
   * that lists another key under one of these ids fails, and none of its heads
   * are recorded.
   */
  recordedKeys?: readonly RecordedKey[];
}

/** Validates the feed(s) served at `options.baseUrl`. */
export async function validateFeed(options: ValidateOptions): Promise<ValidationReport> {
  if ((options.baseUrl === undefined) === (options.cns === undefined))
    throw new TypeError("validateFeed takes exactly one of baseUrl and cns");
  const s = new Session(options);
  const coverage: FeedCoverage[] = [];
  const entry = options.cns ? await resolveCns(s, options.cns) : null;
  const d = options.cns && !entry ? null : await checkDiscovery(s);
  if (d) {
    if (entry) checkCnsBinding(s, entry, d);
    if (options.expect) checkExpected(s, options.expect, d);
    checkRecordedKeys(s, d);
    // A feed listed twice is checked once, as first listed (`checkDiscovery` withholds its head).
    const feeds = d.feeds.filter(
      (f, i) =>
        (options.feedId === undefined || f.feed_id === options.feedId) &&
        d.feeds.findIndex((g) => g.feed_id === f.feed_id) === i,
    );
    if (feeds.length === 0)
      s.r.fail(
        "discovery",
        options.feedId ?? "",
        `no such feed in discovery, which lists ${d.feeds.map((f) => f.feed_id).join(", ") || "none"}`,
      );
    if (options.feedId === undefined) checkDroppedFeeds(s, d.feeds);
    for (const feed of feeds) await checkFeed(s, feed);
    if (options.ledger) await checkLedger(s, options.ledger);
    else s.r.skip("ledger", s.baseUrl, "not requested (--ledger)");
    // After the ledger check, which may read archives again.
    for (const feed of feeds) checkSeries(s, feed);
    s.throwIfAborted();
    recordVerifiedHeads(s);
    for (const feed of feeds) coverage.push(coverageOf(s, feed));
  }
  s.throwIfAborted();
  s.stats.items = s.items.size;
  s.stats.declarations = s.declarations.size;
  const notChecked = options.ledger
    ? "the ledger check did not reach it"
    : "no ledger check was requested (--ledger)";
  return {
    target: options.cns ? `cns:${options.cns.name}` : s.baseUrl,
    ok: !s.r.failed,
    findings: s.r.findings,
    counts: s.r.counts,
    snapshots: s.snapshotAnchors(notChecked),
    stats: s.stats,
    heads: s.heads,
    keys: [...s.recordedKeys],
    coverage,
    reachable: s.reachable,
    version: PACKAGE_VERSION,
    spec_version: SPEC_VERSION,
  };
}

/** How much of the feed this run read. */
function coverageOf(s: Session, feed: DiscoveryFeed): FeedCoverage {
  const { feed_id } = feed;
  return {
    feed_id,
    snapshots_checked: [...s.declarations.values()].filter((e) => e.feedId === feed_id).length,
    snapshots_total: s.logs.get(feed_id)?.size ?? null,
    items: s.feedItems(feed_id).length,
    walked_from: s.opts.since ?? null,
  };
}

/**
 * A feed with recorded heads that discovery no longer lists fails: a feed
 * with a log is never removed silently. Its heads stay in the report.
 */
function checkDroppedFeeds(s: Session, listed: readonly DiscoveryFeed[]): void {
  const ids = new Set(listed.map((f) => f.feed_id));
  for (const id of new Set(s.heads.map((h) => h.feed_id))) {
    if (ids.has(id)) continue;
    const n = s.heads.filter((h) => h.feed_id === id).length;
    s.r.fail(
      "log",
      id,
      `discovery no longer lists feed ${id}, but ${n} head(s) of it were recorded: a feed is never removed silently`,
    );
  }
}

async function checkFeed(s: Session, feed: DiscoveryFeed): Promise<void> {
  await loadMethodology(s, feed.methodology_url, feed.feed_id);
  const noLog = await checkLog(s, feed);
  const walked = await walkFeed(s, feed);
  const { newest, newestIds, walkOrder } = walked;
  if (noLog) {
    const nothingServed = newest !== null && s.feedItems(feed.feed_id).length === 0;
    // Items without a log may be the feed's first snapshot, published since: ask once more.
    if (nothingServed || (await checkLog(s, feed))) reportNoLog(s, feed, nothingServed);
  }
  await checkAtom(s, feed, newestIds);
  const dates = new Set<string>(s.opts.dates ?? []);
  for (const seen of s.feedItems(feed.feed_id)) dates.add(seen.item.as_of.slice(0, 10));
  for (const date of unservedDates(s, feed, walked)) dates.add(date);
  for (const date of [...dates].sort()) await checkArchive(s, feed, date);
  await recheckMovedDates(s, feed);
  checkUnserved(s, feed, walked);

  // The newest page carries at least every item of the latest snapshot.
  const last = newest?.items[newest.items.length - 1]?.evidence.anchor?.contract_id;
  const latest = last ? s.declaration(feed.feed_id, last) : undefined;
  if (newest && latest) {
    const missing = latest.snapshot.items
      .filter((i) => !newestIds.has(i.item_id))
      .map((i) => i.item_id);
    s.r.expect(
      "feed.paging",
      feed.feed_url,
      missing.map((m) => `the newest page lacks ${m} of the latest snapshot`),
      "newest page holds the latest snapshot",
    );
  }
  // A correction is published after the snapshot it corrects.
  const placed = new Map(walkOrder.map((cid, i) => [cid, i]));
  for (const [i, cid] of walkOrder.entries()) {
    const sup = s.declaration(feed.feed_id, cid)?.snapshot.declaration.supersedes;
    const j = (sup ? placed.get(sup) : undefined) ?? -1;
    if (j > i)
      s.r.fail("feed.paging", cid, "a correction is served before the snapshot it corrects");
  }
  // Archives add items too: check every copy this feed's walk and archives served.
  await checkItems(s, feed);
}

/**
 * VERIFY "Check the release rules" over the archives read. It reads only
 * methodologies the item checks already read, never a new URL. A point that
 * breaks a rule is a warning, so it changes neither `ok` nor the exit code.
 */
function checkSeries(s: Session, feed: DiscoveryFeed): void {
  const log = s.logs.get(feed.feed_id);
  const input: SeriesInput = {
    archives: s.archives.get(feed.feed_id) ?? new Map(),
    ...(log ? { snapshotDates: log.entries.map((e) => e.as_of.slice(0, 10)) } : {}),
    methodology: (url) => s.methodologies.get(url)?.methodology ?? null,
  };
  let problems: ReturnType<typeof flowSeriesProblems>;
  try {
    problems = flowSeriesProblems(input);
  } catch (e) {
    // A schema-valid rule can still be out of date range (a lag of a billion days).
    s.r.fail("series", feed.feed_id, `flow series could not be checked: ${(e as Error).message}`);
    return;
  }
  const { errors, warnings, compared } = problems;
  for (const e of errors) s.r.fail("series", e.subject, e.message);
  // A pass claims only what was compared: some pair of flow items, and nothing left unchecked.
  if (errors.length === 0 && warnings.length === 0 && compared > 0)
    s.r.pass("series", feed.feed_id, "flow series are contiguous");
  for (const w of warnings) s.r.warn("series", w.subject, w.message);
  try {
    for (const w of pointSeriesWarnings(input)) s.r.warn("series", w.subject, w.message);
  } catch (e) {
    s.r.warn("series", feed.feed_id, `point series could not be checked: ${(e as Error).message}`);
  }
}
