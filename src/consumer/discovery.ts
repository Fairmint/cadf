/**
 * Discovery (SPEC.md 9.1): the one document a consumer locates itself. Every
 * other URL (each feed's pages, Atom feed and archive, the methodology) comes
 * from it or from the items, never from the consumer's own layout.
 */

import {
  type DiscoveryDocument,
  type DiscoveryFeed,
  READS_VERSIONS,
  readsSpecVersion,
  type SigningKey,
} from "../core/types.js";
import { DISCOVERY_PATH } from "../internal/protocol.js";
import { readDocument, unknownValues } from "../validate/schemas.js";
import { isJsonDocumentUrl, trimTrailingSlashes } from "../validate/text-scan.js";
import { ConsumerError, type FetchOptions, getJson, isJsonObject } from "./http.js";

export { DISCOVERY_PATH };

/** A fetched, schema-valid discovery document and its signing keys by id. */
export interface Discovery {
  /** The URL it was read from. */
  readonly url: string;
  readonly document: DiscoveryDocument;
  /** `signing_keys` by `key_id`, retired keys included. */
  readonly keys: ReadonlyMap<string, SigningKey>;
}

/** The discovery URL of a publisher base URL; a URL that already names a `.json` document is kept. */
export function discoveryUrl(baseUrl: string): string {
  const base = baseUrl.trim();
  return isJsonDocumentUrl(base) ? base : `${trimTrailingSlashes(base)}${DISCOVERY_PATH}`;
}

/**
 * Fetches the discovery document of a publisher base URL (or the discovery
 * URL itself) and checks it: strict parse, the discovery schema, feed ids
 * and key ids listed once. Throws `ConsumerError` otherwise; a publisher on
 * another `spec_version` gets an error that names both versions.
 *
 * Call it again at the start of every sync rather than keeping the result:
 * a publisher adds a key when it rotates, and items signed with the new key
 * fail against a discovery document read before.
 */
export async function discover(baseUrl: string, options?: FetchOptions): Promise<Discovery> {
  const url = discoveryUrl(baseUrl);
  const got = await getJson(url, options);
  if (!got) throw new ConsumerError(`${url} answered 304 to an unconditional request`, url, 304);
  const served = isJsonObject(got.value) ? got.value.spec_version : undefined;
  if (typeof served === "string" && !readsSpecVersion(served))
    throw new ConsumerError(
      `${url} serves spec_version ${served}; this consumer reads ${READS_VERSIONS}`,
      url,
      200,
    );
  const parsed = readDocument("discovery", got.value);
  if (!parsed.ok)
    throw new ConsumerError(
      `${url} is not a valid discovery document: ${parsed.problems.join("; ")}`,
      url,
      200,
    );
  const document: DiscoveryDocument = parsed.value;
  const feedIds = new Set<string>();
  for (const f of document.feeds) {
    if (feedIds.has(f.feed_id)) throw new ConsumerError(`feed ${f.feed_id} is listed twice`, url);
    feedIds.add(f.feed_id);
  }
  const keys = new Map<string, SigningKey>();
  for (const k of document.signing_keys) {
    if (keys.has(k.key_id)) throw new ConsumerError(`key ${k.key_id} is listed twice`, url);
    keys.set(k.key_id, k);
  }
  return { url, document, keys };
}

/**
 * The feed `feedId` of a discovery document. Without `feedId`, the only feed;
 * throws when there are several, so a consumer never picks one by accident.
 */
export function selectFeed(discovery: Discovery, feedId?: string): DiscoveryFeed {
  const feeds = discovery.document.feeds;
  if (feedId === undefined) {
    const [only, ...rest] = feeds;
    if (!only || rest.length > 0)
      throw new ConsumerError(
        `${discovery.url} lists ${feeds.length} feeds (${feeds.map((f) => f.feed_id).join(", ")}); name one`,
        discovery.url,
      );
    return readable(only, discovery.url);
  }
  const feed = feeds.find((f) => f.feed_id === feedId);
  if (!feed)
    throw new ConsumerError(
      `${discovery.url} lists no feed ${feedId}; it lists ${feeds.map((f) => f.feed_id).join(", ") || "none"}`,
      discovery.url,
    );
  return readable(feed, discovery.url);
}

/** `feed`, unless its entry holds a value this version does not know (SPEC.md 13). */
function readable(feed: DiscoveryFeed, url: string): DiscoveryFeed {
  const unknown = unknownValues("discoveryFeed", feed);
  if (unknown.length > 0)
    throw new ConsumerError(
      `this version cannot read feed ${feed.feed_id}: ${unknown.join("; ")}`,
      url,
    );
  return feed;
}

/** A feed's archive URL for one snapshot, from its `archive_url_template`. */
export function archiveUrl(feed: DiscoveryFeed, asOf: string): string {
  return feed.archive_url_template.replace("{as_of}", asOf);
}
