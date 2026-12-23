/** Directories are created so that their names survive a power cut. */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

  // Windows takes `..` off a path before it follows a link.
  it.skipIf(process.platform === "win32")("follows a link before a `..`, as a write does", () => {
    mkdirSync(join(root, "actual", "deep"), { recursive: true });
    symlinkSync(join(root, "actual", "deep"), join(root, "link"));
    const made = `${root}/link/../new/kept`;
    const failing = () => {
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    };
    expect(() => makeDirectory(made, failing)).toThrow("EIO");
    expect(existsSync(join(root, "actual", "new"))).toBe(false);
    const synced: string[] = [];
    makeDirectory(made, (dir) => void synced.push(realpathSync.native(dir)));
    expect(existsSync(join(root, "actual", "new", "kept"))).toBe(true);
    expect(existsSync(join(root, "new"))).toBe(false);
    const actual = join(realpathSync(root), "actual");
    expect(synced).toEqual([join(actual, "new"), actual]);
    // A directory that is there, by a name that does not say what it is called.
    synced.length = 0;
    makeDirectory(`${root}/link/..`, (dir) => void synced.push(realpathSync.native(dir)));
    expect(synced).toEqual([realpathSync(root)]);
  });

  it("creates what a `..` after a missing directory needs, and removes only what it created", () => {
    const failing = () => {
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    };
    mkdirSync(join(root, "own"));
    expect(() => makeDirectory(`${root}/own/missing/../new`, failing)).toThrow("EIO");
    expect(readdirSync(join(root, "own"))).toEqual([]);
    // `new` cannot be seen under this name before `missing` is there.
    mkdirSync(join(root, "own", "new"));
    expect(() => makeDirectory(`${root}/own/missing/../new`, failing)).toThrow("EIO");
    expect(readdirSync(join(root, "own"))).toEqual(["new"]);
    makeDirectory(`${root}/own/missing/../new`);
    expect(existsSync(`${root}/own/missing/../new`)).toBe(true);
  });

  it.each([
    ["missing/../owned/deep", "owned"],
    ["missing/../owned/deep/new", "owned/deep"],
  ])("syncs the name of %s, also when only a part of the path is new", (path, parent) => {
    // Windows takes `missing/..` away before it looks, so `missing` is not made there.
    const parents = process.platform === "win32" ? [parent] : [".", parent];
    mkdirSync(join(root, "owned", "deep"), { recursive: true });
    const synced: string[] = [];
    makeDirectory(`${root}/${path}`, (dir) => void synced.push(realpathSync.native(dir)));
    expect(synced.sort()).toEqual(parents.map((p) => realpathSync.native(join(root, p))).sort());
  });

  it.each(["missing/../owned/new", "new/a/../a", "new/a/../../b/../owned/c"])(
    "leaves what was there when the sync of %s fails",
    (path) => {
      mkdirSync(join(root, "owned"));
      const failing = () => {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      };
      // The second time too: nothing stayed that would pass for the caller's own.
      for (let i = 0; i < 2; i++) {
        expect(() => makeDirectory(`${root}/${path}`, failing)).toThrow("EIO");
        expect(readdirSync(root)).toEqual(["owned"]);
        expect(readdirSync(join(root, "owned"))).toEqual([]);
      }
    },
  );

  it("refuses a path through a file, and leaves nothing", () => {
    writeFileSync(join(root, "file"), "");
    expect(() => makeDirectory(join(root, "file"))).toThrow("EEXIST");
    expect(() => makeDirectory(`${root}/new/../file/x`)).toThrow();
    expect(readdirSync(root)).toEqual(["file"]);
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
