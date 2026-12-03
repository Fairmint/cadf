import {
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  sign as nodeSign,
  verify as nodeVerify,
} from "node:crypto";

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

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function privateKeyFromSeed(seed: Uint8Array): KeyObject {
  if (seed.length !== 32) throw new Error("Ed25519 seed must be 32 bytes");
  return createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
}

function publicKeyObject(raw: Uint8Array): KeyObject {
  if (raw.length !== 32) throw new Error("Ed25519 public key must be 32 bytes");
  return createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

/** Raw 32-byte public key for an Ed25519 seed. */
export function ed25519PublicKeyFromSeed(seed: Uint8Array): Uint8Array {
  const der = createPublicKey(privateKeyFromSeed(seed)).export({ format: "der", type: "spki" });
  return new Uint8Array(der.subarray(SPKI_ED25519_PREFIX.length));
}

/** A local signer from a 32-byte seed. For tests, vectors and self-hosted publishers. */
export function ed25519SeedSigner(keyId: string, seed: Uint8Array): Signer {
  const key = privateKeyFromSeed(seed);
  const pub = ed25519PublicKeyFromSeed(seed);
  return {
    keyId,
    alg: "ed25519",
    sign: async (message) => new Uint8Array(nodeSign(null, message, key)),
    publicKey: async () => pub,
  };
}

/** Verifies an Ed25519 signature against a raw 32-byte public key. */
export function ed25519Verify(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (signature.length !== 64) return false;
  try {
    return nodeVerify(null, message, publicKeyObject(publicKey), signature);
  } catch {
    return false;
  }
}
