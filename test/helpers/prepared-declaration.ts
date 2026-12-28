/**
 * What an honest participant answers for a declaration command: a prepared transaction built with Canton's generated
 * protobuf types, in the shape of a real one (field labels, type ids, a node seed per node, the consumed contract as
 * an input contract, the physical synchronizer id).
 */
import {
  type DamlTransaction_Node,
  type Metadata_InputContract,
  PreparedTransaction,
} from "@canton-network/core-ledger-proto";
import { hashPreparedTransaction } from "@fairmint/canton-protocol/transaction";
import type { CreateArguments, DeclarationCommand } from "../../src/canton/index.js";
import {
  HASHING_SCHEME,
  type PreparedAnswer,
  type SigningExpectation,
} from "../../src/canton/prepared-transaction.js";

export type NodeType = Extract<
  DamlTransaction_Node["versionedNode"],
  { oneofKind: "v1" }
>["v1"]["nodeType"];
export type Create = Extract<NodeType, { oneofKind: "create" }>["create"];
export type Exercise = Extract<NodeType, { oneofKind: "exercise" }>["exercise"];
export type Value = NonNullable<Create["argument"]>;

const MODULE = "Cadf.Declaration";
const ENTITY = "CadfDeclaration";

const text = (value: string): Value => ({ sum: { oneofKind: "text", text: value } });
const int = (value: string): Value => ({ sum: { oneofKind: "int64", int64: value } });
const time = (value: string): Value => ({
  sum: { oneofKind: "timestamp", timestamp: String(BigInt(Date.parse(value)) * 1000n) },
});
const party = (value: string): Value => ({ sum: { oneofKind: "party", party: value } });
const contract = (value: string): Value => ({
  sum: { oneofKind: "contractId", contractId: value },
});
const list = (values: Value[]): Value => ({
  sum: { oneofKind: "list", list: { elements: values } },
});
const optional = (value: Value | null): Value => ({
  sum: { oneofKind: "optional", optional: value === null ? {} : { value } },
});

type Snapshot = Omit<CreateArguments, "publisher" | "observers" | "feedId" | "history">;

/** The values of one package's declarations. */
function valuesOf(packageId: string) {
  const typeId = (entityName: string, moduleName = MODULE, id = packageId) => ({
    packageId: id,
    moduleName,
    entityName,
  });
  const record = (recordId: ReturnType<typeof typeId>, fields: Record<string, Value>): Value => ({
    sum: {
      oneofKind: "record",
      record: {
        recordId,
        fields: Object.entries(fields).map(([label, value]) => ({ label, value })),
      },
    },
  });
  const snapshotFields = (s: Snapshot): Record<string, Value> => ({
    asOf: time(s.asOf),
    specVersion: text(s.specVersion),
    profiles: list(s.profiles.map(text)),
    methodologyHash: text(s.methodologyHash),
    mode: { sum: { oneofKind: "enum", enum: { enumId: typeId("Mode"), constructor: s.mode } } },
    merkleRoot: text(s.merkleRoot),
    items: list(s.items.map(text)),
    signingKeyId: text(s.signingKeyId),
    revision: int(s.revision),
    supersedes: optional(s.supersedes === null ? null : contract(s.supersedes)),
  });
  const declaration = (d: CreateArguments): Value =>
    record(typeId(ENTITY), {
      publisher: party(d.publisher),
      observers: list(d.observers.map(party)),
      feedId: text(d.feedId),
      ...snapshotFields(d),
      history: record(typeId("History"), {
        size: int(d.history.size),
        root: text(d.history.root),
        previous: optional(d.history.previous === null ? null : contract(d.history.previous)),
      }),
    });
  const create = (contractId: string, d: CreateArguments): Create => ({
    lfVersion: "2.1",
    contractId,
    packageName: "cadf-declaration",
    templateId: typeId(ENTITY),
    argument: declaration(d),
    signatories: [d.publisher],
    stakeholders: [d.publisher, ...d.observers],
  });
  const choice = (
    argument: Extract<
      DeclarationCommand,
      { ExerciseCommand: unknown }
    >["ExerciseCommand"]["choiceArgument"],
  ): Value => {
    if ("snapshot" in argument) {
      const { logRoot, ...snapshot } = argument.snapshot;
      const fields = { ...snapshotFields(snapshot), logRoot: text(logRoot) };
      return record(typeId("CadfDeclaration_Advance"), {
        snapshot: record(typeId("Snapshot"), fields),
      });
    }
    if ("added" in argument)
      return record(typeId("CadfDeclaration_AddObservers"), {
        added: list(argument.added.map(party)),
      });
    if ("removed" in argument)
      return record(typeId("CadfDeclaration_RemoveObservers"), {
        removed: list(argument.removed.map(party)),
      });
    // `Archive` is of Daml's own library.
    return record(typeId("Archive", "DA.Internal.Template", "cd".repeat(32)), {});
  };
  return { typeId, create, choice };
}

const node = (nodeId: string, nodeType: NodeType): DamlTransaction_Node => ({
  nodeId,
  versionedNode: { oneofKind: "v1", v1: { nodeType } },
});

/** `preparedTransaction` for these bytes, with the hash an honest participant gives. */
export async function answerOf(prepared: PreparedTransaction): Promise<PreparedAnswer> {
  const bytes = PreparedTransaction.toBinary(prepared);
  return {
    preparedTransaction: Buffer.from(bytes).toString("base64"),
    // Canton's scheme cannot hash some malformed transactions; the signer must refuse those whatever the hash says.
    preparedTransactionHash: await hashPreparedTransaction(bytes, HASHING_SCHEME).catch(() =>
      "00".repeat(32),
    ),
  };
}

/**
 * Prepares `expected.command` on `head`, the declaration it consumes (null for a create). The created
 * declaration gets the id `createdId`. `change` alters the transaction before it is hashed.
 */
export async function prepareDeclaration(
  expected: SigningExpectation,
  head: CreateArguments | null,
  createdId: string,
  change: (prepared: PreparedTransaction) => void = () => {},
): Promise<PreparedAnswer> {
  const { command, creates, now, packageId } = expected;
  const values = valuesOf(packageId);
  const nodes: DamlTransaction_Node[] = [];
  const inputContracts: Metadata_InputContract[] = [];
  const exercise = "ExerciseCommand" in command ? command.ExerciseCommand : null;
  if (creates !== null) {
    const create = values.create(createdId, creates);
    // A child stands before its parent, as Canton lists them.
    nodes.push(node(exercise === null ? "0" : "1", { oneofKind: "create", create }));
  }
  if (exercise !== null) {
    if (head === null) throw new Error("an exercise consumes a declaration");
    const { contractId, choice, choiceArgument } = exercise;
    nodes.push(
      node("0", {
        oneofKind: "exercise",
        exercise: {
          lfVersion: "2.1",
          contractId,
          packageName: "cadf-declaration",
          templateId: values.typeId(ENTITY),
          signatories: [head.publisher],
          stakeholders: [head.publisher, ...head.observers],
          actingParties: [expected.party],
          choiceId: choice,
          chosenValue: values.choice(choiceArgument),
          consuming: true,
          children: creates === null ? [] : ["1"],
          exerciseResult:
            creates === null ? { sum: { oneofKind: "unit", unit: {} } } : contract(createdId),
          choiceObservers: [],
          byKey: false,
          externalCallResults: [],
        },
      }),
    );
    inputContracts.push({
      contract: { oneofKind: "v1", v1: values.create(contractId, head) },
      createdAt: BigInt(now) * 1000n,
      eventBlob: new Uint8Array([1]),
    });
  }
  const prepared = PreparedTransaction.create({
    transaction: {
      version: "2.1",
      roots: ["0"],
      nodes,
      nodeSeeds: nodes.map(({ nodeId }) => ({
        nodeId: Number(nodeId),
        seed: new Uint8Array(32).fill(Number(nodeId) + 7),
      })),
    },
    metadata: {
      submitterInfo: { actAs: [expected.party], commandId: expected.commandId },
      synchronizerId: `${expected.synchronizerId}::35-0`,
      mediatorGroup: 0,
      transactionUuid: "00000000-0000-4000-8000-000000000001",
      preparationTime: BigInt(now) * 1000n,
      inputContracts,
      globalKeyMapping: [],
    },
  });
  change(prepared);
  return answerOf(prepared);
}
