import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli.js";
import { utf8 } from "../../src/core/bytes.js";
import type { StepOutputs } from "../../src/publisher/types.js";
import { FileArchive, FileStore } from "../../src/service/file-adapters.js";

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

  it("names an object whose key is too long for a file name by its hash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadf-archive-"));
    const a = new FileArchive(dir);
    // The longest methodology key the schema allows: 128-character feed id and name.
    const long = `${"f".repeat(128)}/methodology/${"m".repeat(128)}.json`;
    await a.put(long, utf8("x"), "application/json");
    await a.put("widgets/methodology/v1.json", utf8("y"), "application/json");
    expect(await a.get(long)).toBe("x");
    const names = readdirSync(dir).sort();
    expect(names[0]).toMatch(/^sha256-[0-9a-f]{64}$/);
    expect(names[1]).toBe("widgets%2Fmethodology%2Fv1.json");
  });
});

describe("FileStore", () => {
  const ref = (id: string) => ({
    contract_id: id,
    update_id: `u-${id}`,
    record_time: "2027-01-02T00:00:00Z",
    created_event_blob: "",
  });

  it("keeps an observer change across a restart, and loads a state saved without any", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadf-store-"));
    const key = { feed_id: "widgets", date: "2027-01-02", revision: 1 };
    // A store.json from before observer changes were kept: no `observer_changes` field.
    writeFileSync(
      join(dir, "store.json"),
      JSON.stringify({
        snapshots: [{ key, supersedes: null, commit: { root: "a".repeat(64) }, anchor: ref("c0") }],
        logs: { widgets: ["widgets|2027-01-02|1"] },
        archived: [],
      }),
    );
    const before = new FileStore(dir);
    const [entry] = await before.loadLog("widgets");
    expect(entry?.observer_changes).toEqual([]);

    const change = { ...ref("c1"), command_id: "cmd-1", observers: ["obs-a"] };
    await before.saveObserverChange("widgets", 0, "c0", change);
    const [reloaded] = await new FileStore(dir).loadLog("widgets");
    expect(reloaded?.observer_changes).toEqual([change]);
  });

  it("rolls back a write it could not save, so a retry does not see it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadf-store-"));
    const store = new FileStore(dir);
    const key = { feed_id: "widgets", date: "2027-01-02", revision: 1 };
    await store.openSnapshot(key, null);
    // A directory where the temporary file goes makes every save fail.
    mkdirSync(join(dir, "store.json.tmp"));
    const compute = {} as StepOutputs["compute"];
    await expect(store.saveStep(key, "compute", compute)).rejects.toThrow();
    expect(await store.loadSnapshot(key)).toEqual({ key, supersedes: null });
    const other = { ...key, date: "2027-01-03" };
    await expect(store.openSnapshot(other, null)).rejects.toThrow();
    expect(await store.loadSnapshot(other)).toBeNull();

    rmdirSync(join(dir, "store.json.tmp"));
    await store.saveStep(key, "compute", compute);
    expect((await new FileStore(dir).loadSnapshot(key))?.compute).toEqual(compute);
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
