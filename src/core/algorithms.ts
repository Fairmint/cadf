/**
 * The signature algorithms of SPEC.md 7: `ed25519` (RFC 8032) and
 * `ml-dsa-65` (FIPS 204, post-quantum), with their raw key and signature
 * sizes. A key or signature is always read together with the `alg` that names
 * it, and one of the wrong size is refused before any arithmetic.
 */

/** Every `alg` value the spec defines, in the order it defines them. */
export const SIGNATURE_ALGORITHMS = ["ed25519", "ml-dsa-65"] as const;

/** The `alg` of an item signature or a published signing key. */
export type SignatureAlgorithm = (typeof SIGNATURE_ALGORITHMS)[number];

/** Raw byte lengths by algorithm: RFC 8032 section 5.1, FIPS 204 table 2. */
export const ALGORITHM_SIZES: Readonly<
  Record<SignatureAlgorithm, { readonly publicKey: number; readonly signature: number }>
> = {
  ed25519: { publicKey: 32, signature: 64 },
  "ml-dsa-65": { publicKey: 1952, signature: 3309 },
};

/** True for an `alg` this library implements; anything else fails verification. */
export function isSignatureAlgorithm(value: unknown): value is SignatureAlgorithm {
  return (SIGNATURE_ALGORITHMS as readonly unknown[]).includes(value);
}
