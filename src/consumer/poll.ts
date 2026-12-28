/**
 * Polling one feed with a stored cursor (SPEC.md 9.2). The first poll starts
 * at the reserved cursor `start`; every poll follows `next` while `has_more`
 * is true and returns the cursor to store. A poll that ends on an empty page
 * keeps that page's `ETag`, so the next poll with the same cursor sends
 * `If-None-Match` and costs one `304` when nothing was published.
 *
 * Items come back as received, in publication order. Deduplication is the
 * `ItemStore`'s job (SPEC.md 3.6), so nothing is dropped here.
 */

import type { JsonValue } from "../core/canonical-json.js";
import type { DiscoveryFeed } from "../core/types.js";
import { START_CURSOR } from "../internal/protocol.js";
import { DEFAULT_MAX_BODY_BYTES, MIN_VALUE_BYTES } from "../internal/request.js";
import { checkPageEnvelope, pageEnvelopeProblems } from "../validate/page-envelope.js";
import type { Discovery } from "./discovery.js";
import {
  ConsumerError,
  type FetchOptions,
  getJson,
  isJsonObject,
  type JsonAnswer,
  type JsonObject,
} from "./http.js";

/** No item is this small: its hashes and its signature alone take more. */
const MIN_ITEM_BYTES = 256;
/** What an item takes in memory while it is checked, at least. */
const CHECKED_ITEM_BYTES = 2048;
/** Where a poll stops for the next one to go on: what it read is all held in memory. */
const MAX_POLL_BYTES = 4 * DEFAULT_MAX_BODY_BYTES;

/** About what a page takes in memory: many small values take more than their text. */
function weightOf({ length, values }: JsonAnswer, items: number): number {
  return Math.max(length, values * MIN_VALUE_BYTES, items * CHECKED_ITEM_BYTES);
}

const CURSOR_RE = /^[A-Za-z0-9_-]{1,512}$/;

/** A log entry with copies that fail for good, under a key no item was accepted under. */
export interface FailingEntry {
  /** The log index: one of `PollState.unresolved`, or one not compared yet (`PollState.compared` or later). */
  readonly entry: string;
  /** When this reader first read its snapshot with these items from the archive (ISO 8601). */
  readonly since: string;
  /** SHA-256 over the canonical items of the snapshot, sorted: other items start the time again. */
  readonly sha256: string;
}

/** What a consumer stores between polls of one feed. */
export interface PollState {
  /** Cursor to poll with next (`start` before the first poll). */
  readonly cursor: string;
  /** `ETag` of the empty page this cursor returned last time, or null. */
  readonly etag: string | null;
  /**
   * How much of the feed's log `syncFeed` has compared with the items it
   * received (`SyncResult.unserved`), as the log index to compare from next.
   * Absent until a sync compared it; polling alone never sets it.
   */
  readonly compared?: string;
  /**
   * The log entries (indexes) whose snapshot `syncFeed` has not got in full:
   * the pages left it out, or items of it, or served a copy that fails, and
   * its archive could not be read, or did not pass, yet, or was not asked for
   * before the last page. Each sync
   * reads their archives again, one that received nothing too. Absent when
   * there are none.
   */
  readonly unresolved?: readonly string[];
  /**
   * The entries that settle once they failed for `UNKNOWN_KEY_GRACE_MS`, at most
   * 1,000: the time of a later one starts when earlier ones settled. Absent when
   * there are none.
   */
  readonly failing?: readonly FailingEntry[];
}

export interface PollOptions extends FetchOptions {
  /** The publisher's discovery document: each page's envelope is checked against it. */
  discovery: Discovery;
  /** Stop after this many pages (the state then points after the last page read). Default 1000. */
  maxPages?: number;
}

export interface FeedPoll {
  /**
   * Items received, in publication order, as parsed JSON (check each with
   * `verifyItem`). An entry that is not an object is kept too: it fails its
   * own schema check, as `cadf validate` reports it, and the page still syncs.
   */
  readonly items: readonly JsonValue[];
  /** The state to store for the next poll. */
  readonly state: PollState;
  readonly pages: number;
  /** True when the first request answered `304 Not Modified`: nothing new. */
  readonly notModified: boolean;
  /**
   * False when the walk stopped before a page said `has_more: false`: at
   * `maxPages`, or once it held about 256 MiB of pages or 131,072 items.
   */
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
  items: JsonValue[];
}

/**
 * The page envelope, checked as `cadf validate` checks it
 * (`checkPageEnvelope`). Each item, an entry that is not an object included,
 * is checked on its own by `verifyItem`: it fails alone and the page syncs.
 */
function readPage(value: JsonObject, url: string, feed: DiscoveryFeed, discovery: Discovery): Page {
  const fail = (why: string): never => {
    throw new ConsumerError(`${url} is not a feed page of ${feed.feed_id}: ${why}`, url, 200);
  };
  const e = checkPageEnvelope(value, feed.feed_id, discovery.document);
  const problems = pageEnvelopeProblems(e);
  if (problems.length > 0 || !e.page || !Array.isArray(value.items))
    return fail(problems.join("; "));
  return {
    next: e.page.next,
    hasMore: e.page.has_more,
    items: value.items,
  };
}

/**
 * Polls `feed` (its `feed_url` from discovery) from `state` (null: the first
 * poll, from `start`). Throws `ConsumerError` on any page it cannot read or
 * whose envelope fails (another feed, network, publisher or key than `options.discovery`'s); the stored state then stays as it was, and a retry is safe because the
 * store skips replays.
 */
export async function pollFeed(
  feed: DiscoveryFeed,
  state: PollState | null,
  options: PollOptions,
): Promise<FeedPoll> {
  const from = state ?? initialPollState();
  if (!CURSOR_RE.test(from.cursor))
    throw new ConsumerError("stored cursor is not a cursor", feed.feed_url);
  const maxPages = options.maxPages ?? 1000;
  let weight = 0;
  const items: JsonValue[] = [];
  let cursor = from.cursor;
  // A cursor only moves forward: one seen again would walk the same pages for ever.
  const visited = new Set([cursor]);
  let pages = 0;
  for (;;) {
    const url = pageUrl(feed.feed_url, cursor);
    const conditional = pages === 0 && from.etag !== null ? { "if-none-match": from.etag } : {};
    const got = await getJson(url, options, conditional);
    pages++;
    if (!got) {
      if (pages === 1 && from.etag !== null)
        return { items, state: from, pages, notModified: true, complete: true };
      throw new ConsumerError(`${url} answered 304 to an unconditional request`, url, 304);
    }
    if (!isJsonObject(got.value))
      throw new ConsumerError(`${url} is not a feed page: not an object`, url, 200);
    const page = readPage(got.value, url, feed, options.discovery);
    if (page.items.length * MIN_ITEM_BYTES > Math.max(got.length, DEFAULT_MAX_BODY_BYTES))
      throw new ConsumerError(
        `${url} has ${page.items.length} entries, more than a page of its size can have items`,
        url,
        200,
      );
    weight += weightOf(got, page.items.length);
    // Not spread into one call: a page can have more entries than a call takes arguments.
    for (const item of page.items) items.push(item);
    if (page.items.length === 0) {
      if (page.hasMore) throw new ConsumerError(`${url}: an empty page says has_more`, url, 200);
      // The cursor did not move: this page's ETag answers the next poll with the same cursor.
      const etag = got.response.headers.get("etag");
      return {
        items,
        state: { cursor, etag: page.next === cursor ? etag : null },
        pages,
        notModified: false,
        complete: true,
      };
    }
    if (page.next === cursor)
      throw new ConsumerError(`${url}: a page with items returned its own cursor`, url, 200);
    if (visited.has(page.next))
      throw new ConsumerError(`${url} goes back to an earlier page: its cursors repeat`, url, 200);
    cursor = page.next;
    visited.add(cursor);
    if (!page.hasMore)
      return {
        items,
        state: { cursor, etag: null },
        pages,
        notModified: false,
        complete: true,
      };
    if (pages >= maxPages || weight >= MAX_POLL_BYTES)
      return {
        items,
        state: { cursor, etag: null },
        pages,
        notModified: false,
        complete: false,
      };
  }
}
