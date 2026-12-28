import type { Signer } from "../../src/core/index.js";

/** Whether `message` is the trial signature a publisher makes before it writes to the ledger. */
export function isTrial(message: Uint8Array): boolean {
  return new TextDecoder().decode(message).includes(`"contract_id":"${"0".repeat(138)}"`);
}

/** `inner` as it is when it stops signing between the trial and the snapshot's own items. */
export function downOnceAnchored(inner: Signer): Signer {
  return {
    keyId: inner.keyId,
    alg: inner.alg,
    publicKey: () => inner.publicKey(),
    sign: (message) =>
      isTrial(message) ? inner.sign(message) : Promise.reject(new Error("the KMS is down")),
  };
}
