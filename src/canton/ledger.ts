/**
 * The publisher's `LedgerClient` on Canton: writes `CadfDeclaration`s
 * through the Ledger JSON API v2, by package name and template name (no
 * generated bindings), as the publisher party. The caller resolves that party
 * and its ledger credentials from its own configuration. A feed's first
 * declaration is created plainly; every later one comes from the head
 * through `CadfDeclaration_Advance`, which takes only the next snapshot; and
 * the head's observers change through `CadfDeclaration_RemoveObservers` or
 * `CadfDeclaration_AddObservers`. Every command prefers
 * the released `cadf-declaration` package (`CADF_DECLARATION_PACKAGE_ID`).
 *
 * Idempotent by command id, which the ledger alone cannot guarantee: command
 * deduplication lasts only for the participant's deduplication period, and a
 * reply can be lost after the contract was created. So before every submit
 * the client reads the update of every active declaration of the feed that
 * this command could have created (same `as_of`, or, from a current
 * declaration, naming it as `history.previous`) to find one created by this
 * command id, whatever its arguments; a duplicate-command rejection, and an
 * advance rejected because the current declaration is no longer active (an
 * earlier attempt consumed it), are recovered the same way. One created by
 * this command id with other arguments, one whose update cannot be read, one
 * with these arguments created by another command, or one created by another
 * command that already follows the current declaration is an error, never a
 * second create. The current declaration and the ones a correction
 * supersedes (directly or through earlier corrections) existed before the
 * command and are never read, so a declaration anchors after the participant
 * pruned their updates.
 *
 * Each reference also records the create's template id (package-id form) and
 * synchronizer id, which a party that is not an observer needs to check the
 * declaration through explicit disclosure.
 */
import { randomUUID } from "node:crypto";
import type { DeclarationHistory } from "../core/types.js";
import {
  DECLARATION_TEMPLATE,
  DECLARATION_TEMPLATE_BY_NAME,
  FEED_DECLARATION_PACKAGE_ID,
  isDeclarationPackageTemplateId,
} from "../internal/protocol.js";
import { sameInstant as sameInstantOf, toUtcTimestamp } from "../internal/time.js";
import { isRecord } from "../internal/util.js";
import type { CadfErrorCode } from "../publisher/errors.js";
import type {
  ActiveDeclaration,
  DeclarationArgs,
  DeclarationRef,
  LedgerClient,
} from "../publisher/types.js";

/** Template id by package name: resolves to whichever vetted version of `cadf-declaration`. */
export const CADF_DECLARATION_TEMPLATE_ID = DECLARATION_TEMPLATE_BY_NAME;

/**
 * The package every command prefers (`packageIdSelectionPreference`): the
 * one a feed uses (SPEC.md section 15). Pinning it keeps a command on that package's choices
 * whatever else a participant has vetted.
 */
export const CADF_DECLARATION_PACKAGE_ID: string = FEED_DECLARATION_PACKAGE_ID;

/** The choices the client exercises on a declaration. */
export type DeclarationChoice =
  | "CadfDeclaration_Advance"
  | "CadfDeclaration_AddObservers"
  | "CadfDeclaration_RemoveObservers"
  | "Archive";

/** One Ledger JSON API v2 command of the client. */
export type DeclarationCommand =
  | { CreateCommand: { templateId: string; createArguments: CreateArguments } }
  | {
      ExerciseCommand: {
        templateId: string;
        contractId: string;
        choice: DeclarationChoice;
        choiceArgument:
          | { snapshot: SnapshotArguments }
          | { added: string[] }
          | { removed: string[] }
          | Record<string, never>;
      };
    };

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
 *
 * `effect` is for an implementation that signs for the party itself
 * (`externalPartyLedger`): what the command must do, to hold the transaction to
 * before signing it. One that submits as a party of the participant ignores it.
 */
export interface DeclarationLedgerApi {
  submitAndWaitForTransaction(
    params: {
      commands: DeclarationCommand[];
      commandId: string;
      submissionId: string;
      actAs: string[];
      packageIdSelectionPreference: string[];
      transactionFormat: TransactionFormat;
    },
    effect?: DeclarationEffect,
  ): Promise<unknown>;
  /**
   * Called before every write. It must return the complete active set for
   * the parties and template (for example from the streaming or websocket
   * `/v2/state/active-contracts`): a list cut at the node's
   * `http-list-max-elements-limit` would make anchoring fail or miss an
   * existing declaration. Leave each created event's `signatories` in: a
   * contract the publisher did not sign is skipped. The client asks for no created-event blobs here.
   * With `signatory`, a list may leave out the contracts that party did not sign: a client that streams
   * drops them as they arrive instead of holding them all.
   */
  getActiveContracts(params: {
    parties: string[];
    templateIds: string[];
    includeCreatedEventBlob: boolean;
    signatory?: string;
  }): Promise<unknown>;
  getUpdateByOffset(params: { offset: number; updateFormat: UpdateFormat }): Promise<unknown>;
  /**
   * Optional. The participant's time now, for example the `Date` header of its
   * `/v2/state/ledger-end` answer, or null when it is absent
   * (`LedgerClient.now`).
   */
  now?(): Promise<Date | null>;
}

/** What a command leaves on the ledger. */
export interface DeclarationEffect {
  /** The declaration it creates, all of it, from the publisher's own record; null for an archive. */
  creates: CreateArguments | null;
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
  /** A Daml `Int`, sent as a decimal string. */
  revision: string;
  supersedes: string | null;
  /** Daml `History`; `size` is a Daml `Int`, sent as a decimal string. */
  history: { size: string; root: string; previous: string | null };
};

/** `CadfDeclaration_Advance`'s argument: what the next declaration changes. */
export type SnapshotArguments = Omit<
  CreateArguments,
  "publisher" | "observers" | "feedId" | "history"
> & { logRoot: string };

/** The advance's argument for `next`, which follows the head. */
export function snapshotArguments(next: CreateArguments): SnapshotArguments {
  const { publisher: _p, observers: _o, feedId: _f, history, ...snapshot } = next;
  return { ...snapshot, logRoot: history.root };
}

/**
 * Ledger JSON API v2 `TransactionFormat`: every event visible to the given
 * parties, in ledger-effects shape, verbose, with created-event blobs.
 */
export type TransactionFormat = ReturnType<typeof transactionFormatFor>;
/** Ledger JSON API v2 `UpdateFormat`: transactions in {@link TransactionFormat}. */
export type UpdateFormat = ReturnType<typeof transactionsFor>;

/**
 * A declaration the client will not write, or cannot be sure it wrote. Its
 * `code` says which, with no value (`CadfErrorCode`).
 */
export class LedgerAnchorError extends Error {
  readonly code: CadfErrorCode;

  constructor(message: string, options: { cause?: unknown; code?: CadfErrorCode } = {}) {
    super(message, "cause" in options ? { cause: options.cause } : undefined);
    this.name = "LedgerAnchorError";
    this.code = options.code ?? "ledger_command_invalid";
  }
}

/** Daml create arguments of a declaration (Ledger JSON API v2, camelCase). */
export function createArguments(publisher: string, args: DeclarationArgs): CreateArguments {
  if (args.observers.includes(publisher)) {
    throw new LedgerAnchorError(
      `feed ${args.feed_id}: the publisher ${publisher} cannot also be an observer`,
    );
  }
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
    revision: args.revision,
    supersedes: args.supersedes,
    history: { ...args.history },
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
  return typeof a === "string" && sameInstantOf(a, b);
}

/** A Daml `Optional History` as the ledger returns it, or undefined when malformed. */
function historyOf(value: unknown): DeclarationHistory | null | undefined {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return undefined;
  const size = typeof value.size === "number" ? String(value.size) : value.size;
  const previous = value.previous ?? null;
  if (typeof size !== "string" || typeof value.root !== "string") return undefined;
  if (previous !== null && typeof previous !== "string") return undefined;
  return { size, root: value.root, previous };
}

function sameHistory(actual: unknown, expected: CreateArguments["history"]): boolean {
  const h = historyOf(actual);
  if (h === undefined || h === null) return false;
  return h.size === expected.size && h.root === expected.root && h.previous === expected.previous;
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
    String(actual.revision) === expected.revision &&
    (actual.supersedes ?? null) === expected.supersedes &&
    sameHistory(actual.history, expected.history)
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
  const utc = toUtcTimestamp(value);
  if (utc === null)
    throw new LedgerAnchorError(`ledger returned record time ${value}`, {
      code: "ledger_answer_invalid",
    });
  return utc;
}

function refFrom(tx: Transaction, expected: CreateArguments): DeclarationRef {
  const created = createdEvents(tx.events).filter(
    (e) => isDeclarationTemplate(e.templateId) && argumentsMatch(e.createArgument, expected),
  );
  if (created.length !== 1) {
    throw new LedgerAnchorError(
      `transaction ${tx.updateId} created ${created.length} matching declarations, expected 1`,
      { code: "ledger_answer_invalid" },
    );
  }
  const event = created[0] as Record<string, unknown>;
  const contractId = str(event.contractId);
  const blob = str(event.createdEventBlob);
  if (!contractId)
    throw new LedgerAnchorError(`transaction ${tx.updateId} has no contract id`, {
      code: "ledger_answer_invalid",
    });
  if (!blob) {
    throw new LedgerAnchorError(
      `transaction ${tx.updateId} carries no created-event blob; the submit must request it`,
      { code: "ledger_answer_invalid" },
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
/** The contract a choice was exercised on is no longer active (for example consumed by an earlier attempt). */
const INACTIVE_ERROR =
  /\b(CONTRACT_NOT_FOUND|CONTRACT_NOT_ACTIVE|LOCAL_VERDICT_INACTIVE_CONTRACTS|INACTIVE_CONTRACTS)\b/i;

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

export function isInactiveContractError(error: unknown): boolean {
  return INACTIVE_ERROR.test(errorText(error));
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

/** What `CantonDeclarationLedger` needs: the ledger's API and the party it writes as. */
export interface CantonLedgerOptions {
  api: DeclarationLedgerApi;
  /** The publisher party (sole signatory). Resolved from configuration, never hardcoded. */
  publisherParty: string;
}

/**
 * The active declarations `publisher` signed. Another party's contract can name the publisher in its
 * arguments, and even have it as an observer: the publisher's log has nothing to do with it.
 * Throws on one the ledger client returned without its signatories: it may be the publisher's.
 */
function activeEventsOf(response: unknown, publisher: string): Record<string, unknown>[] {
  return (Array.isArray(response) ? response : [])
    .map((entry) => {
      if (!isRecord(entry) || !isRecord(entry.contractEntry)) return null;
      const js = entry.contractEntry.JsActiveContract;
      return isRecord(js) && isRecord(js.createdEvent) ? js.createdEvent : null;
    })
    .filter(
      (e): e is Record<string, unknown> =>
        e !== null &&
        isDeclarationTemplate(e.templateId) &&
        isRecord(e.createArgument) &&
        signatoriesOf(e).includes(publisher),
    );
}

function signatoriesOf(event: Record<string, unknown>): readonly unknown[] {
  if (Array.isArray(event.signatories)) return event.signatories;
  throw new LedgerAnchorError(
    `the ledger client returned the active declaration ${String(event.contractId)} without its signatories`,
    { code: "ledger_answer_invalid" },
  );
}

/** Whether a declaration with this `history` was created before the entry `expected` appends. */
function precedesEntry(history: unknown, expected: CreateArguments): boolean {
  const h = historyOf(history);
  if (h === undefined) return false;
  return h === null || Number(h.size) < Number(expected.history.size);
}

function argumentOf(event: Record<string, unknown>): Record<string, unknown> {
  return event.createArgument as Record<string, unknown>;
}

function sameStrings(actual: readonly unknown[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((value, i) => value === expected[i]);
}

/**
 * Fields `CadfDeclaration_Advance` copies from the head. The snapshot does not
 * carry them, so a `next` that disagrees is not the declaration the choice creates.
 */
function inheritedAdvanceMismatches(
  held: Record<string, unknown>,
  expected: CreateArguments,
): string[] {
  const actual = argumentOf(held);
  const history = historyOf(actual.history);
  const mismatches: string[] = [];
  if (actual.publisher !== expected.publisher) mismatches.push("publisher");
  if (actual.feedId !== expected.feedId) mismatches.push("feed");
  if (!sameStrings(Array.isArray(actual.observers) ? actual.observers : [], expected.observers)) {
    mismatches.push("observers");
  }
  // Canonical decimal strings only: the choice creates `show (size + 1)`, which the successor is matched against.
  const size = history && /^[1-9][0-9]*$/.test(history.size) ? Number(history.size) : Number.NaN;
  if (!Number.isSafeInteger(size) || String(size + 1) !== expected.history.size) {
    mismatches.push("history size");
  }
  return mismatches;
}

export class CantonDeclarationLedger implements LedgerClient {
  constructor(private readonly options: CantonLedgerOptions) {}

  private get parties(): string[] {
    return [this.options.publisherParty];
  }

  async createDeclaration(args: DeclarationArgs, commandId: string): Promise<DeclarationRef> {
    const expected = createArguments(this.options.publisherParty, args);
    return this.write(
      { CreateCommand: { templateId: CADF_DECLARATION_TEMPLATE_ID, createArguments: expected } },
      expected,
      commandId,
      null,
    );
  }

  async advanceDeclaration(
    current: string,
    next: DeclarationArgs,
    commandId: string,
  ): Promise<DeclarationRef> {
    const expected = createArguments(this.options.publisherParty, next);
    if (expected.history.previous !== current) {
      throw new LedgerAnchorError(`command ${commandId}: next must name ${current} as previous`);
    }
    // The choice copies publisher, feed and observers and sets the log size itself. Check those
    // against the live head before it is consumed. A head already gone is a retry: write recovers
    // the successor when this command created it.
    const held = (await this.readActive()).find((e) => e.contractId === current);
    if (held) {
      const mismatches = inheritedAdvanceMismatches(held, expected);
      if (mismatches.length > 0) {
        throw new LedgerAnchorError(
          `command ${commandId}: advancing ${current} would not create the declaration given (${mismatches.join(", ")})`,
        );
      }
    }
    return this.write(
      {
        ExerciseCommand: {
          templateId: CADF_DECLARATION_TEMPLATE_ID,
          contractId: current,
          choice: "CadfDeclaration_Advance",
          choiceArgument: { snapshot: snapshotArguments(expected) },
        },
      },
      expected,
      commandId,
      current,
    );
  }

  async changeObservers(
    current: string,
    declaration: DeclarationArgs,
    observers: readonly string[],
    commandId: string,
  ): Promise<DeclarationRef> {
    const publisher = this.options.publisherParty;
    const before = createArguments(publisher, declaration);
    const held = (await this.readActive()).find((e) => e.contractId === current);
    // The copy is the ledger's declaration with other observers: one it holds otherwise
    // would be created and then not recognized.
    if (held && !argumentsMatch(held.createArgument, before)) {
      throw new LedgerAnchorError(
        `command ${commandId}: declaration ${current} is not the declaration given`,
      );
    }
    if (observers.includes(publisher)) {
      throw new LedgerAnchorError(
        `command ${commandId}: the publisher ${publisher} cannot also be an observer`,
      );
    }
    const removed = before.observers.filter((o) => !observers.includes(o));
    const added = observers.filter((o) => !before.observers.includes(o));
    if ((removed.length === 0) === (added.length === 0)) {
      throw new LedgerAnchorError(
        `command ${commandId}: an observer change either removes observers or adds them`,
      );
    }
    // The order the choices give: a removal keeps the rest in place, an addition appends.
    const produced =
      removed.length > 0
        ? before.observers.filter((o) => !removed.includes(o))
        : [...before.observers, ...added];
    if (!sameStrings(produced, [...observers])) {
      throw new LedgerAnchorError(
        `command ${commandId}: the change gives observers in the order ${produced.join(", ")}`,
      );
    }
    const expected: CreateArguments = { ...before, observers: produced };
    return this.write(
      {
        ExerciseCommand: {
          templateId: CADF_DECLARATION_TEMPLATE_ID,
          contractId: current,
          ...(removed.length > 0
            ? { choice: "CadfDeclaration_RemoveObservers" as const, choiceArgument: { removed } }
            : { choice: "CadfDeclaration_AddObservers" as const, choiceArgument: { added } }),
        },
      },
      expected,
      commandId,
      current,
    );
  }

  /**
   * Archives a declaration under the package that created it, so a
   * declaration of an earlier release that is not an upgrade of the newest
   * (0.5.0 under 0.6.0) can still be archived while its package is vetted.
   */
  async archiveDeclaration(contractId: string, commandId: string): Promise<void> {
    const find = async () => (await this.readActive()).find((e) => e.contractId === contractId);
    const held = await find();
    if (!held) return;
    const packageId =
      typeof held.templateId === "string" && isDeclarationPackageTemplateId(held.templateId)
        ? (held.templateId.split(":")[0] as string)
        : CADF_DECLARATION_PACKAGE_ID;
    try {
      await this.submit(
        {
          ExerciseCommand: {
            templateId: CADF_DECLARATION_TEMPLATE_ID,
            contractId,
            choice: "Archive",
            choiceArgument: {},
          },
        },
        commandId,
        null,
        packageId,
      );
    } catch (error) {
      // A lost reply or a retry: the archive is done once the declaration is gone.
      if (await find()) throw error;
    }
  }

  async activeDeclarations(feedId: string): Promise<ActiveDeclaration[]> {
    const out: ActiveDeclaration[] = [];
    for (const event of await this.readActive()) {
      const a = argumentOf(event);
      if (a.publisher !== this.options.publisherParty || a.feedId !== feedId) continue;
      const history = historyOf(a.history);
      const asOf = typeof a.asOf === "string" ? toUtcTimestamp(a.asOf) : null;
      if (
        typeof event.contractId !== "string" ||
        history === undefined ||
        asOf === null ||
        typeof a.merkleRoot !== "string" ||
        !Array.isArray(a.observers)
      ) {
        throw new LedgerAnchorError(`active declaration ${String(event.contractId)} is malformed`, {
          code: "ledger_answer_invalid",
        });
      }
      out.push({
        contract_id: event.contractId,
        as_of: asOf,
        merkle_root: a.merkleRoot,
        observers: a.observers.filter((o): o is string => typeof o === "string"),
        history,
      });
    }
    return out;
  }

  /** The participant's time, when the API client reports it (`DeclarationLedgerApi.now`). */
  async now(): Promise<Date | null> {
    return (await this.options.api.now?.()) ?? null;
  }

  private async readActive(): Promise<Record<string, unknown>[]> {
    const response = await this.options.api.getActiveContracts({
      parties: this.parties,
      templateIds: [CADF_DECLARATION_TEMPLATE_ID],
      includeCreatedEventBlob: false,
      signatory: this.options.publisherParty,
    });
    return activeEventsOf(response, this.options.publisherParty);
  }

  private submit(
    command: DeclarationCommand,
    commandId: string,
    creates: CreateArguments | null,
    packageId: string = CADF_DECLARATION_PACKAGE_ID,
  ): Promise<unknown> {
    return this.options.api.submitAndWaitForTransaction(
      {
        commands: [command],
        commandId,
        submissionId: `${commandId}-${randomUUID()}`,
        actAs: this.parties,
        packageIdSelectionPreference: [packageId],
        transactionFormat: transactionFormatFor(this.parties),
      },
      { creates },
    );
  }

  /** Submits a command that creates the declaration `expected`, at most once per command id. */
  private async write(
    command: DeclarationCommand,
    expected: CreateArguments,
    commandId: string,
    current: string | null,
  ): Promise<DeclarationRef> {
    const existing = await this.findExisting(expected, commandId, current);
    if (existing) return existing;
    let response: unknown;
    try {
      response = await this.submit(command, commandId, expected);
    } catch (error) {
      const consumed = current !== null && isInactiveContractError(error);
      if (!isReplayError(error) && !consumed) throw error;
      const recovered = await this.findExisting(expected, commandId, current);
      if (recovered) return recovered;
      throw new LedgerAnchorError(
        consumed
          ? `declaration ${current} is no longer active and command ${commandId} created no declaration from it`
          : `command ${commandId} was already submitted, but no active declaration with these arguments was found`,
        { cause: error, code: consumed ? "ledger_head_inactive" : "ledger_conflict" },
      );
    }
    const tx = transactionFromResponse(response);
    if (!tx)
      throw new LedgerAnchorError(`command ${commandId}: unexpected submit response`, {
        code: "ledger_answer_invalid",
      });
    if (tx.commandId !== null && tx.commandId !== commandId) {
      throw new LedgerAnchorError(`command ${commandId}: the ledger answered for ${tx.commandId}`, {
        code: "ledger_answer_invalid",
      });
    }
    return refFrom(tx, expected);
  }

  /**
   * An active declaration created by `commandId` with these arguments, or null.
   *
   * Looks the command up independently of the arguments: every active
   * declaration of this publisher for the feed that this command could have
   * created (the same `as_of`, which the command id names, or a `history`
   * naming `current` as previous) has its update read. One created by
   * `commandId` with other arguments is an error, so a retry past the
   * deduplication period never creates a second declaration; so is one whose
   * update cannot be read, one with these arguments created by another
   * command, and one created by another command that names `current` as
   * previous: `current` already has its successor, and another would fork
   * the log. `current`, the ancestors of `expected` (the chain its
   * `supersedes` names) and, when `expected` has a history, every declaration
   * whose log ends before its entry existed before this command and may have
   * been pruned,
   * so they are skipped unless their update can be read and shows this same
   * command id, which is an error.
   */
  private async findExisting(
    expected: CreateArguments,
    commandId: string,
    current: string | null,
  ): Promise<DeclarationRef | null> {
    const candidates = (await this.readActive()).filter((e) => {
      const a = argumentOf(e);
      if (a.publisher !== expected.publisher || a.feedId !== expected.feedId) return false;
      const follows = current !== null && historyOf(a.history)?.previous === current;
      return follows || sameInstant(a.asOf, expected.asOf);
    });
    const earlier = ancestorsOf(expected.supersedes, candidates);
    if (current !== null) earlier.add(current);
    // The supersedes chain breaks at an archived revision, so an older revision still active
    // (one created directly, not through the head) is recognized by its log:
    // this command creates exactly the entry at expected.history.size, and a declaration below
    // it is earlier.
    for (const e of candidates)
      if (typeof e.contractId === "string" && precedesEntry(argumentOf(e).history, expected))
        earlier.add(e.contractId);
    // A declaration naming `current` as previous is never earlier, whatever its log size or the
    // `supersedes` chain: it is `current`'s successor (this command's, or a fork), so it goes on to
    // the checks below.
    for (const e of candidates)
      if (
        typeof e.contractId === "string" &&
        current !== null &&
        historyOf(argumentOf(e).history)?.previous === current
      )
        earlier.delete(e.contractId);
    let unconfirmedMatch = false;
    for (const event of candidates) {
      const offset = Number(event.offset);
      const readUpdate = async () =>
        Number.isSafeInteger(offset)
          ? transactionFromResponse(
              await this.options.api.getUpdateByOffset({
                offset,
                updateFormat: transactionsFor(this.parties),
              }),
            )
          : null;
      if (typeof event.contractId === "string" && earlier.has(event.contractId)) {
        // An earlier declaration's update may be pruned, so an unreadable one is
        // skipped; a readable one created by this command means the id is reused.
        const tx = await readUpdate().catch(() => null);
        if (tx?.commandId === commandId) {
          throw new LedgerAnchorError(
            `command ${commandId} already created declaration ${event.contractId}, which this declaration follows`,
            { code: "ledger_conflict" },
          );
        }
        continue;
      }
      const matches = argumentsMatch(event.createArgument, expected);
      const tx = await readUpdate();
      if (!tx) {
        throw new LedgerAnchorError(
          `declaration ${String(event.contractId)} may have been created by command ${commandId}, but its update at offset ${String(event.offset)} cannot be read`,
          { code: "ledger_answer_invalid" },
        );
      }
      if (tx.commandId === commandId) {
        if (matches) return refFrom(tx, expected);
        throw new LedgerAnchorError(
          `command ${commandId} already created declaration ${String(event.contractId)} with different arguments`,
          { code: "ledger_conflict" },
        );
      }
      if (current !== null && historyOf(argumentOf(event).history)?.previous === current) {
        throw new LedgerAnchorError(
          `declaration ${String(event.contractId)}, created by another command, already follows ${current}; command ${commandId} would fork the log`,
          { code: "ledger_conflict" },
        );
      }
      if (matches) unconfirmedMatch = true;
    }
    if (unconfirmedMatch) {
      throw new LedgerAnchorError(
        `an active declaration matches command ${commandId} but was created by another command`,
        { code: "ledger_conflict" },
      );
    }
    return null;
  }
}
