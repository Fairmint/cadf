/**
 * A `Signer` whose private key never leaves a key service, here AWS KMS, and
 * the reference service started with it. Tested with a stand-in client only,
 * NOT against a live KMS: try it with your key before the feed goes live.
 *
 *     npm install @fairmint/cadf @aws-sdk/client-kms
 *
 *     import { KMS } from "@aws-sdk/client-kms";
 *     await serveWithKms(new KMS({}), "alias/cadf-coffee", "ml-dsa-65");
 *
 * Create the key with the spec `ML_DSA_65` (post-quantum, for a new feed) or
 * `ECC_NIST_EDWARDS25519`, and the usage `SIGN_VERIFY`. The service needs
 * `kms:GetPublicKey` and `kms:Sign` on it, and nothing else.
 */
import { readFileSync } from "node:fs";
import {
  ALGORITHM_SIZES,
  ed25519RawFromSpki,
  mlDsa65RawFromSpki,
  type SignatureAlgorithm,
  type Signer,
  signingKeyIdFor,
  verifySignature,
} from "@fairmint/cadf/core";
import { parseMethodology } from "@fairmint/cadf/publisher";
import { type RunningService, serviceConfigFromEnv, startService } from "@fairmint/cadf/service";

/**
 * The KMS algorithm for each CADF one. Not `ED25519_PH_SHA_512`: it hashes the
 * message first, which is another signature scheme (Ed25519ph), and every
 * reader would refuse its signatures.
 */
const SIGNING_ALGORITHMS = {
  ed25519: "ED25519_SHA_512",
  "ml-dsa-65": "ML_DSA_SHAKE_256",
} as const;

/** The part of the `KMS` class of `@aws-sdk/client-kms` this needs. */
export interface KmsClient {
  getPublicKey(input: { KeyId: string }): Promise<{ PublicKey?: Uint8Array | undefined }>;
  sign(input: {
    KeyId: string;
    Message: Uint8Array;
    /** `RAW`: KMS is given the message itself, not a digest of it. */
    MessageType: "RAW";
    SigningAlgorithm: (typeof SIGNING_ALGORITHMS)[SignatureAlgorithm];
  }): Promise<{ Signature?: Uint8Array | undefined }>;
}

/** The longest message KMS signs as `RAW`. A signed item is usually about 1,500 bytes. */
export const MAX_MESSAGE_BYTES = 4096;

/**
 * Reads the public key, and signs one message to check it, so that a wrong
 * key spec, algorithm or permission stops the start and not a snapshot that
 * is anchored already.
 */
export async function kmsSigner(
  kms: KmsClient,
  kmsKeyId: string,
  feedId: string,
  alg: SignatureAlgorithm,
): Promise<Signer> {
  const { PublicKey } = await kms.getPublicKey({ KeyId: kmsKeyId });
  if (!PublicKey) throw new Error("KMS returned no public key");
  const publicKey = (alg === "ml-dsa-65" ? mlDsa65RawFromSpki : ed25519RawFromSpki)(PublicKey);
  const signer: Signer = {
    // Named after the public key. It never says where the private key is.
    keyId: signingKeyIdFor(feedId, publicKey, alg),
    alg,
    publicKey: async () => publicKey,
    async sign(message) {
      if (message.length > MAX_MESSAGE_BYTES)
        throw new Error(
          `an item is ${message.length} bytes to sign, and KMS signs ${MAX_MESSAGE_BYTES} at most: shorten the base URL or the item's dimensions`,
        );
      const { Signature } = await kms.sign({
        KeyId: kmsKeyId,
        Message: message,
        MessageType: "RAW",
        SigningAlgorithm: SIGNING_ALGORITHMS[alg],
      });
      const size = ALGORITHM_SIZES[alg].signature;
      if (Signature?.length !== size)
        throw new Error(`KMS returned ${Signature?.length ?? 0} bytes, not an ${alg} signature`);
      return Signature;
    },
  };
  const probe = new TextEncoder().encode("cadf kms signer check");
  if (!verifySignature(alg, publicKey, probe, await signer.sign(probe)))
    throw new Error(`the signatures of KMS key ${kmsKeyId} do not verify as ${alg}`);
  return signer;
}

/** `cadf serve` with the key in KMS: the same `CADF_*` variables, and no `CADF_SIGNING_SEED`. */
export async function serveWithKms(
  kms: KmsClient,
  kmsKeyId: string,
  alg: SignatureAlgorithm,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RunningService> {
  const config = serviceConfigFromEnv(env, { signer: true });
  const { feed_id } = parseMethodology(readFileSync(config.methodologyFile, "utf8"));
  const service = await startService(config, {
    env,
    log: jsonLog,
    signer: await kmsSigner(kms, kmsKeyId, feed_id, alg),
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => void service.close());
  return service;
}

const line =
  (level: string) =>
  (message: string, data: Record<string, unknown> = {}): void =>
    console.log(JSON.stringify({ level, message, ...data }));
const jsonLog = { info: line("info"), warn: line("warn"), error: line("error") };
