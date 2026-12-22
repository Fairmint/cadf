/** Makes the names in a directory survive a power cut (Node only). */
import { closeSync, fsyncSync, mkdirSync, openSync } from "node:fs";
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
  const first = mkdirSync(dir, { recursive: true });
  if (first === undefined) {
    try {
      sync(dirname(resolve(dir)));
    } catch (e) {
      // Whoever gave this process a directory need not let it read or write the one above.
      const ignored = ["EACCES", "EPERM", "EROFS"];
      if (!(e instanceof Error && "code" in e && ignored.includes(String(e.code)))) throw e;
    }
    return;
  }
  const top = dirname(resolve(first));
  for (let parent = dirname(resolve(dir)); ; parent = dirname(parent)) {
    sync(parent);
    if (parent === top || parent === dirname(parent)) return;
  }
}
