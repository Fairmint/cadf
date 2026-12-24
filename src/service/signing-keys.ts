/**
 * The signing keys across restarts. Items stay verifiable only while the feed
 * serves the public key that signed them, so the service refuses to start
 * when that would stop being true, and says what to configure.
 */
import { dirname, join } from "node:path";
import { fromBase64 } from "../core/bytes.js";
import { verifyItemSignature } from "../core/item.js";
import type { CadfItem, SigningKey } from "../core/types.js";
import { compareUtcTimestamps } from "../internal/time.js";
import { RECENT_ENTRIES } from "../publisher/guards.js";
import type { SnapshotState, Store } from "../publisher/types.js";
import { checkKey, parseSigningKeys } from "../server/config.js";
import type { PublicFeedReader } from "../server/reader.js";
import type { ActiveKey } from "../server/sources.js";
import { SERVICE_ENV } from "./config.js";
import { errnoOf, type FileOps } from "./files.js";
import { readJsonFile, writeJsonFile } from "./json-file.js";

function keyFile(stateDir: string, keyId: string): string {
  return join(stateDir, "keys", `${encodeURIComponent(keyId)}.json`);
}

/**
 * The key kept under `keyId`, or null.
 * A damaged file counts as none: a start with that key writes it again.
 */
function keptKey(ops: FileOps, stateDir: string, keyId: string): Record<string, unknown> | null {
  try {
    return readJsonFile(ops, keyFile(stateDir, keyId));
  } catch (e) {
    if (errnoOf(e) !== null) throw e;
    return null;
  }
}

/** Keeps the public key, so that a later refusal can print the entry to configure. */
export async function saveKey(ops: FileOps, stateDir: string, key: ActiveKey): Promise<void> {
  const file = keyFile(stateDir, key.keyId);
  const { keyId: key_id, alg, publicKey: public_key } = key;
  const kept = keptKey(ops, stateDir, key_id);
  // A signer with an id of the host's choice can get another key before it has signed.
  if (kept?.alg === alg && kept.public_key === public_key) return ops.syncDir(dirname(file));
  ops.makeDir(join(stateDir, "keys"));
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
  /** The time of the start, RFC 3339 UTC. */
  now: string;
}

async function unfinished({ store, feedId }: KeyCheck): Promise<SnapshotState[]> {
  const states: SnapshotState[] = [];
  for (const { key } of (await store.loadLog(feedId)).slice(-RECENT_ENTRIES)) {
    const state = await store.loadSnapshot(key);
    if (state && !state.publish) states.push(state);
  }
  return states;
}

/** Throws when a snapshot has still to be signed with a key other than the active one: its declaration names that key. */
function assertNothingUnsigned({ active }: KeyCheck, states: readonly SnapshotState[]): void {
  for (const { key, log, anchor, sign } of states) {
    const bound = anchor?.signing_key_id ?? log?.signing_key_id;
    if (sign || bound === undefined || bound === active.keyId) continue;
    throw new Error(
      `snapshot ${key.as_of} r${key.revision} is ${anchor ? "anchored but not signed" : "about to be anchored"} under signing key ${bound}, and only that key can finish it. Start with the old key once more, wait until the snapshot is published, then change the key`,
    );
  }
}

/**
 * When each key first signed, by record time: the published items, and the
 * anchored snapshots among `states`, which the next run publishes under the
 * declaration they have.
 */
async function firstUses(
  { reader, feedId }: KeyCheck,
  states: readonly SnapshotState[],
): Promise<Map<string, string>> {
  const first = new Map(await reader.keyFirstUse(feedId));
  for (const { anchor } of states) {
    if (!anchor) continue;
    const { signing_key_id: id, record_time: at } = anchor;
    const seen = first.get(id);
    if (seen === undefined || compareUtcTimestamps(at, seen) < 0) first.set(id, at);
  }
  return first;
}

/** When a key was last named by a declaration, and the last item it signed. */
interface LastUse {
  at: string;
  item: CadfItem | undefined;
}

async function lastUses(
  { store, feedId }: KeyCheck,
  keyIds: ReadonlySet<string>,
): Promise<Map<string, LastUse>> {
  const last = new Map<string, LastUse>();
  const left = new Set(keyIds);
  for (const { key } of (await store.loadLog(feedId)).reverse()) {
    if (left.size === 0) break;
    const { anchor, sign } = (await store.loadSnapshot(key)) ?? {};
    if (!anchor || !left.has(anchor.signing_key_id)) continue;
    const { signing_key_id: id, record_time } = anchor;
    // The newest snapshot may be anchored and not signed: an older one shows the key.
    const item = sign?.items[0];
    last.set(id, { at: last.get(id)?.at ?? record_time, item });
    if (item) left.delete(id);
  }
  return last;
}

const UNKNOWN_KEY = "<padded base64 of the raw public key>";

function publicPart(
  { saved }: KeyCheck,
  keyId: string,
  use: LastUse | undefined,
): { alg: unknown; public_key: unknown } {
  const kept = saved && keptKey(saved.ops, saved.stateDir, keyId);
  return {
    alg: kept?.alg ?? use?.item?.signature?.alg ?? "<ed25519 or ml-dsa-65>",
    public_key: kept?.public_key ?? UNKNOWN_KEY,
  };
}

type PublicPart = Pick<SigningKey, "alg" | "public_key">;

/** Whether `key` verifies what was signed under its id; true when nothing is there to check. */
function verifies(key: PublicPart, use: LastUse | undefined): boolean {
  const { item } = use ?? {};
  if (!item?.signature) return true;
  return item.signature.alg === key.alg && verifyItemSignature(item, fromBase64(key.public_key));
}

/** What is wrong with a listed key, given when it signed, and what. */
function keyProblem(key: SigningKey, first: string, use: LastUse | undefined): string | null {
  if (!verifies(key, use))
    return `${key.key_id}: its public_key or alg is not the one its items were signed with`;
  if (compareUtcTimestamps(key.valid_from, first) > 0)
    return `${key.key_id}: valid_from ${key.valid_from} is after ${first}, when it first signed`;
  if (key.valid_until !== null && use && compareUtcTimestamps(key.valid_until, use.at) < 0)
    return `${key.key_id}: valid_until ${key.valid_until} is before ${use.at}, when it last signed`;
  return null;
}

/** What no reader accepts in a key: one such entry makes it refuse the whole discovery document. */
function shapeProblems({ active, configured, now }: KeyCheck): string[] {
  const problems: string[] = [];
  const { keyId: key_id, alg, publicKey: public_key } = active;
  const own = { key_id, alg, public_key, status: "active", valid_from: now, valid_until: null };
  checkKey(own, "the signer's key", problems);
  for (const [i, key] of configured.entries()) checkKey(key, `configured key ${i}`, problems);
  return problems;
}

/** What is wrong with the list itself: a key id twice, or another key under the active key's id. */
function listProblems({ active, configured }: KeyCheck): string[] {
  const ids = configured.map((k) => k.key_id);
  const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
  const problems = [...new Set(twice)].map((id) => `${id} is listed twice`);
  for (const key of configured) {
    if (key.key_id !== active.keyId) continue;
    if (key.status === "retired")
      problems.push(
        `${key.key_id} is listed as retired and is still the key the service signs with; set the new key, or take the entry out`,
      );
    else if (key.alg !== active.alg || key.public_key !== active.publicKey)
      problems.push(
        `${key.key_id} is listed with another public_key or alg than the key the service signs with; take the entry out`,
      );
    else if (key.valid_until !== null)
      problems.push(
        `${key.key_id} is listed with a valid_until and is still the key the service signs with; set it to null`,
      );
  }
  return problems;
}

/**
 * Throws unless every signed item stays verifiable under `active` and
 * `configured`, and unless `active` can finish what was begun. A changed seed
 * is never taken for a rotation by itself: a mistyped one looks the same.
 */
export async function assertKeysKnown(check: KeyCheck): Promise<void> {
  const { active, configured, saved, now } = check;
  const shape = shapeProblems(check);
  const wrong = shape.length > 0 ? shape : listProblems(check);
  if (wrong.length > 0) throw new Error(`signing keys: ${wrong.join("; ")}`);
  const states = await unfinished(check);
  const firstUse = await firstUses(check, states);
  const lastUse = await lastUses(check, new Set(firstUse.keys()));
  if (!verifies({ alg: active.alg, public_key: active.publicKey }, lastUse.get(active.keyId)))
    throw new Error(
      `${active.keyId} is the id of another key: items signed under it do not verify with the key the service now signs with. Set the old key again, or give the new one an id of its own`,
    );
  // Before anything below refuses this start: the refusal of the next key prints what is kept here.
  if (saved && lastUse.get(active.keyId)?.item) await saveKey(saved.ops, saved.stateDir, active);
  assertNothingUnsigned(check, states);
  const listed = new Map(configured.map((k) => [k.key_id, k]));
  const own = listed.get(active.keyId);
  if (own && !firstUse.has(own.key_id) && compareUtcTimestamps(own.valid_from, now) > 0)
    throw new Error(
      `signing keys: ${own.key_id} is listed with valid_from ${own.valid_from} and is the key the service signs with from now on; set it to ${now} or earlier, or take the entry out`,
    );
  const problems = [...firstUse].flatMap(([id, first]) => {
    const key = listed.get(id);
    return (key && keyProblem(key, first, lastUse.get(id))) ?? [];
  });
  if (problems.length > 0)
    throw new Error(`${problems.join("; ")}; its items would no longer verify`);
  firstUse.delete(active.keyId);
  const missing = [...firstUse].filter(([id]) => !listed.has(id));
  if (missing.length === 0) return;
  const entries = missing.map(([key_id, valid_from]) => ({
    key_id,
    ...publicPart(check, key_id, lastUse.get(key_id)),
    status: "retired",
    valid_from,
    valid_until: lastUse.get(key_id)?.at ?? null,
  }));
  const unknown = entries.filter((e) => e.public_key === UNKNOWN_KEY).map((e) => e.key_id);
  const incomplete =
    !saved || unknown.length === 0
      ? ""
      : ` The state directory does not hold the one of ${unknown.join(", ")} yet: start once with that key, which saves it even if that start is refused, then with ${active.keyId} again, which prints the complete entry.`;
  throw new Error(
    `items of this feed are signed with ${missing.map(([id]) => id).join(", ")}, and the service now signs with ${active.keyId}. If you did not mean to change the key, set the old one again. If you did, readers need the old public key.${incomplete} Save this as a file${incomplete && ", once it is complete"}, and name the file in ${SERVICE_ENV.retiredKeys} (add the entry to the array when you have one):\n${JSON.stringify(entries, null, 2)}`,
  );
}
