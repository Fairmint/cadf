/**
 * What `externalPartyLedger` reads before it signs. Each dishonest transaction has the right hash of its own
 * content, so only the reading of that content can refuse it.
 */
import type { PreparedTransaction } from "@canton-network/core-ledger-proto";
import { hashPreparedTransaction } from "@fairmint/canton-protocol/transaction";
import { describe, expect, it } from "vitest";
import {
  CADF_DECLARATION_PACKAGE_ID,
  CADF_DECLARATION_TEMPLATE_ID,
  type CreateArguments,
  type DeclarationCommand,
  SigningRefusedError,
} from "../../src/canton/index.js";
import { snapshotArguments } from "../../src/canton/ledger.js";
import {
  checkPreparedTransaction,
  decodeEveryNode,
  firstDifference,
  HASHING_SCHEME,
  MAX_PREPARATION_SKEW_MS,
  type SigningExpectation,
} from "../../src/canton/prepared-transaction.js";
import { CAPTURED_HASH, CAPTURED_TRANSACTION } from "../fixtures/captured-transaction.js";
import {
  type Create,
  type Exercise,
  prepareDeclaration,
  type Value,
} from "../helpers/prepared-declaration.js";

const NAMESPACE = `1220${"11".repeat(32)}`;
const PUBLISHER = `example-publisher::${NAMESPACE}`;
const OBSERVER = `example-observer::${NAMESPACE}`;
const STRANGER = `stranger::1220${"ab".repeat(32)}`;
const HEAD_ID = `00${"22".repeat(32)}`;
const CREATED_ID = `00${"33".repeat(32)}`;
const OTHER_HEX = "ab".repeat(32);
const NOW = Date.parse("2026-01-02T03:04:05.000Z");

const first: CreateArguments = {
  publisher: PUBLISHER,
  observers: [],
  feedId: "example-feed",
  asOf: "2026-01-01T00:00:00Z",
  specVersion: "0.6",
  profiles: ["example/0.1"],
  methodologyHash: "44".repeat(32),
  mode: "Root",
  merkleRoot: "55".repeat(32),
  items: [],
  signingKeyId: "example-key",
  revision: "1",
  supersedes: null,
  history: { size: "1", root: "66".repeat(32), previous: null },
};
const second: CreateArguments = {
  ...first,
  asOf: "2026-01-02T00:00:00Z",
  merkleRoot: "88".repeat(32),
  history: { size: "2", root: "99".repeat(32), previous: HEAD_ID },
};
const watched: CreateArguments = { ...second, observers: [OBSERVER] };

interface Case {
  command: DeclarationCommand;
  head: CreateArguments | null;
  creates: CreateArguments | null;
}

type Choice = Extract<DeclarationCommand, { ExerciseCommand: unknown }>["ExerciseCommand"];
const exercise = (
  choice: Choice["choice"],
  choiceArgument: Choice["choiceArgument"],
): DeclarationCommand => ({
  ExerciseCommand: {
    templateId: CADF_DECLARATION_TEMPLATE_ID,
    contractId: HEAD_ID,
    choice,
    choiceArgument,
  },
});

const create: Case = {
  command: {
    CreateCommand: { templateId: CADF_DECLARATION_TEMPLATE_ID, createArguments: first },
  },
  head: null,
  creates: first,
};
const advance: Case = {
  command: exercise("CadfDeclaration_Advance", { snapshot: snapshotArguments(second) }),
  head: first,
  creates: second,
};
const correction: CreateArguments = {
  ...second,
  asOf: first.asOf,
  mode: "Full",
  items: ["salt:{}"],
  revision: "2",
  supersedes: HEAD_ID,
};
const correct: Case = {
  command: exercise("CadfDeclaration_Advance", { snapshot: snapshotArguments(correction) }),
  head: first,
  creates: correction,
};
const addObserver: Case = {
  command: exercise("CadfDeclaration_AddObservers", { added: [OBSERVER] }),
  head: second,
  creates: watched,
};
const removeObserver: Case = {
  command: exercise("CadfDeclaration_RemoveObservers", { removed: [OBSERVER] }),
  head: watched,
  creates: second,
};
const archive: Case = { command: exercise("Archive", {}), head: first, creates: null };
const CASES = { create, advance, correct, addObserver, removeObserver, archive };

const expectation = ({ command, creates }: Case): SigningExpectation => ({
  party: PUBLISHER,
  commandId: "example-command",
  synchronizerId: `example-synchronizer::${NAMESPACE}`,
  packageId: CADF_DECLARATION_PACKAGE_ID,
  command,
  creates,
  now: NOW,
});

const prepare = (c: Case, change?: (prepared: PreparedTransaction) => void) =>
  prepareDeclaration(expectation(c), c.head, CREATED_ID, change);

/** Why the signer refuses the transaction of `c` with `change`, or what else came of it. */
async function refusal(
  c: Case,
  change: (prepared: PreparedTransaction) => void = () => {},
  expected: Partial<SigningExpectation> = {},
): Promise<unknown> {
  return checkPreparedTransaction(await prepare(c, change), {
    ...expectation(c),
    ...expected,
  }).then(
    () => "signed",
    (error: unknown) => (error instanceof SigningRefusedError ? error.reason : error),
  );
}

type Nodes = NonNullable<PreparedTransaction["transaction"]>;
const transactionOf = ({ transaction }: PreparedTransaction): Nodes => {
  if (!transaction) throw new Error("no transaction");
  return transaction;
};
const metadataOf = ({ metadata }: PreparedTransaction) => {
  if (!metadata) throw new Error("no metadata");
  return metadata;
};
const submitterOf = (p: PreparedTransaction) => {
  const { submitterInfo } = metadataOf(p);
  if (!submitterInfo) throw new Error("no submitter");
  return submitterInfo;
};
function createOf(p: PreparedTransaction): Create {
  for (const { versionedNode: v } of transactionOf(p).nodes)
    if (v.oneofKind === "v1" && v.v1.nodeType.oneofKind === "create") return v.v1.nodeType.create;
  throw new Error("no create");
}
function exerciseOf(p: PreparedTransaction): Exercise {
  for (const { versionedNode: v } of transactionOf(p).nodes)
    if (v.oneofKind === "v1" && v.v1.nodeType.oneofKind === "exercise")
      return v.v1.nodeType.exercise;
  throw new Error("no exercise");
}
function inputOf(p: PreparedTransaction): Create {
  const contract = metadataOf(p).inputContracts[0]?.contract;
  if (contract?.oneofKind !== "v1") throw new Error("no input contract");
  return contract.v1;
}
function field(value: Value | undefined, ...path: string[]): Value {
  let at = value;
  for (const label of path) {
    const fields: { label: string; value?: Value }[] =
      at?.sum.oneofKind === "record" ? at.sum.record.fields : [];
    at = fields.find((f) => f.label === label)?.value;
  }
  if (!at) throw new Error(`no ${path.join(".")}`);
  return at;
}
const setText = (value: Value, text = OTHER_HEX) => {
  value.sum = { oneofKind: "text", text };
};
/** Adds an observer in the argument and among the stakeholders, as a real node would have to. */
function addStranger(node: Create): void {
  const { sum } = field(node.argument, "observers");
  if (sum.oneofKind !== "list") throw new Error("no list");
  sum.list.elements.push({ sum: { oneofKind: "party", party: STRANGER } });
  node.stakeholders.push(STRANGER);
}
/** A second declaration beside the expected nodes, hashed like any other. */
function addNode(p: PreparedTransaction): void {
  const model = metadataOf(p).inputContracts.length > 0 ? inputOf(p) : createOf(p);
  const transaction = transactionOf(p);
  transaction.nodes.push({
    nodeId: "99",
    versionedNode: {
      oneofKind: "v1",
      v1: { nodeType: { oneofKind: "create", create: { ...model, contractId: `00${OTHER_HEX}` } } },
    },
  });
  transaction.nodeSeeds.push({ nodeId: 99, seed: new Uint8Array(32).fill(1) });
}
const otherPackage = (node: Create | Exercise) => {
  if (!node.templateId) throw new Error("no template");
  node.templateId.packageId = OTHER_HEX;
};

type Change = [what: string, reason: string, change: (p: PreparedTransaction) => void];

const ANY: Change[] = [
  [
    "a bound on the ledger time",
    "metadata",
    (p) => {
      metadataOf(p).maxLedgerEffectiveTime = BigInt(NOW) * 1000n;
    },
  ],
  [
    "a second root",
    "nodes",
    (p) => {
      addNode(p);
      transactionOf(p).roots.push("99");
    },
  ],
  [
    "another command id",
    "metadata",
    (p) => {
      submitterOf(p).commandId = "other";
    },
  ],
  [
    "a second acting party",
    "metadata",
    (p) => {
      submitterOf(p).actAs.push(STRANGER);
    },
  ],
  [
    "another synchronizer",
    "metadata",
    (p) => {
      metadataOf(p).synchronizerId = `other::${NAMESPACE}::35-0`;
    },
  ],
  [
    "no nodes",
    "undecodable",
    (p) => {
      transactionOf(p).nodes = [];
    },
  ],
];
/** On the created declaration, a root or the child of a choice. */
const CREATED: Change[] = [
  [
    "a short id",
    "contract",
    (p) => {
      createOf(p).contractId = "00";
    },
  ],
  ["another Merkle root", "arguments", (p) => setText(field(createOf(p).argument, "merkleRoot"))],
  ["another log root", "arguments", (p) => setText(field(createOf(p).argument, "history", "root"))],
  ["another feed", "arguments", (p) => setText(field(createOf(p).argument, "feedId"))],
  ["another observer", "arguments", (p) => addStranger(createOf(p))],
  [
    "a hidden stakeholder",
    "parties",
    (p) => {
      createOf(p).stakeholders.push(STRANGER);
    },
  ],
  [
    "a second signatory",
    "parties",
    (p) => {
      createOf(p).signatories.push(STRANGER);
    },
  ],
  ["another package", "package", (p) => otherPackage(createOf(p))],
  [
    "another package name",
    "package",
    (p) => {
      createOf(p).packageName = "cadf-declaration-2";
    },
  ],
  [
    "another template",
    "package",
    (p) => {
      const { templateId } = createOf(p);
      if (templateId) templateId.entityName = "Other";
    },
  ],
  [
    "a value of another package",
    "package",
    (p) => {
      const { sum } = field(createOf(p).argument, "history");
      if (sum.oneofKind === "record" && sum.record.recordId)
        sum.record.recordId.packageId = OTHER_HEX;
    },
  ],
];
const EXERCISED: Change[] = [
  [
    "another contract",
    "contract",
    (p) => {
      exerciseOf(p).contractId = `00${OTHER_HEX}`;
    },
  ],
  [
    "another choice",
    "contract",
    (p) => {
      exerciseOf(p).choiceId = "CadfDeclaration_Check";
    },
  ],
  [
    "a choice that does not consume",
    "contract",
    (p) => {
      exerciseOf(p).consuming = false;
    },
  ],
  [
    "a second party that acts",
    "parties",
    (p) => {
      exerciseOf(p).actingParties.push(STRANGER);
    },
  ],
  [
    "a choice observer",
    "parties",
    (p) => {
      exerciseOf(p).choiceObservers.push(STRANGER);
    },
  ],
  ["another package of the choice", "package", (p) => otherPackage(exerciseOf(p))],
  [
    "a second child",
    "nodes",
    (p) => {
      addNode(p);
      exerciseOf(p).children.push("99");
    },
  ],
  [
    "no input contract",
    "consumed",
    (p) => {
      metadataOf(p).inputContracts = [];
    },
  ],
  [
    "two input contracts",
    "consumed",
    (p) => {
      metadataOf(p).inputContracts.push(...metadataOf(p).inputContracts);
    },
  ],
  [
    "another input contract",
    "consumed",
    (p) => {
      inputOf(p).contractId = `00${OTHER_HEX}`;
    },
  ],
  [
    "another publisher of the consumed declaration",
    "consumed",
    (p) => {
      field(inputOf(p).argument, "publisher").sum = { oneofKind: "party", party: STRANGER };
    },
  ],
];
/** What a choice that creates copies from the declaration it consumes. */
const COPIED: Change[] = [
  ["another feed consumed", "consumed", (p) => setText(field(inputOf(p).argument, "feedId"))],
  ["a consumed declaration with another observer", "consumed", (p) => addStranger(inputOf(p))],
];

describe.each(Object.entries(CASES))("%s", (_name, c) => {
  it("signs what an honest participant prepares", async () => {
    const answer = await prepare(c);
    await expect(checkPreparedTransaction(answer, expectation(c))).resolves.toEqual({
      hash: answer.preparedTransactionHash,
      createdContractId: c.creates === null ? null : CREATED_ID,
    });
  });

  it("refuses the transaction with one thing changed", async () => {
    const changes = [
      ...ANY,
      ...(c.creates ? CREATED : []),
      ...(c.head ? EXERCISED : []),
      ...(c.creates && c.head ? COPIED : []),
    ];
    const found = await Promise.all(
      changes.map(async ([what, , change]) => [what, await refusal(c, change)]),
    );
    expect(found).toEqual(changes.map(([what, reason]) => [what, reason]));
  });

  it("refuses a hash that is not the transaction's", async () => {
    const { preparedTransactionHash } = await prepare(c);
    const { preparedTransaction } = await prepare(c, (p) => {
      metadataOf(p).transactionUuid = "00000000-0000-4000-8000-000000000002";
    });
    await expect(
      checkPreparedTransaction({ preparedTransaction, preparedTransactionHash }, expectation(c)),
    ).rejects.toMatchObject({ reason: "hash", code: "ledger_answer_invalid" });
  });

  it("refuses a transaction prepared at another time", async () => {
    const late = NOW + MAX_PREPARATION_SKEW_MS;
    expect(await refusal(c, undefined, { now: late })).toBe("signed");
    expect(await refusal(c, undefined, { now: late + 1000 })).toBe("metadata");
    expect(await refusal(c, undefined, { now: NOW - MAX_PREPARATION_SKEW_MS - 1000 })).toBe(
      "metadata",
    );
  });
});

describe("an advance", () => {
  it("is held to the snapshot in its argument, not only to what it creates", async () => {
    const root = (p: PreparedTransaction) =>
      setText(field(exerciseOf(p).chosenValue, "snapshot", "merkleRoot"));
    expect(await refusal(advance, root)).toBe("arguments");
  });

  it("follows the log that the publisher recorded", async () => {
    const size = (p: PreparedTransaction) => {
      field(inputOf(p).argument, "history", "size").sum = { oneofKind: "int64", int64: "7" };
    };
    expect(await refusal(advance, size)).toBe("consumed");
  });

  it("returns the declaration it creates", async () => {
    const result = (p: PreparedTransaction) => {
      exerciseOf(p).exerciseResult = {
        sum: { oneofKind: "contractId", contractId: `00${OTHER_HEX}` },
      };
    };
    expect(await refusal(advance, result)).toBe("arguments");
  });
});

it("an observer change consumes the declaration it copies", async () => {
  const root = (p: PreparedTransaction) => setText(field(inputOf(p).argument, "merkleRoot"));
  expect(await refusal(addObserver, root)).toBe("consumed");
  expect(await refusal(removeObserver, root)).toBe("consumed");
});

it("never signs a declaration of another publisher, even one it was asked for", async () => {
  const foreign = { ...first, publisher: STRANGER };
  const c: Case = {
    command: {
      CreateCommand: { templateId: CADF_DECLARATION_TEMPLATE_ID, createArguments: foreign },
    },
    head: null,
    creates: foreign,
  };
  expect(await refusal(c)).toBe("arguments");
});

it("refuses bytes that are no transaction", async () => {
  for (const preparedTransaction of ["AAAA", "not base64", ""]) {
    const answer = { preparedTransaction, preparedTransactionHash: "00".repeat(32) };
    await expect(
      checkPreparedTransaction(answer, expectation(create)),
      preparedTransaction,
    ).rejects.toMatchObject({ reason: "undecodable" });
  }
});

it("reads no transaction with a field it does not know, whatever computed the hash", async () => {
  const { preparedTransaction } = await prepare(create);
  // Field 99, a varint: what a later Canton could add.
  const bytes = Buffer.concat([
    Buffer.from(preparedTransaction, "base64"),
    Buffer.from([0x98, 0x06, 0x01]),
  ]);
  const answer = {
    preparedTransaction: bytes.toString("base64"),
    preparedTransactionHash: (await prepare(create)).preparedTransactionHash,
  };
  await expect(checkPreparedTransaction(answer, expectation(create))).rejects.toBeInstanceOf(
    SigningRefusedError,
  );
  expect(() => decodeEveryNode(answer.preparedTransaction)).toThrow(/unknown field/i);
});

it("reads a real participant's transaction, child node included, and recomputes its hash", async () => {
  const { roots, nodes, inputContracts } = decodeEveryNode(CAPTURED_TRANSACTION);
  expect(roots).toEqual(["0"]);
  expect(nodes.map(({ nodeId, content }) => [nodeId, content.kind])).toEqual([
    ["1", "create"],
    ["0", "exercise"],
  ]);
  expect(inputContracts).toHaveLength(1);
  expect(await hashPreparedTransaction(CAPTURED_TRANSACTION, HASHING_SCHEME)).toBe(CAPTURED_HASH);
});

it("sees a field named like one of Object.prototype", () => {
  expect(firstDifference({ constructor: "x" }, {})).toBe("constructor");
});
