import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli.js";
import { utf8 } from "../../src/core/bytes.js";
import { ArchiveConflictError, runThrough } from "../../src/publisher/index.js";
import type { StepOutputs } from "../../src/publisher/types.js";
import { FileArchive, FileStore, StoreChangedError } from "../../src/service/file-adapters.js";
import { CrashFiles } from "../helpers/crash-files.js";
import { smallFeed } from "../helpers/small-feed.js";

describe("FileArchive", () => {
  const archive = () => new FileArchive(mkdtempSync(join(tmpdir(), "cadf-archive-")));

  it("reads back what it wrote, and an identical write is the same version", async () => {
    const a = archive();
    const first = await a.put(
      "widgets/archive/2027-01-03T00:00:00Z",
      utf8("{}"),
      "application/json",
    );
    expect(
      await a.put("widgets/archive/2027-01-03T00:00:00Z", utf8("{}"), "application/json"),
    ).toEqual(first);
    expect(await a.get("widgets/archive/2027-01-03T00:00:00Z")).toBe("{}");
    expect(await a.get("widgets/archive/2027-01-04T00:00:00Z")).toBeNull();
  });

  it("never overwrites an object with different bytes", async () => {
    const a = archive();
    await a.put("k", utf8("one"), "text/plain");
    const second = a.put("k", utf8("two"), "text/plain");
    await expect(second).rejects.toBeInstanceOf(ArchiveConflictError);
    await expect(second).rejects.toThrow(
      /^archive object k already exists .*cadf-archive-.*\Wk\)$/,
    );
    expect(await a.get("k")).toBe("one");
  });

  it("takes an empty file for an interrupted write", async () => {
    const files = new CrashFiles();
    files.set("/a/k", "");
    const a = new FileArchive("/a", files);
    expect(await a.get("k")).toBeNull();
    await a.put("k", utf8("one"), "text/plain");
    expect(await a.get("k")).toBe("one");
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
    const key = { feed_id: "widgets", as_of: "2027-01-03T00:00:00Z", revision: 1 };
    // A store.json from before observer changes were kept: no `observer_changes` field.
    writeFileSync(
      join(dir, "store.json"),
      JSON.stringify({
        snapshots: [{ key, supersedes: null, commit: { root: "a".repeat(64) }, anchor: ref("c0") }],
        logs: { widgets: ["widgets|2027-01-03T00:00:00Z|1"] },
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

  const DAY = { feed_id: "widgets", as_of: "2027-01-03T00:00:00Z", revision: 1 };
  const compute = {} as StepOutputs["compute"];
  const open = (files: CrashFiles) => new FileStore("/state", files);

  /** `files`, whose renames fail while `broken` says so. */
  class FailingFiles extends CrashFiles {
    broken = false;
    override async rename(from: string, to: string): Promise<void> {
      if (this.broken) throw new Error("no space left on device");
      return super.rename(from, to);
    }
  }

  it("does not show a write it could not save, to a retry or to a reader", async () => {
    const files = new FailingFiles();
    const store = open(files);
    await store.openSnapshot(DAY, null);
    files.broken = true;
    await expect(store.saveStep(DAY, "compute", compute)).rejects.toThrow("no space left");
    expect(await store.loadSnapshot(DAY)).toEqual({ key: DAY, supersedes: null });
    const other = { ...DAY, as_of: "2027-01-04T00:00:00Z" };
    await expect(store.openSnapshot(other, null)).rejects.toThrow("no space left");
    expect(await store.loadSnapshot(other)).toBeNull();
    expect([...files.files.keys()].filter((f) => f.endsWith(".tmp"))).toEqual([]);

    files.broken = false;
    await store.saveStep(DAY, "compute", compute);
    expect((await open(files).loadSnapshot(DAY))?.compute).toEqual(compute);
  });

  it("shows a write only once it is saved", async () => {
    let seen: unknown = "not renamed yet";
    const files = new (class extends CrashFiles {
      override async rename(from: string, to: string): Promise<void> {
        seen = store.list("widgets")[0]?.compute;
        return super.rename(from, to);
      }
    })();
    const store = open(files);
    await store.openSnapshot(DAY, null);
    const version = store.version();
    await store.saveStep(DAY, "compute", compute);
    expect(seen).toBeUndefined();
    expect(store.version()).toBeGreaterThan(version);
  });

  it("goes on from what is on the disk when a write failed after the rename", async () => {
    let broken = true;
    const files = new (class extends CrashFiles {
      override async syncDir(dir: string): Promise<void> {
        if (broken) throw new Error("i/o error");
        return super.syncDir(dir);
      }
    })();
    const store = open(files);
    await expect(store.openSnapshot(DAY, null)).rejects.toThrow("i/o error");
    broken = false;
    await store.openSnapshot(DAY, null);
    await store.saveStep(DAY, "compute", compute);
    expect((await open(files).loadSnapshot(DAY))?.compute).toEqual(compute);
  });

  /** `files`, whose directory syncs fail while `broken` says so. */
  class UnsyncedFiles extends CrashFiles {
    broken = false;
    override async syncDir(dir: string): Promise<void> {
      if (this.broken) throw new Error("i/o error");
      return super.syncDir(dir);
    }
  }

  /** Saves the steps before a log entry. */
  const committed = async (store: FileStore) => {
    await store.openSnapshot(DAY, null);
    for (const step of ["compute", "decide", "commit"] as const)
      await store.saveStep(DAY, step, {} as never);
  };

  it("does not go on from a write that is not known to be on the disk", async () => {
    const files = new UnsyncedFiles();
    const store = open(files);
    await committed(store);
    files.broken = true;
    await expect(store.appendLog("widgets", 0, [DAY])).rejects.toThrow("i/o error");
    // The entry is in the file. A run that went on from it could anchor a snapshot whose
    // entry a power cut then takes away.
    expect(await store.loadLog("widgets")).toHaveLength(1);
    await expect(store.openSnapshot(DAY, null)).rejects.toThrow("i/o error");
    files.broken = false;
    await store.openSnapshot(DAY, null);
    const after = open(files.restart("power_cut"));
    expect(await after.loadLog("widgets")).toHaveLength(1);
  });

  it("syncs what a process that was killed left, before a run goes on from it", async () => {
    const first = new UnsyncedFiles();
    const store = open(first);
    await committed(store);
    first.broken = true;
    await expect(store.appendLog("widgets", 0, [DAY])).rejects.toThrow("i/o error");
    // The next process has the names in its cache, and only the first ones on the disk.
    const next = open(first);
    first.broken = false;
    await next.openSnapshot(DAY, null);
    expect(await open(first.restart("power_cut")).loadLog("widgets")).toHaveLength(1);
  });

  it("archives an object again when its name is not known to be on the disk", async () => {
    const files = new UnsyncedFiles();
    const archive = new FileArchive("/archive", files);
    const body = new TextEncoder().encode("{}");
    files.broken = true;
    await expect(archive.put("a/1.json", body, "application/json")).rejects.toThrow("i/o error");
    await expect(archive.put("a/1.json", body, "application/json")).rejects.toThrow("i/o error");
    files.broken = false;
    await archive.put("a/1.json", body, "application/json");
    const after = new FileArchive("/archive", files.restart("power_cut"));
    expect(await after.get("a/1.json")).toBe("{}");
  });

  it("writes one snapshot per step, however many the store holds", async () => {
    const files = new CrashFiles();
    const store = open(files);
    const output = { ...compute, cutoff: "x".repeat(2_000) } as StepOutputs["compute"];
    const costs: number[] = [];
    for (let day = 1; day <= 28; day++) {
      const key = { ...DAY, as_of: `2027-01-${String(day).padStart(2, "0")}T00:00:00Z` };
      await store.openSnapshot(key, null);
      const before = files.written;
      await store.saveStep(key, "compute", output);
      costs.push(files.written - before);
    }
    expect(Math.max(...costs)).toBeLessThan(2_300);
    expect(Math.min(...costs)).toBe(Math.max(...costs));
  });

  it("refuses a write when another process changed a file, and continues from it", async () => {
    const files = new CrashFiles();
    const mine = open(files);
    await mine.openSnapshot(DAY, null);
    const theirs = open(files);
    const saved = { ...compute, cutoff: "theirs" } as StepOutputs["compute"];
    await theirs.saveStep(DAY, "compute", saved);
    const attempt = mine.saveStep(DAY, "compute", compute);
    await expect(attempt).rejects.toBeInstanceOf(StoreChangedError);
    await expect(attempt).rejects.toMatchObject({
      code: "runs_overlapped",
      message: expect.stringMatching(
        /^\Wstate\Wstore\Wsnapshots\Wwidgets_2027-01-03T00%3A00%3A00Z_r1\.json /,
      ),
    });
    expect((await mine.loadSnapshot(DAY))?.compute).toEqual(saved);
    await expect(mine.saveStep(DAY, "compute", compute)).rejects.toThrow("already saved");
    // A snapshot this process never saw, and the index.
    const other = { ...DAY, as_of: "2027-01-04T00:00:00Z" };
    await theirs.openSnapshot(other, null);
    await expect(mine.openSnapshot(other, null)).rejects.toBeInstanceOf(StoreChangedError);
    await expect(mine.openSnapshot(other, null)).resolves.toEqual({ key: other, supersedes: null });
    await theirs.markArchived("widgets", ["c0"]);
    await expect(mine.markArchived("widgets", ["c1"])).rejects.toThrow("index.json was changed");
    await mine.markArchived("widgets", ["c1"]);
    expect(open(files).export().archived).toEqual(["widgets|c0", "widgets|c1"]);
  });

  it("refuses to start from files that do not belong together", async () => {
    const files = new CrashFiles();
    const store = open(files);
    await store.openSnapshot(DAY, null);
    const [snapshot, index] = [
      join("/state/store/snapshots/widgets_2027-01-03T00%3A00%3A00Z_r1.json"),
      join("/state/store/index.json"),
    ];
    const withFile = (name: string, text: string | null) => {
      const copy = new CrashFiles(files.files);
      if (text === null) void copy.remove(name);
      else copy.set(name, text);
      return () => open(copy);
    };
    expect(withFile(index, null)).toThrow(`${index} is missing; restore it from a backup`);
    expect(withFile("/state/store.json", '{"snapshots":[],"logs":{},"archived":[]}')).not.toThrow();
    expect(withFile(snapshot, "")).toThrow(`${snapshot} is not JSON`);
    expect(withFile(snapshot.replace("r1", "r2"), textOf(files, snapshot))).toThrow(
      "does not hold the snapshot it is named for",
    );
    expect(withFile(index, '{"format":3}')).toThrow("has format 3; this version reads 2");
    expect(
      withFile(
        index,
        '{"format":2,"logs":{"widgets":["widgets|2027-01-10T00:00:00Z|1"]},"archived":[],"observer_changes":{}}',
      ),
    ).toThrow("names snapshot widgets|2027-01-10T00:00:00Z|1, which has no file");
    for (const member of ["logs", "archived", "observer_changes"])
      expect(
        withFile(index, textOf(files, index).replace(`"${member}"`, '"lost"')),
        member,
      ).toThrow(`${index} has no logs, archived or observer_changes; restore it from a backup`);
    expect(withFile(`${snapshot}.1-ab.tmp`, "half")).not.toThrow();
  });

  it("reads the files while another process writes a snapshot and then the index", async () => {
    const files = new CrashFiles();
    const feed = await smallFeed(open(files));
    feed.clock.set("2026-12-03T00:31:00Z");
    await runThrough(feed.ctx, "2026-12-02T00:00:00Z");
    const before = new CrashFiles(files.files);
    await runThrough(feed.ctx, "2026-12-03T00:00:00Z");
    // Everything after the first operation is of after the second day.
    let first = true;
    const disk = () => {
      const seen = first ? before : files;
      first = false;
      return seen;
    };
    const racing = Object.assign(new CrashFiles(), {
      read: (file: string) => disk().read(file),
      list: (dir: string) => disk().list(dir),
    });
    expect(await open(racing).loadLog("small")).toHaveLength(1);
  });

  it("does not go back to an old store.json when the index is lost", async () => {
    const files = new CrashFiles();
    files.set(
      "/state/store.json",
      JSON.stringify({ snapshots: [{ key: DAY, supersedes: null }], logs: {}, archived: [] }),
    );
    const store = open(files);
    await store.saveStep(DAY, "compute", compute);
    await files.remove("/state/store/index.json");
    expect(() => open(files)).toThrow("index.json is missing");
  });

  it.each([
    ["an index", undefined],
    ["a store.json of an earlier version only", { snapshots: [{ key: DAY, supersedes: null }] }],
  ])("keeps what it read while its directory is away: %s", async (_name, old) => {
    const files = new (class extends CrashFiles {
      away = false;
      override list(dir: string) {
        return this.away ? [] : super.list(dir);
      }
      override read(file: string) {
        return this.away ? null : super.read(file);
      }
      override async create(file: string, body: string | Uint8Array) {
        if (this.away) throw new Error("ENOENT");
        return super.create(file, body);
      }
    })();
    if (old) files.set("/state/store.json", JSON.stringify({ ...old, logs: {}, archived: [] }));
    const store = open(files);
    if (!old) await store.openSnapshot(DAY, null);
    files.away = true;
    for (let i = 0; i < 2; i++)
      await expect(store.saveStep(DAY, "compute", compute)).rejects.toThrow("ENOENT");
    expect(store.list("widgets")).toHaveLength(1);
    files.away = false;
    await store.saveStep(DAY, "compute", compute);
    expect((await open(files).loadSnapshot(DAY))?.compute).toEqual(compute);
  });

  it("works on a real disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadf-store-"));
    const store = new FileStore(dir);
    await store.openSnapshot(DAY, null);
    await store.saveStep(DAY, "compute", compute);
    expect(readdirSync(join(dir, "store", "snapshots"))).toEqual([
      "widgets_2027-01-03T00%3A00%3A00Z_r1.json",
    ]);
    expect(readdirSync(join(dir, "store")).sort()).toEqual(["index.json", "snapshots"]);
    expect((await new FileStore(dir).loadSnapshot(DAY))?.compute).toEqual(compute);
  });
});

function textOf(files: CrashFiles, name: string): string {
  return new TextDecoder().decode(files.read(name) ?? new Uint8Array());
}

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
