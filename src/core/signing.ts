/**
 * Ed25519 (RFC 8032) through `@noble/curves`, so signing and verifying run
 * the same in Node.js and in a browser.
 */
import { ed25519 } from "@noble/curves/ed25519.js";

/**
 * Signs bytes with an Ed25519 key. Backed by a local key in tests and by a
 * key service (for example KMS) in production; the private key never has to
 * leave the service.
 */
export interface Signer {
  readonly keyId: string;
  readonly alg: "ed25519";
  /** Returns the 64-byte Ed25519 signature of `message`. */
  sign(message: Uint8Array): Promise<Uint8Array>;
  /** Returns the 32-byte raw Ed25519 public key. */
  publicKey(): Promise<Uint8Array>;
}

function checkSeed(seed: Uint8Array): void {
  if (seed.length !== 32) throw new Error("Ed25519 seed must be 32 bytes");
}

/** Raw 32-byte public key for an Ed25519 seed. */
export function ed25519PublicKeyFromSeed(seed: Uint8Array): Uint8Array {
  checkSeed(seed);
  return ed25519.getPublicKey(seed);
}

/** A local signer from a 32-byte seed. For tests, vectors and self-hosted publishers. */
export function ed25519SeedSigner(keyId: string, seed: Uint8Array): Signer {
  checkSeed(seed);
  const secret = Uint8Array.from(seed);
  const pub = ed25519.getPublicKey(secret);
  return {
    keyId,
    alg: "ed25519",
    sign: async (message) => ed25519.sign(message, secret),
    publicKey: async () => pub,
  };
}

/**
 * Verifies an Ed25519 signature against a raw 32-byte public key, under the
 * strict RFC 8032 rules (no ZIP-215 relaxations: a non-canonical encoding is
 * refused).
 */
export function ed25519Verify(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  try {
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}
