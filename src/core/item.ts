/** Item commitment, anchoring and signing (SPEC.md sections 5 to 7). */
import { ALGORITHM_SIZES, isSignatureAlgorithm } from "./algorithms.js";
import { fromBase64, toBase64, utf8 } from "./bytes.js";
import { canonicalize } from "./canonical-json.js";
import {
  inclusionPath,
  leafHash,
  merkleRoot,
  type PathStep,
  paddingLeafHash,
  verifyInclusion,
} from "./merkle.js";
import { type Signer, verifySignature } from "./signing.js";
import {
  type Anchor,
  type Asset,
  type CadfItem,
  DIMENSION_TOKEN_RE,
  FEED_ID_RE,
  type HashedItem,
  INSTANT_RE,
  METRIC_KEY_RE,
  type PublicationMode,
  UINT_RE,
} from "./types.js";

/** Domain-separation prefix of the item signing input: ASCII, then one 0x00 byte. */
export const ITEM_SIGNATURE_DOMAIN = "cadf-item-signature-v0";

/** The hashed form: the item without `evidence.anchor` and `signature`. */
export function hashedForm(item: CadfItem | HashedItem): HashedItem {
  const { signature: _signature, evidence, ...rest } = item as CadfItem;
  const { anchor: _anchor, ...evidenceRest } = evidence;
  return { ...rest, evidence: evidenceRest };
}

/** Canonical JSON text of the hashed form. Throws on any JSON number. */
export function hashedText(item: CadfItem | HashedItem): string {
  return canonicalize(hashedForm(item));
}

export function hashedBytes(item: CadfItem | HashedItem): Uint8Array {
  return utf8(hashedText(item));
}

export function itemLeafHash(item: CadfItem | HashedItem, saltHex: string): string {
  return leafHash(saltHex, hashedBytes(item));
}

/**
 * Percent-encodes a dimension value for an item id: every UTF-8 byte outside
 * `A-Z a-z 0-9 _ . -` as `%XX` (SPEC.md 3.6).
 */
function encodeDimension(value: string): string {
  return encodeURIComponent(value).replace(
    /[!~*'()]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * The `<dims>` part of an item id: `all` with no dimensions, else
 * `name=value` pairs sorted by name and joined by `,`, each value encoded.
 */
export function dimensionsText(dimensions: Readonly<Record<string, string>> = {}): string {
  const pairs = Object.entries(dimensions)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => {
      if (!DIMENSION_TOKEN_RE.test(k) || v === "") throw new Error(`invalid dimension ${k}=${v}`);
      return `${k}=${encodeDimension(v)}`;
    });
  return pairs.length === 0 ? "all" : pairs.join(",");
}

/**
 * What identifies an asset, as text: `<id_scheme>/<id>`, then `/<admin>` when it
 * has one, each part encoded as a dimension value is (SPEC.md 3.6).
 */
export function assetText(asset: Pick<Asset, "id_scheme" | "id" | "admin">): string {
  const parts = [asset.id_scheme, asset.id, ...(asset.admin === undefined ? [] : [asset.admin])];
  if (parts.some((p) => typeof p !== "string" || p === "")) throw new Error("invalid asset");
  return parts.map(encodeDimension).join("/");
}

/**
 * Item id: `<feed_id>:<metric>:<asset>:<dims>:<as_of>` with `:r<n>` appended for
 * revision n >= 2 (a correction).
 */
export function makeItemId(args: {
  feedId: string;
  metric: string;
  asset: Pick<Asset, "id_scheme" | "id" | "admin">;
  dimensions?: Readonly<Record<string, string>>;
  asOf: string;
  revision?: number;
}): string {
  if (!FEED_ID_RE.test(args.feedId)) throw new Error(`invalid feed id ${args.feedId}`);
  if (!METRIC_KEY_RE.test(args.metric)) throw new Error(`invalid metric key ${args.metric}`);
  if (!INSTANT_RE.test(args.asOf)) throw new Error(`invalid as_of ${args.asOf}`);
  const revision = args.revision ?? 1;
  if (!Number.isInteger(revision) || revision < 1) throw new Error("revision must be >= 1");
  const base = `${args.feedId}:${args.metric}:${assetText(args.asset)}:${dimensionsText(args.dimensions)}:${args.asOf}`;
  return revision === 1 ? base : `${base}:r${revision}`;
}

/** Leaf order: item ids ascending by their UTF-8 bytes. */
export function compareItemIds(a: string, b: string): number {
  const x = utf8(a);
  const y = utf8(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
}

export interface CommittedLeaf {
  item_id: string;
  leaf_index: number;
  salt: string;
  /** Canonical text of the hashed form, exactly as hashed. */
  hashed_text: string;
  leaf_hash: string;
  inclusion_path: PathStep[];
}

export interface Commitment {
  root: string;
  tree_size: number;
  leaves: CommittedLeaf[];
  padding: { salt: string; leaf_hash: string }[];
}

/**
 * Commits a snapshot's items: sorts them by item id, hashes each with its
 * salt, appends padding leaves, and returns the root with each item's path.
 */
export function commitItems(
  entries: readonly { item: HashedItem | CadfItem; salt: string }[],
  paddingSalts: readonly string[] = [],
): Commitment {
  const sorted = [...entries].sort((a, b) => compareItemIds(a.item.item_id, b.item.item_id));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i - 1]?.item.item_id === sorted[i]?.item.item_id) {
      throw new Error(`duplicate item id ${sorted[i]?.item.item_id}`);
    }
  }
  const prepared = sorted.map(({ item, salt }) => {
    const text = hashedText(item);
    return {
      item_id: item.item_id,
      salt,
      hashed_text: text,
      leaf_hash: leafHash(salt, utf8(text)),
    };
  });
  const padding = paddingSalts.map((salt) => ({ salt, leaf_hash: paddingLeafHash(salt) }));
  const all = [...prepared.map((p) => p.leaf_hash), ...padding.map((p) => p.leaf_hash)];
  return {
    root: merkleRoot(all),
    tree_size: all.length,
    leaves: prepared.map((p, i) => ({
      ...p,
      leaf_index: i,
      inclusion_path: inclusionPath(all, i),
    })),
    padding,
  };
}

/** Full-mode declaration entry for one leaf: `<salt hex>:<canonical item>` (empty item for padding). */
export function fullModeEntry(saltHex: string, hashedTextOrEmpty: string): string {
  return `${saltHex}:${hashedTextOrEmpty}`;
}

/** Stamps the anchor on an item. The hashed form is unchanged. */
export function stampAnchor(
  item: HashedItem | CadfItem,
  declaration: {
    contract_id: string;
    update_id: string;
    record_time: string;
    mode: PublicationMode;
  },
  commitment: Commitment,
): CadfItem {
  const leaf = commitment.leaves.find((l) => l.item_id === item.item_id);
  if (!leaf) throw new Error(`item ${item.item_id} is not in the commitment`);
  if (leaf.hashed_text !== hashedText(item)) {
    throw new Error(`item ${item.item_id} differs from its committed bytes`);
  }
  const anchor: Anchor = {
    contract_id: declaration.contract_id,
    update_id: declaration.update_id,
    record_time: declaration.record_time,
    mode: declaration.mode,
    merkle_root: commitment.root,
    tree_size: String(commitment.tree_size),
    leaf_index: String(leaf.leaf_index),
    leaf_salt: leaf.salt,
    inclusion_path: leaf.inclusion_path,
  };
  const base = hashedForm(item);
  return { ...base, evidence: { ...base.evidence, anchor } };
}

/** Signing input: ASCII domain, 0x00, canonical JSON of the item without `signature`. */
export function signingInput(item: CadfItem): Uint8Array {
  const { signature: _signature, ...unsigned } = item;
  return utf8(`${ITEM_SIGNATURE_DOMAIN}\u0000${canonicalize(unsigned)}`);
}

export async function signItem(item: CadfItem, signer: Signer): Promise<CadfItem> {
  const { signature: _signature, ...unsigned } = item;
  const sig = await signer.sign(signingInput(unsigned));
  const size = ALGORITHM_SIZES[signer.alg].signature;
  if (sig.length !== size) {
    throw new Error(`signer returned an ${signer.alg} signature that is not ${size} bytes`);
  }
  return { ...unsigned, signature: { key_id: signer.keyId, alg: signer.alg, sig: toBase64(sig) } };
}

/**
 * True when the item's signature verifies, under the algorithm its `alg`
 * names, with the raw public key. False for an `alg` this library does not
 * implement, and for a key of another algorithm (the sizes differ).
 */
export function verifyItemSignature(item: CadfItem, publicKey: Uint8Array): boolean {
  if (!item.signature || !isSignatureAlgorithm(item.signature.alg)) return false;
  let sig: Uint8Array;
  try {
    sig = fromBase64(item.signature.sig);
  } catch {
    return false;
  }
  try {
    return verifySignature(item.signature.alg, publicKey, signingInput(item), sig);
  } catch {
    return false;
  }
}

export type AnchorCheck = { ok: true; leaf_hash: string } | { ok: false; reason: string };

/**
 * Checks an anchored item against the root its anchor names: recomputes the
 * leaf from the hashed form and the salt, and folds the strict RFC 6962 path.
 * Whether that root is really on Canton is a separate check.
 */
export function verifyItemAnchor(item: CadfItem, expectedRoot?: string): AnchorCheck {
  const anchor = item.evidence.anchor;
  if (!anchor) return { ok: false, reason: "item has no anchor" };
  if (expectedRoot !== undefined && anchor.merkle_root !== expectedRoot) {
    return { ok: false, reason: "anchor names a different root" };
  }
  let leaf: string;
  try {
    leaf = itemLeafHash(item, anchor.leaf_salt);
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
  // Decimal strings only: Number() would also accept "", " 1" or "1e0".
  if (!UINT_RE.test(anchor.leaf_index) || !UINT_RE.test(anchor.tree_size)) {
    return { ok: false, reason: "leaf_index and tree_size must be unsigned decimal strings" };
  }
  const index = Number(anchor.leaf_index);
  const size = Number(anchor.tree_size);
  const ok = verifyInclusion({
    leaf,
    path: anchor.inclusion_path,
    root: anchor.merkle_root,
    index,
    treeSize: size,
  });
  return ok
    ? { ok: true, leaf_hash: leaf }
    : { ok: false, reason: "inclusion path does not reach the root" };
}
