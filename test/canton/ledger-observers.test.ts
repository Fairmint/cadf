/** `CantonDeclarationLedger.changeObservers` under the pinned release. */
import { describe, expect, it } from "vitest";

import { CADF_DECLARATION_PACKAGE_ID, CantonDeclarationLedger } from "../../src/canton/index.js";
import type { DeclarationArgs } from "../../src/publisher/index.js";
import { ARGS, FakeLedger, PUBLISHER } from "../helpers/fake-canton-ledger.js";

const FIRST: DeclarationArgs = {
  ...ARGS,
  observers: ["obs-a::1220", "obs-b::1220"],
  history: { size: "1", root: "1".repeat(64), previous: null },
};

describe("CantonDeclarationLedger observer changes", () => {
  it("replaces the head with a copy under the new observers, pinning the newest release", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    const ref = await ledger.changeObservers(head.contract_id, FIRST, ["obs-a::1220"], "cmd-rm");
    expect(CADF_DECLARATION_PACKAGE_ID).toBe(
      "b5cf36307ef2aa0cc28c74fa6c54abd7f8a46ad09cec962f2db063acb9a9666f",
    );
    const command = fake.commands.at(-1);
    expect(command && "ExerciseCommand" in command && command.ExerciseCommand).toMatchObject({
      choice: "CadfDeclaration_RemoveObservers",
      choiceArgument: { removed: ["obs-b::1220"] },
    });
    expect(fake.preferences.at(-1)).toEqual([CADF_DECLARATION_PACKAGE_ID]);
    const active = await ledger.activeDeclarations("example-equity");
    expect(active.map((d) => d.contract_id)).toEqual([ref.contract_id]);
    // Same snapshot and history, other observers: the log gains no entry.
    expect(active[0]?.observers).toEqual(["obs-a::1220"]);
    expect(active[0]?.history).toEqual(FIRST.history);
    // A retry past deduplication finds the copy instead of changing again.
    fake.dedupExpired = true;
    expect(
      await ledger.changeObservers(head.contract_id, FIRST, ["obs-a::1220"], "cmd-rm"),
    ).toEqual(ref);
    expect(fake.submits).toBe(2);
  });

  it("adds observers through CadfDeclaration_AddObservers, which appends them", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    const observers = ["obs-a::1220", "obs-b::1220", "obs-c::1220"];
    await ledger.changeObservers(head.contract_id, FIRST, observers, "cmd-add");
    const command = fake.commands.at(-1);
    expect(command && "ExerciseCommand" in command && command.ExerciseCommand).toMatchObject({
      choice: "CadfDeclaration_AddObservers",
      choiceArgument: { added: ["obs-c::1220"] },
    });
    const active = await ledger.activeDeclarations("example-equity");
    expect(active[0]?.observers).toEqual(["obs-a::1220", "obs-b::1220", "obs-c::1220"]);
  });

  it("refuses an observer list the choice would not produce in that order", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    await expect(
      ledger.changeObservers(
        head.contract_id,
        FIRST,
        ["obs-c::1220", "obs-a::1220", "obs-b::1220"],
        "cmd-add",
      ),
    ).rejects.toThrow(/gives observers in the order obs-a::1220, obs-b::1220, obs-c::1220/);
    expect(fake.submits).toBe(1);
    expect((await ledger.activeDeclarations("example-equity")).map((d) => d.contract_id)).toEqual([
      head.contract_id,
    ]);
  });

  it("refuses a change that both removes and adds observers, or changes none", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    for (const observers of [
      ["obs-a::1220", "obs-c::1220"],
      ["obs-b::1220", "obs-a::1220"],
    ]) {
      await expect(
        ledger.changeObservers(head.contract_id, FIRST, observers, "cmd-change"),
      ).rejects.toThrow(/either removes observers or adds them/);
    }
    expect(fake.submits).toBe(1);
  });

  it("refuses to add the publisher as an observer", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    await expect(
      ledger.changeObservers(head.contract_id, FIRST, [...FIRST.observers, PUBLISHER], "cmd-add"),
    ).rejects.toThrow(/cannot also be an observer/);
    expect(fake.submits).toBe(1);
  });

  it("recovers a change whose reply was lost", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    fake.loseNextReply = true;
    await expect(
      ledger.changeObservers(head.contract_id, FIRST, ["obs-a::1220"], "cmd-rm"),
    ).rejects.toThrow("socket hang up");
    fake.dedupExpired = true;
    const ref = await ledger.changeObservers(head.contract_id, FIRST, ["obs-a::1220"], "cmd-rm");
    expect(ref.contract_id).toBe("00cid2");
    expect(fake.created).toHaveLength(2);
  });

  it("refuses a head whose ledger arguments are not the declaration given", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    await expect(
      ledger.changeObservers(
        head.contract_id,
        { ...FIRST, merkle_root: "d".repeat(64) },
        ["obs-a::1220"],
        "cmd-rm",
      ),
    ).rejects.toThrow(/is not the declaration given/);
    expect(fake.submits).toBe(1);
  });

  it("refuses a change of a head another command already followed", async () => {
    const fake = new FakeLedger();
    const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
    const head = await ledger.createDeclaration(FIRST, "cmd-1");
    // A successor left beside the head, created directly by the publisher.
    await ledger.createDeclaration(
      {
        ...FIRST,
        as_of: "2026-12-02T00:00:00Z",
        history: { size: "2", root: "2".repeat(64), previous: head.contract_id },
      },
      "cmd-other",
    );
    await expect(
      ledger.changeObservers(head.contract_id, FIRST, ["obs-a::1220"], "cmd-rm"),
    ).rejects.toThrow(/would fork the log/);
  });
});
