/**
 * How the service writes its state: every file is replaced whole, and a
 * write that returned is on the disk, not in a cache a power cut empties.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { makeDirectory, syncDirectory } from "../internal/sync-dir.js";

/** The file operations the adapters use; tests replace them to crash between two. */
export interface FileOps {
  /** Creates `dir` and its parents when they are missing, and waits until their names are on the disk. */
  makeDir(dir: string): void;
  /** File names in `dir`; none when it does not exist. */
  list(dir: string): string[];
  /** The file's bytes, or null when it does not exist. */
  read(file: string): Uint8Array | null;
  /** Creates `file` with `body` and waits until its bytes are on the disk. */
  create(file: string, body: string | Uint8Array): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(file: string): Promise<void>;
  /** Waits until the names in `dir` (creates, renames) are on the disk. */
  syncDir(dir: string): Promise<void>;
}

function hasCode(e: unknown, ...codes: string[]): boolean {
  return e instanceof Error && "code" in e && codes.includes(String(e.code));
}

/**
 * The system's name for a failed operation (`EACCES`, `ENOSPC`), or null for
 * any other error. Unlike the message it holds no path and no content, so a
 * log may name it.
 */
export function errnoOf(e: unknown): string | null {
  if (!(e instanceof Error) || !("syscall" in e)) return null;
  return "code" in e ? String(e.code) : e.name;
}

/**
 * Renames `from` over `to`. Windows refuses while another program, such as a
 * virus scanner or a backup, has the file open: it is tried again there for
 * about a second.
 */
export async function renameOver(
  from: string,
  to: string,
  move: typeof rename = rename,
  platform: string = process.platform,
): Promise<void> {
  for (let wait = 10; ; wait *= 2) {
    try {
      return await move(from, to);
    } catch (e) {
      const taken = platform === "win32" && hasCode(e, "EPERM", "EACCES", "EBUSY");
      if (!taken || wait > 640) throw e;
    }
    await delay(wait);
  }
}

export const nodeFiles: FileOps = {
  makeDir: (dir) => makeDirectory(dir),
  list: (dir) => (existsSync(dir) ? readdirSync(dir) : []),
  read(file) {
    try {
      return readFileSync(file);
    } catch (e) {
      if (hasCode(e, "ENOENT")) return null;
      throw e;
    }
  },
  async create(file, body) {
    const handle = await open(file, "wx");
    try {
      await handle.writeFile(body);
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  rename: (from, to) => renameOver(from, to),
  remove: unlink,
  syncDir: async (dir) => syncDirectory(dir),
};

const TMP_SUFFIX = ".tmp";

/** A name no other write uses, in the same directory so that the rename is atomic. */
export function temporaryName(file: string): string {
  return `${file}.${process.pid}-${randomBytes(6).toString("hex")}${TMP_SUFFIX}`;
}

/** True for what a write that never finished left behind. */
export function isTemporary(name: string): boolean {
  return name.endsWith(TMP_SUFFIX);
}

/**
 * Replaces `file` with `body`: written beside it, synced, renamed over it. A
 * crash leaves the old file or the new one, never a part. `check` runs last
 * before the rename and stops the write by throwing.
 */
export async function replaceFile(
  ops: FileOps,
  file: string,
  body: string | Uint8Array,
  check?: () => void,
): Promise<void> {
  const tmp = temporaryName(file);
  try {
    await ops.create(tmp, body);
    check?.();
    await ops.rename(tmp, file);
  } catch (e) {
    await ops.remove(tmp).catch(() => {});
    throw e;
  }
  await ops.syncDir(dirname(file));
}

/**
 * Waits, the first time and until it succeeded, until the names in `dirs` are
 * on the disk. Whoever acts on a file it did not write itself calls it before:
 * a process that was killed may have left names that only the cache holds, and
 * a power cut would take them back after others have relied on them.
 */
export function settledOnce(ops: FileOps, ...dirs: string[]): () => Promise<void> {
  let settled = false;
  return async () => {
    if (settled) return;
    for (const dir of dirs) await ops.syncDir(dir);
    settled = true;
  };
}

/** Runs what it is given one after the other, in the order it was asked. */
export function oneAtATime(): <T>(run: () => Promise<T>) => Promise<T> {
  let queue: Promise<unknown> = Promise.resolve();
  return (run) => {
    const result = queue.then(run);
    queue = result.catch(() => {});
    return result;
  };
}
