/** The files a command writes whole: written beside the file and renamed over it. */
import {
  closeSync,
  fsyncSync,
  openSync,
  readlinkSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { syncDirectory } from "../internal/sync-dir.js";
import { renameOver, temporaryName } from "../service/files.js";

function tryPath(read: () => string): string | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/**
 * The path that writing to `file` creates or changes: every link followed,
 * also one to a file that does not exist yet. Two names of one file give the
 * same path. A path that leads nowhere (a missing directory, a loop of links)
 * is returned as it is, for the write to fail on: without its `..`,
 * `missing/../state.json` would name a file that a read did not find.
 */
export function writtenPath(file: string): string {
  try {
    return realpathSync.native(file);
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) return file;
  }
  const link = tryPath(() => readlinkSync(file));
  // Not normalized: the system reads `..` after the links before it.
  if (link !== null) return writtenPath(isAbsolute(link) ? link : `${dirname(file)}/${link}`);
  const dir = tryPath(() => realpathSync.native(dirname(file)));
  return dir === null ? file : join(dir, basename(file));
}

/**
 * Replaces `file`, or the file it links to, with `text`. A reader sees the old
 * content or the new, and a failure or a crash at any point keeps one of them
 * whole. The new one is on the disk when this returns, so what is written next
 * can rely on it. A pipe or a device is refused: the rename would put a file in
 * its place.
 */
export async function replaceFile(file: string, text: string): Promise<void> {
  if (statSync(file, { throwIfNoEntry: false })?.isFile() === false)
    throw new Error(`${file}: not a regular file`);
  const target = writtenPath(file);
  // A name of its own, and refused when it exists: `<file>.tmp` can be another file of the user's.
  const tmp = temporaryName(target);
  const fd = openSync(tmp, "wx");
  try {
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    await renameOver(tmp, target);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
  syncDirectory(dirname(target));
}
