/**
 * Reading a Canton Ledger JSON API error: its code, and whether a refused
 * disclosure check is the contract's doing, the checker's setup, or a
 * package a participant has not vetted.
 */
import { isRecord } from "../internal/util.js";

/**
 * Canton error codes (3.4) with which a participant refuses a disclosure
 * check because of the contract or what the feed serves for it: archived
 * (`LOCAL_VERDICT_INACTIVE_CONTRACTS` from the publisher's participant,
 * `CONTRACT_NOT_ACTIVE`), unknown (`CONTRACT_NOT_FOUND`), a blob that does not
 * authenticate against the contract id or template id
 * (`DISCLOSED_CONTRACT_AUTHENTICATION_FAILED`, `CONTRACT_AUTHENTICATION_FAILED`,
 * `INVALID_DISCLOSED_CONTRACT`), or a served synchronizer id the contract is
 * not on (`DISCLOSED_CONTRACTS_SYNCHRONIZER_ID_MISMATCH`). A 3.4 participant
 * answers for an altered blob with what running the check on it gives instead:
 * the three `INTERPRETATION_UPGRADE_ERROR_*`, or `DAML_FAILURE` for fields the
 * template refuses (the check itself has nothing that fails). A package the
 * participants have not vetted means the declaration cannot be checked this
 * way (`isUnvetted`). Any other refusal (authentication, no shared
 * synchronizer, a bad request) is a setup problem of the checker and throws.
 *
 * These are matched against the error's code (`ledgerErrorCode`), never
 * against its message or context, which can echo request data.
 */
const CONTRACT_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "LOCAL_VERDICT_INACTIVE_CONTRACTS",
  "CONTRACT_NOT_ACTIVE",
  "CONTRACT_NOT_FOUND",
  "DISCLOSED_CONTRACT_AUTHENTICATION_FAILED",
  "CONTRACT_AUTHENTICATION_FAILED",
  "INVALID_DISCLOSED_CONTRACT",
  "DISCLOSED_CONTRACTS_SYNCHRONIZER_ID_MISMATCH",
  "INTERPRETATION_UPGRADE_ERROR_AUTHENTICATION_FAILED",
  "INTERPRETATION_UPGRADE_ERROR_TRANSLATION_FAILED",
  "INTERPRETATION_UPGRADE_ERROR_VALIDATION_FAILED",
  "DAML_FAILURE",
]);
/**
 * How a 3.4 participant refuses a blob of another contract or template, or one
 * that is no contract, before it submits: `INVALID_ARGUMENT`, a code that covers
 * any bad request, so only a `cause` that starts with one of these messages counts.
 */
const BLOB_REFUSAL =
  /^The submitted request has invalid arguments: (Mismatch between DisclosedContract\.|Unable to decode disclosed contract event payload\b)/;
/**
 * The declaration is held by a transaction in flight: the publisher is advancing it. It says
 * nothing of the declaration, so the check is worth another try.
 */
export const LOCKED_CODE = "LOCAL_VERDICT_LOCKED_CONTRACTS";
/** Raised after submission, normally only when vetting changes while the check is in flight. */
export const UNVETTED_CODE = "PACKAGE_NOT_VETTED_BY_RECIPIENTS";
/**
 * How Canton 3.x routing normally refuses a package an informee has not
 * vetted: it checks vetting before submission and answers with a routing code,
 * not `PACKAGE_NOT_VETTED_BY_RECIPIENTS`. The prescribed synchronizer (the
 * disclosed contract's) gives `INVALID_PRESCRIBED_SYNCHRONIZER_ID`, none gives
 * `NO_SYNCHRONIZER_FOR_SUBMISSION`. The codes cover other routing failures
 * too, so only a `cause` that starts with Canton's message for the code and
 * gives the unknown-package reason counts. This is text-based: the reason
 * sentence has spaces, so no identifier the request sends (party, synchronizer
 * or contract id) can echo it.
 */
const UNVETTED_ROUTING: ReadonlyMap<string, RegExp> = new Map([
  [
    "INVALID_PRESCRIBED_SYNCHRONIZER_ID",
    /^Cannot submit transaction to prescribed synchronizer \S+ because: Some packages are not known to all informees\b/,
  ],
  [
    "NO_SYNCHRONIZER_FOR_SUBMISSION",
    /^No valid synchronizer for submission found\..*\bSome packages are not known to all informees\b/s,
  ],
]);

/**
 * How the package selection of a participant (`PACKAGE_SELECTION_FAILED`) or of
 * its JSON API refuses a command when a participant of it has not vetted the
 * package. As above, only these reasons count. Canton 3.4.11 and 3.7 give the
 * first when it is the checker's own participant, and the second when it is another's.
 */
const PACKAGE_SELECTION_CODES: ReadonlySet<string> = new Set([
  "PACKAGE_SELECTION_FAILED",
  "JSON_API_PACKAGE_SELECTION_FAILED",
]);
const UNVETTED_SELECTION =
  /^(?:No synchronizer satisfies the vetting requirements\b|No synchronizers satisfy the topology requirements for the submitted command: Discarded synchronizers:\s.*? due to: No (?:package with package-name '[^']*' is consistently vetted|vetted package candidate satisfies)\b)/s;
/** The party whose participant lacks the package, when the refusal names one. */
const UNVETTED_PARTY = /\bvetted by all hosting participants of party ([^\s,()]+)/;

/** A Canton error code on its own, as the JSON API's `code` member holds it. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]*[A-Z0-9]$/;
/**
 * A Canton error id at the start of a text: `CODE(<category>,<correlation id>)`,
 * as a Canton error's description begins. Only the start counts: a code
 * elsewhere in a text may be echoed request data.
 */
const ERROR_ID_PREFIX = /^([A-Z][A-Z0-9_]*[A-Z0-9])\(\d+,[0-9A-Za-z-]*\)/;

/** The `cause` of a Ledger JSON API error body, without a leading Canton error id, or null. */
function ledgerErrorCause(text: string): string | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(body) || typeof body.cause !== "string") return null;
  const cause = body.cause.trimStart();
  const id = ERROR_ID_PREFIX.exec(cause);
  return id ? cause.slice(id[0].length).replace(/^:\s*/, "") : cause;
}

/** Whether a refusal is about the contract or what the feed serves for it (`CONTRACT_REFUSAL_CODES`). */
export function isContractRefusal(code: string, text: string): boolean {
  if (CONTRACT_REFUSAL_CODES.has(code)) return true;
  return code === "INVALID_ARGUMENT" && BLOB_REFUSAL.test(ledgerErrorCause(text) ?? "");
}

/**
 * Whether a refusal means a participant of the check has not vetted the check
 * package: `PACKAGE_NOT_VETTED_BY_RECIPIENTS`, a routing refusal whose cause
 * gives the unknown-package reason (`UNVETTED_ROUTING`), or a package
 * selection that found none vetted.
 */
export function isUnvetted(code: string | null, text: string): boolean {
  if (code === UNVETTED_CODE) return true;
  if (code === null) return false;
  const pattern = PACKAGE_SELECTION_CODES.has(code)
    ? UNVETTED_SELECTION
    : UNVETTED_ROUTING.get(code);
  if (pattern === undefined) return false;
  const cause = ledgerErrorCause(text);
  return cause !== null && pattern.test(cause);
}

/** The party whose participant has not vetted the package, as a refusal names it (Canton shortens it), or null. */
export function unvettedParty(text: string): string | null {
  return UNVETTED_PARTY.exec(ledgerErrorCause(text) ?? "")?.[1] ?? null;
}

/**
 * The error code of a Ledger JSON API error response, or null. The structured
 * `code` member decides when it is present. Without it, only a Canton error id
 * at the very start of `cause` (or of a body that is not JSON) is read; the
 * rest of the body (message, context, resources) is never searched, since it
 * can echo request data such as a synchronizer id.
 */
export function ledgerErrorCode(text: string): string | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return ERROR_ID_PREFIX.exec(text.trimStart())?.[1] ?? null;
  }
  if (!isRecord(body)) return null;
  if (typeof body.code === "string") {
    const code = body.code.trim();
    if (ERROR_CODE.test(code)) return code;
    const prefixed = ERROR_ID_PREFIX.exec(code)?.[1];
    if (prefixed !== undefined) return prefixed;
  }
  if (typeof body.cause === "string")
    return ERROR_ID_PREFIX.exec(body.cause.trimStart())?.[1] ?? null;
  return null;
}
