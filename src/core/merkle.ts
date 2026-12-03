/**
 * Salted Merkle tree (SPEC.md, "Commitment").
 *
 * leaf     = SHA-256(0x00 || salt || item_bytes)      salt: 32 bytes
 * interior = SHA-256(0x01 || left || right)
 *
 * The tree shape is RFC 6962 / RFC 9162 section 2.1.1: a list of n > 1 leaves
 * splits at k, the largest power of two smaller than n. Odd leaves are never
 * duplicated. The empty tree's root is SHA-256 of the empty string.
 */
import { fromHex, HASH_HEX_RE, sha256, toHex } from "./bytes.js";

export const LEAF_PREFIX = 0x00;
export const NODE_PREFIX = 0x01;

export type Side = "left" | "right";

/** One step of an inclusion path, listed from the leaf up to the root. */
export interface PathStep {
  /** Sibling hash, 64 lowercase hex characters. */
  hash: string;
  /** Where the sibling sits: `right` means parent = H(0x01 || current || sibling). */
  side: Side;
}

function checkSalt(saltHex: string): Uint8Array {
  if (!HASH_HEX_RE.test(saltHex)) throw new Error("salt must be 32 bytes as 64 lowercase hex");
  return fromHex(saltHex);
}

/** Leaf hash of an item's hashed bytes. Pass empty bytes for a padding leaf. */
export function leafHash(saltHex: string, itemBytes: Uint8Array): string {
  return toHex(sha256(Uint8Array.of(LEAF_PREFIX), checkSalt(saltHex), itemBytes));
}

/** Leaf hash of a padding leaf (SPEC.md, "Padding"). */
export function paddingLeafHash(saltHex: string): string {
  return leafHash(saltHex, new Uint8Array(0));
}

export function nodeHash(leftHex: string, rightHex: string): string {
  return toHex(sha256(Uint8Array.of(NODE_PREFIX), fromHex(leftHex), fromHex(rightHex)));
}

/** Largest power of two strictly smaller than n (n >= 2). */
export function splitPoint(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

function assertLeaves(leaves: readonly string[]): void {
  for (const l of leaves) {
    if (!HASH_HEX_RE.test(l)) throw new Error("leaf hashes must be 64 lowercase hex characters");
  }
}

function mth(leaves: readonly string[], lo: number, hi: number): string {
  const n = hi - lo;
  if (n === 1) return leaves[lo] as string;
  const k = splitPoint(n);
  return nodeHash(mth(leaves, lo, lo + k), mth(leaves, lo + k, hi));
}

/** Merkle tree hash (root) of leaf hashes in leaf order. */
export function merkleRoot(leaves: readonly string[]): string {
  assertLeaves(leaves);
  if (leaves.length === 0) return toHex(sha256(new Uint8Array(0)));
  return mth(leaves, 0, leaves.length);
}

/** RFC 6962 audit path for leaf `index`, leaf first, with sides. */
export function inclusionPath(leaves: readonly string[], index: number): PathStep[] {
  assertLeaves(leaves);
  if (!Number.isInteger(index) || index < 0 || index >= leaves.length) {
    throw new Error("leaf index out of range");
  }
  const path: PathStep[] = [];
  const walk = (lo: number, hi: number, m: number): void => {
    const n = hi - lo;
    if (n === 1) return;
    const k = splitPoint(n);
    if (m < k) {
      walk(lo, lo + k, m);
      path.push({ hash: mth(leaves, lo + k, hi), side: "right" });
    } else {
      walk(lo + k, hi, m - k);
      path.push({ hash: mth(leaves, lo, lo + k), side: "left" });
    }
  };
  walk(0, leaves.length, index);
  return path;
}

/** The sides an RFC 6962 path must have for leaf `index` of `treeSize`. */
export function expectedSides(index: number, treeSize: number): Side[] {
  if (!Number.isInteger(index) || !Number.isInteger(treeSize) || index < 0 || index >= treeSize) {
    throw new Error("leaf index out of range");
  }
  const sides: Side[] = [];
  const walk = (n: number, m: number): void => {
    if (n === 1) return;
    const k = splitPoint(n);
    if (m < k) {
      walk(k, m);
      sides.push("right");
    } else {
      walk(n - k, m - k);
      sides.push("left");
    }
  };
  walk(treeSize, index);
  return sides;
}

/** Folds a path from a leaf hash to the root it implies. */
export function rootFromPath(leafHex: string, path: readonly PathStep[]): string {
  let current = leafHex;
  for (const step of path) {
    if (!HASH_HEX_RE.test(step.hash)) throw new Error("path hash must be 64 lowercase hex");
    current = step.side === "right" ? nodeHash(current, step.hash) : nodeHash(step.hash, current);
  }
  return current;
}

/**
 * Verifies a leaf against a root. With `index` and `treeSize` the check is
 * strict: the path's length and sides must be the ones RFC 6962 gives for
 * that position, so a path cannot claim another leaf position.
 */
export function verifyInclusion(args: {
  leaf: string;
  path: readonly PathStep[];
  root: string;
  index?: number;
  treeSize?: number;
}): boolean {
  if (args.index !== undefined || args.treeSize !== undefined) {
    if (args.index === undefined || args.treeSize === undefined) return false;
    let sides: Side[];
    try {
      sides = expectedSides(args.index, args.treeSize);
    } catch {
      return false;
    }
    if (sides.length !== args.path.length) return false;
    if (sides.some((s, i) => args.path[i]?.side !== s)) return false;
  }
  try {
    return rootFromPath(args.leaf, args.path) === args.root;
  } catch {
    return false;
  }
}
