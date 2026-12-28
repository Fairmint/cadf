/** Why the publisher's key did not sign (`externalPartyLedger`). */
export type SigningRefusalCode =
  /** The participant's hash is not the hash of its transaction. */
  | "hash"
  /** The bytes are no transaction this version can read in full. */
  | "undecodable"
  /** Another party, command, synchronizer or time than the one asked for. */
  | "metadata"
  /** Not exactly the actions the command makes. */
  | "nodes"
  /** A package or template other than the pinned `cadf-declaration` release. */
  | "package"
  | "contract"
  | "parties"
  /** Another declaration, or another choice argument, than the publisher's. */
  | "arguments"
  /** The declaration it consumes is not the one the publisher recorded. */
  | "consumed";

/**
 * The participant prepared a transaction that is not what the publisher asked for, so nothing was signed or
 * submitted. It is never a passing fault: the participant, or what stands in front of it, runs something else than
 * expected. `reason` says what differs.
 */
export class SigningRefusedError extends Error {
  readonly code = "ledger_answer_invalid" as const;

  constructor(
    readonly reason: SigningRefusalCode,
    detail: string,
  ) {
    super(`refused to sign (${reason}): ${detail}`);
    this.name = "SigningRefusedError";
  }
}
