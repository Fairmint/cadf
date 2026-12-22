/**
 * The publisher a reader expects. A discovery document names its publisher
 * and network itself, so a host that swaps them (or is taken over) is only
 * noticed by a reader that knows what they should be.
 */
import type { DiscoveryDocument } from "../core/types.js";

/** What the discovery document must name; a member left out is not checked. */
export interface ExpectedPublisher {
  /** The publisher's Canton party id, from a source other than its host. */
  readonly partyId?: string;
  /** The Canton network, as discovery's `network` names it. */
  readonly network?: string;
}

/** What is not as expected in `document`, one text each. */
export function expectedPublisherErrors(
  expected: ExpectedPublisher,
  document: Pick<DiscoveryDocument, "publisher" | "network">,
): string[] {
  const errors: string[] = [];
  const { partyId, network } = expected;
  if (partyId !== undefined && document.publisher.party_id !== partyId)
    errors.push(`discovery names publisher ${document.publisher.party_id}, expected ${partyId}`);
  if (network !== undefined && document.network !== network)
    errors.push(`discovery names network ${document.network}, expected ${network}`);
  return errors;
}
