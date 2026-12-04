/**
 * The platform's native, synchronous crypto, when it has one: Node.js's
 * `node:crypto` reached through `process.getBuiltinModule` (Node.js 22.3+),
 * never through an import, so `core` still bundles and runs in a browser.
 * Absent it (browsers, workers, older runtimes), `bytes.ts` and `signing.ts`
 * use `@noble`. Both paths give byte-identical hashes, public keys and
 * signatures; native SHA-256 and Ed25519 are many times faster, which matters
 * to publishers hashing and signing every item.
 *
 * A module is used only if it passes a known-answer test once, when it is
 * resolved: some runtimes expose `node:crypto` but refuse Ed25519 or throw
 * "not implemented" (Node.js in FIPS mode on an OpenSSL 3.0/3.1 provider,
 * Cloudflare workerd's `nodejs_compat`, partial shims). Those get `@noble`.
 *
 * Only the few members used are typed here, so `core` needs no Node.js types.
 */

/** The subset of `node:crypto` that `core` calls. */
export interface NativeCrypto {
  createHash(algorithm: "sha256"): {
    update(data: Uint8Array): unknown;
    digest(): Uint8Array;
  };
  createPrivateKey(key: { key: Uint8Array; format: "der"; type: "pkcs8" }): NativeKey;
  createPublicKey(key: NativeKey | { key: Uint8Array; format: "der"; type: "spki" }): NativeKey;
  sign(algorithm: null, data: Uint8Array, key: NativeKey): Uint8Array;
  verify(algorithm: null, data: Uint8Array, key: NativeKey, signature: Uint8Array): boolean;
}

/** A `node:crypto` `KeyObject`, opaque except for its DER export. */
export interface NativeKey {
  export(options: { format: "der"; type: "spki" }): Uint8Array;
}

/** DER prefix of an Ed25519 PKCS #8 private key (RFC 8410): 16 bytes, then the 32-byte seed. */
export const PKCS8_ED25519_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

/** DER prefix of an Ed25519 SubjectPublicKeyInfo (RFC 8410): 12 bytes, then the 32-byte key. */
const SPKI_PREFIX_LENGTH = 12;

const hex = (h: string): Uint8Array =>
  Uint8Array.from(h.match(/../g) ?? [], (b) => Number.parseInt(b, 16));

// RFC 8032 section 7.1, TEST 1 (empty message), and SHA-256("abc") (FIPS 180-2).
const KAT_SEED = hex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
const KAT_PUBLIC = hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
const KAT_SIGNATURE = hex(
  "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
);
const KAT_SHA256_ABC = hex("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** True when the module hashes, derives, signs and verifies the known answers. Throws are false. */
function passesKnownAnswers(mod: NativeCrypto): boolean {
  try {
    const h = mod.createHash("sha256");
    h.update(new TextEncoder().encode("abc"));
    if (!equal(new Uint8Array(h.digest()), KAT_SHA256_ABC)) return false;
    const der = new Uint8Array(PKCS8_ED25519_PREFIX.length + KAT_SEED.length);
    der.set(PKCS8_ED25519_PREFIX);
    der.set(KAT_SEED, PKCS8_ED25519_PREFIX.length);
    const key = mod.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    const spki = new Uint8Array(mod.createPublicKey(key).export({ format: "der", type: "spki" }));
    if (!equal(spki.subarray(SPKI_PREFIX_LENGTH), KAT_PUBLIC)) return false;
    const message = new Uint8Array(0);
    if (!equal(new Uint8Array(mod.sign(null, message, key)), KAT_SIGNATURE)) return false;
    const pub = mod.createPublicKey({ key: spki, format: "der", type: "spki" });
    return mod.verify(null, message, pub, KAT_SIGNATURE) === true;
  } catch {
    return false;
  }
}

type BuiltinLoader = { getBuiltinModule?: (id: string) => unknown };

let resolved = false;
let native: NativeCrypto | undefined;
let disabled = false;

function load(): NativeCrypto | undefined {
  try {
    const proc = (globalThis as { process?: BuiltinLoader }).process;
    const mod = proc?.getBuiltinModule?.("node:crypto") as Partial<NativeCrypto> | undefined;
    if (
      mod &&
      typeof mod.createHash === "function" &&
      typeof mod.createPrivateKey === "function" &&
      typeof mod.createPublicKey === "function" &&
      typeof mod.sign === "function" &&
      typeof mod.verify === "function" &&
      passesKnownAnswers(mod as NativeCrypto)
    ) {
      return mod as NativeCrypto;
    }
  } catch {
    // No usable native crypto: fall back to @noble.
  }
  return undefined;
}

/**
 * The native crypto module, resolved once on first use and only if it passes
 * the known-answer test, or undefined.
 */
export function nativeCrypto(): NativeCrypto | undefined {
  if (disabled) return undefined;
  if (!resolved) {
    native = load();
    resolved = true;
  }
  return native;
}

/**
 * Forces the `@noble` path (true) or restores native selection (false), so
 * tests can compare both paths on one runtime. Not exported from the package.
 */
export function forceNobleCryptoForTests(force: boolean): void {
  disabled = force;
}

/** Forgets the resolved module, so a test can resolve it again under a stub. Not exported from the package. */
export function resetNativeCryptoForTests(): void {
  resolved = false;
  native = undefined;
}
