/**
 * The state directory, for the service that owns it and for the operator
 * commands that read it. `service.json` says what the running service was
 * started with, so a command needs only the directory.
 */
import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isoSeconds } from "../internal/time.js";
import { methodologyHash } from "../publisher/methodology.js";
import type { Methodology } from "../publisher/types.js";
import { SERVICE_ENV } from "./config.js";
import { errnoOf, type FileOps, nodeFiles } from "./files.js";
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

/** The directories that the service makes in `stateDir`, each with files of its own in it. */
const SUBDIRECTORIES = ["store", "archive", "requests", "methodologies", "keys"];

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

/**
 * The feed whose state is in `dir`, or null: as `service.json` there says, or,
 * when there is a store without that file, as `service-feeds.json` there does.
 */
function feedAt(ops: FileOps, dir: string): string | null {
  const kept = readStateFile(ops, stateFiles(dir).service, FORMAT);
  if (kept !== null) return String(kept.feed_id);
  if (!hasStore(ops, dir)) return null;
  return [...recordedDirs(ops, dir)].find(([, at]) => sameDir(at, dir))?.[0] ?? null;
}

/** What the symbolic link `path` names, or null when it is none. */
function linkTarget(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

/**
 * `dir` with every symbolic link followed, also when it, or what a link names,
 * is not there yet. A part that cannot be looked at stays as it is given.
 */
function realDir(dir: string): string {
  const path = resolve(dir);
  let target: string | null = null;
  try {
    return realpathSync.native(path);
  } catch (e) {
    if (errnoOf(e) === "ENOENT") target = linkTarget(path);
  }
  const parent = dirname(path);
  if (parent === path) return path;
  const realParent = realDir(parent);
  return target === null ? join(realParent, basename(path)) : realDir(resolve(realParent, target));
}

function sameDir(a: string, b: string): boolean {
  return realDir(a) === realDir(b);
}

/** `path` from `dir`, or null when it is outside it. */
function pathInside(dir: string, path: string): string | null {
  const from = relative(dir, path);
  return isAbsolute(from) || from.split(/[\\/]/)[0] === ".." ? null : from;
}

function hasStore(ops: FileOps, dir: string): boolean {
  const files = [join(dir, "store.json"), join(dir, "store", "index.json")];
  return files.some((file) => ops.read(file) !== null);
}

/** True when `dir`, where `feedId` was kept, still has its state; what says whose it is may have been lost. */
function stillHolds(ops: FileOps, dir: string, feedId: string): boolean {
  const owner = feedAt(ops, dir);
  return owner === feedId || (owner === null && hasStore(ops, dir));
}

/** `stillHolds`, and true when that cannot be read: a feed is left out to go on without it. */
function mayHold(ops: FileOps, dir: string, feedId: string): boolean {
  try {
    return stillHolds(ops, dir, feedId);
  } catch {
    return true;
  }
}

const usualDir = (root: string, feedId: string): string => join(root, "feeds", feedId);

/** Where each feed is that a service over `root` published, as `service-feeds.json` there says. */
function recordedDirs(ops: FileOps, root: string): Map<string, string> {
  return new Map([...listedDirs(ops, root, "left_out"), ...listedDirs(ops, root, "feeds")]);
}

/** `recordedDirs`, with the feed that `root` itself belongs to. */
function knownFeedDirs(ops: FileOps, root: string): Map<string, string> {
  const dirs = recordedDirs(ops, root);
  const own = feedAt(ops, root);
  if (own !== null && !dirs.has(own)) dirs.set(own, root);
  return dirs;
}

/** Where the state of `feedId` is when services over `root` kept it in another directory, or null. */
function keptElsewhere(ops: FileOps, root: string, feedId: string): string | null {
  const was = knownFeedDirs(ops, root).get(feedId) ?? usualDir(root, feedId);
  if (sameDir(was, root) || feedAt(ops, root) === feedId) return null;
  return stillHolds(ops, was, feedId) ? was : null;
}

/** Throws when `root` holds a store and nothing says of which feed. */
function assertKnownStore(ops: FileOps, root: string): void {
  if (feedAt(ops, root) === null && hasStore(ops, root))
    throw new Error(
      `${root} holds a store and no service.json, so an earlier version made it. Give the feed it belongs to the state_dir "."`,
    );
}

/** A directory that something writes in, and the paths in it that are its own. */
interface Place {
  /** Null for the `CADF_STATE_DIR` of several feeds, which holds one file for all of them. */
  feedId: string | null;
  dir: string;
  /** `dir`, and those paths in it, with symbolic links followed. */
  real: string;
  realParts: string[];
}

function placeOf(feedId: string | null, dir: string): Place {
  const files = stateFiles(dir);
  const parts =
    feedId === null
      ? [files.feeds]
      : [...Object.values(files), ...SUBDIRECTORIES.map((name) => join(dir, name))];
  return { feedId, dir, real: realDir(dir), realParts: parts.map(realDir) };
}

const ownerOf = ({ feedId }: Place): string =>
  feedId === null ? SERVICE_ENV.stateDir : `feed ${feedId}`;

/** Throws when the directory of `inner` is in a part of `outer`. */
function assertOutside(inner: Place, outer: Place): void {
  if (outer.realParts.some((part) => pathInside(part, inner.real) !== null))
    throw new Error(
      `${ownerOf(inner)}: ${inner.dir} is part of the state of ${ownerOf(outer)} in ${outer.dir}`,
    );
}

/**
 * Throws when a start that keeps its feeds in `dirs` would write into what
 * another feed keeps, or have its own written into. One rule for every pair of
 * the feeds of this start, `root` itself and the feeds left out whose state is
 * still where a record says: the directory of one is not inside a part of the
 * other. Inside the other's directory, beside its parts, is fine. Two feeds
 * that share a part through links are let through: a shared `archive/` works.
 */
function assertApart(ops: FileOps, root: string, dirs: ReadonlyMap<string, string>): void {
  const leftOut = [root, ...dirs.values()]
    .flatMap((dir) => [...knownFeedDirs(ops, dir)])
    .filter(([feedId, dir]) => !dirs.has(feedId) && mayHold(ops, dir, feedId))
    .map(([feedId, dir]) => placeOf(feedId, dir));
  const written = [...[...dirs].map(([id, dir]) => placeOf(id, dir)), placeOf(null, root)];
  for (const [i, own] of written.entries())
    for (const other of [...written.slice(i + 1), ...leftOut]) {
      if (own.real !== other.real) {
        assertOutside(own, other);
        assertOutside(other, own);
      } else if (own.feedId !== null && other.feedId !== null)
        throw new Error(
          dirs.has(other.feedId)
            ? `feeds ${own.feedId} and ${other.feedId} have one state directory, ${own.real}`
            : `feed ${own.feedId}: ${own.dir} holds the state of feed ${other.feedId}`,
        );
    }
}

/**
 * Where each feed of `CADF_FEEDS` keeps its state: its `state_dir`, taken from
 * `root`, or `<root>/feeds/<feed_id>`. A feed that `root` itself belongs to,
 * because a service of that one feed was started with it, stays there: to add
 * a second feed moves nothing. Throws rather than start a feed with an empty
 * directory while its state is elsewhere, or where it would share files with
 * another (`assertApart`). With no feed in `wanted`, reads nothing.
 * Symbolic links are followed to compare directories, not in what it returns.
 */
export function feedStateDirs(
  root: string,
  wanted: ReadonlyMap<string, string | undefined>,
  ops: FileOps = nodeFiles,
): Map<string, string> {
  const dirs = new Map<string, string>();
  if (wanted.size === 0) return dirs;
  const known = knownFeedDirs(ops, root);
  for (const [feedId, given] of wanted) {
    const usual = usualDir(root, feedId);
    let dir = usual;
    if (given !== undefined) dir = isAbsolute(given) ? given : join(root, given);
    const owner = feedAt(ops, dir);
    if (owner !== null && owner !== feedId)
      throw new Error(`feed ${feedId}: ${dir} holds the state of feed ${owner}`);
    const was = known.get(feedId) ?? usual;
    const lost = (at: string) =>
      new Error(
        `feed ${feedId}: its state is in ${at}, and ${dir} holds none. Set state_dir to the first, or stop the service and move the state`,
      );
    if (!sameDir(was, dir) && stillHolds(ops, was, feedId)) {
      if (owner !== null && given === undefined)
        throw new Error(
          `feed ${feedId}: both ${was} and ${dir} hold its state; set state_dir to the one to go on with`,
        );
      if (given === undefined && sameDir(was, root)) dir = root;
      else if (owner === null) throw lost(was);
    }
    // It can be the CADF_STATE_DIR of another service of several feeds.
    const elsewhere = keptElsewhere(ops, dir, feedId);
    if (elsewhere !== null) throw lost(elsewhere);
    dirs.set(feedId, dir);
  }
  assertApart(ops, root, dirs);
  if (![...dirs.values()].some((dir) => sameDir(dir, root))) assertKnownStore(ops, root);
  return dirs;
}

/**
 * Throws when a service of the one feed `feedId` would start with nothing in
 * `root`, because a service of several feeds kept that feed's state elsewhere,
 * or would share files with another feed (`assertApart`).
 */
export function assertFeedIsAt(ops: FileOps, root: string, feedId: string): void {
  const elsewhere = keptElsewhere(ops, root, feedId);
  if (elsewhere !== null)
    throw new Error(
      `the state of feed ${feedId} is in ${elsewhere}: set ${SERVICE_ENV.stateDir} to that directory`,
    );
  const owner = feedAt(ops, root);
  if (owner !== null && owner !== feedId)
    throw new Error(
      `${root} holds the state of feed ${owner}: set ${SERVICE_ENV.stateDir} to a directory of its own for feed ${feedId}`,
    );
  assertApart(ops, root, new Map([[feedId, root]]));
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
      const inside = pathInside(resolve(root), resolve(dir));
      return { feed_id, state_dir: inside === null ? resolve(dir) : inside || "." };
    });
  const own = dirs.size === 0 ? feedAt(ops, root) : null;
  const now = own === null ? dirs : new Map([[own, root]]);
  // Also one whose state is not there now: its volume may not be mounted. A
  // directory that a feed of this start has is no other feed's any more.
  const leftOut = [...knownFeedDirs(ops, root)].filter(
    ([feedId, dir]) => !now.has(feedId) && ![...now.values()].some((d) => sameDir(d, dir)),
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
