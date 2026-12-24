import { describe, expect, it } from "vitest";
import { ManualClock, MemoryLedger } from "../../src/publisher/index.js";
import type { DeclarationArgs } from "../../src/publisher/types.js";

const ARGS: DeclarationArgs = {
  feed_id: "example-equity",
  as_of: "2026-12-01T00:00:00Z",
  spec_version: "0.5",
  profiles: ["equity-aggregate/0.1"],
  methodology_sha256: "a".repeat(64),
  mode: "root",
  merkle_root: "b".repeat(64),
  items: [],
  signing_key_id: "key-a",
  revision: "1",
  supersedes: null,
  observers: ["obs-a", "obs-b"],
  history: { size: "1", root: "c".repeat(64), previous: null },
};

describe("MemoryLedger follows cadf-declaration 0.6.0", () => {
  it.each<[string, Partial<DeclarationArgs>, RegExp]>([
    ["an empty feed id", { feed_id: "" }, /feedId/],
    [
      "a methodology hash not in sha256 form",
      { methodology_sha256: "A".repeat(64) },
      /methodologyHash/,
    ],
    ["a merkle root not in sha256 form", { merkle_root: "b".repeat(63) }, /merkleRoot/],
    ["root mode with items", { items: ["s:x"] }, /root mode/],
    ["full mode without items", { mode: "full" }, /root mode/],
    ["revision 0", { revision: "0" }, /revision must be at least 1/],
    ["revision 2 superseding none", { revision: "2" }, /revision is 1 exactly/],
    ["revision 1 superseding one", { supersedes: "00prev" }, /revision is 1 exactly/],
    ["repeated observers", { observers: ["obs-a", "obs-a"] }, /repeat/],
    ["the publisher as an observer", { observers: ["obs-a", "pub"] }, /publisher/],
    ["history size 0", { history: { ...ARGS.history, size: "0" } }, /history.size/],
    [
      "a history root not in sha256 form",
      { history: { ...ARGS.history, root: "x" } },
      /history.root/,
    ],
    [
      "a log of one entry with a previous",
      { history: { ...ARGS.history, previous: "00p" } },
      /previous/,
    ],
    ["a log of two entries without one", { history: { ...ARGS.history, size: "2" } }, /previous/],
  ])("refuses what the template's ensure refuses: %s", async (_, change, message) => {
    const ledger = new MemoryLedger(new ManualClock("2026-12-01T00:31:00Z"), { publisher: "pub" });
    await expect(ledger.createDeclaration({ ...ARGS, ...change }, "c1")).rejects.toThrow(message);
    expect(ledger.declarations).toEqual([]);
  });

  it("checks ensure before an advance or observer change archives the head", async () => {
    const ledger = new MemoryLedger(new ManualClock("2026-12-01T00:31:00Z"), { publisher: "pub" });
    const head = await ledger.createDeclaration(ARGS, "c1");
    const next: DeclarationArgs = {
      ...ARGS,
      merkle_root: "d".repeat(64),
      history: { size: "2", root: "not-hex", previous: head.contract_id },
    };
    await expect(ledger.advanceDeclaration(head.contract_id, next, "a1")).rejects.toThrow(
      /history.root/,
    );
    await expect(
      ledger.changeObservers(head.contract_id, ARGS, ["obs-a", "obs-b", "pub"], "o1"),
    ).rejects.toThrow(/publisher/);
    expect(ledger.active().map((d) => d.ref.contract_id)).toEqual([head.contract_id]);
  });

  it("changes observers as the choices do: remove or add, an addition appended", async () => {
    const ledger = new MemoryLedger(new ManualClock("2026-12-01T00:31:00Z"));
    const head = await ledger.createDeclaration(ARGS, "c1");
    for (const observers of [
      ["obs-b", "obs-a"],
      ["obs-a", "obs-c"],
      ["obs-c", "obs-a", "obs-b"],
    ]) {
      await expect(
        ledger.changeObservers(head.contract_id, ARGS, observers, "x"),
      ).rejects.toThrow();
    }
    const added = await ledger.changeObservers(
      head.contract_id,
      ARGS,
      ["obs-a", "obs-b", "obs-c"],
      "add",
    );
    expect(ledger.active().map((d) => d.ref.contract_id)).toEqual([added.contract_id]);
  });
});
