/**
 * The signing keys across restarts. Items stay verifiable only while the feed
 * serves the public key that signed them, so the service refuses to start
 * when that would stop being true, and says what to configure.
 */
import { join } from "node:path";
import type { SigningKey } from "../core/types.js";
import { compareUtcTimestamps } from "../internal/time.js";
import type { SnapshotState, Store } from "../publisher/types.js";
import { parseSigningKeys } from "../server/config.js";
import type { PublicFeedReader } from "../server/reader.js";
import type { ActiveKey } from "../server/sources.js";
import { SERVICE_ENV } from "./config.js";
import type { FileOps } from "./files.js";
import { readJsonFile, writeJsonFile } from "./json-file.js";

function keyFile(stateDir: string, keyId: string): string {
  return join(stateDir, "keys", `${encodeURIComponent(keyId)}.json`);
}

/** Keeps the public key, so that a later refusal can print the entry to configure. */
export async function saveKey(ops: FileOps, stateDir: string, key: ActiveKey): Promise<void> {
  const file = keyFile(stateDir, key.keyId);
  if (ops.read(file) !== null) return;
  ops.makeDir(join(stateDir, "keys"));
  const { keyId: key_id, alg, publicKey: public_key } = key;
  await writeJsonFile(ops, file, { key_id, alg, public_key });
}

/** The keys of the file `CADF_RETIRED_KEYS` names. Throws one error with every problem. */
export function readRetiredKeys(ops: FileOps, file: string): SigningKey[] {
  const body = ops.read(file);
  if (body === null) throw new Error(`${SERVICE_ENV.retiredKeys}: ${file} does not exist`);
  const { keys, problems } = parseSigningKeys(new TextDecoder().decode(body).trim(), file);
  if (problems.length > 0) throw new Error(`${SERVICE_ENV.retiredKeys}: ${problems.join("; ")}`);
  return keys;
}

export interface KeyCheck {
  feedId: string;
  active: ActiveKey;
  /** Every other key the feed will serve. */
  configured: readonly SigningKey[];
  store: Store;
  reader: PublicFeedReader;
  /** Where `saveKey` kept keys, or null for a service that keeps nothing. */
  saved: { ops: FileOps; stateDir: string } | null;
}

/** How many of the newest log entries can still be unfinished: a day and a few corrections. */
const UNFINISHED_ENTRIES = 10;

/** The key an unfinished snapshot is bound to: its declaration, or the command for it, names it. */
function boundKey(state: SnapshotState | null): string | null {
  if (!state || state.sign) return null;
  return state.anchor?.signing_key_id ?? state.log?.signing_key_id ?? null;
}

async function assertNothingUnfinished(check: KeyCheck): Promise<void> {
  const { store, feedId, active } = check;
  for (const { key } of (await store.loadLog(feedId)).slice(-UNFINISHED_ENTRIES)) {
    const state = await store.loadSnapshot(key);
    const bound = boundKey(state);
    if (bound === null || bound === active.keyId) continue;
    throw new Error(
      `snapshot ${key.date} r${key.revision} is ${state?.anchor ? "anchored but not signed" : "about to be anchored"} under signing key ${bound}, and only that key can finish it. Start with the old key once more, wait until the snapshot is published, then change the key`,
    );
  }
}

/** The record time of the last declaration each of `keyIds` signed for. */
async function lastUses(
  { store, feedId }: KeyCheck,
  keyIds: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const last = new Map<string, string>();
  for (const { key } of (await store.loadLog(feedId)).reverse()) {
    if (last.size === keyIds.size) break;
    const anchor = (await store.loadSnapshot(key))?.anchor;
    if (anchor && keyIds.has(anchor.signing_key_id) && !last.has(anchor.signing_key_id))
      last.set(anchor.signing_key_id, anchor.record_time);
  }
  return last;
}

function publicPart({ saved }: KeyCheck, keyId: string): { alg: unknown; public_key: unknown } {
  const kept = saved && readJsonFile(saved.ops, keyFile(saved.stateDir, keyId));
  return {
    alg: kept?.alg ?? "<ed25519 or ml-dsa-65>",
    public_key: kept?.public_key ?? "<padded base64 of the raw public key>",
  };
}

/** What is wrong with the validity of a listed key, given when it signed. */
function validityProblem(key: SigningKey, first: string, last: string | undefined): string | null {
  if (compareUtcTimestamps(key.valid_from, first) > 0)
    return `${key.key_id}: valid_from ${key.valid_from} is after ${first}, when it first signed`;
  if (key.valid_until !== null && last && compareUtcTimestamps(key.valid_until, last) < 0)
    return `${key.key_id}: valid_until ${key.valid_until} is before ${last}, when it last signed`;
  return null;
}

/**
 * Throws unless every published item stays verifiable under `active` and
 * `configured`, and unless `active` can finish what was begun. A changed seed
 * is never taken for a rotation by itself: a mistyped one looks the same.
 */
export async function assertKeysKnown(check: KeyCheck): Promise<void> {
  const { feedId, active, configured, reader } = check;
  if (configured.some((k) => k.key_id === active.keyId && k.status === "retired"))
    throw new Error(
      `${active.keyId} is listed as retired and is still the key the service signs with; set the new key, or take the entry out`,
    );
  await assertNothingUnfinished(check);
  const firstUse = await reader.keyFirstUse(feedId);
  firstUse.delete(active.keyId);
  const lastUse = await lastUses(check, new Set(firstUse.keys()));
  const listed = new Map(configured.map((k) => [k.key_id, k]));
  const problems = [...firstUse].flatMap(([id, first]) => {
    const key = listed.get(id);
    return (key && validityProblem(key, first, lastUse.get(id))) ?? [];
  });
  if (problems.length > 0)
    throw new Error(`${problems.join("; ")}; its items would no longer verify`);
  const missing = [...firstUse].filter(([id]) => !listed.has(id));
  if (missing.length === 0) return;
  const entries = missing.map(([key_id, valid_from]) => ({
    key_id,
    ...publicPart(check, key_id),
    status: "retired",
    valid_from,
    valid_until: lastUse.get(key_id) ?? null,
  }));
  throw new Error(
    `published items are signed with ${missing.map(([id]) => id).join(", ")}, and the service now signs with ${active.keyId}. If you did not mean to change the key, set the old one again. If you did, readers need the old public key: save this as a file, and name the file in ${SERVICE_ENV.retiredKeys} (add the entry to the array when you have one):\n${JSON.stringify(entries, null, 2)}`,
  );
}
