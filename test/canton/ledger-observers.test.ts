/**
 * `CantonDeclarationLedger.changeObservers` once the pinned release has the
 * choice. 0.5.0's package id is known only from its CI build, so a stand-in
 * release with `changeObservers` is appended here; adding the real entry to
 * `DECLARATION_RELEASES` makes these paths live.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/internal/protocol.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/internal/protocol.js")>();
  return {
    ...actual,
    DECLARATION_RELEASES: [
      ...actual.DECLARATION_RELEASES,
      { version: "0.5.0", packageId: "e".repeat(64), checkChoice: true, changeObservers: true },
    ],
  };
});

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
    expect(CADF_DECLARATION_PACKAGE_ID).toBe("e".repeat(64));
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
    // A successor left beside the head, as an earlier release's Extend did.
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
