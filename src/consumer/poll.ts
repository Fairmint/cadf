/**
 * Polling one feed with a stored cursor (SPEC.md 9.2). The first poll starts
 * at the reserved cursor `start`; every poll follows `next` while `has_more`
 * is true and returns the cursor to store. A poll that ends on an empty page
 * keeps that page's `ETag`, so the next poll with the same cursor sends
 * `If-None-Match` and costs one `304` when nothing was published.
 *
 * Items come back as received, in publication order. Deduplication is the
 * `ItemStore`'s job (SPEC.md 3.1), so nothing is dropped here.
 */

import type { DiscoveryFeed, Supersession } from "../core/types.js";
import { START_CURSOR } from "../internal/protocol.js";
import {
  ConsumerError,
  type FetchOptions,
  getJson,
  isJsonObject,
  type JsonObject,
} from "./http.js";

/** @deprecated Use `START_CURSOR`, the same value. */
export const START: typeof START_CURSOR = START_CURSOR;
const CURSOR_RE = /^[A-Za-z0-9_-]{1,512}$/;

/** What a consumer stores between polls of one feed. */
export interface PollState {
  /** Cursor to poll with next (`start` before the first poll). */
  readonly cursor: string;
  /** `ETag` of the empty page this cursor returned last time, or null. */
  readonly etag: string | null;
}

export interface PollOptions extends FetchOptions {
  /** Stop after this many pages (the state then points after the last page read). Default 1000. */
  maxPages?: number;
}

export interface FeedPoll {
  /** Items received, in publication order, as parsed JSON (check each with `verifyItem`). */
  readonly items: readonly JsonObject[];
  /** Every supersession the pages listed. */
  readonly supersessions: readonly Supersession[];
  /** The state to store for the next poll. */
  readonly state: PollState;
  readonly pages: number;
  /** True when the first request answered `304 Not Modified`: nothing new. */
  readonly notModified: boolean;
  /** False when `maxPages` stopped the walk before a page said `has_more: false`. */
  readonly complete: boolean;
}

/** The first poll's state: from the feed's first item, no `ETag`. */
export function initialPollState(): PollState {
  return { cursor: START_CURSOR, etag: null };
}

function pageUrl(feedUrl: string, cursor: string): string {
  const url = new URL(feedUrl);
  url.searchParams.set("since", cursor);
  return url.toString();
}

interface Page {
  next: string;
  hasMore: boolean;
  items: JsonObject[];
  supersessions: Supersession[];
}

/** The page envelope; each item is checked on its own by `verifyItem`. */
function readPage(value: JsonObject, url: string, feed: DiscoveryFeed): Page {
  const fail = (why: string): never => {
    throw new ConsumerError(`${url} is not a feed page of ${feed.feed_id}: ${why}`, url, 200);
  };
  const { feed_id, next, has_more, items, supersessions } = value;
  if (feed_id !== feed.feed_id) fail(`feed_id is ${String(feed_id)}`);
  if (typeof next !== "string" || !CURSOR_RE.test(next)) fail("next is not a cursor");
  if (typeof has_more !== "boolean") fail("has_more is not a boolean");
  if (!Array.isArray(items) || !items.every(isJsonObject)) fail("items is not a list of objects");
  if (!Array.isArray(supersessions)) fail("supersessions is not a list");
  const pairs: Supersession[] = [];
  for (const s of supersessions as JsonObject[]) {
    if (!isJsonObject(s) || typeof s.item_id !== "string" || typeof s.replaced_by !== "string")
      fail("a supersession is not { item_id, replaced_by }");
    pairs.push({ item_id: s.item_id as string, replaced_by: s.replaced_by as string });
  }
  return {
    next: next as string,
    hasMore: has_more as boolean,
    items: items as JsonObject[],
    supersessions: pairs,
  };
}

/**
 * Polls `feed` (its `feed_url` from discovery) from `state` (null: the first
 * poll, from `start`). Throws `ConsumerError` on any page it cannot read;
 * the stored state then stays as it was, and a retry is safe because the
 * store skips replays.
 */
export async function pollFeed(
  feed: DiscoveryFeed,
  state: PollState | null,
  options?: PollOptions,
): Promise<FeedPoll> {
  const from = state ?? initialPollState();
  if (!CURSOR_RE.test(from.cursor))
    throw new ConsumerError("stored cursor is not a cursor", feed.feed_url);
  const maxPages = options?.maxPages ?? 1000;
  const items: JsonObject[] = [];
  const supersessions: Supersession[] = [];
  let cursor = from.cursor;
  let pages = 0;
  for (;;) {
    const url = pageUrl(feed.feed_url, cursor);
    const conditional = pages === 0 && from.etag !== null ? { "if-none-match": from.etag } : {};
    const got = await getJson(url, options, conditional);
    pages++;
    if (!got) {
      if (pages === 1 && from.etag !== null)
        return { items, supersessions, state: from, pages, notModified: true, complete: true };
      throw new ConsumerError(`${url} answered 304 to an unconditional request`, url, 304);
    }
    if (!isJsonObject(got.value))
      throw new ConsumerError(`${url} is not a feed page: not an object`, url, 200);
    const page = readPage(got.value, url, feed);
    items.push(...page.items);
    supersessions.push(...page.supersessions);
    if (page.items.length === 0) {
      if (page.hasMore) throw new ConsumerError(`${url}: an empty page says has_more`, url, 200);
      // The cursor did not move: this page's ETag answers the next poll with the same cursor.
      const etag = got.response.headers.get("etag");
      return {
        items,
        supersessions,
        state: { cursor, etag: page.next === cursor ? etag : null },
        pages,
        notModified: false,
        complete: true,
      };
    }
    if (page.next === cursor)
      throw new ConsumerError(`${url}: a page with items returned its own cursor`, url, 200);
    cursor = page.next;
    if (!page.hasMore)
      return {
        items,
        supersessions,
        state: { cursor, etag: null },
        pages,
        notModified: false,
        complete: true,
      };
    if (pages >= maxPages)
      return {
        items,
        supersessions,
        state: { cursor, etag: null },
        pages,
        notModified: false,
        complete: false,
      };
  }
}
