/**
 * Byte helpers. Portable: SHA-256 is the platform's native crypto where it
 * has one (Node.js, see `native.ts`) and `@noble/hashes` otherwise,
 * randomness is the Web Crypto `getRandomValues` of the platform (Node.js
 * 22+, browsers, workers), and nothing here imports a Node.js built-in, so
 * `core` runs in a browser.
 */
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { nativeCrypto } from "./native.js";

const HEX_RE = /^(?:[0-9a-f]{2})*$/;
/** 32 bytes as 64 lowercase hex characters: every CADF hash and salt. */
export const HASH_HEX_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** Decodes lowercase hex. Uppercase or odd-length input is rejected. */
export function fromHex(hex: string): Uint8Array {
  if (!HEX_RE.test(hex)) throw new Error("expected lowercase hex with an even length");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += BASE64_ALPHABET[(n >> 18) & 63];
    out += BASE64_ALPHABET[(n >> 12) & 63];
    out += b === undefined ? "=" : BASE64_ALPHABET[(n >> 6) & 63];
    out += c === undefined ? "=" : BASE64_ALPHABET[n & 63];
  }
  return out;
}

/**
 * Decodes standard base64 with padding; rejects any other alphabet or form,
 * and any encoding that is not the canonical one for its bytes (RFC 4648
 * section 3.5: the unused bits of the last character are zero). Otherwise
 * `...BA==` and `...BB==` would decode to the same signature, and anyone
 * could make a second copy of a signed item that still verifies.
 */
export function fromBase64(text: string): Uint8Array {
  if (!BASE64_RE.test(text)) throw new Error("expected standard padded base64");
  const pad = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    let n = 0;
    for (let j = 0; j < 4; j++) {
      const ch = text[i + j] ?? "=";
      n = (n << 6) | (ch === "=" ? 0 : BASE64_ALPHABET.indexOf(ch));
    }
    if (o < out.length) out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  if (toBase64(out) !== text)
    throw new Error("non-canonical base64: the padding bits must be zero");
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function sha256(...parts: Uint8Array[]): Uint8Array {
  const native = nativeCrypto();
  if (native) {
    const h = native.createHash("sha256");
    for (const p of parts) h.update(p);
    // A plain Uint8Array copy, not the platform's Buffer subclass.
    return new Uint8Array(h.digest());
  }
  const h = nobleSha256.create();
  for (const p of parts) h.update(p);
  return h.digest();
}

export function sha256Hex(...parts: Uint8Array[]): string {
  return toHex(sha256(...parts));
}

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** `n` fresh bytes from the platform CSPRNG (`crypto.getRandomValues`). */
export function randomBytes(n: number): Uint8Array {
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== "function") {
    throw new Error("no Web Crypto getRandomValues on this platform");
  }
  return c.getRandomValues(new Uint8Array(n));
}

/** 32 fresh random bytes from the platform CSPRNG, as lowercase hex. */
export function randomSaltHex(): string {
  return toHex(randomBytes(32));
}
