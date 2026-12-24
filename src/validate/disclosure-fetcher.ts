import { delay } from "../internal/delay.js";
import {
  DECLARATION_TEMPLATE_BY_NAME,
  isDeclarationPackageTemplateId,
} from "../internal/protocol.js";
import { isRecord } from "../internal/util.js";
import {
  type DeclarationFetcher,
  type LedgerDeclaration,
  LedgerError,
  parseDeclarationArgument,
  platformFetch,
  requestSignal,
} from "./ledger.js";
import {
  isContractRefusal,
  isUnvetted,
  LOCKED_CODE,
  ledgerErrorCode,
  UNVETTED_CODE,
  unvettedParty,
} from "./ledger-errors.js";
import {
  CADF_CHECK_CHOICE,
  CADF_CHECK_PACKAGE_ID,
  CADF_CHECK_PACKAGES,
  cadfCheckTemplateId,
} from "./packages.js";
import { trimTrailingSlashes } from "./text-scan.js";

export interface DisclosureDeclarationFetcherOptions {
  /** Ledger JSON API base URL of the checker's participant. */
  url: string;
  /** The party that submits each check (`actAs`). Any party hosted with submission rights. */
  checker: string;
  /** Returns a bearer token, or null for an unauthenticated (local) ledger. */
  token?: () => Promise<string | null>;
  /** The participant user to submit as, when the token does not name one (an unauthenticated ledger). */
  userId?: string;
  /** Default: `globalThis.fetch`. */
  fetchImpl?: typeof fetch;
  /** Deadline of each request. Default 60 seconds. */
  timeoutMs?: number;
  /** Cancels every request, as `DeclarationContext.signal` does for one call. */
  signal?: AbortSignal;
  /** Command ids; default a random UUID per check. */
  commandId?: () => string;
  /**
   * The package id to exercise the check through; one of `CADF_CHECK_PACKAGES`
   * (default `CADF_CHECK_PACKAGE_ID`).
   */
  checkPackageId?: string;
}

/**
 * How long to wait before each retry of a check refused with `LOCKED_CODE`. Once the publisher's
 * transaction is through, the declaration is archived and the caller reads the log again.
 */
const LOCKED_RETRY_MS: readonly number[] = [1_000, 2_000, 4_000];

type Outcome =
  | { kind: "ok"; result: unknown }
  | { kind: "refused"; code: string }
  | { kind: "locked"; code: string }
  | { kind: "unvetted"; code: string; party: string | null };

interface CheckCommand {
  contractId: string;
  blob: string;
  templateId: string | null;
  synchronizerId: string | null;
}

/** Submits one `CadfDeclaration_Check` exercise and classifies the ledger's answer. */
async function submitCheck(
  opts: DisclosureDeclarationFetcherOptions,
  checkPackageId: string,
  commandId: string,
  c: CheckCommand,
  signal: AbortSignal | undefined,
): Promise<Outcome> {
  // The served synchronizer is where the declaration was created. It goes on the
  // disclosed contract only, never as the command's synchronizer, so routing can still
  // find the contract if it was reassigned; a stale one is retried without it.
  const disclosed = {
    contractId: c.contractId,
    createdEventBlob: c.blob,
    ...(c.templateId ? { templateId: c.templateId } : {}),
    // The endpoint refuses a request without this member; empty is none.
    synchronizerId: c.synchronizerId ?? "",
  };
  const commands = {
    commands: [
      {
        ExerciseCommand: {
          templateId: DECLARATION_TEMPLATE_BY_NAME,
          contractId: c.contractId,
          choice: CADF_CHECK_CHOICE,
          choiceArgument: { checker: opts.checker },
        },
      },
    ],
    commandId,
    actAs: [opts.checker],
    packageIdSelectionPreference: [checkPackageId],
    ...(opts.userId ? { userId: opts.userId } : {}),
    disclosedContracts: [disclosed],
  };
  // Ledger-effects shape: a nonconsuming exercise appears only there.
  const transactionFormat = {
    eventFormat: {
      filtersByParty: {
        [opts.checker]: {
          cumulative: [
            { identifierFilter: { WildcardFilter: { value: { includeCreatedEventBlob: false } } } },
          ],
        },
      },
      verbose: true,
    },
    transactionShape: "TRANSACTION_SHAPE_LEDGER_EFFECTS",
  };
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = opts.token ? await opts.token() : null;
  if (token) headers.authorization = `Bearer ${token}`;
  const doFetch = opts.fetchImpl ?? platformFetch;
  const res = await doFetch(
    `${trimTrailingSlashes(opts.url)}/v2/commands/submit-and-wait-for-transaction`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ commands, transactionFormat }),
      signal: requestSignal(opts.timeoutMs ?? 60_000, opts.signal, signal),
    },
  );
  const text = await res.text();
  if (res.status === 200) return { kind: "ok", result: JSON.parse(text) };
  // The body may describe the request; it never holds the token. Only its code classifies it.
  const code = ledgerErrorCode(text);
  if (isUnvetted(code, text))
    return { kind: "unvetted", code: code ?? UNVETTED_CODE, party: unvettedParty(text) };
  // Routing refuses a synchronizer the participant is not connected to before it looks at the
  // contract, which may have been reassigned to one it is on: the caller checks again without it.
  const misrouted = c.synchronizerId !== null && code === "INVALID_PRESCRIBED_SYNCHRONIZER_ID";
  if (code === LOCKED_CODE) return { kind: "locked", code: LOCKED_CODE };
  if (code !== null && (misrouted || isContractRefusal(code, text)))
    return { kind: "refused", code };
  throw new LedgerError(
    `ledger JSON API returned HTTP ${res.status}${code ? ` (${code})` : ""} for the disclosure check`,
  );
}

/**
 * The declaration a successful check returned: the one nonconsuming
 * `CadfDeclaration_Check` exercise of the contract, run under the pinned
 * package's template (which also catches a participant that ignored the
 * package preference).
 */
function checkResult(
  body: unknown,
  contractId: string,
  checkTemplateId: string,
): LedgerDeclaration {
  const tx = isRecord(body) && isRecord(body.transaction) ? body.transaction : null;
  const events = tx && Array.isArray(tx.events) ? tx.events : [];
  const exercised = events
    .map((e) => (isRecord(e) && isRecord(e.ExercisedEvent) ? e.ExercisedEvent : null))
    .filter(
      (e): e is Record<string, unknown> =>
        e !== null && e.contractId === contractId && e.choice === CADF_CHECK_CHOICE,
    );
  const first = exercised[0];
  if (exercised.length !== 1 || first === undefined) {
    throw new LedgerError(
      `the disclosure check's transaction holds ${exercised.length} ${CADF_CHECK_CHOICE} exercises of the contract, expected 1`,
    );
  }
  if (first.consuming === true) throw new LedgerError("the check exercise was consuming");
  if (first.templateId !== checkTemplateId) {
    throw new LedgerError(
      `the check ran under template ${typeof first.templateId === "string" ? first.templateId : "(none reported)"}, not the pinned ${checkTemplateId}`,
    );
  }
  return parseDeclarationArgument(first.exerciseResult);
}

/**
 * A `DeclarationFetcher` that checks each declaration as any party on a
 * participant connected to the same synchronizer, through explicit
 * disclosure: one `submit-and-wait-for-transaction` per declaration,
 * exercising the nonconsuming `CadfDeclaration_Check` of a released package
 * pinned by package id (`checkPackageId`, default `CADF_CHECK_PACKAGE_ID`;
 * sent as the command's `packageIdSelectionPreference` with the template by
 * package name) as `checker`, with the served `created_event_blob` (and
 * `template_id` and `synchronizer_id` when served) as a disclosed contract.
 * The publisher's participant confirms the exercise only while the
 * declaration is active, so success proves it is active and returns its
 * fields.
 *
 * The served `synchronizer_id` is the creation synchronizer, so it is never
 * sent as the command's synchronizer; when the ledger refuses the check with
 * it, the check is retried once without it, and a pass then carries a
 * warning.
 *
 * Each check is a ledger transaction: it costs the checker's participant
 * traffic, needs that package vetted by the checker's and the publisher's
 * participants, and shows the publisher's participant which party checked.
 */
export function disclosureDeclarationFetcher(
  opts: DisclosureDeclarationFetcherOptions,
): DeclarationFetcher {
  const newCommandId = opts.commandId ?? (() => `cadf-check-${globalThis.crypto.randomUUID()}`);
  const checkPackageId = opts.checkPackageId ?? CADF_CHECK_PACKAGE_ID;
  const checkVersion = CADF_CHECK_PACKAGES.find((p) => p.package_id === checkPackageId)?.version;
  if (checkVersion === undefined) {
    throw new LedgerError(
      `${checkPackageId} is not a released cadf-declaration package with ${CADF_CHECK_CHOICE}`,
    );
  }
  const checkTemplateId = cadfCheckTemplateId(checkPackageId);

  return {
    async fetchDeclaration(contractId, context) {
      const served = context.declaration;
      if (served === undefined) {
        throw new LedgerError(
          "the disclosure check needs the served declaration (DeclarationContext.declaration)",
        );
      }
      if (served.created_event_blob === null) {
        return {
          status: "rejected",
          reason:
            "the feed serves no created_event_blob for this declaration, so it cannot be disclosed",
        };
      }
      const command: CheckCommand = {
        contractId,
        blob: served.created_event_blob,
        templateId:
          served.template_id !== undefined && isDeclarationPackageTemplateId(served.template_id)
            ? served.template_id
            : null,
        synchronizerId: served.synchronizer_id ?? null,
      };
      const given = [opts.signal, context.signal].filter((x) => x !== undefined);
      const signal = AbortSignal.any(given);
      const submit = async (c: CheckCommand) => {
        let outcome = await submitCheck(opts, checkPackageId, newCommandId(), c, context.signal);
        for (const ms of LOCKED_RETRY_MS) {
          if (outcome.kind !== "locked") break;
          await delay(ms, signal);
          outcome = await submitCheck(opts, checkPackageId, newCommandId(), c, context.signal);
        }
        return outcome;
      };
      const warnings: string[] = [];
      let outcome = await submit(command);
      if (outcome.kind === "refused" && command.synchronizerId !== null) {
        // The served synchronizer is the creation synchronizer: the declaration may have
        // been reassigned since. Retry once and let the participant route the check.
        const first = outcome.code;
        outcome = await submit({ ...command, synchronizerId: null });
        if (outcome.kind === "ok") {
          warnings.push(
            `the check was refused with the served synchronizer_id (${first}) and passed without it: the declaration is not on ${command.synchronizerId} now`,
          );
        }
      }
      if (outcome.kind === "unvetted") {
        return {
          status: "uncheckable",
          reason: `not checkable by disclosure: ${outcome.party === null ? "a participant of the check (the publisher's or your own)" : `the participant of ${outcome.party}`} has not vetted cadf-declaration ${checkVersion} (${checkPackageId}), the package the check runs; only its operator can change that (${outcome.code})`,
        };
      }
      if (outcome.kind === "locked") {
        return {
          status: "uncheckable",
          reason: `not checkable by disclosure now: another transaction holds the declaration, as while the publisher publishes; check again later (${outcome.code})`,
        };
      }
      if (outcome.kind === "refused") {
        return {
          status: "rejected",
          reason: `the ledger refused the check (${outcome.code}): the declaration is archived, unknown on the synchronizer, or what the archive serves for it does not match it`,
        };
      }
      return {
        status: "active",
        // The creation package, not the check's: sent as the disclosed contract's template id,
        // the ledger checked it against the blob.
        template_id: command.templateId,
        // The check ran the released package's template, whose signatory is the publisher: the
        // participants refuse a contract that another party signed.
        signatories: null,
        declaration: checkResult(outcome.result, contractId, checkTemplateId),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    },
  };
}
