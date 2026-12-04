/**
 * A fake Ledger JSON API v2 for the disclosure check: it answers
 * `POST /v2/commands/submit-and-wait-for-transaction` as a participant does
 * for an exercise of `CadfDeclaration_Check` on an explicitly disclosed
 * contract. No network: tests pass `fetch` to the fetcher.
 *
 * Like Canton, it refuses a disclosed contract whose blob does not match the
 * contract id (`DISCLOSED_CONTRACT_AUTHENTICATION_FAILED`), whose template id
 * is not the blob's (`INVALID_DISCLOSED_CONTRACT`) or whose synchronizer is not
 * the contract's (`DISCLOSED_CONTRACTS_SYNCHRONIZER_ID_MISMATCH`), and the
 * publisher's participant refuses an archived contract at confirmation
 * (`LOCAL_VERDICT_INACTIVE_CONTRACTS`). The exercise returns the contract's
 * create arguments.
 */
import type { LedgerDeclaration } from "../../src/validate/ledger.js";

export interface FakeContract {
  blob: string;
  /** Package-id form. */
  templateId: string;
  synchronizerId: string;
  active: boolean;
  declaration: LedgerDeclaration;
}

/** The request body the disclosure fetcher sends, as the fake reads it. */
export interface SubmitBody {
  commands: {
    commands: {
      ExerciseCommand?: {
        templateId: string;
        contractId: string;
        choice: string;
        choiceArgument: { checker: string };
      };
    }[];
    commandId: string;
    actAs: string[];
    userId?: string;
    disclosedContracts?: {
      contractId: string;
      createdEventBlob: string;
      templateId?: string;
      synchronizerId?: string;
    }[];
    synchronizerId?: string;
  };
  transactionFormat: {
    eventFormat: { filtersByParty: Record<string, unknown>; verbose: boolean };
    transactionShape: string;
  };
}

export interface SeenSubmit {
  url: string;
  auth: string | null;
  body: SubmitBody;
}

type Json = Record<string, unknown>;

export class FakeDisclosureLedger {
  readonly contracts = new Map<string, FakeContract>();
  readonly seen: SeenSubmit[] = [];
  /** When set, every submit answers this status and body instead (a setup failure). */
  failWith: { status: number; body: Json } | null = null;
  /** Parties the participant hosts with submission rights. */
  readonly hosted = new Set<string>();

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body)) as SubmitBody;
    this.seen.push({ url, auth: new Headers(init?.headers).get("authorization"), body });
    const reply = (status: number, payload: unknown) =>
      new Response(JSON.stringify(payload), { status });
    if (this.failWith) return reply(this.failWith.status, this.failWith.body);
    if (!url.endsWith("/v2/commands/submit-and-wait-for-transaction")) {
      return reply(404, { code: "NOT_FOUND" });
    }
    const { commands, transactionFormat: format } = body;
    const actAs = commands.actAs;
    const exercise = commands.commands[0]?.ExerciseCommand;
    if (
      !exercise ||
      exercise.choice !== "CadfDeclaration_Check" ||
      exercise.templateId !== "#cadf-declaration:Cadf.Declaration:CadfDeclaration" ||
      actAs.length !== 1 ||
      exercise.choiceArgument.checker !== actAs[0]
    ) {
      return reply(400, { code: "INVALID_ARGUMENT" });
    }
    const checker = actAs[0] as string;
    if (!this.hosted.has(checker)) return reply(403, { code: "PERMISSION_DENIED" });
    const contractId = exercise.contractId;
    const disclosed = (commands.disclosedContracts ?? []).find((d) => d.contractId === contractId);
    const contract = this.contracts.get(contractId);
    // The checker sees nothing but what it discloses.
    if (!disclosed || !contract) return reply(404, { code: "CONTRACT_NOT_FOUND" });
    if (disclosed.createdEventBlob !== contract.blob) {
      return reply(400, { code: "DISCLOSED_CONTRACT_AUTHENTICATION_FAILED" });
    }
    if (disclosed.templateId !== undefined && disclosed.templateId !== contract.templateId) {
      return reply(400, { code: "INVALID_DISCLOSED_CONTRACT" });
    }
    if (
      disclosed.synchronizerId !== undefined &&
      disclosed.synchronizerId !== contract.synchronizerId
    ) {
      return reply(400, { code: "DISCLOSED_CONTRACTS_SYNCHRONIZER_ID_MISMATCH" });
    }
    if (!contract.active) return reply(409, { code: "LOCAL_VERDICT_INACTIVE_CONTRACTS" });
    // A nonconsuming exercise is in the ledger-effects shape only.
    const effects = format.transactionShape === "TRANSACTION_SHAPE_LEDGER_EFFECTS";
    const d = contract.declaration;
    return reply(200, {
      transaction: {
        updateId: `1220check${this.seen.length}`,
        commandId: commands.commandId,
        recordTime: "2027-01-06T00:00:00Z",
        synchronizerId: contract.synchronizerId,
        events: effects
          ? [
              {
                ExercisedEvent: {
                  contractId,
                  templateId: contract.templateId,
                  choice: "CadfDeclaration_Check",
                  choiceArgument: { checker },
                  actingParties: [checker],
                  consuming: false,
                  exerciseResult: d,
                },
              },
            ]
          : [],
      },
    });
  }) as typeof fetch;
}
