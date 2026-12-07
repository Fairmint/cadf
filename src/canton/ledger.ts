/**
 * The publisher's `LedgerClient` on Canton: creates one `CadfDeclaration`
 * per snapshot through the Ledger JSON API v2, by package name and template
 * name (no generated bindings), as the publisher party. The caller resolves
 * that party and its ledger credentials from its own configuration.
 *
 * Idempotent by command id, which the ledger alone cannot guarantee: command
 * deduplication lasts only for the participant's deduplication period, and a
 * reply can be lost after the contract was created. So before every submit
 * the client reads the update of every active declaration for the same feed
 * and `as_of` to find one created by this command id, whatever its
 * arguments; a duplicate-command rejection is recovered the same way. One
 * created by this command id with other arguments, one whose update cannot be
 * read, or one with these arguments created by another command is an error,
 * never a second create. The declarations a correction supersedes (directly
 * or through earlier corrections) existed before its command and are never
 * read, so a correction anchors after the participant pruned their updates.
 *
 * Each reference also records the create's template id (package-id form) and
 * synchronizer id, which a party that is not an observer needs to check the
 * declaration through explicit disclosure.
 *
 * Offers no archive: nothing here exercises a choice.
 */
import { randomUUID } from "node:crypto";
import {
  DECLARATION_TEMPLATE,
  DECLARATION_TEMPLATE_BY_NAME,
  isDeclarationPackageTemplateId,
} from "../internal/protocol.js";
import { isRecord } from "../internal/util.js";
import type { DeclarationArgs, DeclarationRef, LedgerClient } from "../publisher/types.js";

/** Template id by package name: resolves to whichever vetted version of `cadf-declaration`. */
export const CADF_DECLARATION_TEMPLATE_ID = DECLARATION_TEMPLATE_BY_NAME;

/**
 * The three Ledger JSON API v2 calls the client makes, as a structural type:
 * any client that offers them satisfies it (for example a thin wrapper over
 * an SDK's Ledger JSON API client); tests pass a fake. The package depends on
 * no Canton SDK.
 *
 * `submitAndWaitForTransaction` takes the command fields flat, with
 * `transactionFormat` beside them; an implementation over the raw endpoint
 * (`POST /v2/commands/submit-and-wait-for-transaction`) sends
 * `{ commands: { commands, commandId, submissionId, actAs }, transactionFormat }`.
 * It must forward `transactionFormat` unchanged: it is what asks the ledger for
 * the created-event blob, which the endpoint's default format leaves out.
 */
export interface DeclarationLedgerApi {
  submitAndWaitForTransaction(params: {
    commands: { CreateCommand: { templateId: string; createArguments: CreateArguments } }[];
    commandId: string;
    submissionId: string;
    actAs: string[];
    transactionFormat: TransactionFormat;
  }): Promise<unknown>;
  /**
   * Called before every create. It must return the complete active set for
   * the parties and template (for example from the streaming or websocket
   * `/v2/state/active-contracts`): a list cut at the node's
   * `http-list-max-elements-limit` would make anchoring fail or miss an
   * existing declaration. The client asks for no created-event blobs here.
   */
  getActiveContracts(params: {
    parties: string[];
    templateIds: string[];
    includeCreatedEventBlob: boolean;
  }): Promise<unknown>;
  getUpdateByOffset(params: { offset: number; updateFormat: UpdateFormat }): Promise<unknown>;
}

export type CreateArguments = {
  publisher: string;
  observers: string[];
  feedId: string;
  asOf: string;
  specVersion: string;
  profiles: string[];
  methodologyHash: string;
  mode: "Root" | "Full";
  merkleRoot: string;
  items: string[];
  signingKeyId: string;
  supersedes: string | null;
};

/**
 * Ledger JSON API v2 `TransactionFormat`: every event visible to the given
 * parties, in ledger-effects shape, verbose, with created-event blobs.
 */
export type TransactionFormat = ReturnType<typeof transactionFormatFor>;
/** Ledger JSON API v2 `UpdateFormat`: transactions in {@link TransactionFormat}. */
export type UpdateFormat = ReturnType<typeof transactionsFor>;

export class LedgerAnchorError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LedgerAnchorError";
  }
}

/** Daml create arguments of a declaration (Ledger JSON API v2, camelCase). */
export function createArguments(publisher: string, args: DeclarationArgs): CreateArguments {
  return {
    publisher,
    observers: [...args.observers],
    feedId: args.feed_id,
    asOf: args.as_of,
    specVersion: args.spec_version,
    profiles: [...args.profiles],
    methodologyHash: args.methodology_sha256,
    mode: args.mode === "full" ? "Full" : "Root",
    merkleRoot: args.merkle_root,
    items: [...args.items],
    signingKeyId: args.signing_key_id,
    supersedes: args.supersedes,
  };
}

/**
 * Shared by the submit and the update read, so both return the created-event
 * blob that `refFrom` requires.
 */
function transactionFormatFor(parties: readonly string[]) {
  return {
    eventFormat: {
      filtersByParty: Object.fromEntries(
        parties.map((party) => [
          party,
          {
            cumulative: [
              {
                identifierFilter: {
                  WildcardFilter: { value: { includeCreatedEventBlob: true } },
                },
              },
            ],
          },
        ]),
      ),
      verbose: true,
    },
    transactionShape: "TRANSACTION_SHAPE_LEDGER_EFFECTS" as const,
  };
}

function transactionsFor(parties: readonly string[]) {
  return { includeTransactions: transactionFormatFor(parties) };
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function isDeclarationTemplate(templateId: unknown): boolean {
  return typeof templateId === "string" && templateId.endsWith(`:${DECLARATION_TEMPLATE}`);
}

/** Absolute timestamps compare as instants: the ledger may add fractional zeros. */
function sameInstant(a: unknown, b: string): boolean {
  return typeof a === "string" && Date.parse(a) === Date.parse(b);
}

function argumentsMatch(actual: unknown, expected: CreateArguments): boolean {
  if (!isRecord(actual)) return false;
  const list = (v: unknown): string => JSON.stringify(Array.isArray(v) ? v : null);
  return (
    actual.publisher === expected.publisher &&
    actual.feedId === expected.feedId &&
    sameInstant(actual.asOf, expected.asOf) &&
    actual.specVersion === expected.specVersion &&
    list(actual.profiles) === JSON.stringify(expected.profiles) &&
    actual.methodologyHash === expected.methodologyHash &&
    actual.mode === expected.mode &&
    actual.merkleRoot === expected.merkleRoot &&
    list(actual.items) === JSON.stringify(expected.items) &&
    list(actual.observers) === JSON.stringify(expected.observers) &&
    actual.signingKeyId === expected.signingKeyId &&
    (actual.supersedes ?? null) === expected.supersedes
  );
}

interface Transaction {
  updateId: string;
  commandId: string | null;
  recordTime: string;
  synchronizerId: string | null;
  events: unknown[];
}

function transactionOf(value: unknown): Transaction | null {
  if (!isRecord(value)) return null;
  const updateId = str(value.updateId);
  const recordTime = str(value.recordTime);
  if (!updateId || !recordTime || !Array.isArray(value.events)) return null;
  return {
    updateId,
    commandId: str(value.commandId),
    recordTime,
    synchronizerId: str(value.synchronizerId),
    events: value.events,
  };
}

/** `{ transaction }` from submit-and-wait, or `{ update: { Transaction: { value } } }` from an update read. */
function transactionFromResponse(response: unknown): Transaction | null {
  if (!isRecord(response)) return null;
  if (isRecord(response.transaction)) return transactionOf(response.transaction);
  if (isRecord(response.update) && isRecord(response.update.Transaction)) {
    return transactionOf(response.update.Transaction.value);
  }
  return null;
}

function createdEvents(events: readonly unknown[]): Record<string, unknown>[] {
  return events
    .map((e) => (isRecord(e) && isRecord(e.CreatedEvent) ? e.CreatedEvent : null))
    .filter((e): e is Record<string, unknown> => e !== null);
}

/** Normalizes the ledger's record time to RFC 3339 UTC with a `Z` suffix. */
export function normalizeRecordTime(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new LedgerAnchorError(`ledger returned record time ${value}`);
  if (/Z$/.test(value) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(value)) {
    return value;
  }
  return new Date(ms).toISOString();
}

function refFrom(tx: Transaction, expected: CreateArguments): DeclarationRef {
  const created = createdEvents(tx.events).filter(
    (e) => isDeclarationTemplate(e.templateId) && argumentsMatch(e.createArgument, expected),
  );
  if (created.length !== 1) {
    throw new LedgerAnchorError(
      `transaction ${tx.updateId} created ${created.length} matching declarations, expected 1`,
    );
  }
  const event = created[0] as Record<string, unknown>;
  const contractId = str(event.contractId);
  const blob = str(event.createdEventBlob);
  if (!contractId) throw new LedgerAnchorError(`transaction ${tx.updateId} has no contract id`);
  if (!blob) {
    throw new LedgerAnchorError(
      `transaction ${tx.updateId} carries no created-event blob; the submit must request it`,
    );
  }
  // Package-id form only: a template id by package name (`#name:...`) names no exact package.
  const templateId = str(event.templateId);
  return {
    contract_id: contractId,
    update_id: tx.updateId,
    record_time: normalizeRecordTime(tx.recordTime),
    created_event_blob: blob,
    ...(templateId && isDeclarationPackageTemplateId(templateId)
      ? { template_id: templateId }
      : {}),
    ...(tx.synchronizerId ? { synchronizer_id: tx.synchronizerId } : {}),
  };
}

const REPLAY_ERROR =
  /\b(ALREADY_EXISTS|DUPLICATE_COMMAND|DUPLICATE|DEDUPLICATION|REQUEST_ALREADY_IN_FLIGHT|SUBMISSION_ALREADY_IN_FLIGHT)\b/i;

function errorText(error: unknown, seen = new Set<unknown>()): string {
  if (typeof error === "string") return error;
  if (typeof error !== "object" || error === null || seen.has(error)) return String(error ?? "");
  seen.add(error);
  const parts: string[] = [];
  if (error instanceof Error) parts.push(error.name, error.message);
  for (const value of Object.values(error)) parts.push(errorText(value, seen));
  if (error instanceof Error && "cause" in error) parts.push(errorText(error.cause, seen));
  return parts.join(" ");
}

export function isReplayError(error: unknown): boolean {
  return REPLAY_ERROR.test(errorText(error));
}

/** `first` and the declarations it supersedes, transitively, among `events`. */
function ancestorsOf(
  first: string | null,
  events: readonly Record<string, unknown>[],
): Set<string> {
  const supersedes = new Map<string, string | null>();
  for (const e of events) {
    if (typeof e.contractId !== "string" || !isRecord(e.createArgument)) continue;
    const s = e.createArgument.supersedes;
    supersedes.set(e.contractId, typeof s === "string" ? s : null);
  }
  const out = new Set<string>();
  for (let id = first; id !== null && !out.has(id); id = supersedes.get(id) ?? null) out.add(id);
  return out;
}

export interface CantonLedgerOptions {
  api: DeclarationLedgerApi;
  /** The publisher party (sole signatory). Resolved from configuration, never hardcoded. */
  publisherParty: string;
}

export class CantonDeclarationLedger implements LedgerClient {
  constructor(private readonly options: CantonLedgerOptions) {}

  async createDeclaration(args: DeclarationArgs, commandId: string): Promise<DeclarationRef> {
    const expected = createArguments(this.options.publisherParty, args);
    const existing = await this.findExisting(expected, commandId);
    if (existing) return existing;
    let response: unknown;
    try {
      response = await this.options.api.submitAndWaitForTransaction({
        commands: [
          {
            CreateCommand: { templateId: CADF_DECLARATION_TEMPLATE_ID, createArguments: expected },
          },
        ],
        commandId,
        submissionId: `${commandId}-${randomUUID()}`,
        actAs: [this.options.publisherParty],
        transactionFormat: transactionFormatFor([this.options.publisherParty]),
      });
    } catch (error) {
      if (!isReplayError(error)) throw error;
      const recovered = await this.findExisting(expected, commandId);
      if (recovered) return recovered;
      throw new LedgerAnchorError(
        `command ${commandId} was already submitted, but no active declaration with these arguments was found`,
        { cause: error },
      );
    }
    const tx = transactionFromResponse(response);
    if (!tx) throw new LedgerAnchorError(`command ${commandId}: unexpected submit response`);
    if (tx.commandId !== null && tx.commandId !== commandId) {
      throw new LedgerAnchorError(`command ${commandId}: the ledger answered for ${tx.commandId}`);
    }
    return refFrom(tx, expected);
  }

  /**
   * An active declaration created by `commandId` with these arguments, or null.
   *
   * Looks the command up independently of the arguments: every active
   * declaration of this publisher for the same feed and `as_of` (the command
   * id names both) has its update read. One created by `commandId` with other
   * arguments is an error, so a retry past the deduplication period never
   * creates a second declaration; so is one whose update cannot be read, and
   * one with these arguments created by another command. The ancestors of
   * `expected` (the chain its `supersedes` names) were active before this
   * command and may have been pruned, so they are skipped unless their update
   * can be read and shows this same command id, which is an error.
   */
  private async findExisting(
    expected: CreateArguments,
    commandId: string,
  ): Promise<DeclarationRef | null> {
    const parties = [this.options.publisherParty];
    const active = await this.options.api.getActiveContracts({
      parties,
      templateIds: [CADF_DECLARATION_TEMPLATE_ID],
      includeCreatedEventBlob: false,
    });
    const sameSnapshot = (Array.isArray(active) ? active : [])
      .map((entry) => {
        if (!isRecord(entry) || !isRecord(entry.contractEntry)) return null;
        const js = entry.contractEntry.JsActiveContract;
        return isRecord(js) && isRecord(js.createdEvent) ? js.createdEvent : null;
      })
      .filter((e): e is Record<string, unknown> => {
        if (e === null || !isDeclarationTemplate(e.templateId) || !isRecord(e.createArgument)) {
          return false;
        }
        const a = e.createArgument;
        return (
          a.publisher === expected.publisher &&
          a.feedId === expected.feedId &&
          sameInstant(a.asOf, expected.asOf)
        );
      });
    const ancestors = ancestorsOf(expected.supersedes, sameSnapshot);
    let unconfirmedMatch = false;
    for (const event of sameSnapshot) {
      const offset = Number(event.offset);
      const readUpdate = async () =>
        Number.isSafeInteger(offset)
          ? transactionFromResponse(
              await this.options.api.getUpdateByOffset({
                offset,
                updateFormat: transactionsFor(parties),
              }),
            )
          : null;
      if (typeof event.contractId === "string" && ancestors.has(event.contractId)) {
        // An ancestor's update may be pruned, so an unreadable one is skipped;
        // a readable one created by this command means the command id is reused.
        const tx = await readUpdate().catch(() => null);
        if (tx?.commandId === commandId) {
          throw new LedgerAnchorError(
            `command ${commandId} already created declaration ${event.contractId}, which these arguments supersede`,
          );
        }
        continue;
      }
      const matches = argumentsMatch(event.createArgument, expected);
      const tx = await readUpdate();
      if (!tx) {
        throw new LedgerAnchorError(
          `declaration ${String(event.contractId)} may have been created by command ${commandId}, but its update at offset ${String(event.offset)} cannot be read`,
        );
      }
      if (tx.commandId === commandId) {
        if (matches) return refFrom(tx, expected);
        throw new LedgerAnchorError(
          `command ${commandId} already created declaration ${String(event.contractId)} with different arguments`,
        );
      }
      if (matches) unconfirmedMatch = true;
    }
    if (unconfirmedMatch) {
      throw new LedgerAnchorError(
        `an active declaration matches command ${commandId} but was created by another command`,
      );
    }
    return null;
  }
}
