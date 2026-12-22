/** The files a command writes whole: written beside the file and renamed over it. */
import { closeSync, fsyncSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { renameOver } from "../service/files.js";

/**
 * Replaces `file` with `text`. A reader sees the old content or the new, and
 * a failure or a crash at any point keeps the old.
 */
export async function replaceFile(file: string, text: string): Promise<void> {
  const tmp = `${file}.tmp`;
  try {
    const fd = openSync(tmp, "w");
    try {
      writeFileSync(fd, text);
      // Without it a power cut after the rename can leave an empty file.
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
}
