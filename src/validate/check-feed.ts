/** The feed pages (schema, paging, order, supersessions) and the Atom feed. */
import type { CadfItem, DiscoveryFeed, FeedDocument } from "../core/types.js";
import { START_CURSOR } from "../internal/protocol.js";
import { requestErrorText } from "../internal/request.js";
import { itemIdOf } from "../internal/util.js";
import type { HttpResponse } from "./http.js";
import { checkPageEnvelope } from "./page-envelope.js";
import { parseDocument } from "./schemas.js";
import type { Session } from "./session.js";
import { atomEntryIds, hasAtomFeedElement } from "./text-scan.js";

function withQuery(url: string, key: string, value: string): string {
  return `${url}${url.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(value)}`;
}

/** A page whose envelope passed: its schema-valid items, and every item it served. */
interface Page {
  doc: FeedDocument;
  served: unknown[];
}

/**
 * The page envelope (`checkPageEnvelope`, as a consumer's `pollFeed` checks
 * it). Each item is checked on its own (`addItem`, `checkItem`), so one bad
 * item hides no other: it is reported here and as `item.schema`, and left out
 * of `doc.items`. Null when the envelope fails its schema; an envelope that is
 * not this feed's withholds the head.
 */
function checkPage(s: Session, value: unknown, url: string, feed: DiscoveryFeed): Page | null {
  const d = s.discovery;
  if (!d) return null;
  const e = checkPageEnvelope(value, feed.feed_id, d);
  for (const problem of e.schema) s.r.fail("feed.schema", url, problem);
  if (!e.page || !e.served) return null;
  s.r.pass("feed.schema", url, "schema valid");
  const served = [...e.served];
  const items: CadfItem[] = [];
  for (const [i, raw] of served.entries()) {
    const item = parseDocument("servedItem", raw);
    if (item.ok) items.push(item.value);
    else {
      const id = itemIdOf(raw) ?? "no item_id";
      s.r.fail("feed.schema", url, `items/${i} (${id}) is not a valid served item`);
    }
  }
  const p = e.page;
  if (s.keys.get(p.publisher.signing_key_id)?.key.status === "retired") {
    s.r.warn(
      "feed.schema",
      url,
      `publisher.signing_key_id ${p.publisher.signing_key_id} is retired`,
    );
  }
  for (const problem of e.discovery) s.r.fail("feed.schema", url, problem);
  if (e.discovery.length > 0) s.withholdHead(feed.feed_id, `feed page ${url} is not this feed's`);
  s.stats.pages++;
  return { doc: { ...p, items }, served };
}

/**
 * Items in a page sequence must be in publication order: declarations
 * contiguous, leaves ascending. Returns the declarations in the order seen.
 */
function checkOrder(s: Session, items: readonly CadfItem[], subject: string): string[] {
  const order: string[] = [];
  const seen = new Set<string>();
  let current: string | null = null;
  let lastLeaf = -1;
  let ok = true;
  for (const item of items) {
    const anchor = item.evidence.anchor;
    if (!anchor) continue;
    if (anchor.contract_id !== current) {
      if (seen.has(anchor.contract_id)) {
        ok = false;
        s.r.fail(
          "feed.paging",
          subject,
          `items of declaration ${anchor.contract_id} are not contiguous (publication order)`,
        );
      }
      current = anchor.contract_id;
      order.push(current);
      seen.add(current);
      lastLeaf = -1;
    }
    const leaf = Number(anchor.leaf_index);
    if (leaf <= lastLeaf) {
      ok = false;
      s.r.fail("feed.paging", subject, `${item.item_id} is not in leaf order within its snapshot`);
    }
    lastLeaf = leaf;
  }
  if (ok) s.r.pass("feed.paging", subject, "publication order");
  return order;
}

/** Every correction on the page is listed in its supersessions, and every supersession agrees. */
function checkSupersessions(s: Session, p: FeedDocument, url: string): void {
  const ids = new Set(p.items.map((i) => i.item_id));
  const listed = new Set(p.supersessions.map((x) => `${x.item_id}\u0000${x.replaced_by}`));
  let ok = true;
  for (const item of p.items) {
    if (item.replaces !== undefined && !listed.has(`${item.replaces}\u0000${item.item_id}`)) {
      ok = false;
      s.r.fail(
        "correction",
        url,
        `${item.item_id} replaces ${item.replaces} but the page's supersessions do not list it`,
      );
    }
  }
  for (const x of p.supersessions) {
    if (!ids.has(x.item_id) && !ids.has(x.replaced_by)) {
      s.r.warn(
        "correction",
        url,
        `supersession ${x.item_id} -> ${x.replaced_by} names no item of the page`,
      );
    }
    const by = p.items.find((i) => i.item_id === x.replaced_by);
    if (by && by.replaces !== x.item_id) {
      ok = false;
      s.r.fail(
        "correction",
        url,
        `supersession says ${x.replaced_by} replaces ${x.item_id}, the item says ${by.replaces ?? "nothing"}`,
      );
    }
  }
  if (ok) s.r.pass("correction", url, "supersessions");
}

/**
 * Whether the page at `url`, which said `has_more` false with `served` items,
 * now says otherwise: a snapshot was published during the walk, and the page
 * was right when it was read.
 */
async function hasGrown(
  s: Session,
  feed: DiscoveryFeed,
  url: string,
  served: number,
): Promise<boolean> {
  const again = await s.getJson("feed.schema", url);
  const d = s.discovery;
  if (!again || !d) return false;
  const e = checkPageEnvelope(again.value, feed.feed_id, d);
  return e.page?.has_more === true || (e.served?.length ?? 0) > served;
}

/**
 * Follows `next` from `start` until a page is empty, checking each page and
 * the walk's paging rules. Returns the items served, in order, their ids, and
 * whether it reached the end with every item schema-valid (`complete`).
 */
async function walkFrom(
  s: Session,
  feed: DiscoveryFeed,
  start: string,
): Promise<{ items: CadfItem[]; ids: Set<string>; complete: boolean }> {
  const url = feed.feed_url;
  const maxPages = s.opts.maxPages ?? 1000;
  const items: CadfItem[] = [];
  const ids = new Set<string>();
  const visited = new Set([start]);
  let complete = false;
  let valid = true;
  let cursor = start;
  // The page that said has_more false, if any: polling its next must return nothing new.
  let promisedEnd: { url: string; served: number } | null = null;
  for (let pages = 0; ; pages++) {
    if (pages >= maxPages) {
      s.r.warn("feed.paging", url, `stopped after ${maxPages} pages`);
      break;
    }
    const pageUrl = withQuery(url, "since", cursor);
    const res = await s.getJson("feed.schema", pageUrl, pages === 0 ? { etag: "feed.etag" } : {});
    const page = res && checkPage(s, res.value, pageUrl, feed);
    if (!page) {
      s.withholdHead(feed.feed_id, `feed page ${pageUrl} could not be read`);
      break;
    }
    const p = page.doc;
    if (
      promisedEnd !== null &&
      page.served.length > 0 &&
      !(await hasGrown(s, feed, promisedEnd.url, promisedEnd.served))
    ) {
      s.r.fail(
        "feed.paging",
        pageUrl,
        `${promisedEnd.url} said has_more false, but polling its next returned ${page.served.length} item(s)`,
      );
    }
    checkSupersessions(s, p, pageUrl);
    for (const [i, raw] of page.served.entries()) {
      const id = itemIdOf(raw);
      if (id !== null && ids.has(id)) {
        s.r.fail(
          "feed.paging",
          pageUrl,
          `${id} was already served on an earlier page of this walk`,
        );
      }
      if (id !== null) ids.add(id);
      s.addItem(raw, feed.feed_id, pageUrl, i);
    }
    for (const item of p.items) items.push(item);
    if (p.items.length < page.served.length) valid = false;
    if (page.served.length === 0) {
      const errors: string[] = [];
      if (p.next !== cursor)
        errors.push(`an empty page must repeat the request's cursor, got next=${p.next}`);
      if (p.has_more) errors.push("an empty page says has_more");
      complete = s.r.expect("feed.paging", pageUrl, errors, "end of feed") && valid;
      break;
    }
    if (p.next === cursor) {
      s.r.fail(
        "feed.paging",
        pageUrl,
        "a page with items returned the request's own cursor as next",
      );
      break;
    }
    if (visited.has(p.next)) {
      s.r.fail("feed.paging", pageUrl, "next goes back to an earlier page of this walk");
      break;
    }
    visited.add(p.next);
    promisedEnd = p.has_more ? null : { url: pageUrl, served: page.served.length };
    cursor = p.next;
  }
  return { items, ids, complete };
}

/** What the feed's pages served. */
export interface Walked {
  /** The newest page, with its schema-valid items; null when it could not be read. */
  newest: FeedDocument | null;
  /** The ids of every item the newest page served. */
  newestIds: Set<string>;
  /** The declarations in the order the `since` walk served them; empty without `since`. */
  walkOrder: string[];
  /** The ids the `since` walk served, when it began at the feed's start and reached the end. */
  allIds: Set<string> | null;
}

/**
 * Reads the newest page (`feed_url` with no cursor), then walks the feed
 * from `opts.since` (when given) and from the newest page's `next`. A page
 * that cannot be read withholds the feed's head.
 */
export async function walkFeed(s: Session, feed: DiscoveryFeed): Promise<Walked> {
  const url = feed.feed_url;
  const got = await s.getJson("feed.schema", url, { etag: "feed.etag" });
  const page = got && checkPage(s, got.value, url, feed);
  const newest = page ? page.doc : null;
  const newestIds = new Set<string>();
  if (!page) s.withholdHead(feed.feed_id, `feed page ${url} could not be read`);
  else {
    checkSupersessions(s, page.doc, url);
    checkOrder(s, page.doc.items, url);
    for (const [i, raw] of page.served.entries()) {
      const id = itemIdOf(raw);
      if (id !== null) newestIds.add(id);
      s.addItem(raw, feed.feed_id, url, i);
    }
    if (page.served.length === 0) s.r.warn("feed.paging", url, "the newest page has no items");
  }
  let walkOrder: string[] = [];
  let allIds: Set<string> | null = null;
  if (s.opts.since !== undefined) {
    const walked = await walkFrom(s, feed, s.opts.since);
    walkOrder = checkOrder(s, walked.items, `${url}?since=${s.opts.since}`);
    if (s.opts.since === START_CURSOR && walked.complete) allIds = walked.ids;
  }
  if (newest) {
    // Items served after the newest page's `next` must not repeat the newest page.
    const after = await walkFrom(s, feed, newest.next);
    for (const id of after.ids) {
      if (newestIds.has(id))
        s.r.fail("feed.paging", url, `${id} is served again after the newest page's cursor`);
    }
  }
  return { newest, newestIds, walkOrder, allIds };
}

/**
 * The Atom feed is Atom 1.0 and lists the same items as `feed.json`, the
 * newest page: `newestIds` is every id it served, one that fails its schema
 * included.
 */
export async function checkAtom(
  s: Session,
  feed: DiscoveryFeed,
  newestIds: ReadonlySet<string>,
): Promise<void> {
  let res: HttpResponse;
  try {
    res = await s.get(feed.atom_url, { accept: "application/atom+xml" });
  } catch (e) {
    s.throwIfAborted();
    s.r.fail("feed.atom", feed.atom_url, `request failed: ${requestErrorText(e)}`);
    return;
  }
  if (res.status !== 200) {
    s.r.fail("feed.atom", feed.atom_url, `HTTP ${res.status}, expected 200`);
    return;
  }
  if (!hasAtomFeedElement(res.body)) {
    s.r.fail("feed.atom", feed.atom_url, "not an Atom 1.0 feed");
    return;
  }
  const entryIds = atomEntryIds(res.body);
  let ok = true;
  for (const id of entryIds) {
    if (!newestIds.has(id)) {
      ok = false;
      s.r.warn("feed.atom", feed.atom_url, `entry ${id} is not an item of feed.json`);
    }
  }
  const atomIds = new Set(entryIds);
  for (const id of newestIds) {
    if (!atomIds.has(id)) {
      ok = false;
      s.r.warn("feed.atom", feed.atom_url, `newest item ${id} is not in the Atom feed`);
    }
  }
  if (ok) s.r.pass("feed.atom", feed.atom_url, `${entryIds.length} entries match feed.json`);
}
