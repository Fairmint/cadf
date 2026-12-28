/**
 * What an external publisher checks before its key signs a transaction that a participant prepared.
 *
 * The participant's word is taken for nothing. The hash is recomputed from the transaction's bytes. The
 * metadata must name the party, the command and the synchronizer that were asked for. And the whole
 * transaction, child nodes included, must be exactly what the command does. The children matter:
 * `CadfDeclaration_Advance` and the observer choices create the next declaration inside the choice, so a
 * signer that read only the root would sign a child with another Merkle root or another observer.
 *
 * `decodePreparedTransaction` returns the root nodes only. {@link decodeEveryNode} reads the same bytes with
 * Canton's generated protobuf types, lists every node as a root in a copy, and has that decoder read the
 * copy, so every node's Daml values go through it.
 *
 * The only module that imports the two optional peers (`external-ledger.ts` loads it when it is needed).
 */
import { PreparedTransaction } from "@canton-network/core-ledger-proto";
import {
  decodePreparedTransaction,
  isCantonProtocolError,
  type PreparedInputContract,
  type PreparedNode,
  verifyPreparedTransaction,
} from "@fairmint/canton-protocol/transaction";
import { DECLARATION_PACKAGE_NAME, DECLARATION_TEMPLATE } from "../internal/protocol.js";
import { sameInstant } from "../internal/time.js";
import { errorText, isRecord } from "../internal/util.js";
import type { CreateArguments, DeclarationCommand } from "./ledger.js";
import { type SigningRefusalCode, SigningRefusedError } from "./signing-refused.js";

/** For `external-party.ts`, so that this stays the only module that imports the peers. */
export { verifyPartyOnboardingTopology } from "@fairmint/canton-protocol/topology";

export const HASHING_SCHEME = "HASHING_SCHEME_VERSION_V2";

/** The transaction's own clock may differ from the signer's by this much. */
export const MAX_PREPARATION_SKEW_MS = 5 * 60 * 1000;

/** What the participant answered to a prepare. */
export interface PreparedAnswer {
  /** Base64, as the Ledger JSON API returns it. */
  preparedTransaction: string;
  /** The participant's hash, hex or base64. */
  preparedTransactionHash: string;
}

export interface SigningExpectation {
  /** The one acting party, and the signatory of every declaration. */
  party: string;
  commandId: string;
  synchronizerId: string;
  /** The package that every node must be of. */
  packageId: string;
  command: DeclarationCommand;
  /** The declaration the command must leave on the ledger, all of it; null for an archive. */
  creates: CreateArguments | null;
  /** The signer's own clock, in milliseconds. */
  now: number;
}

export interface CheckedTransaction {
  /** Recomputed here, 64 lowercase hex characters: the only hash to sign. */
  hash: string;
  /** The created declaration's id as the transaction states it (the ledger appends a suffix), null for an archive. */
  createdContractId: string | null;
}

type ProtoNodes = NonNullable<PreparedTransaction["transaction"]>["nodes"];
type ProtoNodeType = NonNullable<
  Extract<ProtoNodes[number]["versionedNode"], { oneofKind: "v1" }>["v1"]["nodeType"]
>;
type ProtoCreate = Extract<ProtoNodeType, { oneofKind: "create" }>["create"];
type ProtoValue = NonNullable<ProtoCreate["argument"]>;

export interface DecodedNode {
  nodeId: string;
  /** The node's Daml content, as the published decoder reads it. */
  content: PreparedNode;
  /** The protobuf node, for the fields that decoder leaves out. */
  proto: ProtoNodeType;
}

export interface DecodedTransaction {
  roots: string[];
  /** Every node, root or not. */
  nodes: DecodedNode[];
  inputContracts: ReadonlyArray<{ content: PreparedInputContract; proto: ProtoCreate }>;
  preparationTimeMicros: bigint;
  /** Whether it bounds the ledger time, which no declaration does. */
  boundsLedgerTime: boolean;
  globalKeyMappings: number;
}

function refuse(code: SigningRefusalCode, detail: string): never {
  throw new SigningRefusedError(code, detail);
}

export function decodeEveryNode(preparedTransaction: string): DecodedTransaction {
  const prepared = PreparedTransaction.fromBinary(
    Buffer.from(preparedTransaction, "base64"),
    // The hash may cover a field that this reader does not know: the two packages can differ in version.
    { readUnknownField: "throw" },
  );
  const { transaction, metadata } = prepared;
  if (transaction === undefined || metadata === undefined)
    return refuse("undecodable", "it has no transaction or no metadata");
  // A node id listed twice is refused by the decoder: a copy's roots must each name one node.
  const everyNodeARoot = PreparedTransaction.toBinary({
    ...prepared,
    transaction: { ...transaction, roots: transaction.nodes.map((node) => node.nodeId) },
  });
  const decoded = decodePreparedTransaction(everyNodeARoot);
  const nodes = transaction.nodes.map((node, index): DecodedNode => {
    const { versionedNode } = node;
    const content = decoded.roots[index];
    if (versionedNode.oneofKind !== "v1" || content === undefined)
      return refuse("undecodable", `node ${node.nodeId} is of an unknown version`);
    return { nodeId: node.nodeId, content, proto: versionedNode.v1.nodeType };
  });
  const inputContracts = metadata.inputContracts.map((input, index) => {
    const content = decoded.inputContracts[index];
    if (input.contract.oneofKind !== "v1" || content === undefined)
      return refuse("undecodable", "an input contract is of an unknown version");
    return { content, proto: input.contract.v1 };
  });
  return {
    roots: [...transaction.roots],
    nodes,
    inputContracts,
    preparationTimeMicros: decoded.metadata.preparationTimeMicros,
    boundsLedgerTime:
      metadata.minLedgerEffectiveTime !== undefined ||
      metadata.maxLedgerEffectiveTime !== undefined,
    globalKeyMappings: metadata.globalKeyMapping.length,
  };
}

/** The packages that the records, variants and enums inside a Daml value name. */
function* typePackages(value: ProtoValue | undefined): Generator<string> {
  // A declaration holds no maps, so a value in one is refused as a difference.
  if (value === undefined) return;
  const { sum } = value;
  if (sum.oneofKind === "record") {
    if (sum.record.recordId !== undefined) yield sum.record.recordId.packageId;
    for (const field of sum.record.fields) yield* typePackages(field.value);
  } else if (sum.oneofKind === "variant") {
    if (sum.variant.variantId !== undefined) yield sum.variant.variantId.packageId;
    yield* typePackages(sum.variant.value);
  } else if (sum.oneofKind === "enum") {
    if (sum.enum.enumId !== undefined) yield sum.enum.enumId.packageId;
  } else if (sum.oneofKind === "optional") {
    yield* typePackages(sum.optional.value);
  } else if (sum.oneofKind === "list") {
    for (const element of sum.list.elements) yield* typePackages(element);
  }
}

function checkTemplate(
  what: string,
  content: Pick<PreparedInputContract, "packageName" | "templateId">,
  packageId: string,
): void {
  const { packageName, templateId } = content;
  if (templateId.packageId !== packageId || packageName !== DECLARATION_PACKAGE_NAME)
    refuse("package", `${what} is of package ${packageName} ${templateId.packageId}`);
  const template = `${templateId.moduleName}:${templateId.entityName}`;
  if (template !== DECLARATION_TEMPLATE) refuse("package", `${what} is of template ${template}`);
}

function checkValuePackages(what: string, value: ProtoValue | undefined, packageId: string): void {
  for (const found of typePackages(value))
    if (found !== packageId) refuse("package", `${what} holds a value of package ${found}`);
}

function checkParties(what: string, actual: readonly string[], expected: readonly string[]): void {
  const sorted = [...actual].sort();
  const wanted = [...expected].sort();
  if (sorted.length !== wanted.length || sorted.some((party, i) => party !== wanted[i]))
    refuse("parties", `the ${what} are not exactly the expected parties`);
}

/** Fields whose Daml type is `Optional`: one that is `None` may be left out. */
const OPTIONAL_FIELDS: ReadonlySet<string> = new Set(["supersedes", "previous"]);

/** The path of the first difference between a decoded Daml value and the expected one, or null when they are equal. */
export function firstDifference(actual: unknown, expected: unknown, path = ""): string | null {
  const here = path === "" ? "value" : path;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return here;
    for (const [index, item] of expected.entries()) {
      const difference = firstDifference(actual[index], item, `${here}[${index}]`);
      if (difference !== null) return difference;
    }
    return null;
  }
  if (isRecord(expected)) {
    if (!isRecord(actual)) return here;
    const at = (key: string) => (path === "" ? key : `${path}.${key}`);
    for (const key of Object.keys(actual)) if (!Object.hasOwn(expected, key)) return at(key);
    for (const [key, item] of Object.entries(expected)) {
      const present = Object.hasOwn(actual, key);
      if (!present && item === null && OPTIONAL_FIELDS.has(key)) continue;
      const difference = present ? firstDifference(actual[key], item, at(key)) : at(key);
      if (difference !== null) return difference;
    }
    return null;
  }
  if (actual === expected) return null;
  // The one `Time` of a declaration: the decoder and the publisher may write its fraction differently.
  if (/(^|\.)asOf$/.test(path) && typeof actual === "string" && typeof expected === "string")
    return sameInstant(actual, expected) ? null : here;
  return here;
}

/** A contract id: a version byte and at least a 32-byte hash. The participant may add a suffix. */
const CONTRACT_ID = /^00[0-9a-f]{64}([0-9a-f]{2})*$/;

/** Holds a create, or an input contract (which Canton states as one), to its parties and its package. */
function checkContract(
  what: string,
  proto: ProtoCreate,
  content: Pick<PreparedInputContract, "contractId" | "packageName" | "templateId">,
  expected: { party: string; packageId: string; observers: readonly string[] },
): void {
  checkTemplate(what, content, expected.packageId);
  checkValuePackages(what, proto.argument, expected.packageId);
  checkParties(`signatories of ${what}`, proto.signatories, [expected.party]);
  checkParties(`stakeholders of ${what}`, proto.stakeholders, [
    expected.party,
    ...expected.observers,
  ]);
  if (!CONTRACT_ID.test(content.contractId)) refuse("contract", `${what} has no contract id`);
  if (proto.key !== undefined) refuse("contract", `${what} has a contract key`);
}

function checkCreate(
  node: DecodedNode,
  expected: SigningExpectation,
  creates: CreateArguments,
): string {
  const { content, proto } = node;
  if (content.kind !== "create" || proto.oneofKind !== "create")
    return refuse("nodes", `node ${node.nodeId} is ${content.kind}, not a create`);
  const what = "the created declaration";
  checkTemplate(what, content, expected.packageId);
  const difference = firstDifference(content.argument, creates);
  if (difference !== null)
    refuse("arguments", `${what} differs from the publisher's at ${difference}`);
  checkContract(what, proto.create, content, { ...expected, observers: creates.observers });
  return content.contractId;
}

type Exercise = Extract<DeclarationCommand, { ExerciseCommand: unknown }>["ExerciseCommand"];

/**
 * What the publisher's own record says of the declaration that `command` consumes. Its id is in the command. Of
 * its content, an advance copies the publisher, the feed, the observers and the log's size, and an observer
 * change copies all but the observers. The rest of an advanced declaration, and all of an archived one but
 * its publisher, is not compared: it does not reach the ledger again.
 */
function checkConsumed(
  argument: unknown,
  { choiceArgument }: Exercise,
  { party, creates }: SigningExpectation,
): string[] {
  const what = "the consumed declaration";
  const head = isRecord(argument) ? argument : {};
  const { observers } = head;
  if (!Array.isArray(observers) || !observers.every((o): o is string => typeof o === "string"))
    return refuse("consumed", `${what} has no list of observers`);
  const expect = (actual: unknown, wanted: unknown, name: string) => {
    if (firstDifference(actual, wanted, name) !== null)
      refuse("consumed", `${what} differs from the publisher's record at ${name}`);
  };
  expect(head.publisher, party, "publisher");
  if (creates === null) return observers;
  expect(head.feedId, creates.feedId, "feedId");
  if ("snapshot" in choiceArgument) {
    expect(observers, creates.observers, "observers");
    const size = isRecord(head.history) ? head.history.size : undefined;
    expect(size, String(BigInt(creates.history.size) - 1n), "history.size");
    return observers;
  }
  const { observers: _, ...rest } = creates;
  const { observers: __, ...held } = head;
  const difference = firstDifference(held, rest);
  if (difference !== null)
    refuse("consumed", `${what} differs from the publisher's record at ${difference}`);
  if ("added" in choiceArgument)
    expect([...observers, ...choiceArgument.added], creates.observers, "observers");
  if ("removed" in choiceArgument) {
    const { removed } = choiceArgument;
    if (!removed.every((o) => observers.includes(o)))
      refuse("consumed", `${what} does not have the observers to remove`);
    expect(
      observers.filter((o) => !removed.includes(o)),
      creates.observers,
      "observers",
    );
  }
  return observers;
}

function checkExercise(
  node: DecodedNode,
  command: Exercise,
  { party, packageId }: SigningExpectation,
  observers: readonly string[],
): { children: string[]; result: ProtoValue | undefined } {
  const { content, proto } = node;
  if (content.kind !== "exercise" || proto.oneofKind !== "exercise")
    return refuse("nodes", `the root is ${content.kind}, not an exercise`);
  const { exercise } = proto;
  checkTemplate("the exercise", content, packageId);
  if (content.interfaceId !== undefined)
    refuse("contract", "the choice is exercised through an interface");
  if (content.contractId !== command.contractId)
    refuse("contract", "the exercise is not on the declaration the command names");
  if (content.choice !== command.choice) refuse("contract", `the choice is ${content.choice}`);
  if (!content.consuming) refuse("contract", "the choice does not consume the declaration");
  if (exercise.byKey || exercise.key !== undefined)
    refuse("contract", "the choice is exercised by key");
  if (content.externalCalls.length > 0) refuse("contract", "the choice makes an external call");
  // Archive's argument is of Daml's own library, which is not the declaration's package.
  if (command.choice !== "Archive")
    checkValuePackages("the choice argument", exercise.chosenValue, packageId);
  const difference = firstDifference(content.argument, command.choiceArgument);
  if (difference !== null) refuse("arguments", `the choice argument differs at ${difference}`);
  checkParties("acting parties", content.actingParties, [party]);
  checkParties("signatories of the exercise", exercise.signatories, [party]);
  checkParties("stakeholders of the exercise", exercise.stakeholders, [party, ...observers]);
  checkParties("choice observers", exercise.choiceObservers, []);
  return { children: [...exercise.children], result: exercise.exerciseResult };
}

/** The transaction with its hash recomputed and its metadata held to what was asked for. */
async function verified(answer: PreparedAnswer, expected: SigningExpectation) {
  const { party, commandId, synchronizerId } = expected;
  try {
    const { hash } = await verifyPreparedTransaction({
      preparedTransaction: answer.preparedTransaction,
      hashingScheme: HASHING_SCHEME,
      hash: answer.preparedTransactionHash,
      expected: { actAs: [party], commandId, synchronizerId },
    });
    return { hash, decoded: decodeEveryNode(answer.preparedTransaction) };
  } catch (error) {
    if (error instanceof SigningRefusedError) throw error;
    if (isCantonProtocolError(error)) {
      const { code, field, message } = error;
      if (code === "HASH_MISMATCH") return refuse("hash", message);
      if (code === "UNEXPECTED") return refuse("metadata", `${message} (${field})`);
      // A platform without SHA-256, or a party that is not one, is the host's to fix: nothing was refused.
      if (code === "UNSUPPORTED" || field?.startsWith("expected")) throw error;
    }
    return refuse("undecodable", errorText(error));
  }
}

/** Throws a {@link SigningRefusedError} unless the transaction does exactly what `expected` says, and nothing else. */
export async function checkPreparedTransaction(
  answer: PreparedAnswer,
  expected: SigningExpectation,
): Promise<CheckedTransaction> {
  const { command, creates, party } = expected;
  const { hash, decoded } = await verified(answer, expected);

  const skewMs = Math.abs(Number(decoded.preparationTimeMicros / 1000n) - expected.now);
  if (skewMs > MAX_PREPARATION_SKEW_MS)
    refuse(
      "metadata",
      `it was prepared ${Math.round(skewMs / 1000)}s away from this machine's clock`,
    );
  if (decoded.boundsLedgerTime) refuse("metadata", "it bounds the ledger time");
  if (decoded.globalKeyMappings > 0) refuse("contract", "it resolves contract keys");
  if (creates !== null && creates.publisher !== party)
    refuse("arguments", "the declaration's publisher is not the signing party");

  const exercise = "ExerciseCommand" in command ? command.ExerciseCommand : null;
  const nodeCount = (exercise === null ? 0 : 1) + (creates === null ? 0 : 1);
  const [rootId, ...otherRoots] = decoded.roots;
  const root = decoded.nodes.find((node) => node.nodeId === rootId);
  if (root === undefined || otherRoots.length > 0 || decoded.nodes.length !== nodeCount)
    return refuse(
      "nodes",
      `it has ${decoded.nodes.length} nodes and ${decoded.roots.length} roots, where the command makes ${nodeCount} with 1 root`,
    );

  if (exercise === null) {
    if (creates === null) return refuse("arguments", "a create with no declaration to expect");
    if (decoded.inputContracts.length > 0) refuse("consumed", "a create uses no input contract");
    return { hash, createdContractId: checkCreate(root, expected, creates) };
  }

  const [input, ...otherInputs] = decoded.inputContracts;
  if (input === undefined || otherInputs.length > 0)
    return refuse("consumed", `it uses ${decoded.inputContracts.length} input contracts, not one`);
  if (input.content.contractId !== exercise.contractId)
    refuse("consumed", "the input contract is not the declaration the command names");
  const observers = checkConsumed(input.content.argument, exercise, expected);
  checkContract("the consumed declaration", input.proto, input.content, { ...expected, observers });
  const { children, result } = checkExercise(root, exercise, expected, observers);
  if (creates === null) {
    if (children.length > 0) refuse("nodes", "an archive has no child node");
    return { hash, createdContractId: null };
  }
  const child = decoded.nodes.find((node) => node.nodeId !== rootId);
  if (child === undefined || children.length !== 1 || children[0] !== child.nodeId)
    return refuse("nodes", "the created declaration is not the one child of the exercise");
  const createdContractId = checkCreate(child, expected, creates);
  if (createdContractId === exercise.contractId)
    refuse("contract", "the created declaration has the id of the consumed one");
  if (
    result !== undefined &&
    (result.sum.oneofKind !== "contractId" || result.sum.contractId !== createdContractId)
  )
    refuse("arguments", "the choice does not return the created declaration");
  return { hash, createdContractId };
}
