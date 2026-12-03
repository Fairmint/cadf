import { describe, expect, it } from "vitest";

import {
  CADF_DECLARATION_TEMPLATE_ID,
  CantonDeclarationLedger,
  type CreateArguments,
  createArguments,
  type DeclarationLedgerApi,
  isReplayError,
  LedgerAnchorError,
} from "../../src/canton/index.js";
import type { DeclarationArgs } from "../../src/publisher/index.js";

const PUBLISHER = "example-publisher::1220test";
const PACKAGE_TEMPLATE = "0484abcd:Cadf.Declaration:CadfDeclaration";

const ARGS: DeclarationArgs = {
  feed_id: "example-equity",
  as_of: "2026-12-01T00:00:00Z",
  spec_version: "0.1",
  profiles: ["equity/0.1"],
  methodology_sha256: "a".repeat(64),
  mode: "root",
  merkle_root: "b".repeat(64),
  items: [],
  signing_key_id: "example-equity-ed25519-0011223344556677",
  supersedes: null,
  observers: [],
};

interface Created {
  contractId: string;
  offset: number;
  updateId: string;
  commandId: string;
  recordTime: string;
  args: CreateArguments;
}

/** A ledger that keeps active contracts and deduplicates command ids, like a participant. */
class FakeLedger implements DeclarationLedgerApi {
  readonly created: Created[] = [];
  submits = 0;
  /** Simulates a reply lost after the contract was created. */
  loseNextReply = false;
  /** Simulates the deduplication period having expired (no duplicate rejection). */
  dedupExpired = false;
  recordTime = "2026-12-01T00:31:10.123456Z";

  async submitAndWaitForTransaction(
    params: Parameters<DeclarationLedgerApi["submitAndWaitForTransaction"]>[0],
  ) {
    this.submits++;
    const cmd = params.commands[0]?.CreateCommand;
    if (!cmd || cmd.templateId !== CADF_DECLARATION_TEMPLATE_ID) throw new Error("bad command");
    if (!this.dedupExpired && this.created.some((c) => c.commandId === params.commandId)) {
      throw new Error(
        "DUPLICATE_COMMAND(10,abc): A command with the given command id has already been successfully processed",
      );
    }
    const n = this.created.length + 1;
    const c: Created = {
      contractId: `00cid${n}`,
      offset: 100 + n,
      updateId: `1220upd${n}`,
      commandId: params.commandId,
      recordTime: this.recordTime,
      args: structuredClone(cmd.createArguments),
    };
    this.created.push(c);
    if (this.loseNextReply) {
      this.loseNextReply = false;
      throw new Error("socket hang up");
    }
    return { transaction: this.tx(c) };
  }

  private event(c: Created) {
    return {
      CreatedEvent: {
        contractId: c.contractId,
        templateId: PACKAGE_TEMPLATE,
        createArgument: c.args,
        createdEventBlob: `blob-${c.contractId}`,
        offset: c.offset,
      },
    };
  }

  private tx(c: Created) {
    return {
      updateId: c.updateId,
      commandId: c.commandId,
      recordTime: c.recordTime,
      effectiveAt: c.recordTime,
      offset: c.offset,
      events: [this.event(c)],
    };
  }

  async getActiveContracts() {
    return this.created.map((c) => ({
      contractEntry: {
        JsActiveContract: { createdEvent: this.event(c).CreatedEvent, synchronizerId: "s" },
      },
    }));
  }

  async getUpdateByOffset(params: { offset: number }) {
    const c = this.created.find((x) => x.offset === params.offset);
    if (!c) throw new Error("not found");
    return { update: { Transaction: { value: this.tx(c) } } };
  }
}

describe("CantonDeclarationLedger", () => {
  it("maps the declaration to Daml create arguments", () => {
    const args = createArguments(PUBLISHER, {
      ...ARGS,
      mode: "full",
      items: ["s:{}"],
      supersedes: "00prev",
    });
    expect(args).toEqual({
      publisher: PUBLISHER,
      observers: [],
      feedId: "example-equity",
      asOf: "2026-12-01T00:00:00Z",
      specVersion: "0.1",
      profiles: ["equity/0.1"],
      methodologyHash: "a".repeat(64),
      mode: "Full",
      merkleRoot: "b".repeat(64),
      items: ["s:{}"],
      signingKeyId: ARGS.signing_key_id,
      supersedes: "00prev",
    });
  });

  it("creates once and returns the blob, update id and record time", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const ref = await ledger.createDeclaration(ARGS, "cadf-example-equity-2026-11-30-r1");
    expect(ref).toEqual({
      contract_id: "00cid1",
      update_id: "1220upd1",
      record_time: "2026-12-01T00:31:10.123456Z",
      created_event_blob: "blob-00cid1",
    });
    // A retry finds the existing declaration before submitting.
    expect(await ledger.createDeclaration(ARGS, "cadf-example-equity-2026-11-30-r1")).toEqual(ref);
    expect(fake.submits).toBe(1);
    expect(fake.created.length).toBe(1);
  });

  it("recovers a reply lost after the contract was created, even past deduplication", async () => {
    const fake = new FakeLedger();
    fake.loseNextReply = true;
    fake.dedupExpired = true;
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    await expect(ledger.createDeclaration(ARGS, "cmd-1")).rejects.toThrow("socket hang up");
    const ref = await ledger.createDeclaration(ARGS, "cmd-1");
    expect(ref.contract_id).toBe("00cid1");
    expect(fake.created.length).toBe(1);
  });

  it("recovers a duplicate-command rejection", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    await ledger.createDeclaration(ARGS, "cmd-1");
    // The active-contract read misses it once (for example a lagging read), then the submit is rejected.
    const realAcs = fake.getActiveContracts.bind(fake);
    let first = true;
    fake.getActiveContracts = async () => {
      if (first) {
        first = false;
        return [];
      }
      return realAcs();
    };
    const ref = await ledger.createDeclaration(ARGS, "cmd-1");
    expect(ref.contract_id).toBe("00cid1");
    expect(fake.created.length).toBe(1);
  });

  it("never creates a second declaration for a command id whose arguments differ", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    await ledger.createDeclaration(ARGS, "cmd-1");
    await expect(
      ledger.createDeclaration({ ...ARGS, merkle_root: "c".repeat(64) }, "cmd-1"),
    ).rejects.toBeInstanceOf(LedgerAnchorError);
    expect(fake.created.length).toBe(1);
  });

  it("refuses a matching declaration created by another command", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    await ledger.createDeclaration(ARGS, "cmd-1");
    await expect(ledger.createDeclaration(ARGS, "cmd-2")).rejects.toThrow(/another command/);
  });

  it("classifies replay errors", () => {
    expect(isReplayError(new Error("DUPLICATE_COMMAND(10,x)"))).toBe(true);
    expect(isReplayError(new Error("x", { cause: { code: "ALREADY_EXISTS" } }))).toBe(true);
    expect(isReplayError(new Error("PERMISSION_DENIED"))).toBe(false);
  });
});
