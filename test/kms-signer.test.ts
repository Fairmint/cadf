/** `examples/kms-signer.ts` against a stand-in for KMS that signs as the real one is documented to. */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type KmsClient,
  kmsSigner,
  MAX_MESSAGE_BYTES,
  serveWithKms,
} from "../examples/kms-signer.js";
import {
  ed25519SeedSigner,
  mlDsa65SeedSigner,
  type SignatureAlgorithm,
  verifySignature,
} from "../src/core/index.js";
import { followFeed } from "../src/index.js";
import { fetchAt, testService } from "./helpers/service.js";

const SEED = new Uint8Array(32).fill(5);
const SPKI_PREFIX = {
  ed25519: "302a300506032b6570032100",
  "ml-dsa-65": "308207b2300b0609608648016503040312038207a100",
};

/** Holds one key of `alg`; `tamper` changes what it signs. */
function fakeKms(alg: SignatureAlgorithm, tamper = (message: Uint8Array) => message) {
  const signer = (alg === "ed25519" ? ed25519SeedSigner : mlDsa65SeedSigner)("", SEED);
  const calls: Parameters<KmsClient["sign"]>[0][] = [];
  const kms: KmsClient = {
    getPublicKey: async () => ({
      PublicKey: Buffer.concat([
        Buffer.from(SPKI_PREFIX[alg], "hex"),
        Buffer.from(await signer.publicKey()),
      ]),
    }),
    sign: async (input) => {
      calls.push(input);
      return { Signature: await signer.sign(tamper(input.Message)) };
    },
  };
  return { kms, calls };
}

afterEach(() => vi.restoreAllMocks());

describe("examples/kms-signer.ts", () => {
  it.each([
    ["ed25519", "ED25519_SHA_512"],
    ["ml-dsa-65", "ML_DSA_SHAKE_256"],
  ] as const)("signs with %s through %s", async (alg, algorithm) => {
    const { kms, calls } = fakeKms(alg);
    const signer = await kmsSigner(kms, "alias/feed", "coffee", alg);
    const message = new TextEncoder().encode("an item");
    const signature = await signer.sign(message);
    expect(verifySignature(alg, await signer.publicKey(), message, signature)).toBe(true);
    expect(calls.at(-1)).toEqual({
      KeyId: "alias/feed",
      Message: message,
      MessageType: "RAW",
      SigningAlgorithm: algorithm,
    });
    expect(signer.keyId).toMatch(new RegExp(`^coffee-${alg}-[0-9a-f]{16}$`));
  });

  it("refuses at the start a key that signs a digest, or of another kind", async () => {
    // What ED25519_PH_SHA_512 would do: sign a hash of the message.
    const { kms } = fakeKms("ed25519", (m) => createHash("sha512").update(m).digest());
    await expect(kmsSigner(kms, "k", "coffee", "ed25519")).rejects.toThrow("do not verify");
    await expect(kmsSigner(fakeKms("ed25519").kms, "k", "coffee", "ml-dsa-65")).rejects.toThrow(
      "not an ML-DSA-65",
    );
  });

  it("refuses a message KMS would not take, before it asks", async () => {
    const { kms, calls } = fakeKms("ed25519");
    const signer = await kmsSigner(kms, "k", "coffee", "ed25519");
    await signer.sign(new Uint8Array(MAX_MESSAGE_BYTES));
    const asked = calls.length;
    await expect(signer.sign(new Uint8Array(MAX_MESSAGE_BYTES + 1))).rejects.toThrow("4097 bytes");
    expect(calls).toHaveLength(asked);
  });

  it("starts the service without a seed, and its feed verifies", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { config } = testService();
    const env = {
      CADF_METHODOLOGY: config.methodologyFile,
      CADF_SOURCES: config.sourcesModule,
      CADF_PROFILES: config.profileFiles?.join(","),
      CADF_BASE_URL: "http://feed.test",
      CADF_HOST: "127.0.0.1",
      CADF_PORT: "0",
      CADF_FEED_START: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
      CADF_SETTLE_SECONDS: "0",
    };
    const service = await serveWithKms(fakeKms("ml-dsa-65").kms, "k", "ml-dsa-65", env);
    try {
      await service.sweep();
      const { items } = await followFeed("http://feed.test", {
        fetch: fetchAt(`http://127.0.0.1:${service.port}`),
      }).sync();
      expect(items.map((i) => i.ok)).toEqual([true, true, true]);
      expect(items[0]?.verification.item?.signature?.alg).toBe("ml-dsa-65");
    } finally {
      await service.close();
    }
  });
});
