import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  consistencyProof,
  type LogEntry,
  logEntryBytes,
  logInclusionPath,
  logLeafHash,
  logRoot,
  merkleRoot,
  type PathStep,
  verifyConsistency,
  verifyLogInclusion,
} from "../../src/core/index.js";

const sha = (...parts: Buffer[]) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest("hex");
};
const ROOT = (i: number) => sha(Buffer.from(`snapshot-${i}`));
const entry = (i: number): LogEntry => ({
  feedId: "example-equity",
  asOf: `2027-01-${String((i % 28) + 1).padStart(2, "0")}T23:59:59Z`,
  revision: 1 + (i % 3),
  merkleRoot: ROOT(i),
});
const entries = Array.from({ length: 17 }, (_, i) => entry(i));
const leaves = entries.map(logLeafHash);
const rootAt = (size: number) => merkleRoot(leaves.slice(0, size));

/** A copy of `xs` with element `i` replaced. */
const replaceAt = <T>(xs: readonly T[], i: number, value: T): T[] =>
  xs.map((x, j) => (j === i ? value : x));

/** Another 64-hex hash: the first character changed. */
const tamper = (h: string) => `${h[0] === "0" ? "1" : "0"}${h.slice(1)}`;

describe("log entries", () => {
  it("are the canonical JSON of the four members, with the revision as a string", () => {
    const e = { feedId: "f", asOf: "2027-01-01T00:00:00Z", revision: 2, merkleRoot: ROOT(0) };
    const text = `{"as_of":"2027-01-01T00:00:00Z","feed_id":"f","merkle_root":"${ROOT(0)}","revision":"2"}`;
    expect(new TextDecoder().decode(logEntryBytes(e))).toBe(text);
    expect(logEntryBytes({ ...e, revision: "2" })).toEqual(logEntryBytes(e));
    expect(logLeafHash(e)).toBe(sha(Buffer.from([0]), Buffer.from(text, "utf8")));
  });

  it.each([
    ["revision 0", { revision: 0 }],
    ["revision with a leading zero", { revision: "01" }],
    ["fractional revision", { revision: 1.5 }],
    ["uppercase root", { merkleRoot: ROOT(0).toUpperCase() }],
    ["date without a time", { asOf: "2027-01-01" }],
    ["feed id with a colon", { feedId: "a:b" }],
  ])("refuses %s", (_, patch) => {
    expect(() => logEntryBytes({ ...entry(0), ...patch })).toThrow();
  });

  it("bind date and revision: moving a root to another day or revision changes the leaf", () => {
    const e = entry(0);
    expect(logLeafHash({ ...e, asOf: "2027-02-01T23:59:59Z" })).not.toBe(logLeafHash(e));
    expect(logLeafHash({ ...e, revision: 2 })).not.toBe(logLeafHash(e));
  });
});

describe("log root and inclusion", () => {
  it("is the tree of section 5.4 over the entry leaves, and has at least one entry", () => {
    expect(logRoot(entries.slice(0, 1))).toBe(leaves[0]);
    expect(logRoot(entries)).toBe(merkleRoot(leaves));
    expect(() => logRoot([])).toThrow();
  });

  it("proves every entry of every log size up to 17, and nothing else", () => {
    for (let size = 1; size <= 17; size++) {
      const log = entries.slice(0, size);
      const root = rootAt(size);
      for (let i = 0; i < size; i++) {
        const path = logInclusionPath(log, i);
        const args = { entry: entries[i] as LogEntry, logIndex: i, logSize: size, path, root };
        expect(verifyLogInclusion(args)).toBe(true);
        expect(verifyLogInclusion({ ...args, entry: { ...args.entry, revision: 9 } })).toBe(false);
        expect(verifyLogInclusion({ ...args, root: tamper(root) })).toBe(false);
        if (size > 1) {
          expect(verifyLogInclusion({ ...args, logIndex: (i + 1) % size })).toBe(false);
        }
      }
    }
  });

  it("returns false, not an exception, for an entry that is not well formed", () => {
    const path: PathStep[] = [];
    const args = { entry: { ...entry(0), revision: 0 }, logIndex: 0, logSize: 1, path };
    expect(verifyLogInclusion({ ...args, root: leaves[0] as string })).toBe(false);
  });
});

describe("consistency proofs", () => {
  // RFC 6962 test data of the Certificate Transparency reference code: leaf i
  // is SHA-256(0x00 || data[i]). An independent anchor for the proof form.
  const ct = [
    "",
    "00",
    "10",
    "2021",
    "3031",
    "40414243",
    "5051525354555657",
    "606162636465666768696a6b6c6d6e6f",
  ].map((d) => sha(Buffer.from([0]), Buffer.from(d, "hex")));

  it.each([
    [
      1,
      8,
      [
        "96a296d224f285c67bee93c30f8a309157f0daa35dc5b87e410b78630a09cfc7",
        "5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e",
        "6b47aaf29ee3c2af9af889bc1fb9254dabd31177f16232dd6aab035ca39bf6e4",
      ],
    ],
    [
      6,
      8,
      [
        "0ebc5d3437fbe2db158b9f126a1d118e308181031d0a949f8dededebc558ef6a",
        "ca854ea128ed050b41b35ffc1b87b8eb2bde461e9e3b5596ece6b9d5975a0ae0",
        "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
      ],
    ],
    [
      2,
      5,
      [
        "5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e",
        "bc1a0643b12e4d2d7c77918f44e0f4f79a838b6cf9ec5b5c283e1f4d88599e6b",
      ],
    ],
  ])("match the CT reference proof from %i to %i", (m, n, expected) => {
    expect(consistencyProof(ct, m, n)).toEqual(expected);
    const first = merkleRoot(ct.slice(0, m));
    const second = merkleRoot(ct.slice(0, n));
    expect(verifyConsistency(m, n, first, second, expected)).toBe(true);
  });

  it("verify for every 1 <= m <= n <= 17, and fail on any single change", () => {
    for (let n = 1; n <= 17; n++) {
      for (let m = 1; m <= n; m++) {
        const proof = consistencyProof(leaves, m, n);
        const first = rootAt(m);
        const second = rootAt(n);
        expect(verifyConsistency(m, n, first, second, proof)).toBe(true);
        if (m === n) expect(proof).toEqual([]);

        expect(verifyConsistency(m, n, tamper(first), second, proof)).toBe(false);
        expect(verifyConsistency(m, n, first, tamper(second), proof)).toBe(false);
        proof.forEach((h, i) => {
          const bad = replaceAt(proof, i, tamper(h));
          expect(verifyConsistency(m, n, first, second, bad)).toBe(false);
        });
        expect(verifyConsistency(m, n, first, second, [...proof, first])).toBe(false);
        if (proof.length > 0) {
          expect(verifyConsistency(m, n, first, second, proof.slice(1))).toBe(false);
          expect(verifyConsistency(m, n, first, second, proof.slice(0, -1))).toBe(false);
        }
        // A wrong n of the same tree shape passes, as in RFC 9162: n is bound
        // by the root it comes with (a declaration's history pairs them).
        expect(verifyConsistency(m - 1, n, first, second, proof)).toBe(false);
        expect(verifyConsistency(m + 1, n, first, second, proof)).toBe(false);
      }
    }
  });

  it("fail when the old log is not a prefix of the new one", () => {
    const forked = replaceAt(leaves, 2, logLeafHash({ ...entry(2), revision: 9 }));
    for (let n = 4; n <= 17; n++) {
      for (let m = 3; m <= n; m++) {
        const proof = consistencyProof(leaves, m, n);
        expect(verifyConsistency(m, n, merkleRoot(forked.slice(0, m)), rootAt(n), proof)).toBe(
          false,
        );
      }
    }
  });

  it("refuse sizes outside 1 <= m <= n, and malformed hashes", () => {
    expect(() => consistencyProof(leaves, 0, 3)).toThrow();
    expect(() => consistencyProof(leaves, 4, 3)).toThrow();
    expect(() => consistencyProof(leaves, 1, 18)).toThrow();
    expect(() => consistencyProof(leaves, 1.5, 3)).toThrow();
    expect(verifyConsistency(0, 3, rootAt(1), rootAt(3), [])).toBe(false);
    expect(verifyConsistency(4, 3, rootAt(4), rootAt(3), [])).toBe(false);
    const proof = consistencyProof(leaves, 3, 7);
    const upper = replaceAt(proof, 0, (proof[0] as string).toUpperCase());
    expect(verifyConsistency(3, 7, rootAt(3), rootAt(7), upper)).toBe(false);
    expect(verifyConsistency(3, 7, rootAt(3).toUpperCase(), rootAt(7), proof)).toBe(false);
  });
});
