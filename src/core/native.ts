/**
 * The platform's native, synchronous crypto, when it has one: Node.js's
 * `node:crypto` reached through `process.getBuiltinModule` (Node.js 22.3+),
 * never through an import, so `core` still bundles and runs in a browser.
 * Absent it (browsers, workers, older runtimes), `bytes.ts` and `signing.ts`
 * use `@noble`. Both paths give byte-identical hashes, public keys and
 * signatures; native SHA-256 and Ed25519 are many times faster, which matters
 * to publishers hashing and signing every item.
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
      typeof mod.verify === "function"
    ) {
      return mod as NativeCrypto;
    }
  } catch {
    // No usable native crypto: fall back to @noble.
  }
  return undefined;
}

/** The native crypto module, resolved once on first use, or undefined. */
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
