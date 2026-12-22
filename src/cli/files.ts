/** The files a command writes whole: written beside the file and renamed over it. */
import {
  closeSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  openSync,
  readlinkSync,
  realpathSync,
  type Stats,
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

/** Gives the new file at `fd` the owner and the permissions of the one it replaces. */
function keepAccess(fd: number, old: Stats, own: Stats): void {
  let mode = old.mode & 0o777;
  if (own.uid !== old.uid || own.gid !== old.gid) {
    try {
      fchownSync(fd, old.uid, old.gid);
    } catch {
      // Not this process's to give away. Its group is another one, which could not read the old file.
      if (own.gid !== old.gid) mode &= 0o707;
    }
  }
  fchmodSync(fd, mode);
}

/**
 * Replaces `file`, or the file it links to, with `text`. A reader sees the old
 * content or the new, and a failure or a crash at any point keeps one of them
 * whole. The new one is on the disk when this returns, so what is written next
 * can rely on it. It keeps the old one's permissions, so a private file stays
 * private. A pipe or a device is refused: the rename would put a file in its
 * place.
 */
export async function replaceFile(file: string, text: string): Promise<void> {
  const old = statSync(file, { throwIfNoEntry: false });
  if (old?.isFile() === false) throw new Error(`${file}: not a regular file`);
  const target = writtenPath(file);
  // A name of its own, and refused when it exists: `<file>.tmp` can be another file of the user's.
  const tmp = temporaryName(target);
  // For the owner alone until it has the old one's permissions, and before it has any content.
  const fd = old ? openSync(tmp, "wx", 0o600) : openSync(tmp, "wx");
  try {
    try {
      if (old) keepAccess(fd, old, fstatSync(fd));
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
