import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ArchiveConflictError,
  CADF_ERROR_CODES,
  errorContext,
  MemoryArchive,
  MemoryStore,
  MethodologyError,
  PublisherError,
  SourceNotReadyError,
} from "../../src/publisher/index.js";
import { CorrectionRequestError, MemoryFreezeStore } from "../../src/runtime/index.js";

describe("error codes", () => {
  it("are all documented, and the documentation names no other", () => {
    const docs = readFileSync(new URL("../../docs/troubleshooting.md", import.meta.url), "utf8");
    const section = docs.split("## Error codes\n")[1]?.split("\n## ")[0] ?? "";
    const rows = section.split("\n").filter((l) => l.startsWith("| `"));
    const named = rows.flatMap((l) => (l.split("|")[1] ?? "").match(/[a-z_]+/g) ?? []);
    expect([...named].sort()).toEqual([...CADF_ERROR_CODES].sort());
  });

  it("are on an error the package makes", async () => {
    const archive = new MemoryArchive();
    await archive.put("k", new Uint8Array([1]), "application/json");
    const conflict = await archive.put("k", new Uint8Array([2]), "x").catch((e: unknown) => e);
    expect(conflict).toBeInstanceOf(ArchiveConflictError);
    const codes = [
      conflict,
      new PublisherError("x"),
      new MethodologyError(["x"]),
      new CorrectionRequestError("x"),
    ];
    expect(codes.map((e) => errorContext(e).code)).toEqual([
      "archive_conflict",
      "refused",
      "methodology_invalid",
      "correction_refused",
    ]);
  });

  it("are on the conflicts of the model stores", async () => {
    const code = (work: Promise<unknown>) => work.catch((e: unknown) => errorContext(e).code);
    const store = new MemoryStore();
    const key = { feed_id: "f", as_of: "2026-06-02T00:00:00Z", revision: 1 };
    const cutoff = "2026-06-02T00:00:00Z";
    const compute = { methodology_sha256: "a", cutoff, values: [] };
    await store.openSnapshot(key, null);
    await store.saveStep(key, "compute", compute);
    expect(
      await code(store.saveStep(key, "compute", { ...compute, methodology_sha256: "b" })),
    ).toBe("step_conflict");
    expect(await code(store.appendLog("f", 3, [key]))).toBe("log_conflict");
    const freeze = {
      feedId: "f",
      kind: "tag" as const,
      target: "t",
      frozen: true,
      reason: "r",
      changedBy: "a",
      expectedVersion: 4,
    };
    expect(await code(new MemoryFreezeStore().record(freeze))).toBe("freeze_conflict");
  });

  it("are not on the classes a host extends", () => {
    expect(new SourceNotReadyError("x")).not.toHaveProperty("code");
  });
});
