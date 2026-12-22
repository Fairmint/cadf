/** Makes the names in a directory survive a power cut (Node only). */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, rmdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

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

/**
 * Creates `dir` and its missing parents, and waits until each new name is on
 * the disk. The name of a `dir` that is there already is synced too: the
 * process that created it may have been stopped before it did that.
 */
export function makeDirectory(dir: string, sync: (dir: string) => void = syncDirectory): void {
  const path = resolve(dir);
  // Not from what `mkdirSync` returns: Windows can write that path another way (`RUNNER~1`).
  let there = path;
  while (!existsSync(there) && there !== dirname(there)) there = dirname(there);
  mkdirSync(path, { recursive: true });
  if (there === path) {
    try {
      sync(dirname(path));
    } catch (e) {
      // Whoever gave this process a directory need not let it read or write the one above.
      const ignored = ["EACCES", "EPERM", "EROFS"];
      if (!(e instanceof Error && "code" in e && ignored.includes(String(e.code)))) throw e;
    }
    return;
  }
  try {
    for (let made = path; made !== there; made = dirname(made)) sync(dirname(made));
  } catch (e) {
    // Left there, they would pass for the caller's own the next time, and their names be lost unsaid.
    try {
      for (let made = path; made !== there; made = dirname(made)) rmdirSync(made);
    } catch {}
    throw e;
  }
}
