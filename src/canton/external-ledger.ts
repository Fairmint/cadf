/**
 * The ledger of a publisher that holds its party's key itself, on a participant that someone else runs: an
 * external party in Canton's terms. The participant prepares each transaction, this checks it and signs its
 * hash, and the participant submits it. The key never leaves the publisher.
 */
import { fromBase64, fromHex, HASH_HEX_RE, sha256, toBase64, toHex } from "../core/bytes.js";
import { ed25519Verify, type Signer } from "../core/signing.js";
import { DECLARATION_RELEASES } from "../internal/protocol.js";
import { errorText, isRecord } from "../internal/util.js";
import {
  JsonApiLedgerError,
  type JsonApiLedgerOptions,
  jsonApiLedger,
  jsonApiRequests,
} from "./json-api-ledger.js";
import { type DeclarationLedgerApi, LedgerAnchorError } from "./ledger.js";

/**
 * Signs with the Ed25519 key of a Canton party: `ed25519SeedSigner`, or a key service's. It is not the key
 * that signs the feed's items.
 */
export type PartySigner = Pick<Signer, "alg" | "publicKey" | "sign">;

export interface SynchronizerOptions {
  /**
   * The synchronizer the declarations live on, `<name>::1220...`. A transaction for another one is refused: a
   * party has the same id on every network it was made on with one key, and only this tells them apart.
   */
  synchronizerId: string;
}

export interface ExternalPartyLedgerOptions extends JsonApiLedgerOptions, SynchronizerOptions {
  /** The publisher party, `<name>::<fingerprint of its key>`. */
  party: string;
  signer: PartySigner;
  /** This machine's clock, in milliseconds. Default: the system's. */
  now?: () => number;
}

/** The packages that check and sign for a party: optional peers, which only an external party needs. */
const PEERS = "@fairmint/canton-protocol and @canton-network/core-ledger-proto";

/** `load`, with a missing optional peer named. */
export async function withPeers<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (cause) {
    const code = isRecord(cause) || cause instanceof Error ? Reflect.get(cause, "code") : null;
    if (code !== "ERR_MODULE_NOT_FOUND") throw cause;
    throw new Error(
      `signing for a Canton party needs ${PEERS}: install them next to @fairmint/cadf (${errorText(cause)})`,
      { cause },
    );
  }
}

/** Canton's fingerprint of an Ed25519 key, the part of a party id after `::` (SHA-256 with hash purpose 12). */
export function partyKeyFingerprint(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new Error("a party's Ed25519 public key has 32 bytes");
  return `1220${toHex(sha256(Uint8Array.from([0, 0, 0, 12, ...publicKey])))}`;
}

/** Ten minutes: how long the participant refuses a second submission of a command id. */
const DEDUPLICATION = { DeduplicationDuration: { value: { seconds: 600, nanos: 0 } } };

function textOf(answer: unknown, field: string): string {
  const value = isRecord(answer) ? answer[field] : undefined;
  if (typeof value === "string" && value !== "") return value;
  throw new JsonApiLedgerError(`the participant prepared a transaction without its ${field}`, {
    code: "ledger_answer_invalid",
  });
}

/**
 * The party's signature of `hash`, as the Ledger JSON API takes one. It is verified first: a key service that signs
 * something else is found before the ledger refuses it.
 */
export async function partySignature(signer: PartySigner, publicKey: Uint8Array, hash: Uint8Array) {
  const signature = await signer.sign(hash);
  if (!ed25519Verify(publicKey, hash, signature))
    throw new Error("the party's signer gave a signature that its own public key does not verify");
  return {
    format: "SIGNATURE_FORMAT_RAW",
    signature: toBase64(signature),
    signedBy: partyKeyFingerprint(publicKey),
    signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
  };
}

/** A transaction's hash as the participant states it, hex or base64, in lowercase hex; null when it is none. */
function statedHash(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (HASH_HEX_RE.test(value.toLowerCase())) return value.toLowerCase();
  try {
    return toHex(fromBase64(value));
  } catch {
    return null;
  }
}

/** What the participant says it did must be what was signed. */
function assertExecuted(answer: unknown, hash: string, createdContractId: string | null): void {
  const invalid = (what: string) =>
    new LedgerAnchorError(`the participant answered with ${what}`, {
      code: "ledger_answer_invalid",
    });
  const wrong = (what: string) => invalid(`${what} than the one signed`);
  const transaction = isRecord(answer) ? answer.transaction : undefined;
  if (!isRecord(transaction)) throw invalid("no transaction");
  if (statedHash(transaction.externalTransactionHash) !== hash) throw wrong("another transaction");
  if (createdContractId === null) return;
  // The ledger completes the id by a suffix; what comes before it is fixed by the signed transaction.
  // It creates one contract, so a second one is not part of it, and the anchor could take that one for ours.
  const events = Array.isArray(transaction.events) ? transaction.events : [];
  const created = events.flatMap((e) =>
    isRecord(e) && "CreatedEvent" in e ? [e.CreatedEvent] : [],
  );
  const [event] = created;
  const same =
    created.length === 1 &&
    isRecord(event) &&
    typeof event.contractId === "string" &&
    event.contractId.startsWith(createdContractId);
  if (!same) throw wrong("another declaration");
}

/**
 * A `DeclarationLedgerApi` for `CantonDeclarationLedger` that signs as an external party.
 *
 * Before the key signs, the whole transaction is held to the publisher's own record: the hash is recomputed,
 * the one action must be the one asked for, on the pinned `cadf-declaration` release, and the declaration it
 * creates must be the publisher's in every field. Anything else throws a {@link SigningRefusedError}, and nothing
 * is signed.
 *
 * A signed transaction stays valid for about a day, and every attempt signs a new one: what bounds the time and
 * the command id's use is not part of the hash. So an attempt that the participant reported as failed can still
 * reach the ledger, also beside a later attempt of the same command.
 *
 * What it cannot check: the participant that hosts the party can delay or drop a transaction, and a participant
 * that runs altered software could act for the party by itself, when it is the only one that hosts it. The items
 * of the feed are signed with another key, so a declaration made that way matches no item.
 *
 * It needs the Ledger JSON API's reads and two of its writes, `/v2/interactive-submission/prepare` and
 * `/v2/interactive-submission/executeAndWaitForTransaction`. Rejects when the key is not the party's.
 */
export async function externalPartyLedger(
  options: ExternalPartyLedgerOptions,
): Promise<DeclarationLedgerApi> {
  const { party, signer, synchronizerId, userId } = options;
  const { checkPreparedTransaction, HASHING_SCHEME } = await withPeers(
    () => import("./prepared-transaction.js"),
  );
  const now = options.now ?? Date.now;
  if (signer.alg !== "ed25519") throw new Error("a Canton party signs with an Ed25519 key");
  const publicKey = await signer.publicKey();
  const fingerprint = partyKeyFingerprint(publicKey);
  if (party.slice(party.lastIndexOf("::") + 2) !== fingerprint)
    throw new Error(`the key's fingerprint is ${fingerprint}, so it is not the key of ${party}`);
  const { call } = jsonApiRequests(options);
  const user = userId ? { userId } : {};

  return {
    ...jsonApiLedger(options),

    async submitAndWaitForTransaction({ transactionFormat, submissionId, ...commands }, effect) {
      const [command, ...others] = commands.commands;
      const [packageId, ...otherPackages] = commands.packageIdSelectionPreference;
      const { actAs, commandId } = commands;
      const refused = (why: string) => new LedgerAnchorError(`command ${commandId}: ${why}`);
      if (!effect) throw refused("a signer needs to know what the command must do");
      if (!command || others.length > 0) throw refused("a signer signs one command at a time");
      if (actAs.length !== 1 || actAs[0] !== party) throw refused(`the signer acts as ${party}`);
      if (otherPackages.length > 0 || !DECLARATION_RELEASES.some((r) => r.packageId === packageId))
        throw refused("the package is no known release of cadf-declaration");

      const answer = await call("/v2/interactive-submission/prepare", {
        ...commands,
        ...user,
        synchronizerId,
        hashingSchemeVersion: HASHING_SCHEME,
        verboseHashing: false,
      });
      const preparedTransaction = textOf(answer, "preparedTransaction");
      const { hash, createdContractId } = await checkPreparedTransaction(
        {
          preparedTransaction,
          preparedTransactionHash: textOf(answer, "preparedTransactionHash"),
        },
        {
          party,
          commandId,
          synchronizerId,
          packageId: packageId as string,
          command,
          creates: effect.creates,
          now: now(),
        },
      );
      const signature = await partySignature(signer, publicKey, fromHex(hash));
      const executed = await call("/v2/interactive-submission/executeAndWaitForTransaction", {
        preparedTransaction,
        hashingSchemeVersion: HASHING_SCHEME,
        submissionId,
        ...user,
        deduplicationPeriod: DEDUPLICATION,
        partySignatures: {
          signatures: [{ party, signatures: [signature] }],
        },
        transactionFormat,
      });
      assertExecuted(executed, hash, createdContractId);
      return executed;
    },
  };
}
