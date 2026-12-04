/**
 * Ed25519 (RFC 8032). Through the platform's native crypto where it has one
 * (Node.js, see `native.ts`) and `@noble/curves` otherwise, so signing and
 * verifying give the same bytes and answers in Node.js and in a browser.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { concatBytes } from "./bytes.js";
import { SPKI_ED25519_PREFIX } from "./keys.js";
import { type NativeCrypto, type NativeKey, nativeCrypto } from "./native.js";

/** DER prefix of an Ed25519 PKCS #8 private key (RFC 8410): 16 bytes, then the 32-byte seed. */
const PKCS8_ED25519_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

function nativePrivateKey(native: NativeCrypto, seed: Uint8Array): NativeKey {
  return native.createPrivateKey({
    key: concatBytes(PKCS8_ED25519_PREFIX, seed),
    format: "der",
    type: "pkcs8",
  });
}

function nativeRawPublicKey(native: NativeCrypto, key: NativeKey): Uint8Array {
  const der = native.createPublicKey(key).export({ format: "der", type: "spki" });
  return new Uint8Array(der.subarray(SPKI_ED25519_PREFIX.length));
}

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
  const native = nativeCrypto();
  if (native) return nativeRawPublicKey(native, nativePrivateKey(native, seed));
  return ed25519.getPublicKey(seed);
}

/** A local signer from a 32-byte seed. For tests, vectors and self-hosted publishers. */
export function ed25519SeedSigner(keyId: string, seed: Uint8Array): Signer {
  checkSeed(seed);
  const secret = Uint8Array.from(seed);
  const pub = ed25519PublicKeyFromSeed(secret);
  let nativeKey: NativeKey | undefined;
  return {
    keyId,
    alg: "ed25519",
    sign: async (message) => {
      const native = nativeCrypto();
      if (!native) return ed25519.sign(message, secret);
      nativeKey ??= nativePrivateKey(native, secret);
      return new Uint8Array(native.sign(null, message, nativeKey));
    },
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
  const native = nativeCrypto();
  if (native && nativeVerify(native, publicKey, message, signature)) return true;
  // A native "no" is confirmed here: native verification (OpenSSL) is
  // cofactorless, @noble's strict mode is cofactored, and they can differ on
  // adversarial mixed-order points. Valid signatures never take this path.
  try {
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}

/**
 * A native "yes" that @noble's strict verification also gives. OpenSSL
 * checks s < L, recomputes R and compares its canonical encoding (so R is
 * canonical), and checks the cofactorless equation, which implies the
 * cofactored one. What it may skip is checked here with @noble's own strict
 * point decoding: A canonical (y < p, no negative zero x) and not of small
 * order.
 */
function nativeVerify(
  native: NativeCrypto,
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  try {
    const key = native.createPublicKey({
      key: concatBytes(SPKI_ED25519_PREFIX, publicKey),
      format: "der",
      type: "spki",
    });
    if (!native.verify(null, message, key, signature)) return false;
    return !ed25519.Point.fromBytes(publicKey, false).isSmallOrder();
  } catch {
    return false;
  }
}
