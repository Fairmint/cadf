import { describe, expect, it } from "vitest";
import { fromHex } from "../src/core/bytes.js";
import { compareUtf16, parseCountedJson } from "../src/core/canonical-json.js";
import {
  type CadfItem,
  canonicalize,
  commitItems,
  ed25519SeedSigner,
  fromBase64,
  type HashedItem,
  hashedText,
  inclusionPath,
  itemLeafHash,
  leafHash,
  makeItemId,
  merkleRoot,
  parseStrictJson,
  rootFromPath,
  sha256Hex,
  signItem,
  stampAnchor,
  utf8,
  verifyInclusion,
  verifyItemAnchor,
  verifyItemSignature,
} from "../src/core/index.js";
import { expectedSides } from "../src/core/merkle.js";

const salt = (s: string) => sha256Hex(utf8(s));

describe("canonical JSON", () => {
  it("sorts members by UTF-16 code units and drops whitespace", () => {
    expect(canonicalize({ b: "1", a: [true, null, { d: "x", c: "y" }] })).toBe(
      '{"a":[true,null,{"c":"y","d":"x"}],"b":"1"}',
    );
    expect(["דּ", "😀"].sort(compareUtf16)).toEqual(["😀", "דּ"]);
  });
  it("rejects numbers by default and allows them on request", () => {
    expect(() => canonicalize({ a: 1 })).toThrow(/numbers are not allowed/);
    expect(canonicalize({ a: 1, b: -0, c: 1e21, d: 0.1 }, { numbers: "allow" })).toBe(
      '{"a":1,"b":0,"c":1e+21,"d":0.1}',
    );
    expect(() => canonicalize(Number.NaN, { numbers: "allow" })).toThrow();
  });
  it("rejects undefined, cycles, non-plain objects and lone surrogates", () => {
    expect(() => canonicalize({ a: undefined })).toThrow();
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => canonicalize(cyc)).toThrow(/cycle/);
    expect(() => canonicalize(new Date())).toThrow(/plain objects/);
    expect(() => canonicalize("\ud800")).toThrow(/surrogate/);
  });
  it("rejects sparse arrays instead of dropping their holes", () => {
    expect(() => canonicalize(new Array(1))).toThrow();
    expect(() => canonicalize(new Array(2))).toThrow();
    const holed: string[] = ["1", "2"];
    holed.length = 3; // index 2 is a hole
    expect(() => canonicalize(holed)).toThrow();
    expect(canonicalize(["1", "2"])).toBe('["1","2"]');
  });
  it("strict parser counts values, and stops past a limit", () => {
    expect(parseCountedJson('[{},{"a":["1"]}]').values).toBe(5);
    expect(parseCountedJson("[{},{}]", {}, 3).value).toEqual([{}, {}]);
    expect(() => parseCountedJson("[{},{}]", {}, 2)).toThrow(/more than 2 values/);
  });
  it("strict parser rejects duplicates, numbers and trailing data", () => {
    expect(() => parseStrictJson('{"a":"1","a":"1"}')).toThrow(/duplicate/);
    expect(() => parseStrictJson('{"a":1}')).toThrow(/numbers/);
    expect(parseStrictJson('{"a":1.5}', { numbers: "allow" })).toEqual({ a: 1.5 });
    expect(() => parseStrictJson('{"a":"1"} x')).toThrow(/trailing/);
    expect(() => parseStrictJson("[".repeat(300))).toThrow(/nesting/);
    expect(parseStrictJson(`${"[".repeat(256)}${"]".repeat(256)}`)).toBeDefined();
    expect(() => parseStrictJson("1e400", { numbers: "allow" })).toThrow(/range/);
    expect(parseStrictJson(' {"a":["\\u00e9",true,null]} ')).toEqual({ a: ["é", true, null] });
  });
});

describe("bytes", () => {
  it("rejects non-canonical hex and base64", () => {
    expect(() => fromHex("ABCD")).toThrow();
    expect(() => fromHex("abc")).toThrow();
    expect(() => fromBase64("abc")).toThrow();
    expect(fromBase64("YWJj")).toEqual(utf8("abc"));
  });
  it("rejects base64 whose unused padding bits are not zero (RFC 4648 3.5)", () => {
    // "QQ==" and "QR==" both carry the byte 0x41; only "QQ==" is canonical.
    expect(fromBase64("QQ==")).toEqual(utf8("A"));
    expect(() => fromBase64("QR==")).toThrow(/non-canonical/);
    expect(fromBase64("QUI=")).toEqual(utf8("AB"));
    expect(() => fromBase64("QUJ=")).toThrow(/non-canonical/);
  });
});

describe("Merkle tree", () => {
  const leaves = Array.from({ length: 33 }, (_, i) => leafHash(salt(`s${i}`), utf8(`d${i}`)));
  it("every path of every size verifies strictly and only at its position", () => {
    for (let n = 1; n <= leaves.length; n++) {
      const ls = leaves.slice(0, n);
      const root = merkleRoot(ls);
      for (let i = 0; i < n; i++) {
        const p = inclusionPath(ls, i);
        expect(p.map((s) => s.side)).toEqual(expectedSides(i, n));
        expect(rootFromPath(ls[i] as string, p)).toBe(root);
        expect(
          verifyInclusion({ leaf: ls[i] as string, path: p, root, index: i, treeSize: n }),
        ).toBe(true);
        const j = (i + 1) % n;
        if (JSON.stringify(expectedSides(j, n)) !== JSON.stringify(expectedSides(i, n))) {
          expect(
            verifyInclusion({ leaf: ls[i] as string, path: p, root, index: j, treeSize: n }),
          ).toBe(false);
        }
      }
    }
  });
  it("does not duplicate an odd leaf", () => {
    const [a, b, c] = leaves as [string, string, string];
    expect(merkleRoot([a, b, c])).not.toBe(merkleRoot([a, b, c, c]));
  });
  it("rejects a tampered path, a wrong size, and bad input", () => {
    const ls = leaves.slice(0, 5);
    const root = merkleRoot(ls);
    const p = inclusionPath(ls, 4);
    expect(verifyInclusion({ leaf: ls[4] as string, path: p, root, index: 4, treeSize: 6 })).toBe(
      false,
    );
    expect(verifyInclusion({ leaf: ls[3] as string, path: p, root, index: 4, treeSize: 5 })).toBe(
      false,
    );
    expect(verifyInclusion({ leaf: ls[4] as string, path: p, root, index: 5, treeSize: 5 })).toBe(
      false,
    );
    const garbage = p.map((s) => ({ ...s, side: s.side === "left" ? "garbage" : s.side }));
    expect(() => rootFromPath(ls[4] as string, garbage as typeof p)).toThrow(/left or right/);
    expect(() => inclusionPath(ls, 5)).toThrow();
    expect(() => leafHash("00", utf8("x"))).toThrow(/salt/);
  });
});

const ASSET = { id_scheme: "registry-scoped", id: "t:all", asset_class: "equity" };

function sampleItem(metric: string, value: string): HashedItem {
  return {
    item_id: makeItemId({ feedId: "t", metric, asset: ASSET, asOf: "2027-01-01T00:00:00Z" }),
    feed_id: "t",
    profile: "equity-aggregate/0.1",
    asset: ASSET,
    metric,
    value,
    unit: "count",
    as_of: "2027-01-01T00:00:00Z",
    dimensions: {},
    release: {
      value_as_of: "2027-01-01T00:00:00Z",
      released_at: "2027-01-01T00:30:00Z",
      next_release_not_before: "2027-01-02T00:00:00Z",
    },
    privacy: { aggregation: "publisher", suppression: "daily" },
    evidence: { methodology: "https://x.example/m", methodology_sha256: salt("m") },
  };
}

describe("items", () => {
  it("builds item ids", () => {
    expect(
      makeItemId({ feedId: "f", metric: "equity/a", asset: ASSET, asOf: "2026-01-02T00:00:00Z" }),
    ).toBe("f:equity/a:registry-scoped/t%3Aall:all:2026-01-02T00:00:00Z");
    expect(
      makeItemId({
        feedId: "f",
        metric: "equity/a",
        asset: ASSET,
        asOf: "2026-01-02T00:00:00Z",
        dimensions: { z: "1", a: "b" },
        revision: 3,
      }),
    ).toBe("f:equity/a:registry-scoped/t%3Aall:a=b,z=1:2026-01-02T00:00:00Z:r3");
    expect(() =>
      makeItemId({ feedId: "F:", metric: "equity/a", asset: ASSET, asOf: "x" }),
    ).toThrow();
  });

  it("commits, stamps, signs and verifies; the anchor and signature are outside the leaf", async () => {
    const items = [
      sampleItem("equity/b", "2"),
      sampleItem("equity/a", "1"),
      sampleItem("equity/c", "3"),
    ];
    const c = commitItems(items.map((item, i) => ({ item, salt: salt(`i${i}`) })));
    expect(c.tree_size).toBe(3);
    expect(c.leaves.map((l) => l.item_id)).toEqual(items.map((i) => i.item_id).sort());
    const signer = ed25519SeedSigner("k1", fromHex(salt("seed")));
    const pub = await signer.publicKey();
    const decl = {
      contract_id: "cid",
      update_id: "uid",
      record_time: "2027-01-01T00:31:00Z",
      mode: "root" as const,
    };
    for (const it of items) {
      const served = await signItem(stampAnchor(it, decl, c), signer);
      expect(hashedText(served)).toBe(hashedText(it));
      const ok = verifyItemAnchor(served, c.root);
      expect(ok.ok).toBe(true);
      expect(verifyItemSignature(served, pub)).toBe(true);
      expect(itemLeafHash(served, served.evidence.anchor?.leaf_salt as string)).toBe(
        c.leaves.find((l) => l.item_id === it.item_id)?.leaf_hash,
      );

      const tampered: CadfItem = { ...served, value: "999" };
      expect(verifyItemSignature(tampered, pub)).toBe(false);
      expect(verifyItemAnchor(tampered).ok).toBe(false);
      const wrongRoot = verifyItemAnchor(served, salt("other"));
      expect(wrongRoot.ok).toBe(false);
      const otherKey = await ed25519SeedSigner("k2", fromHex(salt("seed2"))).publicKey();
      expect(verifyItemSignature(served, otherKey)).toBe(false);
    }
    expect(verifyItemAnchor({ ...items[0] } as CadfItem)).toEqual({
      ok: false,
      reason: "item has no anchor",
    });
  });

  it("refuses numbers inside items, duplicate ids and items outside the commitment", () => {
    const bad = { ...sampleItem("equity/a", "1"), value: 1 } as unknown as HashedItem;
    expect(() => commitItems([{ item: bad, salt: salt("x") }])).toThrow(/numbers/);
    const a = sampleItem("equity/a", "1");
    expect(() =>
      commitItems([
        { item: a, salt: salt("1") },
        { item: a, salt: salt("2") },
      ]),
    ).toThrow(/duplicate/);
    const c = commitItems([{ item: a, salt: salt("1") }]);
    const decl = {
      contract_id: "c",
      update_id: "u",
      record_time: "2027-01-01T00:00:00Z",
      mode: "root" as const,
    };
    expect(() => stampAnchor(sampleItem("equity/b", "1"), decl, c)).toThrow(
      /not in the commitment/,
    );
    expect(() => stampAnchor({ ...a, value: "2" }, decl, c)).toThrow(/differs/);
  });
});
