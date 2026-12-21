/** ML-DSA-65 as a second signature algorithm (SPEC 7): sizes, key ids, and no confusion with Ed25519. */
import { describe, expect, it } from "vitest";
import {
  ed25519PublicKeyFromSeed,
  ed25519RawFromSpki,
  ed25519SeedSigner,
  mlDsa65PublicKeyFromSeed,
  mlDsa65RawFromSpki,
  mlDsa65SeedSigner,
  mlDsa65Verify,
  type SignatureAlgorithm,
  signingKeyIdFor,
  utf8,
  verifySignature,
} from "../../src/core/index.js";
import { SPKI_ML_DSA_65_PREFIX } from "../../src/core/keys.js";

const seed = new Uint8Array(32).fill(7);
const message = utf8("cadf");
const publicKey = mlDsa65PublicKeyFromSeed(seed);

describe("ML-DSA-65", () => {
  it("signs hedged by default: signatures of one message differ and all verify", async () => {
    const signer = mlDsa65SeedSigner("k", seed);
    const [a, b] = [await signer.sign(message), await signer.sign(message)];
    expect(a).not.toEqual(b);
    for (const sig of [a, b]) expect(mlDsa65Verify(publicKey, message, sig)).toBe(true);
    expect(await signer.publicKey()).toEqual(publicKey);
  });

  it("signs reproducibly when deterministic", async () => {
    const signer = mlDsa65SeedSigner("k", seed, { deterministic: true });
    expect(await signer.sign(message)).toEqual(await signer.sign(message));
  });

  it("refuses another message, a changed signature and wrong sizes, without throwing", async () => {
    const sig = await mlDsa65SeedSigner("k", seed).sign(message);
    expect(mlDsa65Verify(publicKey, utf8("other"), sig)).toBe(false);
    for (const at of [0, 1700, sig.length - 1]) {
      const bad = Uint8Array.from(sig);
      bad[at] = (bad[at] ?? 0) ^ 1;
      expect(mlDsa65Verify(publicKey, message, bad), `byte ${at}`).toBe(false);
    }
    expect(mlDsa65Verify(publicKey, message, sig.slice(1))).toBe(false);
    expect(mlDsa65Verify(publicKey.slice(1), message, sig)).toBe(false);
  });

  it("never verifies one algorithm's signature as the other's", async () => {
    const edKey = ed25519PublicKeyFromSeed(seed);
    const edSig = await ed25519SeedSigner("k", seed).sign(message);
    const mlSig = await mlDsa65SeedSigner("k", seed).sign(message);
    expect(verifySignature("ed25519", edKey, message, edSig)).toBe(true);
    expect(verifySignature("ml-dsa-65", publicKey, message, mlSig)).toBe(true);
    expect(verifySignature("ml-dsa-65", edKey, message, edSig)).toBe(false);
    expect(verifySignature("ed25519", publicKey, message, mlSig)).toBe(false);
    expect(verifySignature("ml-dsa-87" as SignatureAlgorithm, publicKey, message, mlSig)).toBe(
      false,
    );
  });

  it("reads only its own SubjectPublicKeyInfo", () => {
    const spki = new Uint8Array([...SPKI_ML_DSA_65_PREFIX, ...publicKey]);
    expect(mlDsa65RawFromSpki(spki)).toEqual(publicKey);
    expect(() => mlDsa65RawFromSpki(spki.slice(0, -1))).toThrow(/ML-DSA-65/);
    expect(() => ed25519RawFromSpki(spki)).toThrow(/Ed25519/);
  });

  it("puts the algorithm in the key id and refuses a key of another size", () => {
    expect(signingKeyIdFor("f", publicKey, "ml-dsa-65")).toMatch(/^f-ml-dsa-65-[0-9a-f]{16}$/);
    expect(() => signingKeyIdFor("f", publicKey)).toThrow(/ed25519 public key is 32 bytes/);
  });
});
