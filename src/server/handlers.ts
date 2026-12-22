/**
 * The public routes' behaviour (SPEC.md 9), independent of any web framework.
 * Each handler reads its context only and returns a complete `Response` with
 * a strong `ETag`, or throws `FeedHttpError`.
 *
 * One base URL can serve several feeds (a `FeedHost`; a single
 * `FeedServerContext` is a host of one feed). The discovery document, the
 * methodology versions and the signing keys are publisher-wide, at the base
 * URL; each feed's pages, Atom feed and archive are under `/<feed_id>/`.
 * `createFeedHandler` (router.ts) routes a `Request` to them; a host may also
 * call them itself, passing the request's `If-None-Match` header last:
 *
 * | Route | Handler |
 * | --- | --- |
 * | `/.well-known/canton-asset-feed.json` | `discoveryResponse(host, ifNoneMatch)`: every feed |
 * | `/methodology/<name>` | `methodologyResponse(host, name, ifNoneMatch)` |
 * | `/keys/<key id>` | `keyResponse(host, keyId, ifNoneMatch)` |
 * | `/<feed id>/feed.json?since=&limit=` | `feedJsonResponse(host, feedId, query, ifNoneMatch)` |
 * | `/<feed id>/feed.atom?since=&limit=` | `feedAtomResponse(host, feedId, query, ifNoneMatch)` |
 * | `/<feed id>/archive/<date>` | `archiveResponse(host, feedId, date, ifNoneMatch)` |
 * | `/<feed id>/log?start=&limit=` | `logResponse(host, feedId, query, ifNoneMatch)` |
 * | `/<feed id>/log/consistency?from=` | `logConsistencyResponse(host, feedId, from, ifNoneMatch)` |
 *
 * A feed-scoped handler answers 404 `feed_not_found` for a feed id the host
 * does not serve. Every input a reader sees is checked here: the archive date
 * (400 `invalid_date`), the cursor (400 `invalid_cursor`) and `limit` (400
 * `invalid_limit` unless an integer from 1 to `MAX_PAGE_SIZE`, so a page
 * always moves forward).
 */
import type { FeedDocument, SigningKey } from "../core/types.js";
import {
  feedUrls,
  MAX_LOG_PAGE_SIZE,
  MAX_PAGE_SIZE,
  RESERVED_FEED_IDS,
  type ServingConfig,
} from "./config.js";
import { type FeedHost, FeedHttpError, type FeedServerContext } from "./context.js";
import { CursorError, decodeCursor, encodeCursor, START_CURSOR } from "./cursor.js";
import {
  buildArchive,
  buildAtom,
  buildDiscovery,
  buildFeedPage,
  DECLARATION_PACKAGE_ID,
  type DiscoveryFeedInput,
  EMPTY_FEED_GENERATED_AT,
  type PublisherIdentity,
  toJsonText,
} from "./documents.js";
import { CACHE_CONTROL, CONTENT_TYPE, documentResponse } from "./http.js";
import { LastKnown } from "./last-known.js";
import {
  buildLog,
  buildLogConsistency,
  type LogPage,
  logMembersFinder,
  type ServedLog,
  servedBlob,
  servedLog,
} from "./log.js";
import type { FeedPosition, PublicFeedReader, PublishedItem } from "./reader.js";
import { methodologyText, signingKeys } from "./sources.js";
import { isCalendarDate } from "./time.js";

function publisherOf(ctx: FeedServerContext): PublisherIdentity {
  const { partyId, displayName, cnsName } = ctx.config.publisher;
  if (!partyId)
    throw new FeedHttpError(
      503,
      "publisher_not_configured",
      "the feed's publisher party is not configured",
    );
  return { partyId, displayName, cnsName };
}

function misconfigured(message: string): FeedHttpError {
  return new FeedHttpError(503, "host_misconfigured", message);
}

/** The members every feed of a host must share, as comparable text. */
function sharedPart(ctx: FeedServerContext): string {
  const { network, publisher, observers } = ctx.config;
  return toJsonText([ctx.baseUrl, network, publisher, observers, packageIdOf(ctx)]);
}

function packageIdOf(ctx: FeedServerContext): string {
  return ctx.config.declarationPackageId ?? DECLARATION_PACKAGE_ID;
}

/** Paging settings a feed cannot serve with (a page that never advances, or a settle time that is not a time). */
function pagingProblem(config: ServingConfig): string | null {
  const { pageSize, settleSeconds } = config;
  if (!(Number.isInteger(pageSize) && pageSize >= 1 && pageSize <= MAX_PAGE_SIZE)) {
    return `pageSize must be an integer from 1 to ${MAX_PAGE_SIZE}`;
  }
  if (!(Number.isFinite(settleSeconds) && settleSeconds >= 0)) {
    return "settleSeconds must be a finite number of seconds, 0 or more";
  }
  return null;
}

/**
 * The feeds of a host, checked: at least one, distinct feed ids that the
 * route layout can serve, a `pageSize` from 1 to `MAX_PAGE_SIZE` and a
 * finite `settleSeconds` of 0 or more, the same base URL, network,
 * publisher, observers and declaration package id, and a methodology name
 * that two feeds bundle must have the same text (`/methodology/<name>` is
 * host-wide). Throws `FeedHttpError` 503 `host_misconfigured` otherwise.
 */
export function hostFeeds(host: FeedHost | FeedServerContext): readonly FeedServerContext[] {
  const feeds = "feeds" in host ? host.feeds : [host];
  const first = feeds[0];
  if (!first) throw misconfigured("the host serves no feed");
  const shared = sharedPart(first);
  const ids = new Set<string>();
  const methodologies = new Map<string, { feedId: string; text: string }>();
  for (const f of feeds) {
    const id = f.bundled.feedId;
    if (ids.has(id)) throw misconfigured(`feed ${id} is configured twice`);
    if (RESERVED_FEED_IDS.has(id)) throw misconfigured(`feed id ${id} is reserved by the routes`);
    const paging = pagingProblem(f.config);
    if (paging) throw misconfigured(`feed ${id}: ${paging}`);
    if (sharedPart(f) !== shared)
      throw misconfigured(
        `feed ${id} differs from feed ${first.bundled.feedId} in base URL, network, publisher, observers or declaration package id`,
      );
    const { name, text } = f.bundled;
    const other = methodologies.get(name);
    if (other && other.text !== text)
      throw misconfigured(
        `feeds ${other.feedId} and ${id} bundle a methodology named ${name} with different text`,
      );
    if (!other) methodologies.set(name, { feedId: id, text });
    ids.add(id);
  }
  return feeds;
}

/** The context of the feed `feedId` on `host`; throws `FeedHttpError` 404 `feed_not_found` when it serves none. */
export function feedContext(host: FeedHost | FeedServerContext, feedId: string): FeedServerContext {
  const ctx = hostFeeds(host).find((f) => f.bundled.feedId === feedId);
  if (!ctx) throw new FeedHttpError(404, "feed_not_found", `no feed ${feedId}`);
  return ctx;
}

function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function settledBefore(ctx: FeedServerContext): string {
  return isoSeconds(new Date(ctx.now().getTime() - ctx.config.settleSeconds * 1000));
}

const knownFirstUse = new LastKnown<Awaited<ReturnType<PublicFeedReader["keyFirstUse"]>>>();
const knownLatest = new LastKnown<Awaited<ReturnType<PublicFeedReader["latestPublication"]>>>();

/**
 * What the reader of `ctx`, one of `feeds`, says. With several feeds, one whose
 * storage fails or stalls must not take the others out of discovery, and may
 * not be left out itself: what it said last stands in. Only what a reader says
 * is remembered: the keys a feed can sign with are always those of now.
 */
function heard<T>(
  feeds: readonly FeedServerContext[],
  ctx: FeedServerContext,
  known: LastKnown<T>,
  read: () => Promise<T>,
): Promise<T> {
  return feeds.length === 1 ? read() : known.read(ctx, read, (error) => ctx.onRepeated?.(error));
}

async function allKeys(
  feeds: readonly FeedServerContext[],
  ctx: FeedServerContext,
): Promise<SigningKey[]> {
  const [active, firstUse] = await Promise.all([
    ctx.activeKey(),
    heard(feeds, ctx, knownFirstUse, async () => ctx.reader.keyFirstUse(ctx.bundled.feedId)),
  ]);
  return signingKeys({
    config: ctx.config,
    active,
    firstUse,
    fallbackValidFrom: `${ctx.feedStart ?? "1970-01-01"}T00:00:00Z`,
  });
}

/** Every settled item after `after`, read in `MAX_PAGE_SIZE` chunks. */
async function itemsToEnd(
  ctx: FeedServerContext,
  after: FeedPosition,
  settled: string,
): Promise<PublishedItem[]> {
  const out: PublishedItem[] = [];
  let from = after;
  for (;;) {
    const chunk = await ctx.reader.itemsAfter(ctx.bundled.feedId, from, MAX_PAGE_SIZE, settled);
    out.push(...chunk);
    const last = chunk.at(-1);
    if (chunk.length < MAX_PAGE_SIZE || !last) return out;
    from = last.position;
  }
}

/**
 * A feed page: the newest items, or the items after `since`. The newest page
 * (no `since`) is every item from the newest revision 1 snapshot on, the
 * corrections after it included, whatever `limit` and the page size say
 * (SPEC.md 9.2), with `has_more` false; `limit` and the page size bound
 * `since` pages only. Throws
 * `FeedHttpError` 400 `invalid_limit` when `limit` is given and is not an
 * integer from 1 to `MAX_PAGE_SIZE`.
 */
export async function feedPage(
  ctx: FeedServerContext,
  query: { since?: string | undefined; limit?: number | undefined },
): Promise<FeedDocument> {
  if (
    query.limit !== undefined &&
    !(Number.isInteger(query.limit) && query.limit >= 1 && query.limit <= MAX_PAGE_SIZE)
  )
    throw new FeedHttpError(
      400,
      "invalid_limit",
      `limit must be an integer from 1 to ${MAX_PAGE_SIZE}`,
    );
  const publisher = publisherOf(ctx);
  const feedId = ctx.bundled.feedId;
  const settled = settledBefore(ctx);
  const limit = Math.min(query.limit ?? ctx.config.pageSize, ctx.config.pageSize);

  let after: ReturnType<typeof decodeCursor> = null;
  let emptyNext = START_CURSOR;
  if (query.since !== undefined) {
    try {
      after = decodeCursor(query.since);
    } catch (error) {
      if (error instanceof CursorError)
        throw new FeedHttpError(400, "invalid_cursor", error.message);
      throw error;
    }
    emptyNext = query.since;
  } else {
    // Newest: everything from the newest revision 1 snapshot on (corrections after it included).
    after = await ctx.reader.newestSnapshotStart(feedId, settled);
  }
  const [rows, latest] = await Promise.all([
    query.since !== undefined
      ? ctx.reader.itemsAfter(feedId, after, limit + 1, settled)
      : after === null
        ? Promise.resolve([])
        : itemsToEnd(ctx, after, settled),
    ctx.reader.latestPublication(feedId, settled),
  ]);
  // The newest response is never cut short (SPEC 9.2: at least every item of the latest snapshot).
  const pageLimit = query.since === undefined ? rows.length : limit;
  const hasMore = rows.length > pageLimit;
  const items = rows.slice(0, pageLimit);
  const last = items.at(-1);
  const signingKeyId =
    latest?.signingKeyId ?? (await ctx.activeKey())?.keyId ?? ctx.config.configuredKeys[0]?.key_id;
  if (!signingKeyId)
    throw new FeedHttpError(503, "no_signing_key", "the feed has no signing key configured");
  return buildFeedPage({
    feedId,
    publisher,
    signingKeyId,
    network: ctx.config.network,
    generatedAt: latest?.publishedAt ?? EMPTY_FEED_GENERATED_AT,
    next: last ? encodeCursor(last.position) : emptyNext,
    hasMore,
    items,
  });
}

export async function feedJsonResponse(
  host: FeedHost | FeedServerContext,
  feedId: string,
  query: { since?: string | undefined; limit?: number | undefined },
  ifNoneMatch?: string | null,
): Promise<Response> {
  const page = await feedPage(feedContext(host, feedId), query);
  return documentResponse(ifNoneMatch, toJsonText(page), CONTENT_TYPE.json, CACHE_CONTROL.feed);
}

export async function feedAtomResponse(
  host: FeedHost | FeedServerContext,
  feedId: string,
  query: { since?: string | undefined; limit?: number | undefined },
  ifNoneMatch?: string | null,
): Promise<Response> {
  const ctx = feedContext(host, feedId);
  const page = await feedPage(ctx, query);
  return documentResponse(
    ifNoneMatch,
    buildAtom(page, feedUrls(ctx.baseUrl, ctx.bundled.feedId)),
    CONTENT_TYPE.atom,
    CACHE_CONTROL.feed,
  );
}

/** Every signing key of every feed, once each; a key id listed twice with different content is a 503. */
async function hostKeys(feeds: readonly FeedServerContext[]): Promise<SigningKey[]> {
  const byId = new Map<string, SigningKey>();
  for (const keys of await Promise.all(feeds.map((f) => allKeys(feeds, f)))) {
    for (const k of keys) {
      const seen = byId.get(k.key_id);
      if (seen && toJsonText(seen) !== toJsonText(k))
        throw misconfigured(`signing key ${k.key_id} is listed with different content`);
      byId.set(k.key_id, k);
    }
  }
  return [...byId.values()].sort((a, b) =>
    a.key_id < b.key_id ? -1 : a.key_id > b.key_id ? 1 : 0,
  );
}

async function discoveryFeed(
  feeds: readonly FeedServerContext[],
  ctx: FeedServerContext,
): Promise<DiscoveryFeedInput> {
  const urls = feedUrls(ctx.baseUrl, ctx.bundled.feedId);
  const latest = await heard(feeds, ctx, knownLatest, async () =>
    ctx.reader.latestPublication(ctx.bundled.feedId, settledBefore(ctx)),
  );
  return {
    feedId: ctx.bundled.feedId,
    title: ctx.config.feedTitle,
    profiles: ctx.bundled.profiles,
    urls,
    // The methodology the newest items cite (an operator freeze has its own version), else the file's.
    methodologyUrl: latest?.methodologyUrl ?? urls.methodology(ctx.bundled.name),
    mode: ctx.config.mode,
  };
}

/**
 * The discovery document: the publisher, every feed of the host, and every
 * signing key. On a host of several feeds, one whose reader fails or takes
 * longer than two seconds is listed with what the reader said last, and its
 * `onRepeated` is told. The context remembers that: keep the same contexts from
 * one request to the next.
 */
export async function discoveryResponse(
  host: FeedHost | FeedServerContext,
  ifNoneMatch?: string | null,
): Promise<Response> {
  const feeds = hostFeeds(host);
  const first = feeds[0] as FeedServerContext;
  const publisher = publisherOf(first);
  const [keys, entries] = await Promise.all([
    hostKeys(feeds),
    Promise.all(feeds.map((f) => discoveryFeed(feeds, f))),
  ]);
  if (keys.length === 0)
    throw new FeedHttpError(503, "no_signing_key", "the feed has no signing key configured");
  const doc = buildDiscovery({
    publisher,
    network: first.config.network,
    feeds: entries,
    signingKeys: keys,
    observers: first.config.observers,
    declarationPackageId: packageIdOf(first),
  });
  return documentResponse(ifNoneMatch, toJsonText(doc), CONTENT_TYPE.json, CACHE_CONTROL.feed);
}

export async function archiveResponse(
  host: FeedHost | FeedServerContext,
  feedId: string,
  date: string,
  ifNoneMatch?: string | null,
): Promise<Response> {
  const ctx = feedContext(host, feedId);
  if (!isCalendarDate(date)) {
    throw new FeedHttpError(400, "invalid_date", `${date} is not a calendar date`);
  }
  const feed = ctx.bundled.feedId;
  const [snapshots, log] = await Promise.all([ctx.reader.snapshotsOn(feed, date), readLog(ctx)]);
  if (snapshots.length === 0)
    throw new FeedHttpError(404, "archive_not_found", `no published snapshot for ${date}`);
  // Every published snapshot is a log entry (SPEC.md 9.4), so a published one means a log.
  if (!log)
    throw new FeedHttpError(503, "log_unavailable", `${date} is published but ${feed} has no log`);
  const doc = buildArchive(
    feed,
    date,
    snapshots,
    feedUrls(ctx.baseUrl, feed).methodology(ctx.bundled.name),
    {
      disclosureReference: ctx.config.serveDisclosureReference === true,
      logMembers: logMembersFinder(log),
    },
  );
  // `log_proof` follows the head, so the archive changes with every new head (SPEC.md 9.4).
  return documentResponse(ifNoneMatch, toJsonText(doc), CONTENT_TYPE.json, CACHE_CONTROL.feed);
}

async function readLog(ctx: FeedServerContext): Promise<ServedLog | null> {
  const log = await ctx.reader.feedLog(ctx.bundled.feedId);
  return log ? servedLog(ctx.bundled.feedId, log) : null;
}

/** The head's blob under the archive's rule: in full mode its published items decide. */
async function headBlob(ctx: FeedServerContext, served: ServedLog): Promise<string | null> {
  const { head, log } = served;
  if (log.head.mode === "root") return log.head.createdEventBlob;
  const snapshots = await ctx.reader.snapshotsOn(ctx.bundled.feedId, head.date);
  const own = snapshots.find((s) => s.revision === head.revision) ?? null;
  return servedBlob(log.head.mode, log.head.createdEventBlob, own?.items ?? null);
}

/** The log of a feed that has one, or 404 `log_not_found`. */
async function feedLogOf(ctx: FeedServerContext, feedId: string): Promise<ServedLog> {
  const served = await readLog(ctx);
  if (served) return served;
  throw new FeedHttpError(404, "log_not_found", `feed ${feedId} has no log head yet`);
}

/**
 * The feed's log document (SPEC.md 9.5): the head and one page of entries,
 * `query.start` (default 0) and `query.limit` (default and at most
 * `MAX_LOG_PAGE_SIZE`). 404 `log_not_found` for a feed whose log has no head
 * yet; 400 `invalid_start` for a
 * start past the log.
 */
export async function logResponse(
  host: FeedHost | FeedServerContext,
  feedId: string,
  query: Partial<LogPage> = {},
  ifNoneMatch?: string | null,
): Promise<Response> {
  const ctx = feedContext(host, feedId);
  const served = await feedLogOf(ctx, feedId);
  const doc = buildLog({
    served,
    publisher: publisherOf(ctx),
    network: ctx.config.network,
    blob: await headBlob(ctx, served),
    page: { start: query.start ?? 0, limit: query.limit ?? MAX_LOG_PAGE_SIZE },
  });
  return documentResponse(ifNoneMatch, toJsonText(doc), CONTENT_TYPE.json, CACHE_CONTROL.feed);
}

/**
 * The consistency proof from the log of `from` entries to the head's
 * (SPEC.md 9.5). 400 `invalid_from` unless `from` is from 1 to the head's size.
 */
export async function logConsistencyResponse(
  host: FeedHost | FeedServerContext,
  feedId: string,
  from: number,
  ifNoneMatch?: string | null,
): Promise<Response> {
  const ctx = feedContext(host, feedId);
  const doc = buildLogConsistency(await feedLogOf(ctx, feedId), from);
  return documentResponse(ifNoneMatch, toJsonText(doc), CONTENT_TYPE.json, CACHE_CONTROL.feed);
}

/**
 * A methodology version by name, from any feed of the host that serves it
 * (bundled, or archived for a published snapshot). A name is one document
 * under one base URL: when two feeds resolve it to different text the host
 * is misconfigured (503 `host_misconfigured`), since one feed's signed
 * methodology URL would otherwise resolve to another feed's content.
 */
export async function methodologyResponse(
  host: FeedHost | FeedServerContext,
  name: string,
  ifNoneMatch?: string | null,
): Promise<Response> {
  let found: { feedId: string; text: string } | null = null;
  for (const ctx of hostFeeds(host)) {
    const text = await methodologyText({
      name,
      feedId: ctx.bundled.feedId,
      bundled: ctx.bundled,
      archive: ctx.archive,
      publishedHashes: () => ctx.reader.methodologyHashes(ctx.bundled.feedId),
    });
    if (text === null) continue;
    if (found && found.text !== text)
      throw misconfigured(
        `feeds ${found.feedId} and ${ctx.bundled.feedId} serve a methodology named ${name} with different text`,
      );
    found ??= { feedId: ctx.bundled.feedId, text };
  }
  if (found)
    return documentResponse(ifNoneMatch, found.text, CONTENT_TYPE.json, CACHE_CONTROL.document);
  throw new FeedHttpError(404, "methodology_not_found", `no methodology named ${name}`);
}

/** One signing key of any feed of the host. */
export async function keyResponse(
  host: FeedHost | FeedServerContext,
  keyId: string,
  ifNoneMatch?: string | null,
): Promise<Response> {
  const key = (await hostKeys(hostFeeds(host))).find((k) => k.key_id === keyId);
  if (!key) throw new FeedHttpError(404, "key_not_found", `no signing key ${keyId}`);
  return documentResponse(ifNoneMatch, toJsonText(key), CONTENT_TYPE.json, CACHE_CONTROL.document);
}
