/**
 * What a feed serves besides its snapshots: the publisher, the network, the
 * publication mode, the listed signing keys and paging limits. Public data
 * only: a party id, a display name, URLs, public keys. The host reads it from
 * its own configuration; nothing here is hardcoded.
 */
import type { Network, PublicationMode, SigningKey } from "../core/types.js";

export const DEFAULT_PAGE_SIZE = 500;
export const MAX_PAGE_SIZE = 1000;
export const DEFAULT_SETTLE_SECONDS = 120;

export interface ServingConfig {
  network: Network;
  /** `partyId` null makes the routes that need it answer 503; the methodology and key routes still answer. */
  publisher: { partyId: string | null; displayName: string; cnsName: string | null };
  feedTitle: string;
  mode: PublicationMode;
  observers: string[];
  /** Package id of the vetted `cadf-declaration` DAR, or null before it is released. */
  declarationPackageId: string | null;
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
}

const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const BASE64_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;

function checkKey(value: unknown, at: string, problems: string[]): SigningKey | null {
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
  if (k.alg !== "ed25519") problems.push(`${at}.alg must be ed25519`);
  if (typeof k.public_key !== "string" || !BASE64_KEY_RE.test(k.public_key)) {
    problems.push(`${at}.public_key must be padded base64 of 32 bytes`);
  }
  if (k.status !== "active" && k.status !== "retired") {
    problems.push(`${at}.status must be active or retired`);
  }
  if (typeof k.valid_from !== "string" || !TIMESTAMP_RE.test(k.valid_from)) {
    problems.push(`${at}.valid_from must be an RFC 3339 UTC time`);
  }
  if (
    k.valid_until !== null &&
    (typeof k.valid_until !== "string" || !TIMESTAMP_RE.test(k.valid_until))
  ) {
    problems.push(`${at}.valid_until must be an RFC 3339 UTC time or null`);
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

/** Every public URL of the feed, from its root. A publisher's `methodology_url` must match `methodology`. */
export function feedUrls(base: string) {
  return {
    discovery: `${base}/.well-known/canton-asset-feed.json`,
    feed: `${base}/feed.json`,
    atom: `${base}/feed.atom`,
    archiveTemplate: `${base}/archive/{date}`,
    archive: (date: string) => `${base}/archive/${date}`,
    methodology: (name: string) => `${base}/methodology/${encodeURIComponent(name)}`,
    key: (keyId: string) => `${base}/keys/${encodeURIComponent(keyId)}`,
  };
}
