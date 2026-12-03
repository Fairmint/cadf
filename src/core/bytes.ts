import { createHash, randomBytes } from "node:crypto";

const HEX_RE = /^(?:[0-9a-f]{2})*$/;
/** 32 bytes as 64 lowercase hex characters: every CADF hash and salt. */
export const HASH_HEX_RE = /^[0-9a-f]{64}$/;

export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** Decodes lowercase hex. Uppercase or odd-length input is rejected. */
export function fromHex(hex: string): Uint8Array {
  if (!HEX_RE.test(hex)) throw new Error("expected lowercase hex with an even length");
  return new Uint8Array(Buffer.from(hex, "hex"));
}

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/** Decodes standard base64 with padding; rejects any other alphabet or form. */
export function fromBase64(text: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
    throw new Error("expected standard padded base64");
  }
  return new Uint8Array(Buffer.from(text, "base64"));
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts));
}

export function sha256(...parts: Uint8Array[]): Uint8Array {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
}

export function sha256Hex(...parts: Uint8Array[]): string {
  return toHex(sha256(...parts));
}

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** 32 fresh random bytes from the platform CSPRNG, as lowercase hex. */
export function randomSaltHex(): string {
  return toHex(new Uint8Array(randomBytes(32)));
}
