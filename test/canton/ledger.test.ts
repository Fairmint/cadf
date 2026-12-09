import { describe, expect, it } from "vitest";

import {
  CADF_DECLARATION_PACKAGE_ID,
  CADF_DECLARATION_TEMPLATE_ID,
  CantonDeclarationLedger,
  type CreateArguments,
  type DeclarationLedgerApi,
  LedgerAnchorError,
} from "../../src/canton/index.js";
import {
  createArguments,
  isInactiveContractError,
  isReplayError,
  normalizeRecordTime,
} from "../../src/canton/ledger.js";
import type { DeclarationArgs } from "../../src/publisher/index.js";

const PUBLISHER = "example-publisher::1220test";
const PACKAGE_TEMPLATE = `${"c".repeat(64)}:Cadf.Declaration:CadfDeclaration`;
const SYNCHRONIZER = "example-synchronizer::1220test";

const ARGS: DeclarationArgs = {
  feed_id: "example-equity",
  as_of: "2026-12-01T00:00:00Z",
  spec_version: "0.2",
  profiles: ["equity/0.1"],
  methodology_sha256: "a".repeat(64),
  mode: "root",
  merkle_root: "b".repeat(64),
  items: [],
  signing_key_id: "example-equity-ed25519-0011223344556677",
  supersedes: null,
  observers: [],
  history: null,
};

interface Created {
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
function asksForBlob(format: unknown, party: string): boolean {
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
class FakeLedger implements DeclarationLedgerApi {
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

  async submitAndWaitForTransaction(
    params: Parameters<DeclarationLedgerApi["submitAndWaitForTransaction"]>[0],
  ) {
    this.submits++;
    this.preferences.push(params.packageIdSelectionPreference);
    const command = params.commands[0];
    if (!command) throw new Error("bad command");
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
      const { contractId, choice, choiceArgument } = command.ExerciseCommand;
      const target = this.created.find((c) => c.contractId === contractId && c.active);
      if (!target) throw new Error(`CONTRACT_NOT_FOUND(11,abc): ${contractId}`);
      if (choice === "Archive" || choice === "CadfDeclaration_Advance") archived.push(target);
      if ("next" in choiceArgument) next = choiceArgument.next;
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

describe("CantonDeclarationLedger submit format", () => {
  it("asks the submit for the created-event blob, so a first create needs no recovery", async () => {
    const fake = new FakeLedger();
    let format: unknown;
    const submit = fake.submitAndWaitForTransaction.bind(fake);
    fake.submitAndWaitForTransaction = async (params) => {
      format = params.transactionFormat;
      return submit(params);
    };
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const ref = await ledger.createDeclaration(ARGS, "cmd-first");
    expect(ref.created_event_blob).toBe("blob-00cid1");
    expect(fake.submits).toBe(1);
    // The ref came from the submit response, not from findExisting's update read.
    expect(fake.updateReads).toBe(0);
    expect(asksForBlob(format, PUBLISHER)).toBe(true);
  });

  it("fails on a submit response without the blob (a client that drops the format)", async () => {
    const fake = new FakeLedger();
    const submit = fake.submitAndWaitForTransaction.bind(fake);
    fake.submitAndWaitForTransaction = async (params) => {
      const { transactionFormat: _dropped, ...rest } = params;
      return submit(rest as typeof params);
    };
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    await expect(ledger.createDeclaration(ARGS, "cmd-first")).rejects.toThrow(
      /no created-event blob/,
    );
  });
});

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
      specVersion: "0.2",
      profiles: ["equity/0.1"],
      methodologyHash: "a".repeat(64),
      mode: "Full",
      merkleRoot: "b".repeat(64),
      items: ["s:{}"],
      signingKeyId: ARGS.signing_key_id,
      supersedes: "00prev",
      history: null,
    });
  });

  it("creates once and returns the blob, update id, record time, template id and synchronizer", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const ref = await ledger.createDeclaration(ARGS, "cadf-example-equity-2026-11-30-r1");
    expect(ref).toEqual({
      contract_id: "00cid1",
      update_id: "1220upd1",
      record_time: "2026-12-01T00:31:10.123456Z",
      created_event_blob: "blob-00cid1",
      template_id: PACKAGE_TEMPLATE,
      synchronizer_id: SYNCHRONIZER,
    });
    // A retry finds the existing declaration before submitting.
    expect(await ledger.createDeclaration(ARGS, "cadf-example-equity-2026-11-30-r1")).toEqual(ref);
    expect(fake.submits).toBe(1);
    expect(fake.created.length).toBe(1);
  });

  it("records no template id by package name and no missing synchronizer", async () => {
    const fake = new FakeLedger();
    fake.templateId = "#cadf-declaration:Cadf.Declaration:CadfDeclaration";
    fake.synchronizerId = null;
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const ref = await ledger.createDeclaration(ARGS, "cadf-example-equity-2026-11-30-r1");
    expect(ref).toEqual({
      contract_id: "00cid1",
      update_id: "1220upd1",
      record_time: "2026-12-01T00:31:10.123456Z",
      created_event_blob: "blob-00cid1",
    });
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
    fake.getActiveContracts = async (params) => {
      if (first) {
        first = false;
        return [];
      }
      return realAcs(params);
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

describe("CantonDeclarationLedger command identity past deduplication", () => {
  it("refuses a retry with other arguments once deduplication has expired", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    await ledger.createDeclaration(ARGS, "cmd-1");
    fake.dedupExpired = true;
    await expect(
      ledger.createDeclaration({ ...ARGS, merkle_root: "c".repeat(64) }, "cmd-1"),
    ).rejects.toThrow(/already created declaration 00cid1 with different arguments/);
    expect(fake.submits).toBe(1);
    expect(fake.created.length).toBe(1);
  });

  it("still creates a correction for the same snapshot under a new command id", async () => {
    const fake = new FakeLedger();
    fake.dedupExpired = true;
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const first = await ledger.createDeclaration(ARGS, "cmd-r1");
    const ref = await ledger.createDeclaration(
      { ...ARGS, merkle_root: "c".repeat(64), supersedes: first.contract_id },
      "cmd-r2",
    );
    expect(ref.contract_id).toBe("00cid2");
    expect(fake.created.length).toBe(2);
  });

  it("refuses a correction under the command id of the declaration it supersedes", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const r1 = await ledger.createDeclaration(ARGS, "cmd-1");
    fake.dedupExpired = true;
    await expect(
      ledger.createDeclaration(
        { ...ARGS, merkle_root: "c".repeat(64), supersedes: r1.contract_id },
        "cmd-1",
      ),
    ).rejects.toThrow(
      /command cmd-1 already created declaration 00cid1, which this declaration follows/,
    );
    expect(fake.created.length).toBe(1);
  });

  it("refuses when a same-snapshot declaration's update cannot be read", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    await ledger.createDeclaration(ARGS, "cmd-1");
    fake.dedupExpired = true;
    // An update read that answers with no transaction (for example a pruned offset).
    fake.getUpdateByOffset = (async () => ({})) as unknown as FakeLedger["getUpdateByOffset"];
    await expect(
      ledger.createDeclaration({ ...ARGS, merkle_root: "c".repeat(64) }, "cmd-1"),
    ).rejects.toThrow(/cannot be read/);
    expect(fake.created.length).toBe(1);
  });

  it("anchors corrections whose superseded declarations' updates were pruned", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const r1 = await ledger.createDeclaration(ARGS, "cmd-r1");
    const read = fake.getUpdateByOffset.bind(fake);
    let pruneBelow = 102;
    fake.getUpdateByOffset = async (params) => {
      if (params.offset < pruneBelow)
        throw new Error("PARTICIPANT_PRUNED_DATA_ACCESSED(9,0): pruned");
      return read(params);
    };
    const r2Args = { ...ARGS, merkle_root: "c".repeat(64), supersedes: r1.contract_id };
    const r2 = await ledger.createDeclaration(r2Args, "cmd-r2");
    expect(r2.contract_id).toBe("00cid2");
    // A retry past deduplication still finds revision 2 by its own update.
    fake.dedupExpired = true;
    expect((await ledger.createDeclaration(r2Args, "cmd-r2")).contract_id).toBe("00cid2");
    // A correction of the correction skips the whole superseded chain.
    pruneBelow = 103;
    const r3 = await ledger.createDeclaration(
      { ...ARGS, merkle_root: "d".repeat(64), supersedes: r2.contract_id },
      "cmd-r3",
    );
    expect(r3.contract_id).toBe("00cid3");
    expect(fake.created.length).toBe(3);
  });

  it("reads the active set without created-event blobs", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const ref = await ledger.createDeclaration(ARGS, "cmd-1");
    expect(ref.created_event_blob).toBe("blob-00cid1");
    expect(fake.activeBlobRequests).toEqual([false]);
  });
});

describe("normalizeRecordTime", () => {
  it("writes the instant in UTC and keeps every fractional digit", () => {
    expect(normalizeRecordTime("2026-12-01T00:31:10.123456Z")).toBe("2026-12-01T00:31:10.123456Z");
    expect(normalizeRecordTime("2026-12-01T01:31:10.1234567+01:00")).toBe(
      "2026-12-01T00:31:10.1234567Z",
    );
    expect(() => normalizeRecordTime("2026-02-30T00:00:00Z")).toThrow(/record time/);
  });
});

describe("CantonDeclarationLedger history log", () => {
  const FIRST: DeclarationArgs = {
    ...ARGS,
    history: { size: "1", root: "1".repeat(64), previous: null },
  };
  const nextOf = (previous: string, size: string, day: string): DeclarationArgs => ({
    ...ARGS,
    as_of: `${day}T00:00:00Z`,
    merkle_root: "c".repeat(64),
    history: { size, root: "2".repeat(64), previous },
  });

  it("creates the first declaration with its history, preferring the newest package", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    await ledger.createDeclaration(FIRST, "cmd-1");
    expect(fake.created[0]?.args.history).toEqual(FIRST.history);
    expect(fake.preferences).toEqual([[CADF_DECLARATION_PACKAGE_ID]]);
  });

  it("advances: archives the current declaration and creates the next in one command", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    const next = nextOf(head.contract_id, "2", "2026-12-02");
    const ref = await ledger.advanceDeclaration(head.contract_id, next, "cmd-2");
    expect(ref.contract_id).toBe("00cid2");
    const active = await ledger.activeDeclarations("example-equity");
    expect(active.map((d) => d.contract_id)).toEqual(["00cid2"]);
    expect(active[0]?.history).toEqual(next.history);
    // A retry past deduplication finds the successor instead of exercising again.
    fake.dedupExpired = true;
    expect(await ledger.advanceDeclaration(head.contract_id, next, "cmd-2")).toEqual(ref);
    expect(fake.submits).toBe(2);
  });

  it("refuses to advance a declaration that another command already followed", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    // A successor created without consuming the head, as an earlier release's Extend did.
    await ledger.createDeclaration(nextOf(head.contract_id, "2", "2026-12-02"), "cmd-other");
    const next = { ...nextOf(head.contract_id, "2", "2026-12-03"), merkle_root: "d".repeat(64) };
    await expect(ledger.advanceDeclaration(head.contract_id, next, "cmd-2")).rejects.toThrow(
      /already follows 00cid1; command cmd-2 would fork the log/,
    );
    expect(fake.submits).toBe(2);
  });

  it("refuses an observer change until the pinned release has the choice", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    await expect(
      ledger.changeObservers(head.contract_id, FIRST, ["example-observer::1220"], "cmd-obs"),
    ).rejects.toThrow(/has no CadfDeclaration_ChangeObservers/);
    expect(fake.submits).toBe(1);
  });

  it("recovers an advance whose reply was lost: the head is consumed, its successor is ours", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    const next = nextOf(head.contract_id, "2", "2026-12-02");
    fake.loseNextReply = true;
    await expect(ledger.advanceDeclaration(head.contract_id, next, "cmd-2")).rejects.toThrow(
      "socket hang up",
    );
    fake.dedupExpired = true;
    // The active-set read misses the successor once, so the submit runs and the
    // ledger rejects it because the head is no longer active.
    const realAcs = fake.getActiveContracts.bind(fake);
    let first = true;
    fake.getActiveContracts = async (params) => {
      if (first) {
        first = false;
        return [];
      }
      return realAcs(params);
    };
    const ref = await ledger.advanceDeclaration(head.contract_id, next, "cmd-2");
    expect(ref.contract_id).toBe("00cid2");
    expect(fake.created).toHaveLength(2);
  });

  it("fails when the head is gone and no successor of ours exists", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    await ledger.archiveDeclaration(head.contract_id, "cmd-archive");
    await expect(
      ledger.advanceDeclaration(
        head.contract_id,
        nextOf(head.contract_id, "2", "2026-12-02"),
        "cmd-2",
      ),
    ).rejects.toThrow(/no longer active and command cmd-2 created no declaration/);
  });

  it("anchors a correction while an older revision of its date stays active and is pruned", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    // An earlier release's Extend left D r1 active under its successor.
    const r1 = await ledger.createDeclaration(FIRST, "cmd-d-r1");
    const day2 = await ledger.createDeclaration(
      nextOf(r1.contract_id, "2", "2026-12-02"),
      "cmd-d2-r1",
    );
    const r2: DeclarationArgs = {
      ...ARGS,
      merkle_root: "d".repeat(64),
      supersedes: r1.contract_id,
      history: { size: "3", root: "3".repeat(64), previous: day2.contract_id },
    };
    const r2Ref = await ledger.advanceDeclaration(day2.contract_id, r2, "cmd-d-r2");
    const day3 = await ledger.advanceDeclaration(
      r2Ref.contract_id,
      {
        ...nextOf(r2Ref.contract_id, "4", "2026-12-03"),
        history: { size: "4", root: "4".repeat(64), previous: r2Ref.contract_id },
      },
      "cmd-d3-r1",
    );
    // The participant pruned every update before the newest head.
    const read = fake.getUpdateByOffset.bind(fake);
    fake.getUpdateByOffset = async (params) => {
      if (params.offset <= 103) throw new Error("PARTICIPANT_PRUNED_DATA_ACCESSED(9,0): pruned");
      return read(params);
    };
    const r3: DeclarationArgs = {
      ...ARGS,
      merkle_root: "e".repeat(64),
      supersedes: r2Ref.contract_id,
      history: { size: "5", root: "5".repeat(64), previous: day3.contract_id },
    };
    const r3Ref = await ledger.advanceDeclaration(day3.contract_id, r3, "cmd-d-r3");
    expect(r3Ref.contract_id).toBe("00cid5");
  });

  it("refuses a successor that names another previous", async () => {
    const ledger = new CantonDeclarationLedger({
      api: new FakeLedger(),
      publisherParty: PUBLISHER,
    });
    await expect(
      ledger.advanceDeclaration("00a", nextOf("00b", "2", "2026-12-02"), "cmd-2"),
    ).rejects.toThrow(/must name 00a as previous/);
  });

  it("archives once, and treats an archive retried after a lost reply as done", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const legacy = await ledger.createDeclaration(ARGS, "cmd-legacy");
    fake.loseNextReply = true;
    await ledger.archiveDeclaration(legacy.contract_id, "cmd-archive");
    await ledger.archiveDeclaration(legacy.contract_id, "cmd-archive");
    expect(await ledger.activeDeclarations("example-equity")).toEqual([]);
    expect(fake.submits).toBe(2);
  });

  it("lists the feed's active declarations, those without a history included", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    await ledger.createDeclaration(ARGS, "cmd-legacy");
    await ledger.createDeclaration({ ...ARGS, feed_id: "other-feed" }, "cmd-other");
    expect(await ledger.activeDeclarations("example-equity")).toEqual([
      {
        contract_id: "00cid1",
        as_of: "2026-12-01T00:00:00Z",
        merkle_root: "b".repeat(64),
        observers: [],
        history: null,
      },
    ]);
  });

  it("classifies inactive-contract rejections", () => {
    expect(isInactiveContractError(new Error("CONTRACT_NOT_FOUND(11,x)"))).toBe(true);
    expect(isInactiveContractError(new Error("LOCAL_VERDICT_INACTIVE_CONTRACTS"))).toBe(true);
    expect(isInactiveContractError(new Error("PERMISSION_DENIED"))).toBe(false);
  });
});
