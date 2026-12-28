/** `externalPartyLedger` and `createExternalParty` over a participant that may lie (test/live runs them on Canton). */
import { describe, expect, it } from "vitest";
import {
  CADF_DECLARATION_PACKAGE_ID,
  CADF_DECLARATION_TEMPLATE_ID,
  type CreateArguments,
  createExternalParty,
  type DeclarationLedgerApi,
  externalPartyId,
  externalPartyLedger,
  partyKeyFingerprint,
} from "../../src/canton/index.js";
import type { PreparedAnswer } from "../../src/canton/prepared-transaction.js";
import { fromBase64, fromHex } from "../../src/core/bytes.js";
import { ed25519SeedSigner, ed25519Verify } from "../../src/core/index.js";
import { prepareDeclaration } from "../helpers/prepared-declaration.js";

const signer = ed25519SeedSigner("", new Uint8Array(32).fill(7));
const publicKey = await signer.publicKey();
const party = externalPartyId("example-publisher", publicKey);
const synchronizerId = `example-synchronizer::1220${"11".repeat(32)}`;
const now = Date.parse("2026-01-02T03:04:05Z");
const CREATED_ID = `00${"33".repeat(32)}`;

const creates: CreateArguments = {
  publisher: party,
  observers: [],
  feedId: "example-feed",
  asOf: "2026-01-01T00:00:00Z",
  specVersion: "0.5",
  profiles: [],
  methodologyHash: "44".repeat(32),
  mode: "Root",
  merkleRoot: "55".repeat(32),
  items: [],
  signingKeyId: "example-key",
  revision: "1",
  supersedes: null,
  history: { size: "1", root: "66".repeat(32), previous: null },
};
const command = {
  CreateCommand: { templateId: CADF_DECLARATION_TEMPLATE_ID, createArguments: creates },
};
type Params = Parameters<DeclarationLedgerApi["submitAndWaitForTransaction"]>[0];
const params: Params = {
  commands: [command],
  commandId: "example-command",
  submissionId: "example-submission",
  actAs: [party],
  packageIdSelectionPreference: [CADF_DECLARATION_PACKAGE_ID],
  transactionFormat: { eventFormat: { filtersByParty: {}, verbose: true } } as never,
};

interface Lies {
  prepared?: Partial<PreparedAnswer>;
  declares?: Partial<CreateArguments>;
  executed?: Record<string, unknown>;
}

/** The ledger of a publisher over a participant that tells `lies`, and what the participant was sent. */
async function publisher(lies: Lies = {}) {
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  const answer = await prepareDeclaration(
    {
      party,
      commandId: params.commandId,
      synchronizerId,
      packageId: CADF_DECLARATION_PACKAGE_ID,
      command,
      creates: { ...creates, ...lies.declares },
      now,
    },
    null,
    CREATED_ID,
  );
  const executed = {
    transaction: {
      externalTransactionHash: answer.preparedTransactionHash,
      events: [{ CreatedEvent: { contractId: `${CREATED_ID}ca12` } }],
      ...lies.executed,
    },
  };
  const api = await externalPartyLedger({
    url: "https://participant.example",
    userId: "example-user",
    party,
    signer,
    synchronizerId,
    now: () => now,
    fetchImpl: async (input, init) => {
      const path = new URL(String(input)).pathname;
      sent.push({ path, body: JSON.parse(String(init?.body)) });
      return Response.json(path.endsWith("/prepare") ? { ...answer, ...lies.prepared } : executed);
    },
  });
  return { api, sent, answer, executed };
}

describe("externalPartyLedger", () => {
  it("prepares, signs the hash and executes what it signed", async () => {
    const { api, sent, answer, executed } = await publisher();
    await expect(api.submitAndWaitForTransaction(params, { creates })).resolves.toEqual(executed);
    const [prepare, execute] = sent;
    const { submissionId, transactionFormat, ...commands } = params;
    expect(prepare).toEqual({
      path: "/v2/interactive-submission/prepare",
      body: {
        ...commands,
        userId: "example-user",
        synchronizerId,
        hashingSchemeVersion: "HASHING_SCHEME_VERSION_V2",
        verboseHashing: false,
      },
    });
    expect(execute).toEqual({
      path: "/v2/interactive-submission/executeAndWaitForTransaction",
      body: {
        preparedTransaction: answer.preparedTransaction,
        hashingSchemeVersion: "HASHING_SCHEME_VERSION_V2",
        submissionId,
        userId: "example-user",
        deduplicationPeriod: { DeduplicationDuration: { value: { seconds: 600, nanos: 0 } } },
        partySignatures: {
          signatures: [
            {
              party,
              signatures: [
                {
                  format: "SIGNATURE_FORMAT_RAW",
                  signature: expect.any(String),
                  signedBy: partyKeyFingerprint(publicKey),
                  signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
                },
              ],
            },
          ],
        },
        transactionFormat,
      },
    });
    const signed = /"signature":"([^"]+)"/.exec(JSON.stringify(execute?.body))?.[1];
    const signature = fromBase64(signed ?? "");
    expect(ed25519Verify(publicKey, fromHex(answer.preparedTransactionHash), signature)).toBe(true);
  });

  it("sends no signature for a transaction that is not what it asked for", async () => {
    const lies: Lies[] = [
      { declares: { merkleRoot: "ab".repeat(32) } },
      { declares: { observers: [`stranger::1220${"ab".repeat(32)}`] } },
      { prepared: { preparedTransactionHash: "ab".repeat(32) } },
      { prepared: { preparedTransaction: "AAAA" } },
      { prepared: { preparedTransaction: "" } },
    ];
    for (const lie of lies) {
      const { api, sent } = await publisher(lie);
      await expect(
        api.submitAndWaitForTransaction(params, { creates }),
        JSON.stringify(lie),
      ).rejects.toMatchObject({ code: "ledger_answer_invalid" });
      expect(sent).toHaveLength(1);
    }
  });

  it("asks for nothing it could not check", async () => {
    const { api, sent } = await publisher();
    const refused = (changes: Partial<Params>, effect: { creates: typeof creates } | undefined) =>
      expect(api.submitAndWaitForTransaction({ ...params, ...changes }, effect)).rejects;
    await refused({}, undefined).toThrow("what the command must do");
    await refused({ commands: [command, command] }, { creates }).toThrow("one command at a time");
    await refused({ actAs: ["other::1220"] }, { creates }).toThrow("acts as");
    await refused({ packageIdSelectionPreference: ["ab".repeat(32)] }, { creates }).toThrow(
      "no known release",
    );
    expect(sent).toEqual([]);
  });

  it("does not take another transaction for the one it signed", async () => {
    const lies = [
      { externalTransactionHash: "ab".repeat(32) },
      { externalTransactionHash: undefined },
      { externalTransactionHash: "no hash" },
      { events: undefined },
      { events: [{ CreatedEvent: { contractId: `00${"ab".repeat(32)}` } }] },
      { events: [{ CreatedEvent: null }] },
    ];
    for (const executed of lies) {
      const { api } = await publisher({ executed });
      await expect(api.submitAndWaitForTransaction(params, { creates })).rejects.toMatchObject({
        code: "ledger_answer_invalid",
      });
    }
  });

  it("refuses at once a key that is not the party's, and a signer whose signature is wrong", async () => {
    const options = { url: "https://participant.example", synchronizerId };
    const other = ed25519SeedSigner("", new Uint8Array(32).fill(8));
    await expect(externalPartyLedger({ ...options, party, signer: other })).rejects.toThrow(
      /not the key of example-publisher::1220/,
    );
    const { preparedTransaction, preparedTransactionHash } = (await publisher()).answer;
    const wrong = await externalPartyLedger({
      ...options,
      party,
      signer: { ...signer, sign: (m) => other.sign(m) },
      now: () => now,
      fetchImpl: async () => Response.json({ preparedTransaction, preparedTransactionHash }),
    });
    await expect(wrong.submitAndWaitForTransaction(params, { creates })).rejects.toThrow(
      "its own public key does not verify",
    );
  });
});

describe("createExternalParty", () => {
  const options = {
    url: "https://participant.example",
    name: "example-publisher",
    signer,
    synchronizerId,
    participantId: `participant::1220${"22".repeat(32)}`,
  };

  it("signs no topology it cannot read as the party's", async () => {
    for (const answer of [
      {},
      { topologyTransactions: [], multiHash: "ab" },
      { topologyTransactions: ["AAAA"], multiHash: `1220${"ab".repeat(32)}` },
    ]) {
      const paths: string[] = [];
      const fetchImpl: typeof fetch = async (input) => {
        paths.push(new URL(String(input)).pathname);
        return Response.json(answer);
      };
      await expect(createExternalParty({ ...options, fetchImpl })).rejects.toThrow();
      expect(paths).toEqual(["/v2/parties/external/generate-topology"]);
    }
  });

  it("takes a name that can be part of a party id", () => {
    for (const name of ["", "a::b", "a b"])
      expect(() => externalPartyId(name, publicKey)).toThrow("letters, digits");
    expect(party).toMatch(/^example-publisher::1220[0-9a-f]{64}$/);
  });
});
