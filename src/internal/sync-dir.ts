/** Makes the names in a directory survive a power cut (Node only). */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  realpathSync,
  rmdirSync,
} from "node:fs";
import { basename, dirname } from "node:path";

/**
 * Waits until the names in `dir` (creates, renames) are on the disk. Where a
 * directory cannot be synced (Windows, some file systems) the system orders
 * them itself. A directory that may be written and not read is an error: a
 * write there could not be made durable.
 */
export function syncDirectory(dir: string): void {
  const ignored = ["EISDIR", "EINVAL", "ENOTSUP"];
  if (process.platform === "win32") ignored.push("EPERM", "EACCES");
  try {
    const handle = openSync(dir, "r");
    try {
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
  } catch (e) {
    if (!(e instanceof Error && "code" in e && ignored.includes(String(e.code)))) throw e;
  }
}

const DOTS = [".", ".."];

/** The directory that holds the name of `dir`, which is there. */
function parentOf(dir: string): string {
  // `realpathSync` itself would shorten `link/..` before it follows the link.
  return DOTS.includes(basename(dir)) ? dirname(realpathSync.native(dir)) : dirname(dir);
}

/** Syncs the name of a `dir` that was there already. */
function syncName(dir: string, sync: (dir: string) => void): void {
  try {
    sync(parentOf(dir));
  } catch (e) {
    // Whoever gave this process a directory need not let it read or write the one above.
    const ignored = ["EACCES", "EPERM", "EROFS"];
    if (!(e instanceof Error && "code" in e && ignored.includes(String(e.code)))) throw e;
  }
}

/**
 * Creates `dir` and its missing parents, and waits until each new name is on
 * the disk. The name of a `dir` that is there already is synced too: the
 * process that created it may have been stopped before it did that.
 */
export function makeDirectory(dir: string, sync: (dir: string) => void = syncDirectory): void {
  // `dir` is used as it is given: what `resolve` makes of `link/..` is another directory.
  // What is missing is not taken from `mkdirSync`: Windows can write that path another way (`RUNNER~1`).
  const paths = [dir];
  for (let path = dir; !existsSync(path) && path !== dirname(path); path = dirname(path))
    if (path !== dir) paths.push(path);
  const made: string[] = [];
  try {
    for (const path of paths.reverse()) {
      // Gives nothing for one that is there: `missing/..`, or `missing/../x` once `missing` is made.
      // Fails when it is not a directory.
      if (mkdirSync(path, { recursive: true }) !== undefined) made.unshift(path);
    }
    for (const path of made) sync(dirname(path));
    if (made[0] !== dir) syncName(dir, sync);
  } catch (e) {
    // Left there, they would pass for the caller's own the next time, and their names be lost unsaid.
    try {
      for (const path of made) rmdirSync(path);
    } catch {}
    throw e;
  }
}
