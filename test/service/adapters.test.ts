import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli.js";
import { utf8 } from "../../src/core/bytes.js";
import { FileArchive } from "../../src/service/file-adapters.js";

describe("FileArchive", () => {
  const archive = () => new FileArchive(mkdtempSync(join(tmpdir(), "cadf-archive-")));

  it("reads back what it wrote, and an identical write is the same version", async () => {
    const a = archive();
    const first = await a.put("widgets/archive/2027-01-02", utf8("{}"), "application/json");
    expect(await a.put("widgets/archive/2027-01-02", utf8("{}"), "application/json")).toEqual(
      first,
    );
    expect(await a.get("widgets/archive/2027-01-02")).toBe("{}");
    expect(await a.get("widgets/archive/2027-01-03")).toBeNull();
  });

  it("never overwrites an object with different bytes", async () => {
    const a = archive();
    await a.put("k", utf8("one"), "text/plain");
    await expect(a.put("k", utf8("two"), "text/plain")).rejects.toThrow("already exists");
  });

  it("keeps a key with path segments inside its directory", async () => {
    const a = archive();
    await a.put("../../escape", utf8("x"), "text/plain");
    expect(await a.get("../../escape")).toBe("x");
  });
});

describe("cadf serve", () => {
  it("exits 2 with every configuration problem when the environment is incomplete", async () => {
    let stderr = "";
    const code = await main(["serve"], {}, { stdout: () => {}, stderr: (t) => (stderr += t) });
    expect(code).toBe(2);
    expect(stderr).toContain("CADF_METHODOLOGY is required");
    expect(stderr).toContain("CADF_BASE_URL is required");
  });

  it("refuses arguments and validate options, which it would otherwise ignore", async () => {
    for (const argv of [
      ["serve", "x"],
      ["serve", "--json"],
    ]) {
      let stderr = "";
      const code = await main(argv, {}, { stdout: () => {}, stderr: (t) => (stderr += t) });
      expect(code, argv.join(" ")).toBe(2);
      expect(stderr).toContain("cadf serve takes no arguments or options");
    }
  });
});
