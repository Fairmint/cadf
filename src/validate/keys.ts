/**
 * The signing keys a reader accepted something under, remembered between runs.
 * Discovery is not signed, so a host can list a key of its own under the
 * publisher's key id. A key id names one key for the life of a feed (SPEC.md
 * 7), so another content under an id already used is never the publisher's
 * rotation: that takes a new id. Kept by `cadf validate --state` and by the
 * consumer's `ItemStore`.
 */
import { verifyItemSignature } from "../core/item.js";
import type { CadfItem, SigningKey } from "../core/types.js";
import { isRecord } from "../internal/util.js";
import { signingKeyBytes } from "./checks.js";

/** What a key id named when a reader first accepted an item signed under it. */
export interface RecordedKey {
  readonly feed_id: string;
  readonly key_id: string;
  readonly alg: string;
  /** The raw public key, base64, as discovery lists it. */
  readonly public_key: string;
}

/**
 * The recorded keys that `listed` (discovery's keys, by id) names with another
 * algorithm or public key, one text each. A key that is no longer listed is no
 * error here: the items it signed fail on their own.
 */
export function changedKeyErrors(
  listed: ReadonlyMap<string, SigningKey>,
  recorded: readonly RecordedKey[],
): string[] {
  const changed = recorded.filter((k) => {
    const now = listed.get(k.key_id);
    return now !== undefined && (now.alg !== k.alg || now.public_key !== k.public_key);
  });
  return [...new Set(changed.map((k) => k.key_id))].map(
    (id) =>
      `discovery lists another key under ${id} than the one items were accepted under before: a key id never changes its key, and a rotation uses a new one`,
  );
}

/** Whether the item's signature verifies under `key`, whose validity is left out: that may change. */
export function verifiesUnder(item: CadfItem, key: SigningKey): boolean {
  const raw = signingKeyBytes(key);
  return raw !== null && item.signature?.alg === key.alg && verifyItemSignature(item, raw);
}

/** `recorded` with the listed keys `ids` of a feed added; one recorded before stays as it was. */
export function withRecordedKeys(
  recorded: readonly RecordedKey[],
  feedId: string,
  ids: Iterable<string>,
  listed: ReadonlyMap<string, SigningKey>,
): RecordedKey[] {
  const out = [...recorded];
  for (const id of ids) {
    const key = listed.get(id);
    if (!key || out.some((k) => k.feed_id === feedId && k.key_id === id)) continue;
    out.push({ feed_id: feedId, key_id: id, alg: key.alg, public_key: key.public_key });
  }
  return out;
}

export function isRecordedKey(k: unknown): k is RecordedKey {
  return (
    isRecord(k) &&
    ["feed_id", "key_id", "alg", "public_key"].every((name) => typeof k[name] === "string")
  );
}
