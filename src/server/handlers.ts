/**
 * The public routes' behaviour (SPEC.md 9), independent of any web framework.
 * Each handler reads the context only and returns a complete `Response` with a
 * strong `ETag`, or throws `FeedHttpError`. A host routes requests to them:
 *
 * | Route | Handler |
 * | --- | --- |
 * | `/.well-known/canton-asset-feed.json` | `discoveryResponse` |
 * | `/feed.json?since=&limit=` | `feedJsonResponse` |
 * | `/feed.atom?since=&limit=` | `feedAtomResponse` |
 * | `/archive/<date>` | `archiveResponse` |
 * | `/methodology/<name>` | `methodologyResponse` |
 * | `/keys/<key id>` | `keyResponse` |
 *
 * The host checks request syntax first (a calendar date, a cursor of at most
 * 512 `[A-Za-z0-9_-]` characters, `limit` from 1 to `MAX_PAGE_SIZE`). The feed
 * handlers check `limit` again and refuse anything else with 400
 * `invalid_limit`, so a page always moves forward.
 */
import type { FeedDocument, SigningKey } from "../core/types.js";
import { feedUrls, MAX_PAGE_SIZE } from "./config.js";
import { FeedHttpError, type FeedServerContext } from "./context.js";
import { CursorError, decodeCursor, encodeCursor, START_CURSOR } from "./cursor.js";
import {
  buildArchive,
  buildAtom,
  buildDiscovery,
  buildFeedPage,
  EMPTY_FEED_GENERATED_AT,
  type PublisherIdentity,
  toJsonText,
} from "./documents.js";
import { CACHE_CONTROL, CONTENT_TYPE, documentResponse } from "./http.js";
import type { FeedPosition, PublishedItem } from "./reader.js";
import { methodologyText, signingKeys } from "./sources.js";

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

function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function settledBefore(ctx: FeedServerContext): string {
  return isoSeconds(new Date(ctx.now().getTime() - ctx.config.settleSeconds * 1000));
}

async function allKeys(ctx: FeedServerContext): Promise<SigningKey[]> {
  const [active, firstUse] = await Promise.all([
    ctx.activeKey(),
    ctx.reader.keyFirstUse(ctx.bundled.feedId),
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
  ctx: FeedServerContext,
  query: { since?: string | undefined; limit?: number | undefined },
  ifNoneMatch: string | undefined,
): Promise<Response> {
  const page = await feedPage(ctx, query);
  return documentResponse(ifNoneMatch, toJsonText(page), CONTENT_TYPE.json, CACHE_CONTROL.feed);
}

export async function feedAtomResponse(
  ctx: FeedServerContext,
  query: { since?: string | undefined; limit?: number | undefined },
  ifNoneMatch: string | undefined,
): Promise<Response> {
  const page = await feedPage(ctx, query);
  return documentResponse(
    ifNoneMatch,
    buildAtom(page, feedUrls(ctx.baseUrl)),
    CONTENT_TYPE.atom,
    CACHE_CONTROL.feed,
  );
}

export async function discoveryResponse(
  ctx: FeedServerContext,
  ifNoneMatch: string | undefined,
): Promise<Response> {
  const publisher = publisherOf(ctx);
  const urls = feedUrls(ctx.baseUrl);
  const [keys, latest] = await Promise.all([
    allKeys(ctx),
    ctx.reader.latestPublication(ctx.bundled.feedId, settledBefore(ctx)),
  ]);
  if (keys.length === 0)
    throw new FeedHttpError(503, "no_signing_key", "the feed has no signing key configured");
  const doc = buildDiscovery({
    publisher,
    network: ctx.config.network,
    feedId: ctx.bundled.feedId,
    title: ctx.config.feedTitle,
    profiles: ctx.bundled.profiles,
    urls,
    // The methodology the newest items cite (an operator freeze has its own version), else the file's.
    methodologyUrl: latest?.methodologyUrl ?? urls.methodology(ctx.bundled.name),
    mode: ctx.config.mode,
    signingKeys: keys,
    observers: ctx.config.observers,
    declarationPackageId: ctx.config.declarationPackageId,
  });
  return documentResponse(ifNoneMatch, toJsonText(doc), CONTENT_TYPE.json, CACHE_CONTROL.feed);
}

export async function archiveResponse(
  ctx: FeedServerContext,
  date: string,
  ifNoneMatch: string | undefined,
): Promise<Response> {
  const snapshots = await ctx.reader.snapshotsOn(ctx.bundled.feedId, date);
  if (snapshots.length === 0)
    throw new FeedHttpError(404, "archive_not_found", `no published snapshot for ${date}`);
  const doc = buildArchive(
    ctx.bundled.feedId,
    date,
    snapshots,
    feedUrls(ctx.baseUrl).methodology(ctx.bundled.name),
  );
  return documentResponse(ifNoneMatch, toJsonText(doc), CONTENT_TYPE.json, CACHE_CONTROL.document);
}

export async function methodologyResponse(
  ctx: FeedServerContext,
  name: string,
  ifNoneMatch: string | undefined,
): Promise<Response> {
  const text = await methodologyText({
    name,
    feedId: ctx.bundled.feedId,
    bundled: ctx.bundled,
    archive: ctx.archive,
    publishedHashes: () => ctx.reader.methodologyHashes(ctx.bundled.feedId),
  });
  if (text === null)
    throw new FeedHttpError(404, "methodology_not_found", `no methodology named ${name}`);
  return documentResponse(ifNoneMatch, text, CONTENT_TYPE.json, CACHE_CONTROL.document);
}

export async function keyResponse(
  ctx: FeedServerContext,
  keyId: string,
  ifNoneMatch: string | undefined,
): Promise<Response> {
  const key = (await allKeys(ctx)).find((k) => k.key_id === keyId);
  if (!key) throw new FeedHttpError(404, "key_not_found", `no signing key ${keyId}`);
  return documentResponse(ifNoneMatch, toJsonText(key), CONTENT_TYPE.json, CACHE_CONTROL.document);
}
