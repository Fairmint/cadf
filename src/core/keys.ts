/**
 * Signing key ids and public key encodings (SPEC.md 7, "Key ids").
 */
import { ALGORITHM_SIZES, type SignatureAlgorithm } from "./algorithms.js";
import { sha256Hex } from "./bytes.js";

/** DER prefix of an Ed25519 SubjectPublicKeyInfo (RFC 8410): 12 bytes, then the 32-byte key. */
export const SPKI_ED25519_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

/** DER prefix of an ML-DSA-65 SubjectPublicKeyInfo (RFC 9881): 22 bytes, then the 1952-byte key. */
export const SPKI_ML_DSA_65_PREFIX = Uint8Array.from([
  0x30, 0x82, 0x07, 0xb2, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03,
  0x12, 0x03, 0x82, 0x07, 0xa1, 0x00,
]);

function rawFromSpki(der: Uint8Array, prefix: Uint8Array, size: number): Uint8Array | null {
  if (der.length !== prefix.length + size || !prefix.every((b, i) => der[i] === b)) return null;
  return der.slice(prefix.length);
}

/**
 * The raw 32-byte public key from a DER Ed25519 SubjectPublicKeyInfo, the
 * form key services (for example a KMS `GetPublicKey`) return. Throws on
 * anything else.
 */
export function ed25519RawFromSpki(der: Uint8Array): Uint8Array {
  const raw = rawFromSpki(der, SPKI_ED25519_PREFIX, ALGORITHM_SIZES.ed25519.publicKey);
  if (!raw) throw new Error("the public key is not an Ed25519 SubjectPublicKeyInfo");
  return raw;
}

/** The raw 1952-byte public key from a DER ML-DSA-65 SubjectPublicKeyInfo. Throws on anything else. */
export function mlDsa65RawFromSpki(der: Uint8Array): Uint8Array {
  const raw = rawFromSpki(der, SPKI_ML_DSA_65_PREFIX, ALGORITHM_SIZES["ml-dsa-65"].publicKey);
  if (!raw) throw new Error("the public key is not an ML-DSA-65 SubjectPublicKeyInfo");
  return raw;
}

/**
 * The key id convention (SPEC.md 7): the feed id, the algorithm, and the first
 * 16 hex characters of the SHA-256 of the raw public key, joined by `-`. It
 * is public, changes on rotation by construction, and never names where the
 * private key is held. Throws when the key is not of `alg`'s size, so an id
 * never names the wrong algorithm.
 */
export function signingKeyIdFor(
  feedId: string,
  publicKey: Uint8Array,
  alg: SignatureAlgorithm = "ed25519",
): string {
  const size = ALGORITHM_SIZES[alg].publicKey;
  if (publicKey.length !== size) {
    throw new Error(`an ${alg} public key is ${size} bytes, got ${publicKey.length}`);
  }
  return `${feedId}-${alg}-${sha256Hex(publicKey).slice(0, 16)}`;
}
