/**
 * A feed's history log (SPEC.md 5.7): one unsalted entry per declaration, in
 * creation order, over the tree of 5.4. Inclusion paths reuse 5.5; the
 * consistency proof between two sizes is RFC 9162 section 2.1.4.
 */
import { HASH_HEX_RE, sha256, toHex, utf8 } from "./bytes.js";
import { canonicalize } from "./canonical-json.js";
import type { PathStep } from "./merkle.js";
import {
  inclusionPath,
  LEAF_PREFIX,
  merkleRoot,
  nodeHash,
  splitPoint,
  verifyInclusion,
} from "./merkle.js";
import { FEED_ID_RE, TIMESTAMP_RE } from "./types.js";

/** The members of one log entry. `revision` is the snapshot revision, 1 for the first. */
export interface LogEntry {
  feedId: string;
  asOf: string;
  revision: number | string;
  merkleRoot: string;
}

const REVISION_RE = /^[1-9][0-9]*$/;

function revisionText(revision: number | string): string {
  const text = typeof revision === "number" ? String(revision) : revision;
  if (!REVISION_RE.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new Error("log entry revision must be a positive integer");
  }
  return text;
}

/** UTF-8 of the entry's canonical JSON (RFC 8785). */
export function logEntryBytes(entry: LogEntry): Uint8Array {
  if (!FEED_ID_RE.test(entry.feedId)) throw new Error("log entry feed_id is not a feed id");
  if (!TIMESTAMP_RE.test(entry.asOf)) throw new Error("log entry as_of is not a timestamp");
  if (!HASH_HEX_RE.test(entry.merkleRoot)) {
    throw new Error("log entry merkle_root must be 64 lowercase hex characters");
  }
  return utf8(
    canonicalize({
      as_of: entry.asOf,
      feed_id: entry.feedId,
      merkle_root: entry.merkleRoot,
      revision: revisionText(entry.revision),
    }),
  );
}

/** SHA-256(0x00 || entry_bytes). */
export function logLeafHash(entry: LogEntry): string {
  return toHex(sha256(Uint8Array.of(LEAF_PREFIX), logEntryBytes(entry)));
}

function nonEmptyLeaves(entries: readonly LogEntry[]): string[] {
  if (entries.length === 0) throw new Error("a log has at least one entry");
  return entries.map(logLeafHash);
}

/** The log root over `entries`, in log order. */
export function logRoot(entries: readonly LogEntry[]): string {
  return merkleRoot(nonEmptyLeaves(entries));
}

/** The inclusion path (SPEC 5.5 form) of entry `index` in the log of `entries`. */
export function logInclusionPath(entries: readonly LogEntry[], index: number): PathStep[] {
  return inclusionPath(nonEmptyLeaves(entries), index);
}

/**
 * Checks that `entry` is entry `logIndex` of the log of `logSize` entries
 * whose root is `root`. The path's shape must be the one for that position.
 */
export function verifyLogInclusion(args: {
  entry: LogEntry;
  logIndex: number;
  logSize: number;
  path: readonly PathStep[];
  root: string;
}): boolean {
  let leaf: string;
  try {
    leaf = logLeafHash(args.entry);
  } catch {
    return false;
  }
  return verifyInclusion({
    leaf,
    path: args.path,
    root: args.root,
    index: args.logIndex,
    treeSize: args.logSize,
  });
}

function isSize(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 1;
}

/**
 * RFC 9162 2.1.4.1 PROOF(m, D[n]): the proof that the log of the first `m`
 * leaf hashes is a prefix of the log of the first `n`. Empty when m = n.
 */
export function consistencyProof(leaves: readonly string[], m: number, n: number): string[] {
  if (!isSize(m) || !isSize(n) || m > n || n > leaves.length) {
    throw new Error("consistency proof needs 1 <= m <= n <= number of leaves");
  }
  const subproof = (lo: number, hi: number, size: number, complete: boolean): string[] => {
    const width = hi - lo;
    if (size === width) return complete ? [] : [merkleRoot(leaves.slice(lo, hi))];
    const k = splitPoint(width);
    if (size <= k) {
      return [...subproof(lo, lo + k, size, complete), merkleRoot(leaves.slice(lo + k, hi))];
    }
    return [...subproof(lo + k, hi, size - k, false), merkleRoot(leaves.slice(lo, lo + k))];
  };
  return subproof(0, n, m, true);
}

const isOdd = (x: number): boolean => x % 2 === 1;
const half = (x: number): number => Math.floor(x / 2);
/** Arithmetic, not bitwise: sizes may exceed 32 bits. */
function isPowerOfTwo(x: number): boolean {
  let v = x;
  while (v > 1 && !isOdd(v)) v = half(v);
  return v === 1;
}

/**
 * RFC 9162 2.1.4.2: checks `proof` that the log of size `m` with root
 * `oldRoot` is a prefix of the log of size `n` with root `newRoot`.
 * As in the RFC, a wrong `n` with the same tree shape still passes: take each
 * size from the same source as its root (a declaration's `history`).
 */
export function verifyConsistency(
  m: number,
  n: number,
  oldRoot: string,
  newRoot: string,
  proof: readonly string[],
): boolean {
  if (!isSize(m) || !isSize(n) || m > n) return false;
  if (!HASH_HEX_RE.test(oldRoot) || !HASH_HEX_RE.test(newRoot)) return false;
  if (!proof.every((h) => typeof h === "string" && HASH_HEX_RE.test(h))) return false;
  if (m === n) return proof.length === 0 && oldRoot === newRoot;
  if (proof.length === 0) return false;

  const path = isPowerOfTwo(m) ? [oldRoot, ...proof] : [...proof];
  let fn = m - 1;
  let sn = n - 1;
  while (isOdd(fn)) {
    fn = half(fn);
    sn = half(sn);
  }
  let fr = path[0] as string;
  let sr = fr;
  for (const c of path.slice(1)) {
    if (sn === 0) return false;
    if (isOdd(fn) || fn === sn) {
      fr = nodeHash(c, fr);
      sr = nodeHash(c, sr);
      while (!isOdd(fn) && fn !== 0) {
        fn = half(fn);
        sn = half(sn);
      }
    } else {
      sr = nodeHash(sr, c);
    }
    fn = half(fn);
    sn = half(sn);
  }
  return fr === oldRoot && sr === newRoot && sn === 0;
}
