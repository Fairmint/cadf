/** A publisher that holds its own party's key, on a real Canton ledger (`scripts/test-ledger.ts`). */
import { beforeAll, describe, expect, it } from "vitest";
import {
  CantonDeclarationLedger,
  createExternalParty,
  externalPartyId,
  externalPartyLedger,
  jsonApiLedger,
} from "../../src/canton/index.js";
import { ed25519SeedSigner } from "../../src/core/index.js";
import { isRecord } from "../../src/internal/util.js";
import { ledgerFromEnv } from "../../src/service/parts.js";
import { cadf } from "../cli/run.js";
import { declaration, nextOf } from "./declarations.js";
import { call, LEDGER_URL, newParty, USER } from "./sandbox.js";

describe.skipIf(!LEDGER_URL)("an external party's declarations", { timeout: 60_000 }, () => {
  const url = LEDGER_URL as string;
  const signer = ed25519SeedSigner("", crypto.getRandomValues(new Uint8Array(32)));
  let synchronizerId: string;
  let party: string;
  let participantId: string;
  let sent: { path: string; body: string }[];

  /** The publisher's ledger; `lose` drops the answer to the next execute, after the ledger took it. */
  const ledgerOf = async (lose = { next: false }) => {
    const api = await externalPartyLedger({
      url,
      userId: USER,
      party,
      signer,
      synchronizerId,
      fetchImpl: async (input, init) => {
        const answer = await fetch(input, init);
        const path = new URL(String(input)).pathname;
        sent.push({ path, body: String(init?.body) });
        if (!lose.next || !path.includes("/executeAndWait")) return answer;
        lose.next = false;
        throw new TypeError("socket hang up");
      },
    });
    return new CantonDeclarationLedger({ api, publisherParty: party });
  };

  beforeAll(async () => {
    sent = [];
    const connected = await call("/v2/state/connected-synchronizers");
    const [first] = isRecord(connected) ? (connected.connectedSynchronizers as unknown[]) : [];
    synchronizerId = String(isRecord(first) && first.synchronizerId);
    const host = await call("/v2/parties/participant-id");
    participantId = String(isRecord(host) && host.participantId);
    const setup = { url, name: "external-publisher", signer, synchronizerId };
    await expect(
      createExternalParty({ ...setup, participantId: `other::1220${"0".repeat(64)}` }),
    ).rejects.toThrow(/does not match/);
    const fetchImpl: typeof fetch = (input, init) => {
      sent.push({ path: new URL(String(input)).pathname, body: String(init?.body) });
      return fetch(input, init);
    };
    party = await createExternalParty({ ...setup, participantId, userId: USER, fetchImpl });
    // The sandbox's Canton is too old to grant the user its right; it ignores the field.
    expect(sent.at(-1)).toMatchObject({
      path: "/v2/parties/external/allocate",
      body: expect.stringContaining(`"userId":"${USER}"`),
    });
    sent = [];
    expect(party).toBe(externalPartyId("external-publisher", await signer.publicKey()));
  });

  it("creates, advances, changes observers and archives, each signed by the party's key", async () => {
    const ledger = await ledgerOf();
    const observer = await newParty("observer");
    const first = await ledger.createDeclaration(declaration(), "first");
    expect(await ledger.createDeclaration(declaration(), "first")).toEqual(first);
    const next = nextOf(first.contract_id);
    const second = await ledger.advanceDeclaration(first.contract_id, next, "second");
    const added = await ledger.changeObservers(second.contract_id, next, [observer], "add");
    const watched = { ...next, observers: [observer] };
    const corrected = await ledger.advanceDeclaration(
      added.contract_id,
      {
        ...watched,
        revision: "2",
        supersedes: added.contract_id,
        history: { size: "3", root: "f".repeat(64), previous: added.contract_id },
      },
      "correct",
    );
    const last = await ledger.changeObservers(
      corrected.contract_id,
      {
        ...watched,
        revision: "2",
        supersedes: added.contract_id,
        history: { size: "3", root: "f".repeat(64), previous: added.contract_id },
      },
      [],
      "remove",
    );
    expect(await ledger.activeDeclarations("stock")).toMatchObject([
      { contract_id: last.contract_id, observers: [], history: { size: "3" } },
    ]);
    await ledger.archiveDeclaration(last.contract_id, "archive");
    expect(await ledger.activeDeclarations("stock")).toEqual([]);
    // Everything went through the two calls of a signer.
    expect(sent.some(({ path }) => path.includes("/v2/commands/"))).toBe(false);
  });

  it("recovers a declaration whose reply was lost", async () => {
    const lose = { next: true };
    const ledger = await ledgerOf(lose);
    const args = declaration({ feed_id: "lost" });
    await expect(ledger.createDeclaration(args, "lost")).rejects.toThrow("socket hang up");
    const ref = await ledger.createDeclaration(args, "lost");
    expect(await ledger.activeDeclarations("lost")).toMatchObject([
      { contract_id: ref.contract_id },
    ]);
  });

  it("anchors with the variables of cadf serve, for a party that cadf party made", async () => {
    const seed = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
    const env = {
      CADF_LEDGER_JSON_API_URL: url,
      CADF_LEDGER_USER_ID: USER,
      CADF_LEDGER_PARTY_SEED: seed,
      CADF_LEDGER_SYNCHRONIZER_ID: synchronizerId,
    };
    const argv = ["party", "create", "from-the-command", "--participant", participantId];
    const made = await cadf(argv, undefined, env);
    expect(made).toMatchObject({ code: 0, stderr: "" });
    const ledger = await ledgerFromEnv(env, made.stdout.trim(), { now: () => new Date() }, false);
    const { contract_id } = await ledger.createDeclaration(declaration(), "first");
    expect(await ledger.activeDeclarations("stock")).toMatchObject([{ contract_id }]);
    // A party is made once: its id is its name and its key.
    expect(await cadf(argv, undefined, env)).toMatchObject({ code: 1, stdout: "" });
  });

  it("is a party that the participant cannot submit for", async () => {
    const api = jsonApiLedger({ url, userId: USER });
    const unsigned = new CantonDeclarationLedger({ api, publisherParty: party });
    const args = declaration({ feed_id: "unsigned" });
    await expect(unsigned.createDeclaration(args, "unsigned")).rejects.toThrow(/HTTP 4\d\d/);
    expect(await unsigned.activeDeclarations("unsigned")).toEqual([]);
  });
});
