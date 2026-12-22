/**
 * Recomputes every published test vector. The Merkle and leaf checks use an
 * independent implementation written from SPEC.md, not the library.
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { flowPeriods, sumFlow } from "../src/consumer/series.js";
import {
  type CadfItem,
  canonicalize,
  fromBase64,
  hashedForm,
  type LogEntry,
  logEntryBytes,
  makeItemId,
  mlDsa65RawFromSpki,
  mlDsa65SeedSigner,
  parseStrictJson,
  type SigningKey,
  signingInput,
  toBase64,
  verifyConsistency,
  verifyItemAnchor,
  verifyItemSignature,
  verifyLogInclusion,
} from "../src/core/index.js";
import { checkMethodology, methodologyHash } from "../src/publisher/methodology.js";
import type { Contribution, Methodology, ReleaseRule } from "../src/publisher/types.js";
import { decideMetric } from "../src/rules/engine.js";
import {
  bundledProfiles,
  checkItemProfile,
  correctionErrors,
  correctionPeriodErrors,
  flowSeriesProblems,
  itemIdErrors,
  itemPeriodErrors,
  itemSignatureErrors,
  methodologyDocumentErrors,
  methodologyErrors,
  pointSeriesWarnings,
  releaseProblems,
  type SeriesFinding,
  type SeriesSnapshot,
} from "../src/validate/index.js";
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
/** RFC 9162 2.1.4.1 SUBPROOF, written from SPEC 5.7. */
const subproof = (m: number, ls: string[], complete: boolean): string[] => {
  if (m === ls.length) return complete ? [] : [mth(ls)];
  const s = k(ls.length);
  return m <= s
    ? [...subproof(m, ls.slice(0, s), complete), mth(ls.slice(s))]
    : [...subproof(m - s, ls.slice(s), false), mth(ls.slice(0, s))];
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

/** Whether this Node.js signs with ML-DSA itself (24.6+); Node 22 reads such a key but cannot sign with it. */
const nodeHasMlDsa = (() => {
  try {
    const key = mlDsaPkcs8("00".repeat(32));
    sign(null, Buffer.of(0), createPrivateKey({ key, format: "der", type: "pkcs8" }));
    return true;
  } catch {
    return false;
  }
})();

/** RFC 9881's seed-only PKCS #8 private key. */
function mlDsaPkcs8(seedHex: string): Buffer {
  return Buffer.from(`3034020100300b060960864801650304031204228020${seedHex}`, "hex");
}

describe("ML-DSA-65 vector", () => {
  const v = read("vectors/ml-dsa-65.json");
  const item: CadfItem = v.served_item.item;
  const verifies = (over: { signature?: unknown; public_key?: string }) => {
    const signature = (over.signature ?? item.signature) as NonNullable<CadfItem["signature"]>;
    const key: SigningKey = {
      key_id: v.key.key_id,
      alg: "ml-dsa-65",
      public_key: over.public_key ?? v.key.public_key,
      status: "active",
      valid_from: "2026-11-01T00:00:00Z",
      valid_until: null,
    };
    return itemSignatureErrors({ ...item, signature }, new Map([[key.key_id, key]]));
  };

  it("differs from the Ed25519 vector only in the signature", () => {
    const ed: CadfItem = read("vectors/snapshot.json").served_items[0].item;
    expect({ ...item, signature: null }).toEqual({ ...ed, signature: null });
    expect(v.served_item.signing_input_sha256).toBe(h(signingInput(ed)));
    expect(validateDocument("servedItem", item)).toEqual([]);
    expect(verifyItemAnchor(item, v.root).ok).toBe(true);
  });

  it("verifies, and names its key as SPEC 7 derives it", () => {
    expect(verifies({})).toEqual([]);
    const raw = Buffer.from(v.key.public_key, "base64");
    expect(raw).toHaveLength(1952);
    expect(v.key.key_id).toBe(`${item.feed_id}-ml-dsa-65-${h(raw).slice(0, 16)}`);
  });

  it("is reproduced from its seed, signing deterministically", async () => {
    const seed = Buffer.from(v.key.seed_hex, "hex");
    const signer = mlDsa65SeedSigner(v.key.key_id, seed, { deterministic: true });
    expect(toBase64(await signer.publicKey())).toBe(v.key.public_key);
    expect(toBase64(await signer.sign(signingInput(item)))).toBe(item.signature?.sig);
  });

  it.skipIf(!nodeHasMlDsa)("agrees with OpenSSL on the key and the signature", () => {
    const priv = createPrivateKey({
      key: mlDsaPkcs8(v.key.seed_hex),
      format: "der",
      type: "pkcs8",
    });
    const pub = createPublicKey(priv);
    const spki = new Uint8Array(pub.export({ format: "der", type: "spki" }));
    expect(toBase64(mlDsa65RawFromSpki(spki))).toBe(v.key.public_key);
    const sig = Buffer.from(item.signature?.sig ?? "", "base64");
    expect(verify(null, signingInput(item), pub, sig)).toBe(true);
    const fromOpenSsl = sign(null, signingInput(item), priv).toString("base64");
    expect(verifies({ signature: { ...item.signature, sig: fromOpenSsl } })).toEqual([]);
  });

  for (const c of v.reject) {
    it(`rejects: ${c.name}`, () => {
      expect(verifies(c)).not.toEqual([]);
      if (c.signature) {
        const raw = Buffer.from(v.key.public_key, "base64");
        expect(verifyItemSignature({ ...item, signature: c.signature }, raw)).toBe(false);
      }
    });
  }
});

describe("log vectors", () => {
  const v = read("vectors/log.json");
  type Entry = { as_of: string; revision: string; merkle_root: string; leaf_hash: string };
  const asEntry = (e: { as_of: string; revision: string; merkle_root: string }): LogEntry => ({
    feedId: v.feed_id,
    asOf: e.as_of,
    revision: e.revision,
    merkleRoot: e.merkle_root,
  });
  const leaves: string[] = v.entries.map((e: Entry & { entry_bytes_utf8: string }) => {
    // Members are plain ASCII strings, so sorted-key JSON.stringify is RFC 8785.
    const text = JSON.stringify({
      as_of: e.as_of,
      feed_id: v.feed_id,
      merkle_root: e.merkle_root,
      revision: e.revision,
    });
    expect(e.entry_bytes_utf8).toBe(text);
    expect(h(Buffer.from([0]), Buffer.from(text, "utf8"))).toBe(e.leaf_hash);
    return e.leaf_hash;
  });

  it("roots and inclusion paths at every size", () => {
    expect(v.logs).toHaveLength(leaves.length);
    for (const l of v.logs) {
      const size = Number(l.size);
      const ls = leaves.slice(0, size);
      expect(mth(ls)).toBe(l.root);
      expect(l.paths).toHaveLength(size);
      for (const p of l.paths) {
        const i = Number(p.log_index);
        expect(p.inclusion_path).toEqual(path(ls, i));
        const entry = asEntry(v.entries[i]);
        const args = { entry, logIndex: i, logSize: size, path: p.inclusion_path, root: l.root };
        expect(verifyLogInclusion(args)).toBe(true);
      }
    }
  });

  it("consistency proofs for every 1 <= m <= n", () => {
    const n = leaves.length;
    expect(v.consistency).toHaveLength((n * (n + 1)) / 2);
    for (const c of v.consistency) {
      const [m, size] = [Number(c.m), Number(c.n)];
      expect(c.first).toBe(mth(leaves.slice(0, m)));
      expect(c.second).toBe(mth(leaves.slice(0, size)));
      expect(c.proof).toEqual(subproof(m, leaves.slice(0, size), true));
      expect(verifyConsistency(m, size, c.first, c.second, c.proof)).toBe(true);
    }
  });

  it("SPEC 5.7's verifier steps reject the malformed hex a reject vector carries", () => {
    // A verifier written from the steps alone must fail every reject vector,
    // including the one that differs only in letter case.
    expect(v.consistency_rejects.some((c: { name: string }) => /uppercase/.test(c.name))).toBe(
      true,
    );
    const spec = readFileSync(new URL("../spec/SPEC.md", import.meta.url), "utf8");
    const step1 = spec.slice(
      spec.indexOf("1. Reject unless 1 <= m <= n"),
      spec.indexOf("2. path = proof"),
    );
    expect(step1).toMatch(/first, second and every proof\s+element are 64 lowercase hexadecimal/);
  });

  for (const c of v.consistency_rejects) {
    it(`rejects consistency: ${c.name}`, () => {
      expect(verifyConsistency(Number(c.m), Number(c.n), c.first, c.second, c.proof)).toBe(false);
    });
  }
  for (const c of v.inclusion_rejects) {
    it(`rejects inclusion: ${c.name}`, () => {
      const args = {
        entry: asEntry(v.entries[Number(c.entry_index)]),
        logIndex: Number(c.log_index),
        logSize: Number(c.size),
        path: c.inclusion_path,
        root: c.root,
      };
      expect(verifyLogInclusion(args)).toBe(false);
    });
  }
  for (const c of v.entry_rejects) {
    it(`rejects entry: ${c.name}`, () => {
      expect(() => logEntryBytes({ ...asEntry(c), feedId: c.feed_id })).toThrow();
    });
  }
});

/** `checks` names one check per problem, and the case's name starts with the first. */
function expectChecks(c: { name: string; errors: unknown[]; checks: string[] }): void {
  expect(c.checks).toHaveLength(c.errors.length);
  if (c.checks[0]) expect(c.name).toMatch(new RegExp(`^${c.checks[0]}: `));
}

describe("flow vectors", () => {
  const v = read("vectors/flows.json");
  const methodology: Methodology = v.methodology;

  const versions = new Map<string, Methodology>(
    (v.methodology_versions as { url: string; methodology: Methodology }[]).map((x) => [
      x.url,
      x.methodology,
    ]),
  );

  it("cite valid methodologies by their hash", () => {
    expect(validateDocument("methodology", methodology)).toEqual([]);
    expect(methodologyHash(methodology)).toBe(v.methodology_sha256);
    for (const x of v.methodology_versions as {
      methodology: Methodology;
      methodology_sha256: string;
    }[]) {
      expect(validateDocument("methodology", x.methodology)).toEqual([]);
      expect(methodologyHash(x.methodology)).toBe(x.methodology_sha256);
    }
  });

  for (const c of v.methodology_checks as {
    name: string;
    methodology: Methodology;
    errors: string[];
    checks: string[];
  }[])
    it(`methodology: ${c.name}`, () => {
      expectChecks(c);
      expect(methodologyDocumentErrors(c.methodology)).toEqual(c.errors);
      if (c.errors.length > 0) expect(checkMethodology(c.methodology)).not.toEqual([]);
    });

  for (const c of v.item_checks as {
    name: string;
    item: CadfItem;
    replaced?: CadfItem;
    errors: string[];
    checks: string[];
  }[])
    it(`item: ${c.name}`, () => {
      expectChecks(c);
      expect(c.item.evidence.methodology).toBe(v.methodology_url);
      expect([
        ...itemPeriodErrors(c.item, methodology),
        ...(c.replaced ? correctionPeriodErrors(c.item, c.replaced) : []),
      ]).toEqual(c.errors);
    });

  for (const c of v.series_checks as {
    name: string;
    snapshot_dates?: string[];
    archives: { date: string; snapshots: SeriesSnapshot[] }[];
    errors: SeriesFinding[];
    warnings: SeriesFinding[];
    checks: string[];
  }[])
    it(`series: ${c.name}`, () => {
      expectChecks(c);
      const got = flowSeriesProblems({
        archives: new Map(c.archives.map((d) => [d.date, d.snapshots])),
        ...(c.snapshot_dates ? { snapshotDates: c.snapshot_dates } : {}),
        methodology: (url) =>
          url === v.methodology_url ? methodology : (versions.get(url) ?? null),
      });
      expect({ errors: got.errors, warnings: got.warnings }).toEqual({
        errors: c.errors,
        warnings: c.warnings,
      });
    });

  for (const c of v.reading_checks as {
    name: string;
    items: CadfItem[];
    periods: { period_start: string; period_end: string; value: string }[];
    sums: { from: string; to: string; value: string | null }[];
  }[])
    it(`reading: ${c.name}`, () => {
      expect(flowPeriods(c.items).map(({ item: _item, ...p }) => p)).toEqual(c.periods);
      for (const r of c.sums) {
        if (r.value === null) expect(() => sumFlow(c.items, r.from, r.to)).toThrow();
        else expect(sumFlow(c.items, r.from, r.to)).toBe(r.value);
      }
    });
});

describe("point vectors", () => {
  const v = read("vectors/points.json");
  const methodologies = new Map<string, Methodology>();

  it("cite valid methodologies by their hash", () => {
    for (const m of v.methodologies) {
      expect(validateDocument("methodology", m.methodology)).toEqual([]);
      expect(methodologyHash(m.methodology)).toBe(m.methodology_sha256);
    }
  });
  for (const m of v.methodologies) methodologies.set(m.url, m.methodology);

  for (const c of v.series_checks as {
    name: string;
    snapshot_dates: string[];
    archives: { date: string; snapshots: SeriesSnapshot[] }[];
    warnings: SeriesFinding[];
    checks: string[];
  }[])
    it(`series: ${c.name}`, () => {
      expectChecks({ ...c, errors: c.warnings });
      const input = {
        archives: new Map(c.archives.map((d) => [d.date, d.snapshots])),
        snapshotDates: c.snapshot_dates,
        methodology: (url: string) => methodologies.get(url) ?? null,
      };
      expect(pointSeriesWarnings(input)).toEqual(c.warnings);
      // Points stay out of the flow checks, whose problems can fail a feed.
      expect(flowSeriesProblems(input)).toEqual({ errors: [], warnings: [], compared: 0 });
    });

  it("cover P1 to P6", () => {
    const codes = new Set(v.series_checks.flatMap((c: { checks: string[] }) => c.checks));
    expect([...codes].sort()).toEqual(["P1", "P2", "P3", "P4", "P5", "P6"]);
  });
});

interface RuleVector {
  name: string;
  date: string;
  rule: ReleaseRule;
  true_value: string | null;
  contributors: Contribution[] | null;
  threshold_by_value: string | null;
  previous: {
    value: string;
    value_as_of: string;
    released_at: string;
    counted: { contributor_id: string; value: string }[] | null;
  } | null;
  expected: Record<string, unknown> & {
    action: string;
    value: string | null;
    counted: { contributor_id: string; value: string }[] | null;
    held_out: { contributor_id: string; rule: string }[];
  };
}

/**
 * Steps 2 to 6 of SPEC 4.5, written from the text and not from the engine.
 * The vectors' numbers are small, so plain numbers are exact enough here.
 */
function applyRule(c: RuleVector) {
  const { rule } = c;
  const before = new Map((c.previous?.counted ?? []).map((x) => [x.contributor_id, +x.value]));
  let published = Number(c.true_value);
  let counted: { contributor_id: string; value: string }[] | null = null;
  let heldOut: { contributor_id: string; rule: string }[] = [];
  if (rule.large_change_holdout || rule.max_share || rule.min_contributors) {
    const given = new Map((c.contributors ?? []).map((x) => [x.contributor_id, x]));
    const rows = [...new Set([...given.keys(), ...before.keys()])].sort().map((id) => {
      const value = Number(given.get(id)?.value ?? 0);
      const disclosure = given.get(id)?.disclosure;
      const exempt = !!disclosure && !!rule.large_change_holdout?.exempt.includes(disclosure);
      return { id, value, c: before.get(id) ?? 0, counted: value, exempt, held: "" };
    });
    const hold = (r: (typeof rows)[number], by: string) => {
      r.counted = r.c;
      r.held = by;
    };
    if (rule.large_change_holdout) {
      const { steps, threshold_by } = rule.large_change_holdout;
      const reached = steps.filter((s) => Number(c.threshold_by_value) >= +s.at_least);
      const t =
        threshold_by === null
          ? Number(steps[0]?.threshold)
          : c.threshold_by_value === null
            ? Math.min(...steps.map((s) => +s.threshold))
            : Number((reached.at(-1) ?? steps[0])?.threshold);
      for (const r of rows) if (!r.exempt && r.value - r.c > t) hold(r, "large_change_holdout");
    }
    const total = () => rows.reduce((sum, r) => sum + r.counted, 0);
    if (rule.max_share) {
      for (;;) {
        const limit = +rule.max_share * total();
        const over = rows.filter((r) => !r.exempt && r.counted !== r.c && r.counted > limit);
        if (total() <= 0 || over.length === 0) break;
        for (const r of over) hold(r, "max_share");
      }
    }
    const changed = rows.filter((r) => r.counted !== r.c).length;
    if (rule.min_contributors !== null && changed < +rule.min_contributors)
      return c.previous
        ? { value: c.previous.value, counted: c.previous.counted, held_out: [] }
        : { value: null, counted: null, held_out: [] };
    published = total();
    counted = rows
      .filter((r) => r.counted !== 0 || r.value !== 0)
      .map((r) => ({ contributor_id: r.id, value: String(r.counted) }));
    heldOut = rows
      .filter((r) => r.held !== "")
      .map((r) => ({ contributor_id: r.id, rule: r.held }));
  }
  if (rule.round_down) published = Math.floor(published / +rule.round_down) * +rule.round_down;
  if (rule.never_decrease && c.previous) published = Math.max(published, +c.previous.value);
  return { value: String(published), counted, held_out: heldOut };
}

describe("rule vectors", () => {
  const v = read("vectors/rules.json");
  for (const c of v.cases as RuleVector[]) {
    it(`the engine: ${c.name}`, () => {
      const p = c.previous;
      const { decision, release } = decideMetric({
        metric: {
          key: "example.com/widgets_in_stock",
          kind: "point",
          unit: "count",
          profile: "equity/0.1",
          source_key: "example.widgets",
          source_params: {},
          description: "The rule vectors' point.",
          dimensions: {},
          trust: "declared",
          aggregation: "publisher",
          tags: [],
          rule: c.rule,
        },
        frozen: c.rule.freeze,
        date: c.date,
        value:
          c.true_value === null
            ? null
            : {
                metric_key: "example.com/widgets_in_stock",
                cutoff: `${c.date}T00:00:00Z`,
                value: c.true_value,
                ...(c.contributors ? { contributions: c.contributors } : {}),
                input_hashes: [],
              },
        thresholdByValue: c.threshold_by_value,
        previous: p && {
          metric_key: "example.com/widgets_in_stock",
          date: p.value_as_of,
          published_value: p.value,
          value_as_of: p.value_as_of,
          released_at: p.released_at,
          ...(p.counted ? { counted: p.counted.map((x) => ({ ...x, disclosure: null })) } : {}),
        },
        releasedAt: v.released_at,
      });
      expect({
        action: release ? decision.action : "absent",
        value: decision.published_value,
        value_as_of: release?.value_as_of ?? null,
        released_at: release?.released_at ?? null,
        next_release_not_before: release?.next_release_not_before ?? null,
        counted:
          decision.counted?.map(({ contributor_id, value }) => ({ contributor_id, value })) ?? null,
        held_out: decision.held_out ?? [],
      }).toEqual(c.expected);
    });

    if (c.expected.action === "release")
      it(`SPEC 4.5 as written: ${c.name}`, () => {
        const { value, counted, held_out } = c.expected;
        expect(applyRule(c)).toEqual({ value, counted, held_out });
      });
  }
});

describe("item vectors", () => {
  const v = read("vectors/items.json");
  const methodology: Methodology = v.methodology;
  const pub = Buffer.from(v.key.public_key, "base64");
  const sorted = (ids: string[]) =>
    [...ids].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

  it("item ids (SPEC 3.1)", () => {
    for (const c of v.item_ids) {
      const dims = Object.keys(c.dimensions)
        .sort()
        .map((k) => `${k}=${c.dimensions[k]}`);
      const id = [c.feed_id, c.metric, dims.join(",") || "all", c.date].join(":");
      expect(c.revision === "1" ? id : `${id}:r${c.revision}`).toBe(c.item_id);
      const { feed_id: feedId, metric, dimensions, date } = c;
      const revision = Number(c.revision);
      expect(makeItemId({ feedId, metric, dimensions, date, revision })).toBe(c.item_id);
    }
  });

  it("the key id is SPEC 7's for the feed and key", () => {
    expect(v.key.key_id).toBe(`${v.feed_id}-ed25519-${h(pub).slice(0, 16)}`);
  });

  it("full mode: the entries give every leaf, in order, and the root", () => {
    const { snapshot } = v;
    const leaves = snapshot.entries.map((entry: string) => {
      const colon = entry.indexOf(":");
      return leaf(entry.slice(0, colon), Buffer.from(entry.slice(colon + 1), "utf8"));
    });
    expect(leaves).toEqual(snapshot.leaf_hashes);
    expect(mth(leaves)).toBe(snapshot.root);
    expect(String(leaves.length)).toBe(snapshot.tree_size);
    const items: CadfItem[] = snapshot.served_items.map((s: { item: CadfItem }) => s.item);
    const ids = items.map((i) => i.item_id);
    expect(ids).toEqual(sorted(ids));
    // The order is by bytes: a collation that skips punctuation gives another.
    expect(ids).not.toEqual([...ids].sort((a, b) => a.localeCompare(b, "en")));
    items.forEach((item, i) => {
      const anchor = item.evidence.anchor;
      expect(anchor).toMatchObject({ mode: "full", leaf_index: String(i) });
      expect(anchor?.inclusion_path).toEqual(path(leaves, i));
      expect(snapshot.entries[i]).toBe(`${anchor?.leaf_salt}:${canonicalize(hashedForm(item))}`);
    });
  });

  it("the served items pass", () => {
    expect(methodologyHash(methodology)).toBe(v.methodology_sha256);
    expect(methodologyDocumentErrors(methodology, { feedId: v.feed_id })).toEqual([]);
    for (const s of v.snapshot.served_items) {
      expect(failedSteps(s.item)).toEqual([]);
      expect(h(signingInput(s.item))).toBe(s.signing_input_sha256);
    }
  });

  /** The steps of VERIFY "Check an item" an item fails; step 9 needs the archive. */
  function failedSteps(item: CadfItem): string[] {
    if (validateDocument("servedItem", item).length > 0) return ["1"];
    const anchor = item.evidence.anchor as NonNullable<CadfItem["evidence"]["anchor"]>;
    const bytes = Buffer.from(canonicalize(hashedForm(item)), "utf8");
    const root = anchor.inclusion_path.reduce(
      (at, s) => (s.side === "right" ? node(at, s.hash) : node(s.hash, at)),
      leaf(anchor.leaf_salt, bytes),
    );
    const folds = root === anchor.merkle_root;
    const keys = new Map([[v.key.key_id, { ...v.key, status: "active" } as SigningKey]]);
    const steps: [string, boolean][] = [
      ["2", itemIdErrors(item, v.feed_id).length + (correctionErrors(item)?.length ?? 0) > 0],
      ["4", !folds],
      ["5", folds && !verifyItemAnchor(item).ok],
      ["6", itemSignatureErrors(item, keys).length > 0],
      ["7", methodologyErrors(item, methodology).length > 0],
      ["8", itemPeriodErrors(item, methodology).length > 0],
      ["10", releaseProblems(item).errors.length > 0],
      ["11", checkItemProfile(item, bundledProfiles()).errors.length > 0],
    ];
    return steps.flatMap(([step, failed]) => (failed ? [step] : []));
  }

  for (const c of v.rejects as { name: string; steps: string[]; item: CadfItem }[])
    it(`rejects: ${c.name}`, () => {
      expect(c.steps).not.toEqual([]);
      expect(failedSteps(c.item)).toEqual(c.steps);
    });
});

describe("vectors/README.md", () => {
  it("describes every file", () => {
    const text = readFileSync(new URL("../vectors/README.md", import.meta.url), "utf8");
    const files = readdirSync(new URL("../vectors/", import.meta.url)).filter((f) =>
      f.endsWith(".json"),
    );
    expect(files.length).toBeGreaterThan(8);
    for (const f of files) expect(text).toContain(`## \`${f}\``);
  });
});
