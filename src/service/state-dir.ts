/**
 * The state directory, for the service that owns it and for the operator
 * commands that read it. `service.json` says what the running service was
 * started with, so a command needs only the directory.
 */
import { isAbsolute, join, relative, resolve } from "node:path";
import { isoSeconds } from "../internal/time.js";
import { methodologyHash } from "../publisher/methodology.js";
import type { Methodology } from "../publisher/types.js";
import { type FileOps, nodeFiles } from "./files.js";
import { readRecords, readStateFile, writeJsonFile } from "./json-file.js";
import { readMethodology } from "./methodologies.js";

const FORMAT = 1;

export function stateFiles(stateDir: string) {
  return {
    service: join(stateDir, "service.json"),
    freezes: join(stateDir, "freezes.json"),
    corrections: join(stateDir, "corrections.json"),
    /** Only in the `CADF_STATE_DIR` of a service of several feeds (`CADF_FEEDS`). */
    feeds: join(stateDir, "service-feeds.json"),
  };
}

/** What an operator command must know of the service. */
export interface ServiceFile {
  methodology: Methodology;
  sweepMinutes: number;
  /** False when the service's host keeps its own correction requests, freezes or snapshots. */
  takesCorrections: boolean;
  takesFreezes: boolean;
  fileStore: boolean;
}

export function writeServiceFile(
  ops: FileOps,
  stateDir: string,
  service: ServiceFile,
  now: Date,
): Promise<void> {
  return writeJsonFile(ops, stateFiles(stateDir).service, {
    format: FORMAT,
    feed_id: service.methodology.feed_id,
    methodology_sha256: methodologyHash(service.methodology),
    sweep_minutes: service.sweepMinutes,
    takes_corrections: service.takesCorrections,
    takes_freezes: service.takesFreezes,
    file_store: service.fileStore,
    started_at: isoSeconds(now),
  });
}

/** Describes the service that keeps its state in `stateDir`, or throws an error that names the file. */
export function readServiceFile(stateDir: string, ops: FileOps = nodeFiles): ServiceFile {
  const file = stateFiles(stateDir).service;
  const value = readStateFile(ops, file, FORMAT);
  if (value === null)
    throw new Error(
      `${file} does not exist: give the state directory of a \`cadf serve\` that was started (a demo run keeps none)`,
    );
  return {
    methodology: readMethodology(ops, stateDir, String(value.methodology_sha256)),
    sweepMinutes: Number(value.sweep_minutes),
    takesCorrections: value.takes_corrections === true,
    takesFreezes: value.takes_freezes === true,
    fileStore: value.file_store === true,
  };
}

/* ------------------------------------------------------------------ */
/* Several feeds                                                       */
/* ------------------------------------------------------------------ */

/** The feed of the service whose own directory `root` is, or null when it is none's. */
function feedAt(ops: FileOps, root: string): string | null {
  const { service } = stateFiles(root);
  const kept = readStateFile(ops, service, FORMAT);
  if (kept !== null) return String(kept.feed_id);
  const store = [join(root, "store.json"), join(root, "store", "index.json")];
  if (store.some((file) => ops.read(file) !== null))
    throw new Error(
      `${root} holds a store and no service.json, so an earlier version made it. Give the feed it belongs to the state_dir "."`,
    );
  return null;
}

/**
 * Where each feed of `CADF_FEEDS` keeps its state: its `state_dir`, taken from
 * `root`, or `<root>/feeds/<feed_id>`. A feed that `root` itself belongs to,
 * because a service of that one feed was started with it, stays there: to add
 * a second feed moves nothing. Throws rather than start a feed with an empty
 * directory while its state is in `root`.
 */
export function feedStateDirs(
  root: string,
  wanted: ReadonlyMap<string, string | undefined>,
  ops: FileOps = nodeFiles,
): Map<string, string> {
  const dirs = new Map<string, string>();
  for (const [feedId, dir] of wanted)
    dirs.set(
      feedId,
      dir === undefined ? join(root, "feeds", feedId) : isAbsolute(dir) ? dir : join(root, dir),
    );
  const hasState = (dir: string) => ops.read(stateFiles(dir).service) !== null;
  const claimed = [...dirs.values()].some((dir) => resolve(dir) === resolve(root));
  const kept = claimed ? null : feedAt(ops, root);
  const own = kept === null ? undefined : dirs.get(kept);
  if (kept !== null && own !== undefined) {
    if (wanted.get(kept) === undefined) {
      if (hasState(own))
        throw new Error(
          `feed ${kept}: both ${root} and ${own} hold its state; set state_dir to the one to go on with ("." for the first)`,
        );
      dirs.set(kept, root);
    } else if (!hasState(own))
      throw new Error(
        `feed ${kept}: its state is in ${root}, and its state_dir ${own} holds none. Leave state_dir out, or stop the service and move the state there`,
      );
  }
  const owners = new Map<string, string>();
  for (const [feedId, dir] of dirs) {
    const other = owners.get(resolve(dir));
    if (other !== undefined)
      throw new Error(`feeds ${other} and ${feedId} have one state directory, ${dir}`);
    owners.set(resolve(dir), feedId);
  }
  return dirs;
}

interface FeedDir {
  feedId: string;
  /** From the directory of this file when it is inside it, so that a volume can be mounted elsewhere. */
  stateDir: string;
}

/** Says in `root` where each feed is, for the operator commands. */
export async function writeFeedDirs(
  ops: FileOps,
  root: string,
  dirs: ReadonlyMap<string, string>,
): Promise<void> {
  const feeds = [...dirs].map(([feed_id, dir]) => {
    const inside = relative(resolve(root), resolve(dir));
    const outside = isAbsolute(inside) || inside.split(/[\\/]/)[0] === "..";
    return { feed_id, state_dir: outside ? resolve(dir) : inside || "." };
  });
  ops.makeDir(root);
  await writeJsonFile(ops, stateFiles(root).feeds, { format: FORMAT, feeds });
}

/** The state directory of each feed, or null when `root` is one feed's own. */
export function readFeedDirs(root: string, ops: FileOps = nodeFiles): Map<string, string> | null {
  const file = stateFiles(root).feeds;
  if (ops.read(file) === null) return null;
  return new Map(
    readRecords<FeedDir>(ops, file, FORMAT, "feeds").map(({ feedId, stateDir }) => [
      feedId,
      isAbsolute(stateDir) ? stateDir : join(root, stateDir),
    ]),
  );
}

/** A service of one feed was started with `root`: what an earlier one said of several is no longer so. */
export async function forgetFeedDirs(ops: FileOps, root: string): Promise<void> {
  const { feeds } = stateFiles(root);
  if (ops.read(feeds) !== null) await ops.remove(feeds);
}
