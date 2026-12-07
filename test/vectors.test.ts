/**
 * Recomputes every published test vector. The Merkle and leaf checks use an
 * independent implementation written from SPEC.md, not the library.
 */
import { createHash, createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type CadfItem,
  canonicalize,
  fromBase64,
  hashedForm,
  parseStrictJson,
  verifyItemAnchor,
  verifyItemSignature,
} from "../src/core/index.js";
import { methodologyHash } from "../src/publisher/methodology.js";
import { validateDocument } from "../src/validate/schemas.js";

const read = (p: string) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));

const h = (...parts: (Buffer | Uint8Array)[]) => {
  const x = createHash("sha256");
  for (const p of parts) x.update(p);
  return x.digest("hex");
};
const leaf = (saltHex: string, data: Buffer) =>
  h(Buffer.from([0]), Buffer.from(saltHex, "hex"), data);
const node = (l: string, r: string) =>
  h(Buffer.from([1]), Buffer.from(l, "hex"), Buffer.from(r, "hex"));
const k = (n: number) => 2 ** Math.floor(Math.log2(n - 1));
const mth = (ls: string[]): string =>
  ls.length === 0
    ? h(Buffer.alloc(0))
    : ls.length === 1
      ? (ls[0] as string)
      : node(mth(ls.slice(0, k(ls.length))), mth(ls.slice(k(ls.length))));
const path = (ls: string[], m: number): { hash: string; side: string }[] => {
  if (ls.length <= 1) return [];
  const s = k(ls.length);
  return m < s
    ? [...path(ls.slice(0, s), m), { hash: mth(ls.slice(s)), side: "right" }]
    : [...path(ls.slice(s), m - s), { hash: mth(ls.slice(0, s)), side: "left" }];
};
const signWithSeed = (seedHex: string, msg: Buffer) =>
  sign(
    null,
    msg,
    createPrivateKey({
      key: Buffer.concat([
        Buffer.from("302e020100300506032b657004220420", "hex"),
        Buffer.from(seedHex, "hex"),
      ]),
      format: "der",
      type: "pkcs8",
    }),
  ).toString("base64");

describe("canonical JSON vectors", () => {
  const v = read("vectors/canonical-json.json");
  for (const c of v.cases) {
    it(`canonicalizes: ${c.name}`, () => {
      const out = canonicalize(parseStrictJson(c.input));
      expect(out).toBe(c.canonical);
      expect(h(Buffer.from(out, "utf8"))).toBe(c.canonical_sha256);
    });
  }
  for (const c of v.rejects) {
    it(`rejects: ${c.name}`, () => {
      expect(() => canonicalize(parseStrictJson(c.input))).toThrow();
    });
  }
});

describe("Merkle vectors", () => {
  const v = read("vectors/merkle.json");
  const leaves: string[] = v.leaves.map(
    (l: { salt: string; data_utf8: string; leaf_hash: string }) => {
      expect(leaf(l.salt, Buffer.from(l.data_utf8, "utf8"))).toBe(l.leaf_hash);
      return l.leaf_hash;
    },
  );
  it("padding leaf hashes the salt with empty data", () => {
    expect(leaf(v.padding_leaf.salt, Buffer.alloc(0))).toBe(v.padding_leaf.leaf_hash);
  });
  for (const t of v.trees) {
    it(`tree of ${t.tree_size}`, () => {
      const ls = leaves.slice(0, Number(t.tree_size));
      expect(mth(ls)).toBe(t.root);
      expect(t.paths).toHaveLength(ls.length);
      for (const p of t.paths) {
        expect(p.inclusion_path).toEqual(path(ls, Number(p.leaf_index)));
      }
    });
  }
});

describe("snapshot vector", () => {
  const v = read("vectors/snapshot.json");
  it("methodology hash", () => {
    expect(methodologyHash(read(v.methodology.file))).toBe(v.methodology.sha256);
    expect(h(Buffer.from(canonicalize(read(v.methodology.file)), "utf8"))).toBe(
      v.methodology.sha256,
    );
  });
  it("leaves, order, root and paths", () => {
    const ids = v.leaves.map((l: { item_id: string }) => l.item_id);
    expect(ids).toEqual(
      [...ids].sort((a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
    );
    for (const l of v.leaves) {
      expect(canonicalize(l.hashed_item)).toBe(l.hashed_text);
      expect(leaf(l.salt, Buffer.from(l.hashed_text, "utf8"))).toBe(l.leaf_hash);
    }
    for (const p of v.padding) expect(leaf(p.salt, Buffer.alloc(0))).toBe(p.leaf_hash);
    const all = [
      ...v.leaves.map((l: { leaf_hash: string }) => l.leaf_hash),
      ...v.padding.map((p: { leaf_hash: string }) => p.leaf_hash),
    ];
    expect(String(all.length)).toBe(v.tree_size);
    expect(mth(all)).toBe(v.root);
    v.leaves.forEach((l: { inclusion_path: unknown }, i: number) => {
      expect(l.inclusion_path).toEqual(path(all, i));
    });
  });
  it("served items: anchor, hashed form, signature", () => {
    expect(v.served_items).toHaveLength(v.leaves.length);
    const pub = Buffer.from(v.key.public_key, "base64");
    v.served_items.forEach((s: { item: CadfItem; signing_input_sha256: string }, i: number) => {
      const l = v.leaves[i];
      expect(hashedForm(s.item)).toEqual(l.hashed_item);
      expect(validateDocument("servedItem", s.item)).toEqual([]);
      const a = s.item.evidence.anchor;
      expect(a).toMatchObject({
        ...v.declaration,
        merkle_root: v.root,
        tree_size: v.tree_size,
        leaf_index: l.leaf_index,
        leaf_salt: l.salt,
        inclusion_path: l.inclusion_path,
      });
      const { signature, ...unsigned } = s.item;
      const msg = Buffer.concat([
        Buffer.from(v.signing_domain, "ascii"),
        Buffer.from([0]),
        Buffer.from(canonicalize(unsigned), "utf8"),
      ]);
      expect(h(msg)).toBe(s.signing_input_sha256);
      expect(signature?.sig).toBe(signWithSeed(v.key.seed_hex, msg));
      expect(verifyItemSignature(s.item, pub)).toBe(true);
      expect(verifyItemAnchor(s.item, v.root)).toEqual({ ok: true, leaf_hash: l.leaf_hash });
    });
  });
});

describe("non-canonical base64 vector", () => {
  const v = read("vectors/snapshot.json");
  for (const c of v.non_canonical_base64) {
    it(`rejects: ${c.name}`, () => {
      expect(c.value).not.toBe(c.canonical);
      // A lenient decoder reads both as the same bytes: that is the second copy to refuse.
      expect(Buffer.from(c.value, "base64")).toEqual(Buffer.from(c.canonical, "base64"));
      expect(() => fromBase64(c.value)).toThrow(/non-canonical/);
      const item: CadfItem = v.served_items[0].item;
      const pub = Buffer.from(v.key.public_key, "base64");
      if (c.field === "key.public_key") expect(c.canonical).toBe(v.key.public_key);
      else {
        expect(c.canonical).toBe(item.signature?.sig);
        const signature = { ...item.signature, sig: c.value } as NonNullable<CadfItem["signature"]>;
        expect(verifyItemSignature({ ...item, signature }, pub)).toBe(false);
      }
    });
  }
});

describe("correction vector", () => {
  const v = read("vectors/correction.json");
  it("recomputes the corrected item", () => {
    const item: CadfItem = v.served_item.item;
    expect(item.item_id).toBe(`${v.replaces}:r2`);
    expect(item.replaces).toBe(v.replaces);
    expect(canonicalize(hashedForm(item))).toBe(v.leaf.hashed_text);
    expect(leaf(v.leaf.salt, Buffer.from(v.leaf.hashed_text, "utf8"))).toBe(v.leaf.leaf_hash);
    expect(v.tree_size).toBe("1");
    expect(v.root).toBe(v.leaf.leaf_hash);
    expect(item.evidence.anchor?.inclusion_path).toEqual([]);
    expect(verifyItemSignature(item, Buffer.from(v.key.public_key, "base64"))).toBe(true);
    expect(validateDocument("servedItem", item)).toEqual([]);
  });
});
