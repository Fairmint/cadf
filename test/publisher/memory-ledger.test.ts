import { describe, expect, it } from "vitest";
import { ManualClock, MemoryLedger } from "../../src/publisher/index.js";
import type { DeclarationArgs } from "../../src/publisher/types.js";

const ARGS: DeclarationArgs = {
  feed_id: "example-equity",
  as_of: "2026-11-30T23:59:59Z",
  spec_version: "0.3",
  profiles: ["equity/0.1"],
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
  it("refuses what the template's ensure refuses", async () => {
    const ledger = new MemoryLedger(new ManualClock("2026-12-01T00:31:00Z"));
    await expect(
      ledger.createDeclaration({ ...ARGS, observers: ["obs-a", "obs-a"] }, "c1"),
    ).rejects.toThrow(/repeat/);
    await expect(ledger.createDeclaration({ ...ARGS, revision: "2" }, "c2")).rejects.toThrow(
      /revision/,
    );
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
