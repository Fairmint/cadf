/**
 * A participant fake for `CantonDeclarationLedger`: keeps active contracts,
 * deduplicates command ids, and runs the choices the client exercises.
 */
import {
  CADF_DECLARATION_TEMPLATE_ID,
  type CreateArguments,
  type DeclarationCommand,
  type DeclarationLedgerApi,
} from "../../src/canton/index.js";
import type { DeclarationArgs } from "../../src/publisher/index.js";

export const PUBLISHER = "example-publisher::1220test";
export const PACKAGE_TEMPLATE = `${"c".repeat(64)}:Cadf.Declaration:CadfDeclaration`;
export const SYNCHRONIZER = "example-synchronizer::1220test";

export const ARGS: DeclarationArgs = {
  feed_id: "example-equity",
  as_of: "2026-12-01T00:00:00Z",
  spec_version: "0.3",
  profiles: ["equity/0.1"],
  methodology_sha256: "a".repeat(64),
  mode: "root",
  merkle_root: "b".repeat(64),
  items: [],
  signing_key_id: "example-equity-ed25519-0011223344556677",
  revision: "1",
  supersedes: null,
  observers: [],
  history: { size: "1", root: "c".repeat(64), previous: null },
};

export interface Created {
  contractId: string;
  offset: number;
  updateId: string;
  commandId: string;
  recordTime: string;
  args: CreateArguments;
  active: boolean;
}

/**
 * Whether a v2 transaction format asks for created-event blobs for `party`, as
 * the participant decides: without one (the endpoint's default format), no blob.
 */
export function asksForBlob(format: unknown, party: string): boolean {
  const filters = (format as { eventFormat?: { filtersByParty?: Record<string, unknown> } })
    ?.eventFormat?.filtersByParty?.[party] as { cumulative?: unknown[] } | undefined;
  return (filters?.cumulative ?? []).some((f) => {
    const id = (f as { identifierFilter?: Record<string, { value?: unknown }> }).identifierFilter;
    const value = (id?.WildcardFilter ?? id?.TemplateFilter)?.value as
      | { includeCreatedEventBlob?: unknown }
      | undefined;
    return value?.includeCreatedEventBlob === true;
  });
}

/** A ledger that keeps active contracts and deduplicates command ids, like a participant. */
export class FakeLedger implements DeclarationLedgerApi {
  readonly created: Created[] = [];
  submits = 0;
  updateReads = 0;
  /** Simulates a reply lost after the contract was created. */
  loseNextReply = false;
  /** Simulates the deduplication period having expired (no duplicate rejection). */
  dedupExpired = false;
  recordTime = "2026-12-01T00:31:10.123456Z";
  /** The template id the ledger reports for a create. */
  templateId = PACKAGE_TEMPLATE;
  /** The synchronizer the ledger reports for a transaction, or none. */
  synchronizerId: string | null = SYNCHRONIZER;

  /** Package preferences of every submit. */
  readonly preferences: string[][] = [];
  /** The command of every submit. */
  readonly commands: DeclarationCommand[] = [];

  async submitAndWaitForTransaction(
    params: Parameters<DeclarationLedgerApi["submitAndWaitForTransaction"]>[0],
  ) {
    this.submits++;
    this.preferences.push(params.packageIdSelectionPreference);
    const command = params.commands[0];
    if (!command) throw new Error("bad command");
    this.commands.push(command);
    if (!this.dedupExpired && this.created.some((c) => c.commandId === params.commandId)) {
      throw new Error(
        "DUPLICATE_COMMAND(10,abc): A command with the given command id has already been successfully processed",
      );
    }
    const archived: Created[] = [];
    let next: CreateArguments | null = null;
    if ("CreateCommand" in command) {
      if (command.CreateCommand.templateId !== CADF_DECLARATION_TEMPLATE_ID) {
        throw new Error("bad command");
      }
      next = command.CreateCommand.createArguments;
    } else {
      const { contractId, choiceArgument } = command.ExerciseCommand;
      const target = this.created.find((c) => c.contractId === contractId && c.active);
      if (!target) throw new Error(`CONTRACT_NOT_FOUND(11,abc): ${contractId}`);
      // Every choice the client exercises consumes the declaration (cadf-declaration 0.6.0).
      archived.push(target);
      if ("snapshot" in choiceArgument) {
        const { logRoot, ...snapshot } = choiceArgument.snapshot;
        const size = String(Number(target.args.history.size) + 1);
        next = {
          ...target.args,
          ...snapshot,
          history: { size, root: logRoot, previous: contractId },
        };
      }
      if ("added" in choiceArgument)
        next = { ...target.args, observers: [...target.args.observers, ...choiceArgument.added] };
      if ("removed" in choiceArgument) {
        const { removed } = choiceArgument;
        next = {
          ...target.args,
          observers: target.args.observers.filter((o) => !removed.includes(o)),
        };
      }
    }
    for (const a of archived) a.active = false;
    const c = next === null ? null : this.create(params.commandId, next);
    if (this.loseNextReply) {
      this.loseNextReply = false;
      throw new Error("socket hang up");
    }
    if (c === null)
      return { transaction: { updateId: "1220arch", recordTime: this.recordTime, events: [] } };
    const blob = params.actAs.every((party) => asksForBlob(params.transactionFormat, party));
    return { transaction: this.tx(c, blob) };
  }

  private create(commandId: string, args: CreateArguments): Created {
    const n = this.created.length + 1;
    const c: Created = {
      contractId: `00cid${n}`,
      offset: 100 + n,
      updateId: `1220upd${n}`,
      commandId,
      recordTime: this.recordTime,
      args: structuredClone(args),
      active: true,
    };
    this.created.push(c);
    return c;
  }

  private event(c: Created, blob = true) {
    return {
      CreatedEvent: {
        contractId: c.contractId,
        templateId: this.templateId,
        createArgument: c.args,
        ...(blob ? { createdEventBlob: `blob-${c.contractId}` } : {}),
        offset: c.offset,
      },
    };
  }

  private tx(c: Created, blob = true) {
    return {
      updateId: c.updateId,
      commandId: c.commandId,
      recordTime: c.recordTime,
      effectiveAt: c.recordTime,
      offset: c.offset,
      ...(this.synchronizerId ? { synchronizerId: this.synchronizerId } : {}),
      events: [this.event(c, blob)],
    };
  }

  /** `includeCreatedEventBlob` of each active-contracts read. */
  readonly activeBlobRequests: boolean[] = [];

  async getActiveContracts(params: Parameters<DeclarationLedgerApi["getActiveContracts"]>[0]) {
    this.activeBlobRequests.push(params.includeCreatedEventBlob);
    return this.created
      .filter((c) => c.active)
      .map((c) => ({
        contractEntry: {
          JsActiveContract: { createdEvent: this.event(c).CreatedEvent, synchronizerId: "s" },
        },
      }));
  }

  async getUpdateByOffset(params: Parameters<DeclarationLedgerApi["getUpdateByOffset"]>[0]) {
    this.updateReads++;
    const c = this.created.find((x) => x.offset === params.offset);
    if (!c) throw new Error("not found");
    const blob = asksForBlob(params.updateFormat.includeTransactions, PUBLISHER);
    return { update: { Transaction: { value: this.tx(c, blob) } } };
  }
}
