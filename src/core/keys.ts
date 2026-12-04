/**
 * Signing key ids and public key encodings (SPEC.md 7, "Key ids").
 */
import { sha256Hex } from "./bytes.js";

/** DER prefix of an Ed25519 SubjectPublicKeyInfo (RFC 8410): 12 bytes, then the 32-byte key. */
export const SPKI_ED25519_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

/**
 * The raw 32-byte public key from a DER Ed25519 SubjectPublicKeyInfo, the
 * form key services (for example a KMS `GetPublicKey`) return. Throws on
 * anything else.
 */
export function ed25519RawFromSpki(der: Uint8Array): Uint8Array {
  if (
    der.length !== SPKI_ED25519_PREFIX.length + 32 ||
    !SPKI_ED25519_PREFIX.every((b, i) => der[i] === b)
  ) {
    throw new Error("the public key is not an Ed25519 SubjectPublicKeyInfo");
  }
  return der.slice(SPKI_ED25519_PREFIX.length);
}

/**
 * The key id convention (SPEC.md 7): the feed id, `-ed25519-`, and the first
 * 16 hex characters of the SHA-256 of the raw 32-byte public key. It is
 * public, changes on rotation by construction, and never names where the
 * private key is held.
 */
export function signingKeyIdFor(feedId: string, publicKey: Uint8Array): string {
  return `${feedId}-ed25519-${sha256Hex(publicKey).slice(0, 16)}`;
}
