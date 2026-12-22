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
 * (`LOCAL_VERDICT_INACTIVE_CONTRACTS`). The exercise names its template by
 * package name and pins the package with `packageIdSelectionPreference` (or,
 * deprecated, by package id). A package not in `vetted` is refused as Canton
 * 3.x routing refuses one an informee has not vetted, before submission:
 * `INVALID_PRESCRIBED_SYNCHRONIZER_ID` when the disclosed contract names its
 * synchronizer, `NO_SYNCHRONIZER_FOR_SUBMISSION` when it does not. As under
 * smart contract upgrades, a contract created under one package is exercised
 * through the selected one, and the exercised event reports that package.
 * The exercise returns the contract's create arguments.
 */
import type { LedgerDeclaration } from "../../src/validate/ledger.js";
import { CADF_CHECK_PACKAGE_ID } from "../../src/validate/packages.js";

const PACKAGE_ID_TEMPLATE = /^([0-9a-f]{64}):Cadf\.Declaration:CadfDeclaration$/;
const BY_NAME = "#cadf-declaration:Cadf.Declaration:CadfDeclaration";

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
    packageIdSelectionPreference?: string[];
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
  /** Package ids every participant of a check vets (default: the released check package). */
  readonly vetted = new Set<string>([CADF_CHECK_PACKAGE_ID]);
  /** When set, a synchronizer the participant is not connected to. */
  unconnected: string | null = null;
  /** When set, a package-name exercise runs this package, ignoring the preference. */
  selectInstead: string | null = null;
  /** When set, the exercised event reports this template id instead of the exercised one. */
  reportTemplateId: string | null = null;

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
    const preferred = commands.packageIdSelectionPreference?.[0];
    const exercisedPackage = !exercise
      ? undefined
      : exercise.templateId === BY_NAME
        ? (this.selectInstead ?? preferred)
        : PACKAGE_ID_TEMPLATE.exec(exercise.templateId)?.[1];
    if (
      !exercise ||
      exercise.choice !== "CadfDeclaration_Check" ||
      exercisedPackage === undefined ||
      actAs.length !== 1 ||
      exercise.choiceArgument.checker !== actAs[0]
    ) {
      return reply(400, { code: "INVALID_ARGUMENT" });
    }
    // As the endpoint does when it decodes the request; an empty id is none.
    if (commands.disclosedContracts?.some((d) => typeof d.synchronizerId !== "string"))
      return new Response(
        "Invalid value for: body (Missing required field at 'synchronizerId' at 'commands.disclosedContracts')",
        { status: 400 },
      );
    if (commands.disclosedContracts?.some((d) => d.synchronizerId === this.unconnected))
      return reply(400, {
        code: "INVALID_PRESCRIBED_SYNCHRONIZER_ID",
        cause: `Cannot submit transaction to prescribed synchronizer \`${this.unconnected}\` because: cannot resolve ${this.unconnected} to a physical synchronizer id`,
      });
    if (!this.vetted.has(exercisedPackage)) {
      // Canton 3.x routing checks vetting before submission and answers with a routing code.
      const prescribed = (commands.disclosedContracts ?? []).find(
        (d) => d.contractId === exercise.contractId,
      )?.synchronizerId;
      const reason = (sync: string) =>
        `Some packages are not known to all informees on synchronizer ${sync}: ${exercisedPackage}`;
      const sync = this.contracts.get(exercise.contractId)?.synchronizerId ?? "unknown::1220";
      return prescribed
        ? reply(400, {
            code: "INVALID_PRESCRIBED_SYNCHRONIZER_ID",
            cause: `Cannot submit transaction to prescribed synchronizer \`${prescribed}\` because: ${reason(prescribed)}`,
            context: { synchronizerId: prescribed },
          })
        : reply(400, {
            code: "NO_SYNCHRONIZER_FOR_SUBMISSION",
            cause: `No valid synchronizer for submission found. Discarded synchronizers: ${sync}: ${reason(sync)}`,
          });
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
    if (disclosed.synchronizerId && disclosed.synchronizerId !== contract.synchronizerId) {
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
                  // The template whose choice ran: the exercised package, not the creation one.
                  templateId:
                    this.reportTemplateId ?? `${exercisedPackage}:Cadf.Declaration:CadfDeclaration`,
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
