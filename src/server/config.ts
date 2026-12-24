/**
 * What a feed serves besides its snapshots: the publisher, the network, the
 * publication mode, the listed signing keys and paging limits. Public data
 * only: a party id, a display name, URLs, public keys. The host reads it from
 * its own configuration; nothing here is hardcoded.
 */
import {
  ALGORITHM_SIZES,
  isSignatureAlgorithm,
  SIGNATURE_ALGORITHMS,
  type SignatureAlgorithm,
} from "../core/algorithms.js";
import { fromBase64 } from "../core/bytes.js";
import type { FeedReference, Meta, Network, PublicationMode, SigningKey } from "../core/types.js";
import { compareUtcTimestamps, isUtcTimestamp } from "../internal/time.js";

export const DEFAULT_PAGE_SIZE = 500;
export const MAX_PAGE_SIZE = 1000;
/** Largest page of `/<feed_id>/log` entries, and the default (SPEC.md 9.5). */
export const MAX_LOG_PAGE_SIZE = 10_000;
export const DEFAULT_SETTLE_SECONDS = 120;

/**
 * One feed's serving configuration. When one base URL serves several feeds
 * (a `FeedHost`), every feed's `network`, `publisher` (party id, display
 * name, CNS name), `observers` and `declarationPackageId` must be the same:
 * they are the publisher's, and the discovery document states them once.
 */
export interface ServingConfig {
  network: Network;
  /** `partyId` null makes the routes that need it answer 503; the methodology and key routes still answer. */
  publisher: { partyId: string | null; displayName: string; cnsName: string | null };
  feedTitle: string;
  /** Who can read the feed (SPEC.md 9.1). Default `public`; the host itself enforces `restricted`. */
  access?: "public" | "restricted";
  /** When the publisher publishes, in words, for readers. */
  updatePolicy?: string;
  /** The longest gap between snapshots a reader should expect, for example `P1D`: what tells a quiet feed from a stopped one. */
  maxInterval?: string;
  /** The feed this one continues, in discovery (SPEC.md 9.1). */
  replaces?: FeedReference;
  /** The feed that continues this one, which has ended. */
  replacedBy?: FeedReference;
  /** Extra discovery members of the feed, by DNS-prefixed key. */
  meta?: Meta;
  mode: PublicationMode;
  observers: string[];
  /**
   * Package id of the `cadf-declaration` release new declarations are created
   * under. Default: the newest release (`DECLARATION_PACKAGE_ID`), which the
   * reference publisher pins.
   */
  declarationPackageId?: string;
  /** Keys listed in configuration (retired keys, or keys not held by the active signer). */
  configuredKeys: SigningKey[];
  /** Largest `since` page served, from 1 to `MAX_PAGE_SIZE`. The newest page always holds the whole newest snapshot. */
  pageSize: number;
  /**
   * A publisher stamps `published_at` just before the transaction that saves
   * the publish step commits, so a snapshot published a moment earlier can
   * become visible a moment later. Feed pages only list snapshots published
   * at least this long ago, so a cursor never moves past a snapshot that is
   * still committing.
   */
  settleSeconds: number;
  /**
   * Serve each declaration's `template_id` and `synchronizer_id` in the
   * archive when the reader supplies them (SPEC 9.4). Default false: turn it
   * on once the feed's readers accept these members.
   */
  serveDisclosureReference?: boolean;
}

/** True for canonical padded base64 of a raw public key of `alg`'s size. */
function isPublicKey(alg: SignatureAlgorithm, value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    return fromBase64(value).length === ALGORITHM_SIZES[alg].publicKey;
  } catch {
    return false;
  }
}

/** The key when it is one readers accept, or null, with what is wrong added to `problems`. */
export function checkKey(value: unknown, at: string, problems: string[]): SigningKey | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    problems.push(`${at} is not an object`);
    return null;
  }
  const k = value as Record<string, unknown>;
  const before = problems.length;
  const allowed = new Set(["key_id", "alg", "public_key", "status", "valid_from", "valid_until"]);
  for (const name of Object.keys(k)) {
    if (!allowed.has(name)) problems.push(`${at} has unknown member ${name}`);
  }
  if (typeof k.key_id !== "string" || k.key_id.trim() === "") problems.push(`${at}.key_id`);
  if (!isSignatureAlgorithm(k.alg)) {
    problems.push(`${at}.alg must be ${SIGNATURE_ALGORITHMS.join(" or ")}`);
  } else if (!isPublicKey(k.alg, k.public_key)) {
    problems.push(
      `${at}.public_key must be padded base64 of ${ALGORITHM_SIZES[k.alg].publicKey} bytes`,
    );
  }
  if (k.status !== "active" && k.status !== "retired") {
    problems.push(`${at}.status must be active or retired`);
  }
  if (typeof k.valid_from !== "string" || !isUtcTimestamp(k.valid_from)) {
    problems.push(`${at}.valid_from must be an RFC 3339 UTC time`);
  }
  if (
    k.valid_until !== null &&
    (typeof k.valid_until !== "string" || !isUtcTimestamp(k.valid_until))
  ) {
    problems.push(`${at}.valid_until must be an RFC 3339 UTC time or null`);
  }
  if (
    problems.length === before &&
    typeof k.valid_until === "string" &&
    compareUtcTimestamps(k.valid_until, k.valid_from as string) < 0
  ) {
    problems.push(`${at}.valid_until is before its valid_from`);
  }
  return problems.length === before ? (k as unknown as SigningKey) : null;
}

/**
 * Parses a JSON array of `signingKey` objects (configured keys: retired keys,
 * or keys the active signer does not hold). Returns the valid keys and every
 * problem found, each named after `label` (for example the environment
 * variable the text came from), so a host can report them with its other
 * configuration problems; a key with any problem is not returned. An empty
 * string is no keys.
 */
export function parseSigningKeys(
  raw: string,
  label: string,
): { keys: SigningKey[]; problems: string[] } {
  const problems: string[] = [];
  if (raw === "") return { keys: [], problems };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    problems.push(`${label} is not JSON`);
    return { keys: [], problems };
  }
  if (!Array.isArray(value)) {
    problems.push(`${label} must be a JSON array`);
    return { keys: [], problems };
  }
  const keys: SigningKey[] = [];
  for (const [i, v] of value.entries()) {
    const key = checkKey(v, `${label}[${i}]`, problems);
    if (key) keys.push(key);
  }
  return { keys, problems };
}

/**
 * Feed ids the reference route layout cannot serve, because `/<feed_id>/...`
 * would share a first path segment with a publisher-wide route
 * (`/keys/<key_id>`, `/methodology/<name>`). `.well-known` cannot be a feed id.
 */
export const RESERVED_FEED_IDS: ReadonlySet<string> = new Set(["keys", "methodology"]);

/**
 * The publisher-wide URLs under one base URL (SPEC.md 9): the discovery
 * document, which lists every feed, and the methodology versions and signing
 * keys. `base` has no trailing slash. A publisher's `methodology_url` must
 * match `methodology`.
 */
export function publisherUrls(base: string) {
  return {
    discovery: `${base}/.well-known/canton-asset-feed.json`,
    methodology: (name: string) => `${base}/methodology/${encodeURIComponent(name)}`,
    key: (keyId: string) => `${base}/keys/${encodeURIComponent(keyId)}`,
  };
}

/**
 * Every public URL of one feed: the publisher-wide ones, and the feed page,
 * Atom feed, archive and log under `<base>/<feed_id>/` (SPEC.md 9). Consumers take
 * these from the discovery document and never build them.
 */
export function feedUrls(base: string, feedId: string) {
  const root = `${base}/${encodeURIComponent(feedId)}`;
  return {
    ...publisherUrls(base),
    feed: `${root}/feed.json`,
    atom: `${root}/feed.atom`,
    archiveTemplate: `${root}/archive/{as_of}`,
    archive: (asOf: string) => `${root}/archive/${asOf}`,
    log: `${root}/log`,
  };
}
