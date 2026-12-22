/**
 * The state directory, for the service that owns it and for the operator
 * commands that read it. `service.json` says what the running service was
 * started with, so a command needs only the directory.
 */
import { isAbsolute, join, relative, resolve } from "node:path";
import { isoSeconds } from "../internal/time.js";
import { methodologyHash } from "../publisher/methodology.js";
import type { Methodology } from "../publisher/types.js";
import { SERVICE_ENV } from "./config.js";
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

/** The feed whose state is in `dir`, as `service.json` there says, or null. */
function feedAt(ops: FileOps, dir: string): string | null {
  const kept = readStateFile(ops, stateFiles(dir).service, FORMAT);
  return kept && String(kept.feed_id);
}

function sameDir(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

const usualDir = (root: string, feedId: string): string => join(root, "feeds", feedId);

/** Where earlier starts over `root` left each feed's state, when that is not its usual directory. */
function knownFeedDirs(ops: FileOps, root: string): Map<string, string> {
  const dirs = new Map([...listedDirs(ops, root, "left_out"), ...listedDirs(ops, root, "feeds")]);
  const own = feedAt(ops, root);
  if (own !== null && !dirs.has(own)) dirs.set(own, root);
  return dirs;
}

/** Throws when `root` holds a store and nothing says of which feed. */
function assertKnownStore(ops: FileOps, root: string): void {
  const store = [join(root, "store.json"), join(root, "store", "index.json")];
  if (feedAt(ops, root) === null && store.some((file) => ops.read(file) !== null))
    throw new Error(
      `${root} holds a store and no service.json, so an earlier version made it. Give the feed it belongs to the state_dir "."`,
    );
}

/**
 * Where each feed of `CADF_FEEDS` keeps its state: its `state_dir`, taken from
 * `root`, or `<root>/feeds/<feed_id>`. A feed that `root` itself belongs to,
 * because a service of that one feed was started with it, stays there: to add
 * a second feed moves nothing. Throws rather than start a feed with an empty
 * directory while its state is elsewhere, or with another feed's.
 */
export function feedStateDirs(
  root: string,
  wanted: ReadonlyMap<string, string | undefined>,
  ops: FileOps = nodeFiles,
): Map<string, string> {
  const known = knownFeedDirs(ops, root);
  const dirs = new Map<string, string>();
  for (const [feedId, given] of wanted) {
    const usual = usualDir(root, feedId);
    let dir = usual;
    if (given !== undefined) dir = isAbsolute(given) ? given : join(root, given);
    const owner = feedAt(ops, dir);
    if (owner !== null && owner !== feedId)
      throw new Error(`feed ${feedId}: ${dir} holds the state of feed ${owner}`);
    const was = known.get(feedId) ?? usual;
    if (!sameDir(was, dir) && feedAt(ops, was) === feedId) {
      if (owner !== null && given === undefined)
        throw new Error(
          `feed ${feedId}: both ${was} and ${dir} hold its state; set state_dir to the one to go on with`,
        );
      if (given === undefined && sameDir(was, root)) dir = root;
      else if (owner === null)
        throw new Error(
          `feed ${feedId}: its state is in ${was}, and ${dir} holds none. Set state_dir to the first, or stop the service and move the state`,
        );
    }
    const other = [...dirs].find(([, taken]) => sameDir(taken, dir));
    if (other) throw new Error(`feeds ${other[0]} and ${feedId} have one state directory, ${dir}`);
    dirs.set(feedId, dir);
  }
  if (![...dirs.values()].some((dir) => sameDir(dir, root))) assertKnownStore(ops, root);
  return dirs;
}

/**
 * Throws when a service of the one feed `feedId` would start with nothing in
 * `root`, because a service of several feeds kept that feed's state elsewhere,
 * or would take the directory of another feed.
 */
export function assertFeedIsAt(ops: FileOps, root: string, feedId: string): void {
  const was = knownFeedDirs(ops, root).get(feedId) ?? usualDir(root, feedId);
  const owner = feedAt(ops, root);
  if (!sameDir(was, root) && owner !== feedId && feedAt(ops, was) === feedId)
    throw new Error(
      `the state of feed ${feedId} is in ${was}: set ${SERVICE_ENV.stateDir} to that directory`,
    );
  if (owner !== null && owner !== feedId)
    throw new Error(
      `${root} holds the state of feed ${owner}: set ${SERVICE_ENV.stateDir} to a directory of its own for feed ${feedId}`,
    );
}

interface FeedDir {
  feedId: string;
  /** From the directory of this file when it is inside it, so that a volume can be mounted elsewhere. */
  stateDir: string;
}

/**
 * Says in `root` where each feed of this start is, for the operator commands,
 * and where the state of a feed is that this start leaves out: without that, a
 * later start would give it an empty directory. No `dirs` is a service of one
 * feed, whose directory is `root` itself.
 */
export async function writeFeedDirs(
  ops: FileOps,
  root: string,
  dirs: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
  const entries = (of: Iterable<[string, string]>) =>
    [...of].map(([feed_id, dir]) => {
      const inside = relative(resolve(root), resolve(dir));
      const outside = isAbsolute(inside) || inside.split(/[\\/]/)[0] === "..";
      return { feed_id, state_dir: outside ? resolve(dir) : inside || "." };
    });
  const leftOut = [...knownFeedDirs(ops, root)].filter(
    ([feedId, dir]) =>
      !dirs.has(feedId) &&
      // These two are looked at by themselves.
      !sameDir(dir, root) &&
      !sameDir(dir, usualDir(root, feedId)),
  );
  const file = stateFiles(root).feeds;
  if (dirs.size === 0 && leftOut.length === 0) {
    if (ops.read(file) !== null) await ops.remove(file);
    return;
  }
  ops.makeDir(root);
  await writeJsonFile(ops, file, {
    format: FORMAT,
    feeds: entries(dirs),
    left_out: entries(leftOut),
  });
}

function listedDirs(ops: FileOps, root: string, list: "feeds" | "left_out"): Map<string, string> {
  return new Map(
    readRecords<FeedDir>(ops, stateFiles(root).feeds, FORMAT, list).map(({ feedId, stateDir }) => [
      feedId,
      isAbsolute(stateDir) ? stateDir : join(root, stateDir),
    ]),
  );
}

/** The state directory of each feed, or null when `root` is one feed's own. */
export function readFeedDirs(root: string, ops: FileOps = nodeFiles): Map<string, string> | null {
  const dirs = listedDirs(ops, root, "feeds");
  return dirs.size === 0 ? null : dirs;
}
