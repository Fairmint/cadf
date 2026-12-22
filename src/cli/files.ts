/** The files a command writes whole: written beside the file and renamed over it. */
import { closeSync, fsyncSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { syncDirectory } from "../internal/sync-dir.js";
import { renameOver, temporaryName } from "../service/files.js";

/**
 * Replaces `file` with `text`. A reader sees the old content or the new, and
 * a failure or a crash at any point keeps one of them whole. The new one is on
 * the disk when this returns, so what is written next can rely on it.
 */
export async function replaceFile(file: string, text: string): Promise<void> {
  // A name of its own, and refused when it exists: `<file>.tmp` can be another file of the user's.
  const tmp = temporaryName(file);
  const fd = openSync(tmp, "wx");
  try {
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    await renameOver(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
  syncDirectory(dirname(file));
}
