/**
 * The history log's Merkle tree with its subtree hashes kept, so a proof for
 * one entry reads about log n of them instead of hashing the whole log. It
 * gives exactly what `inclusionPath`, `consistencyProof` and `merkleRoot`
 * (core) give for the same leaves.
 */
import { merkleRoot, nodeHash, type PathStep, splitPoint } from "../core/merkle.js";

export class LogTree {
  /** `levels[h][i]` is the hash of the full subtree over the leaves from `i * 2^h` to `(i + 1) * 2^h`. */
  private readonly levels: (readonly string[])[];

  constructor(leaves: readonly string[]) {
    this.levels = [leaves];
    for (let level = leaves; level.length >= 2; ) {
      const above: string[] = [];
      for (let i = 0; i + 1 < level.length; i += 2)
        above.push(nodeHash(level[i] as string, level[i + 1] as string));
      this.levels.push(above);
      level = above;
    }
  }

  get size(): number {
    return this.levels[0]?.length ?? 0;
  }

  /**
   * The RFC 6962 hash of the leaves from `lo` to `hi` (exclusive), a range that
   * occurs in the tree of some first leaves of the log: its left part is
   * always a full subtree.
   */
  private hash(lo: number, hi: number): string {
    const width = hi - lo;
    const level = Math.log2(width);
    if (Number.isInteger(level)) return this.levels[level]?.[lo / width] as string;
    const k = splitPoint(width);
    return nodeHash(this.hash(lo, lo + k), this.hash(lo + k, hi));
  }

  /** The root of the whole log. */
  root(): string {
    return this.size === 0 ? merkleRoot([]) : this.hash(0, this.size);
  }

  /** The audit path of entry `index` in the whole log, as `inclusionPath` gives it. */
  inclusionPath(index: number): PathStep[] {
    const path: PathStep[] = [];
    let [lo, hi] = [0, this.size];
    while (hi - lo > 1) {
      const middle = lo + splitPoint(hi - lo);
      if (index < middle) {
        path.push({ hash: this.hash(middle, hi), side: "right" });
        hi = middle;
      } else {
        path.push({ hash: this.hash(lo, middle), side: "left" });
        lo = middle;
      }
    }
    return path.reverse();
  }

  /** The proof that the first `m` leaves are a prefix of the first `n`, as `consistencyProof` gives it. */
  consistencyProof(m: number, n: number): string[] {
    const proof: string[] = [];
    let [lo, hi, size] = [0, n, m];
    let complete = true;
    while (size !== hi - lo) {
      const k = splitPoint(hi - lo);
      if (size <= k) {
        proof.push(this.hash(lo + k, hi));
        hi = lo + k;
      } else {
        proof.push(this.hash(lo, lo + k));
        lo += k;
        size -= k;
        complete = false;
      }
    }
    if (!complete) proof.push(this.hash(lo, hi));
    return proof.reverse();
  }
}
