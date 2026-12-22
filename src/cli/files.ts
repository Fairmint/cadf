/** The files a command writes whole: written beside the file and renamed over it. */
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

/**
 * Replaces `file` with `text`. A reader sees the old content or the new, and
 * a failure or a crash at any point keeps the old.
 */
export function replaceFile(file: string, text: string): void {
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
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
}
