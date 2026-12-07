/**
 * `core` hashes and signs through Node.js's native crypto when the platform
 * offers it and through `@noble` otherwise (src/core/native.ts). Both paths
 * must give the same bytes and the same verification answers, including on
 * the edge cases where OpenSSL's cofactorless Ed25519 and @noble's strict,
 * cofactored verification could part.
 */
import { readFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToNumberLE, numberToBytesLE } from "@noble/curves/utils.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { concatBytes, fromHex, sha256 } from "../../src/core/bytes.js";
import {
  type CadfItem,
  commitItems,
  ed25519PublicKeyFromSeed,
  ed25519SeedSigner,
  ed25519Verify,
  fromBase64,
  type HashedItem,
  merkleRoot,
  signItem,
  utf8,
  verifyItemAnchor,
  verifyItemSignature,
} from "../../src/core/index.js";
import {
  forceNobleCryptoForTests,
  nativeCrypto,
  resetNativeCryptoForTests,
} from "../../src/core/native.js";

/** `process.getBuiltinModule` arrived in Node.js 22.3; before it, `core` uses @noble only. */
const hasBuiltinModule = typeof process.getBuiltinModule === "function";

const read = (p: string) =>
  JSON.parse(readFileSync(new URL(`../../${p}`, import.meta.url), "utf8"));

/** Runs `f` on the native path, then on the @noble path, and returns both results. */
async function both<T>(f: () => T | Promise<T>): Promise<{ native: T; noble: T }> {
  forceNobleCryptoForTests(false);
  const native = await f();
  forceNobleCryptoForTests(true);
  try {
    return { native, noble: await f() };
  } finally {
    forceNobleCryptoForTests(false);
  }
}

const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const seeds = [0, 1, 7, 42, 255].map((n) => new Uint8Array(32).fill(n));
const messages = [
  new Uint8Array(0),
  utf8("cadf"),
  utf8("x".repeat(1000)),
  Uint8Array.from({ length: 300 }, (_, i) => i & 255),
];

afterEach(() => {
  forceNobleCryptoForTests(false);
  vi.restoreAllMocks();
  resetNativeCryptoForTests();
});

// Without process.getBuiltinModule both paths are @noble, and comparing them proves nothing.
describe.skipIf(!hasBuiltinModule)("native crypto selection", () => {
  it("uses node:crypto on Node.js, through process.getBuiltinModule", () => {
    expect(nativeCrypto()).toBeDefined();
    forceNobleCryptoForTests(true);
    expect(nativeCrypto()).toBeUndefined();
  });

  it("falls back to @noble where node:crypto is present but its Ed25519 throws", async () => {
    const real = (await import("node:crypto")) as unknown as Record<string, unknown>;
    const fips = () => {
      throw new Error("ERR_OSSL unsupported (FIPS)");
    };
    // A partial node:crypto: hashing works, Ed25519 keys and signing throw.
    const partial = { ...real, createPrivateKey: fips, sign: fips };
    vi.spyOn(process, "getBuiltinModule").mockImplementation(((id: string) =>
      id === "node:crypto" ? partial : undefined) as typeof process.getBuiltinModule);
    resetNativeCryptoForTests();
    expect(nativeCrypto()).toBeUndefined();
    for (const seed of seeds) {
      const pub = ed25519PublicKeyFromSeed(seed);
      expect(pub).toEqual(ed25519.getPublicKey(seed));
      const m = utf8("fips");
      const sig = await ed25519SeedSigner("k", seed).sign(m);
      expect(sig).toEqual(ed25519.sign(m, seed));
      expect(ed25519Verify(pub, m, sig)).toBe(true);
    }
  });

  it("falls back to @noble where node:crypto gives a wrong Ed25519 answer", async () => {
    const real = (await import("node:crypto")) as unknown as Record<string, unknown>;
    const wrong = { ...real, sign: () => new Uint8Array(64) };
    vi.spyOn(process, "getBuiltinModule").mockImplementation(((id: string) =>
      id === "node:crypto" ? wrong : undefined) as typeof process.getBuiltinModule);
    resetNativeCryptoForTests();
    expect(nativeCrypto()).toBeUndefined();
    const seed = seeds[2] as Uint8Array;
    expect(await ed25519SeedSigner("k", seed).sign(utf8("x"))).toEqual(
      ed25519.sign(utf8("x"), seed),
    );
  });

  it("uses @noble where process.getBuiltinModule is missing (Node.js before 22.3)", () => {
    const proc = process as { getBuiltinModule?: unknown };
    const saved = proc.getBuiltinModule;
    proc.getBuiltinModule = undefined;
    try {
      resetNativeCryptoForTests();
      expect(nativeCrypto()).toBeUndefined();
      const seed = seeds[3] as Uint8Array;
      expect(ed25519PublicKeyFromSeed(seed)).toEqual(ed25519.getPublicKey(seed));
    } finally {
      proc.getBuiltinModule = saved;
    }
  });

  it("hashes byte-identically on both paths, as plain Uint8Arrays", async () => {
    for (const parts of [[], [new Uint8Array(0)], messages, [utf8("a"), utf8("bc")]]) {
      const r = await both(() => sha256(...parts));
      expect(r.native).toEqual(r.noble);
      expect(Object.getPrototypeOf(r.native)).toBe(Uint8Array.prototype);
    }
    const r = await both(() => sha256(utf8("abc")));
    expect(r.native).toEqual(
      fromHex("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"),
    );
  });

  it("derives public keys and signs byte-identically, and both paths verify both", async () => {
    for (const seed of seeds) {
      const pub = await both(() => ed25519PublicKeyFromSeed(seed));
      expect(pub.native).toEqual(pub.noble);
      expect(Object.getPrototypeOf(pub.native)).toBe(Uint8Array.prototype);
      for (const m of messages) {
        const sig = await both(() => ed25519SeedSigner("k", seed).sign(m));
        expect(sig.native).toEqual(sig.noble);
        expect(Object.getPrototypeOf(sig.native)).toBe(Uint8Array.prototype);
        const ok = await both(() => ed25519Verify(pub.noble, m, sig.noble));
        expect(ok).toEqual({ native: true, noble: true });
        const tampered = Uint8Array.from(sig.noble);
        tampered[5] = (tampered[5] ?? 0) ^ 1;
        expect(await both(() => ed25519Verify(pub.noble, m, tampered))).toEqual({
          native: false,
          noble: false,
        });
      }
    }
  });

  it("reproduces the snapshot vector on both paths", async () => {
    const v = read("vectors/snapshot.json");
    const pub = fromBase64(v.key.public_key);
    const seed = fromHex(v.key.seed_hex);
    const r = await both(async () => {
      const out: unknown[] = [ed25519PublicKeyFromSeed(seed)];
      for (const s of v.served_items as { item: CadfItem }[]) {
        out.push(verifyItemSignature(s.item, pub), verifyItemAnchor(s.item, v.root));
        out.push(await signItem(s.item, ed25519SeedSigner(s.item.signature?.key_id ?? "", seed)));
      }
      out.push(
        merkleRoot(v.leaves.map((l: { leaf_hash: string }) => l.leaf_hash)),
        commitItems(
          v.leaves.map((l: { hashed_item: HashedItem; salt: string }) => ({
            item: l.hashed_item,
            salt: l.salt,
          })),
        ),
      );
      return out;
    });
    expect(r.native).toEqual(r.noble);
    expect(r.native[0]).toEqual(pub);
    v.served_items.forEach((s: { item: CadfItem }, i: number) => {
      expect(r.native[1 + i * 3]).toBe(true);
      expect(r.native[3 + i * 3]).toEqual(s.item);
    });
  });

  it("answers the same on non-canonical, small-order and mixed-order inputs", async () => {
    const seed = seeds[1] as Uint8Array;
    const msg = utf8("edge");
    const pub = ed25519PublicKeyFromSeed(seed);
    const sig = ed25519.sign(msg, seed);
    const cases: [string, Uint8Array, Uint8Array][] = [];

    // s + L: the same signature with a non-reduced s.
    const s = bytesToNumberLE(sig.subarray(32));
    cases.push(["s + L", pub, concatBytes(sig.subarray(0, 32), numberToBytesLE(s + L, 32))]);

    // The identity as the public key, with R = identity and s = 0: the
    // cofactorless equation holds, but the key is of small order.
    const identity = ed25519.Point.ZERO.toBytes();
    cases.push(["small-order key", identity, concatBytes(identity, new Uint8Array(32))]);

    // A non-canonical encoding of the identity (y = p + 1).
    const nonCanonical = numberToBytesLE(2n ** 255n - 19n + 1n, 32);
    cases.push(["non-canonical key", nonCanonical, concatBytes(identity, new Uint8Array(32))]);

    // A mixed-order key A' = A + T (T of order 8), signed with A's scalar
    // over A' bytes: cofactored verification (@noble) accepts it whenever the
    // challenge k is not a multiple of 8, cofactorless (OpenSSL) refuses it.
    const { scalar, prefix, point } = ed25519.utils.getExtendedPublicKey(seed);
    const T = ed25519.Point.fromBytes(
      fromHex("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05"),
    );
    const mixed = point.add(T).toBytes();
    let mixedAccepted = 0;
    for (let i = 0; i < 16; i++) {
      const m = utf8(`mixed ${i}`);
      const r = bytesToNumberLE(sha512(concatBytes(prefix, m))) % L;
      const R = ed25519.Point.BASE.multiply(r).toBytes();
      const k = bytesToNumberLE(sha512(concatBytes(R, mixed, m))) % L;
      const sm = concatBytes(R, numberToBytesLE((r + k * scalar) % L, 32));
      const got = await both(() => ed25519Verify(mixed, m, sm));
      expect(got.native, `mixed ${i}`).toBe(got.noble);
      if (got.noble) mixedAccepted++;
    }
    // The fallback is exercised: @noble accepts some that OpenSSL refuses.
    expect(mixedAccepted).toBeGreaterThan(0);

    for (const [name, key, signature] of cases) {
      const got = await both(() => ed25519Verify(key, msg, signature));
      expect(got.native, name).toBe(got.noble);
      expect(got.noble, name).toBe(false);
    }
  });
});
