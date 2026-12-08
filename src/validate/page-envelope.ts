/**
 * A feed page's envelope: everything about a page but its items (the feed
 * schema with `items` replaced by `[]`, then its feed, network, publisher,
 * signing key and spec version against discovery). One definition for the
 * validator and the consumer: neither records a feed's head from a read that
 * met a page whose envelope failed (VERIFY "Check the log" step 4). Each item
 * is checked on its own (`own-checks.ts`), so one bad item hides no other.
 */
import type { DiscoveryDocument, FeedDocument } from "../core/types.js";
import { isRecord } from "../internal/util.js";
import { parseDocument } from "./schemas.js";

export interface PageEnvelope {
  /** The page with `items: []` when its envelope passed the feed schema, else null. */
  readonly page: FeedDocument | null;
  /** The items it served, unchecked; null when `items` is not a list. */
  readonly served: readonly unknown[] | null;
  /** The feed schema's problems with the page, its items replaced by `[]`. */
  readonly schema: readonly string[];
  /** Its feed, network, publisher, signing key and spec version against discovery. */
  readonly discovery: readonly string[];
}

export function checkPageEnvelope(
  value: unknown,
  feedId: string,
  discovery: DiscoveryDocument,
): PageEnvelope {
  const served = isRecord(value) && Array.isArray(value.items) ? value.items : null;
  const parsed = parseDocument("feed", served && isRecord(value) ? { ...value, items: [] } : value);
  if (!parsed.ok)
    return {
      page: null,
      served,
      schema: parsed.problems.map((p) => `schema: ${p}`),
      discovery: [],
    };
  const p = parsed.value;
  const errors: string[] = [];
  if (p.feed_id !== feedId) errors.push(`feed_id ${p.feed_id} is not ${feedId}`);
  if (p.network !== discovery.network)
    errors.push(`network ${p.network} is not discovery's ${discovery.network}`);
  if (p.publisher.party_id !== discovery.publisher.party_id)
    errors.push("publisher party differs from discovery");
  if (!discovery.signing_keys.some((k) => k.key_id === p.publisher.signing_key_id))
    errors.push(`publisher.signing_key_id ${p.publisher.signing_key_id} is not in discovery`);
  // Unreachable while both schemas pin one spec_version; kept for when they allow more.
  if (p.spec_version !== discovery.spec_version)
    errors.push(`spec_version ${p.spec_version} differs from discovery`);
  return { page: p, served, schema: [], discovery: errors };
}

/** Every problem of the envelope, in one list. */
export function pageEnvelopeProblems(e: PageEnvelope): string[] {
  return [...e.schema, ...e.discovery];
}
