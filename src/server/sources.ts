/**
 * The two inputs of the public routes besides the published snapshots:
 * methodology versions (the one the feed runs now, and every version the
 * publisher archived) and the public signing keys (configuration, and the
 * active signer's public key).
 */

import type { SignatureAlgorithm } from "../core/algorithms.js";
import { sha256Hex, toBase64, utf8 } from "../core/bytes.js";
import { canonicalize } from "../core/canonical-json.js";
import { signingKeyIdFor } from "../core/keys.js";
import type { SigningKey } from "../core/types.js";
import type { ServingConfig } from "./config.js";

/** Public metadata of the methodology the feed runs now: the feed it defines, its name and profiles. */
export interface BundledMethodology {
  feedId: string;
  name: string;
  profiles: string[];
  /** Canonical JSON, byte for byte as hashed (SPEC.md 10). */
  text: string;
}

/**
 * The served form of a methodology document (the parsed JSON file, or a
 * `Methodology`). Older versions are served from the archive, where the
 * publisher writes every version it hashed.
 */
export function bundledMethodologyFrom(methodology: {
  feed_id: string;
  name: string;
  metrics: readonly { profile?: string | undefined }[];
}): BundledMethodology {
  return {
    feedId: methodology.feed_id,
    name: methodology.name,
    profiles: [...new Set(methodology.metrics.flatMap((x) => x.profile ?? []))].sort(),
    text: canonicalize(methodology),
  };
}

/** Reads one archived object (the publisher's archive); null when absent. */
export interface ArchiveReader {
  get(key: string): Promise<string | null>;
}

const METHODOLOGY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** True for a name `/methodology/<name>` can serve (SPEC.md 10). */
export function isMethodologyName(name: string): boolean {
  return METHODOLOGY_NAME_RE.test(name);
}

/**
 * A methodology version by name: the bundled one, or the archived object
 * `<feed>/methodology/<name>.json` (the key the publisher's archive step
 * writes), served only when its SHA-256 is the methodology hash of a published
 * snapshot.
 *
 * The bundled text is served before any snapshot used it. But when snapshots
 * were published under this name with other content (the file was edited
 * without a new name), the archived text they name is served instead: every
 * item under it is checked against that hash.
 */
export async function methodologyText(args: {
  name: string;
  feedId: string;
  bundled: BundledMethodology;
  archive: ArchiveReader | null;
  publishedHashes: () => Promise<Set<string>>;
}): Promise<string | null> {
  if (!isMethodologyName(args.name)) return null;
  const { archive, bundled } = args;
  const isPublished = async (text: string): Promise<boolean> =>
    (await args.publishedHashes()).has(sha256Hex(utf8(text)));
  const archived = async (): Promise<string | null> => {
    const text = await archive?.get(`${args.feedId}/methodology/${args.name}.json`);
    return typeof text === "string" && (await isPublished(text)) ? text : null;
  };
  if (args.name !== bundled.name) return archived();
  if (!archive || (await isPublished(bundled.text))) return bundled.text;
  return (await archived()) ?? bundled.text;
}

/** The active signer's public key: its key id, algorithm and padded base64 of the raw key. */
export interface ActiveKey {
  keyId: string;
  alg: SignatureAlgorithm;
  publicKey: string;
}

/** The `ActiveKey` of a raw public key of `alg`, under the key id convention (`signingKeyIdFor`). */
export function activeKeyFor(
  feedId: string,
  publicKey: Uint8Array,
  alg: SignatureAlgorithm = "ed25519",
): ActiveKey {
  return { keyId: signingKeyIdFor(feedId, publicKey, alg), alg, publicKey: toBase64(publicKey) };
}

/**
 * Every signing key the feed publishes: the configured keys, plus the active
 * key unless configuration already lists it. The active key's `valid_from`
 * is the record time of the first declaration it signed for, or
 * `fallbackValidFrom` before its first use.
 */
export function signingKeys(args: {
  config: Pick<ServingConfig, "configuredKeys">;
  active: ActiveKey | null;
  firstUse: Map<string, string>;
  fallbackValidFrom: string;
}): SigningKey[] {
  const keys = [...args.config.configuredKeys];
  const { active } = args;
  if (active && !keys.some((k) => k.key_id === active.keyId)) {
    keys.push({
      key_id: active.keyId,
      alg: active.alg,
      public_key: active.publicKey,
      status: "active",
      valid_from: args.firstUse.get(active.keyId) ?? args.fallbackValidFrom,
      valid_until: null,
    });
  }
  return keys.sort((a, b) => (a.key_id < b.key_id ? -1 : a.key_id > b.key_id ? 1 : 0));
}
