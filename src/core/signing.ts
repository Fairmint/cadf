/**
 * Item signing and verification (SPEC.md 7), in two algorithms.
 *
 * Ed25519 (RFC 8032): through the platform's native crypto where it has one
 * (Node.js, see `native.ts`) and `@noble/curves` otherwise, so signing and
 * verifying give the same bytes and answers in Node.js and in a browser.
 *
 * ML-DSA-65 (FIPS 204): pure ML-DSA with an empty context string, through
 * `@noble/post-quantum` everywhere. Node.js offers it natively only from 24.6
 * on OpenSSL 3.5, and one implementation keeps every runtime's answer the same.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ALGORITHM_SIZES, type SignatureAlgorithm } from "./algorithms.js";
import { concatBytes } from "./bytes.js";
import { SPKI_ED25519_PREFIX } from "./keys.js";
import { type NativeCrypto, type NativeKey, nativeCrypto, PKCS8_ED25519_PREFIX } from "./native.js";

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
 * Signs bytes with the key `keyId` names. Backed by a local key in tests and by a
 * key service (for example KMS) in production; the private key never has to
 * leave the service.
 */
export interface Signer {
  readonly keyId: string;
  readonly alg: SignatureAlgorithm;
  /** Returns the raw signature of `message`: 64 bytes for `ed25519`, 3309 for `ml-dsa-65`. */
  sign(message: Uint8Array): Promise<Uint8Array>;
  /** Returns the raw public key: 32 bytes for `ed25519`, 1952 for `ml-dsa-65`. */
  publicKey(): Promise<Uint8Array>;
}

function checkSeed(seed: Uint8Array, name = "Ed25519"): void {
  if (seed.length !== 32) throw new Error(`${name} seed must be 32 bytes`);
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

/** Raw 1952-byte public key for an ML-DSA-65 seed (FIPS 204's 32-byte `xi`). */
export function mlDsa65PublicKeyFromSeed(seed: Uint8Array): Uint8Array {
  checkSeed(seed, "ML-DSA-65");
  return ml_dsa65.keygen(seed).publicKey;
}

/**
 * A local ML-DSA-65 signer from a 32-byte seed, for tests, vectors and
 * self-hosted publishers. Signing is hedged, as FIPS 204 recommends: two
 * signatures of one message differ and both verify. `deterministic` signs
 * without the randomness, for reproducible vectors.
 */
export function mlDsa65SeedSigner(
  keyId: string,
  seed: Uint8Array,
  options: { deterministic?: boolean } = {},
): Signer {
  checkSeed(seed, "ML-DSA-65");
  const { publicKey, secretKey } = ml_dsa65.keygen(seed);
  const signOptions = options.deterministic === true ? { extraEntropy: false as const } : {};
  return {
    keyId,
    alg: "ml-dsa-65",
    sign: async (message) => ml_dsa65.sign(message, secretKey, signOptions),
    publicKey: async () => Uint8Array.from(publicKey),
  };
}

/** Verifies a pure ML-DSA-65 signature (empty context) against a raw 1952-byte public key. */
export function mlDsa65Verify(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  const size = ALGORITHM_SIZES["ml-dsa-65"];
  if (publicKey.length !== size.publicKey || signature.length !== size.signature) return false;
  try {
    return ml_dsa65.verify(signature, message, publicKey);
  } catch {
    return false;
  }
}

/** Verifies `signature` over `message` under the algorithm `alg` names. */
export function verifySignature(
  alg: SignatureAlgorithm,
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  switch (alg) {
    case "ed25519":
      return ed25519Verify(publicKey, message, signature);
    case "ml-dsa-65":
      return mlDsa65Verify(publicKey, message, signature);
    default:
      return false;
  }
}
