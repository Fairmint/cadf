/** Directories are created so that their names survive a power cut. */
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeDirectory, syncDirectory } from "../../src/internal/sync-dir.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cadf-sync-"));
});
afterEach(() => {
  chmodSync(root, 0o700);
  rmSync(root, { recursive: true });
});

describe("makeDirectory", () => {
  it("syncs the parent of every directory it creates, and of one that is there", () => {
    const synced: string[] = [];
    const sync = (dir: string) => void synced.push(dir);
    makeDirectory(join(root, "a", "b", "c"), sync);
    expect(existsSync(join(root, "a", "b", "c"))).toBe(true);
    expect(synced).toEqual([join(root, "a", "b"), join(root, "a"), root]);
    synced.length = 0;
    makeDirectory(join(root, "a", "b"), sync);
    // Whoever created it may have been stopped before the sync.
    expect(synced).toEqual([join(root, "a")]);
    synced.length = 0;
    makeDirectory(join(root, "a", "d"), sync);
    expect(synced).toEqual([join(root, "a")]);
  });

  it("needs no right to read the parent of a directory that is there", () => {
    const failing = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    expect(() => makeDirectory(root, failing("EACCES"))).not.toThrow();
    expect(() => makeDirectory(root, failing("EIO"))).toThrow("EIO");
    expect(() => makeDirectory(join(root, "new"), failing("EACCES"))).toThrow("EACCES");
  });

  it("refuses a name it cannot make durable every time, not only the first", () => {
    const failing = () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    };
    for (let i = 0; i < 2; i++)
      expect(() => makeDirectory(join(root, "a", "b"), failing)).toThrow("EACCES");
    expect(existsSync(join(root, "a"))).toBe(false);
  });
});

describe("syncDirectory", () => {
  // Root reads every directory, and Windows cannot open one.
  const cannotTell = process.platform === "win32" || process.getuid?.() === 0;
  it.skipIf(cannotTell)("fails where a directory may be written and not read", () => {
    chmodSync(root, 0o300);
    expect(() => syncDirectory(root)).toThrow(/EACCES/);
  });

  it("fails on a directory that is not there", () => {
    expect(() => syncDirectory(join(root, "none"))).toThrow(/ENOENT/);
  });
});
