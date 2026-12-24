import { describe, expect, it } from "vitest";

import {
  CADF_DECLARATION_PACKAGE_ID,
  CADF_DECLARATION_TEMPLATE_ID,
  CantonDeclarationLedger,
  LedgerAnchorError,
} from "../../src/canton/index.js";
import {
  createArguments,
  isInactiveContractError,
  isReplayError,
  normalizeRecordTime,
} from "../../src/canton/ledger.js";
import { type DeclarationArgs, errorContext } from "../../src/publisher/index.js";
import {
  ARGS,
  asksForBlob,
  FakeLedger,
  PACKAGE_TEMPLATE,
  PUBLISHER,
  SYNCHRONIZER,
} from "../helpers/fake-canton-ledger.js";
import { addDays } from "../helpers/time.js";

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
      specVersion: "0.5",
      profiles: ["equity-aggregate/0.1"],
      methodologyHash: "a".repeat(64),
      mode: "Full",
      merkleRoot: "b".repeat(64),
      items: ["s:{}"],
      signingKeyId: ARGS.signing_key_id,
      revision: "1",
      supersedes: "00prev",
      history: ARGS.history,
    });
  });

  it("refuses the publisher as an observer, which the template's ensure refuses", () => {
    expect(() => createArguments(PUBLISHER, { ...ARGS, observers: [PUBLISHER] })).toThrow(
      /cannot also be an observer/,
    );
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

  it("leaves out a declaration that another party signed", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    await ledger.createDeclaration(ARGS, "cmd-1");
    const list = fake.getActiveContracts.bind(fake);
    const answer = (signatories: string[] | undefined) => {
      fake.getActiveContracts = async (params) => {
        const entries = structuredClone(await list(params));
        for (const e of entries)
          Object.assign(e.contractEntry.JsActiveContract.createdEvent, { signatories });
        return entries;
      };
    };
    answer([PUBLISHER]);
    expect(await ledger.activeDeclarations(ARGS.feed_id)).toHaveLength(1);
    // One whose signatories the client leaves out may be the publisher's: not skipped in silence.
    answer(undefined);
    await expect(ledger.activeDeclarations(ARGS.feed_id)).rejects.toMatchObject({
      code: "ledger_answer_invalid",
    });
    answer(["someone-else::1220aa"]);
    expect(await ledger.activeDeclarations(ARGS.feed_id)).toEqual([]);
    // It does not take the place of the publisher's own.
    expect((await ledger.createDeclaration(ARGS, "cmd-2")).contract_id).toBe("00cid2");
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
    as_of: addDays(day, -1),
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
    const next = nextOf(head.contract_id, "2", "2026-12-03T00:00:00Z");
    const ref = await ledger.advanceDeclaration(head.contract_id, next, "cmd-2");
    expect(ref.contract_id).toBe("00cid2");
    // The advance sends the snapshot alone: the contract keeps publisher, feed and observers
    // and extends the log itself.
    expect(fake.commands[1]).toEqual({
      ExerciseCommand: {
        templateId: CADF_DECLARATION_TEMPLATE_ID,
        contractId: head.contract_id,
        choice: "CadfDeclaration_Advance",
        choiceArgument: {
          snapshot: {
            asOf: next.as_of,
            specVersion: next.spec_version,
            profiles: next.profiles,
            methodologyHash: next.methodology_sha256,
            mode: "Root",
            merkleRoot: next.merkle_root,
            items: [],
            signingKeyId: next.signing_key_id,
            revision: "1",
            supersedes: null,
            logRoot: "2".repeat(64),
          },
        },
      },
    });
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
    // A successor created without consuming the head, directly by the publisher.
    await ledger.createDeclaration(
      nextOf(head.contract_id, "2", "2026-12-03T00:00:00Z"),
      "cmd-other",
    );
    const next = {
      ...nextOf(head.contract_id, "2", "2026-12-04T00:00:00Z"),
      merkle_root: "d".repeat(64),
    };
    await expect(ledger.advanceDeclaration(head.contract_id, next, "cmd-2")).rejects.toThrow(
      /already follows 00cid1; command cmd-2 would fork the log/,
    );
    expect(fake.submits).toBe(2);
  });

  it("refuses to advance past a successor with a shorter log than the new one", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    const day2 = await ledger.advanceDeclaration(
      head.contract_id,
      nextOf(head.contract_id, "2", "2026-12-03T00:00:00Z"),
      "cmd-2",
    );
    // The successor ends before the new entry, so it looks earlier by size; it still follows day2.
    await ledger.createDeclaration(
      { ...nextOf(day2.contract_id, "2", "2026-12-04T00:00:00Z"), merkle_root: "e".repeat(64) },
      "cmd-other",
    );
    const next = {
      ...nextOf(day2.contract_id, "3", "2026-12-05T00:00:00Z"),
      merkle_root: "d".repeat(64),
    };
    await expect(ledger.advanceDeclaration(day2.contract_id, next, "cmd-3")).rejects.toThrow(
      /already follows 00cid2; command cmd-3 would fork the log/,
    );
    expect(fake.submits).toBe(3);
  });

  it("refuses to advance past a successor that the new declaration's supersedes chain names", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    const successor = await ledger.createDeclaration(
      nextOf(head.contract_id, "2", "2026-12-03T00:00:00Z"),
      "cmd-other",
    );
    // A correction of the successor, advanced from the head as if the successor were not there.
    const next = {
      ...nextOf(head.contract_id, "2", "2026-12-03T00:00:00Z"),
      merkle_root: "d".repeat(64),
      supersedes: successor.contract_id,
    };
    await expect(ledger.advanceDeclaration(head.contract_id, next, "cmd-2")).rejects.toThrow(
      /already follows 00cid1; command cmd-2 would fork the log/,
    );
    expect(fake.submits).toBe(2);
  });

  it("recovers an advance whose reply was lost: the head is consumed, its successor is ours", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    const next = nextOf(head.contract_id, "2", "2026-12-03T00:00:00Z");
    fake.loseNextReply = true;
    await expect(ledger.advanceDeclaration(head.contract_id, next, "cmd-2")).rejects.toThrow(
      "socket hang up",
    );
    fake.dedupExpired = true;
    // The pre-check's active-set read misses the successor once. The next read finds it,
    // so the retry returns that declaration and does not exercise again.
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
        nextOf(head.contract_id, "2", "2026-12-03T00:00:00Z"),
        "cmd-2",
      ),
    ).rejects.toThrow(/no longer active and command cmd-2 created no declaration/);
  });

  it("anchors a correction while an older revision of its date stays active and is pruned", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    // D r1 was left active under its successor (created directly, not through the advance).
    const r1 = await ledger.createDeclaration(FIRST, "cmd-d-r1");
    const day2 = await ledger.createDeclaration(
      nextOf(r1.contract_id, "2", "2026-12-03T00:00:00Z"),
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
        ...nextOf(r2Ref.contract_id, "4", "2026-12-04T00:00:00Z"),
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

  it("refuses an advance the choice would not create, before consuming the head", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    await expect(
      ledger.advanceDeclaration(
        head.contract_id,
        nextOf(head.contract_id, "3", "2026-12-03T00:00:00Z"),
        "cmd-size",
      ),
    ).rejects.toThrow(/history size/);
    // Same number, not the string the choice creates: the successor would not match it after the head is consumed.
    for (const size of ["02", "2.0", "2e0"]) {
      await expect(
        ledger.advanceDeclaration(
          head.contract_id,
          nextOf(head.contract_id, size, "2026-12-03T00:00:00Z"),
          `cmd-size-${size}`,
        ),
      ).rejects.toThrow(/history size/);
    }
    await expect(
      ledger.advanceDeclaration(
        head.contract_id,
        { ...nextOf(head.contract_id, "2", "2026-12-03T00:00:00Z"), observers: ["obs::1220"] },
        "cmd-obs",
      ),
    ).rejects.toThrow(/observers/);
    await expect(
      ledger.advanceDeclaration(
        head.contract_id,
        { ...nextOf(head.contract_id, "2", "2026-12-03T00:00:00Z"), feed_id: "other-feed" },
        "cmd-feed",
      ),
    ).rejects.toThrow(/feed/);
    expect(fake.submits).toBe(1);
    expect((await ledger.activeDeclarations("example-equity")).map((d) => d.contract_id)).toEqual([
      head.contract_id,
    ]);
  });

  it("refuses a successor that names another previous", async () => {
    const ledger = new CantonDeclarationLedger({
      api: new FakeLedger(),
      publisherParty: PUBLISHER,
    });
    await expect(
      ledger.advanceDeclaration("00a", nextOf("00b", "2", "2026-12-03T00:00:00Z"), "cmd-2"),
    ).rejects.toThrow(/must name 00a as previous/);
  });

  it("archives once, and treats an archive retried after a lost reply as done", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const created = await ledger.createDeclaration(ARGS, "cmd-first");
    fake.loseNextReply = true;
    await ledger.archiveDeclaration(created.contract_id, "cmd-archive");
    await ledger.archiveDeclaration(created.contract_id, "cmd-archive");
    expect(await ledger.activeDeclarations("example-equity")).toEqual([]);
    expect(fake.submits).toBe(2);
  });

  it("archives a declaration under the package that created it, so 0.5.0 contracts can be retired", async () => {
    // cadf-declaration 0.5.0, which 0.6.0 does not upgrade.
    const earlier = "2c451fa925ecebb20bae91c53b695fe5445218ddf38a806dfa84b57605ee3090";
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const old = await ledger.createDeclaration(ARGS, "cmd-old");
    fake.templateId = `${earlier}:Cadf.Declaration:CadfDeclaration`;
    await ledger.archiveDeclaration(old.contract_id, "cmd-archive-old");
    expect(fake.commands.at(-1)).toMatchObject({
      ExerciseCommand: { contractId: old.contract_id, choice: "Archive" },
    });
    expect(fake.preferences.at(-1)).toEqual([earlier]);
    expect(await ledger.activeDeclarations("example-equity")).toEqual([]);
  });

  it("archives a declaration of the newest release under the newest package", async () => {
    const fake = new FakeLedger();
    fake.templateId = `${CADF_DECLARATION_PACKAGE_ID}:Cadf.Declaration:CadfDeclaration`;
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const current = await ledger.createDeclaration(ARGS, "cmd-current");
    await ledger.archiveDeclaration(current.contract_id, "cmd-archive-current");
    expect(fake.preferences.at(-1)).toEqual([CADF_DECLARATION_PACKAGE_ID]);
    // A ledger that reports the template by name names no package: the newest one is preferred.
    fake.templateId = CADF_DECLARATION_TEMPLATE_ID;
    const byName = await ledger.createDeclaration(
      { ...ARGS, as_of: "2026-12-02T00:00:00Z" },
      "cmd-n",
    );
    await ledger.archiveDeclaration(byName.contract_id, "cmd-archive-by-name");
    expect(fake.preferences.at(-1)).toEqual([CADF_DECLARATION_PACKAGE_ID]);
  });

  it("lists the feed's active declarations", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    await ledger.createDeclaration(ARGS, "cmd-first");
    await ledger.createDeclaration({ ...ARGS, feed_id: "other-feed" }, "cmd-other");
    expect(await ledger.activeDeclarations("example-equity")).toEqual([
      {
        contract_id: "00cid1",
        as_of: "2026-12-01T00:00:00Z",
        merkle_root: "b".repeat(64),
        observers: [],
        history: ARGS.history,
      },
    ]);
  });

  it("classifies inactive-contract rejections", () => {
    expect(isInactiveContractError(new Error("CONTRACT_NOT_FOUND(11,x)"))).toBe(true);
    expect(isInactiveContractError(new Error("LOCAL_VERDICT_INACTIVE_CONTRACTS"))).toBe(true);
    expect(isInactiveContractError(new Error("PERMISSION_DENIED"))).toBe(false);
  });
});

describe("CantonDeclarationLedger error codes and time", () => {
  it("says which problem it was with a code", async () => {
    const code = (work: Promise<unknown>) =>
      work.then(
        () => null,
        (e: unknown) => errorContext(e).code,
      );
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    await ledger.createDeclaration(ARGS, "cmd-a");
    const other = { ...ARGS, merkle_root: "0".repeat(64) };
    expect(await code(ledger.createDeclaration(other, "cmd-a"))).toBe("ledger_conflict");
    const observed = { ...ARGS, observers: [PUBLISHER] };
    expect(await code(ledger.createDeclaration(observed, "cmd-b"))).toBe("ledger_command_invalid");
    const empty = new FakeLedger();
    empty.submitAndWaitForTransaction = async () => ({}) as never;
    const answers = new CantonDeclarationLedger({ api: empty, publisherParty: PUBLISHER });
    expect(await code(answers.createDeclaration(ARGS, "cmd-c"))).toBe("ledger_answer_invalid");
    expect(new LedgerAnchorError("x")).not.toHaveProperty("cause");
    expect(new LedgerAnchorError("x", { cause: 1 }).cause).toBe(1);
  });

  it("reports the participant's time only when its API client can", async () => {
    const fake = new FakeLedger();
    const ledger = (api: typeof fake & { now?(): Promise<Date | null> }) =>
      new CantonDeclarationLedger({ api, publisherParty: PUBLISHER });
    expect(await ledger(fake).now()).toBeNull();
    const at = new Date("2027-01-01T00:00:00Z");
    expect(await ledger(Object.assign(fake, { now: async () => at })).now()).toBe(at);
  });
});
