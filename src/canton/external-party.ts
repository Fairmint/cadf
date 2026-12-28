/** Creates an external party: a Canton party whose key the publisher holds, on a participant someone else runs. */
import { concatBytes, fromHex, toBase64 } from "../core/bytes.js";
import { SPKI_ED25519_PREFIX } from "../core/keys.js";
import { isRecord } from "../internal/util.js";
import {
  type PartySigner,
  partyKeyFingerprint,
  partySignature,
  type SynchronizerOptions,
  withPeers,
} from "./external-ledger.js";
import {
  JsonApiLedgerError,
  type JsonApiLedgerOptions,
  jsonApiRequests,
} from "./json-api-ledger.js";

export interface CreateExternalPartyOptions
  extends Pick<JsonApiLedgerOptions, "url" | "token" | "userId" | "fetchImpl" | "timeoutMs">,
    SynchronizerOptions {
  /** The first part of the party id: letters, digits, `-` and `_`. */
  name: string;
  signer: PartySigner;
  /** The id of the participant that is to host the party, `<name>::1220...`, from whoever runs it. */
  participantId: string;
  /** The identity provider the caller's user belongs to, when it is not the participant's default one. */
  identityProviderId?: string;
}

/** The party `name` makes with this key, `<name>::<fingerprint>`: the same on every network. */
export function externalPartyId(name: string, publicKey: Uint8Array): string {
  if (!/^[A-Za-z0-9_-]{1,185}$/.test(name))
    throw new Error("a party's name is 1 to 185 letters, digits, - or _");
  return `${name}::${partyKeyFingerprint(publicKey)}`;
}

/**
 * Creates the party on the participant and returns its id. The participant states what it is about to register;
 * before the key signs, that must be this party, with this key alone, hosted by `participantId` alone, which
 * confirms its transactions but cannot submit for it.
 *
 * `userId` names the participant user that gets the right to act as the party; without it, whoever runs the
 * participant grants that right.
 *
 * It needs `/v2/parties/external/generate-topology` and `/v2/parties/external/allocate` of the Ledger JSON API.
 */
export async function createExternalParty(options: CreateExternalPartyOptions): Promise<string> {
  const { name, signer, synchronizerId, participantId, userId } = options;
  const { verifyPartyOnboardingTopology } = await withPeers(
    () => import("./prepared-transaction.js"),
  );
  if (signer.alg !== "ed25519") throw new Error("a Canton party signs with an Ed25519 key");
  const publicKey = await signer.publicKey();
  const partyId = externalPartyId(name, publicKey);
  const { call } = jsonApiRequests(options);

  const topology = await call("/v2/parties/external/generate-topology", {
    synchronizer: synchronizerId,
    partyHint: name,
    publicKey: {
      format: "CRYPTO_KEY_FORMAT_DER_X509_SUBJECT_PUBLIC_KEY_INFO",
      keyData: toBase64(concatBytes(SPKI_ED25519_PREFIX, publicKey)),
      keySpec: "SIGNING_KEY_SPEC_EC_CURVE25519",
    },
  });
  const { topologyTransactions, multiHash } = isRecord(topology) ? topology : {};
  const transactions = Array.isArray(topologyTransactions) ? topologyTransactions : [];
  if (typeof multiHash !== "string" || !transactions.every((t) => typeof t === "string"))
    throw new JsonApiLedgerError("the participant gave no topology for the party", {
      code: "ledger_answer_invalid",
    });
  const verified = verifyPartyOnboardingTopology({
    transactions,
    multiHash,
    expected: {
      partyId,
      publicKey,
      threshold: 1,
      participants: [{ participantUid: participantId, permission: "CONFIRMATION" }],
      keyUsages: ["NAMESPACE", "PROTOCOL", "PROOF_OF_OWNERSHIP"],
    },
  });

  const allocated = await call("/v2/parties/external/allocate", {
    synchronizer: synchronizerId,
    identityProviderId: options.identityProviderId ?? "",
    ...(userId ? { userId } : {}),
    onboardingTransactions: transactions.map((transaction) => ({ transaction })),
    multiHashSignatures: [await partySignature(signer, publicKey, fromHex(verified.multiHash))],
  });
  if (!isRecord(allocated) || allocated.partyId !== partyId)
    throw new JsonApiLedgerError("the participant did not answer with the party it was given", {
      code: "ledger_answer_invalid",
    });
  return partyId;
}
