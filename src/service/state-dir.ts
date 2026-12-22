/**
 * The state directory, for the service that owns it and for the operator
 * commands that read it. `service.json` says what the running service was
 * started with, so a command needs only the directory.
 */
import { readlinkSync, realpathSync, statSync } from "node:fs";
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

/** The files that say that there is a store: of an earlier version, and of this one. */
const STORE_FILES = ["store.json", join("store", "index.json")];
/** The directories that the service makes in `stateDir` for the feed alone. */
const OWN_DIRECTORIES = ["store", "requests", "keys"];
/**
 * Those that two feeds can share through links: no feed reads or removes there
 * what is another's, and no two write one file. Not `keys/`: its files are
 * named by key ids, which may differ only in case.
 */
const SHAREABLE_DIRECTORIES = ["archive", "methodologies"];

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

/** What some volumes take for one name: without case, in one Unicode form, and (Windows) without dots and spaces at its end. */
function foldedName(name: string): string {
  const folded = name.normalize("NFD").toLowerCase().toUpperCase().normalize("NFD");
  return folded.replace(/[. ]+$/, "") || folded;
}

/**
 * What tells `path` from every other place, and then each directory above it,
 * with links followed. A directory that is there is told by its inode, however
 * its path is written. What is not there yet is told by its folded name: the
 * volume it will be on may make one directory of `data` and `DATA`.
 */
function placeIds(path: string): string[] {
  const idsOf = (real: string): string[] => {
    const parent = dirname(real);
    const above = parent === real ? [] : idsOf(parent);
    try {
      const found = statSync(real, { bigint: true });
      if (found.isDirectory()) return [`${found.dev}:${found.ino}`, ...above];
    } catch {
      // Not there, or it cannot be looked at.
    }
    return [`${above[0] ?? ""}/${foldedName(basename(real) || real)}`, ...above];
  };
  return idsOf(realDir(path));
}

function sameDir(a: string, b: string): boolean {
  return placeIds(a)[0] === placeIds(b)[0];
}

/** `path` from `dir`, or null when it is outside it. */
function pathInside(dir: string, path: string): string | null {
  const from = relative(dir, path);
  return isAbsolute(from) || from.split(/[\\/]/)[0] === ".." ? null : from;
}

function hasStore(ops: FileOps, dir: string): boolean {
  return STORE_FILES.some((file) => ops.read(join(dir, file)) !== null);
}

/** True when `dir`, where `feedId` was kept, still has its state; what says whose it is may have been lost. */
function stillHolds(ops: FileOps, dir: string, feedId: string): boolean {
  const owner = feedAt(ops, dir);
  return owner === feedId || (owner === null && hasStore(ops, dir));
}

const usualDir = (root: string, feedId: string): string => join(root, "feeds", feedId);

/** Where each feed is that a service over `root` published, as `service-feeds.json` there says. Latest first. */
function recordedDirs(ops: FileOps, root: string): Map<string, string> {
  return new Map([...listedDirs(ops, root, "feeds"), ...listedDirs(ops, root, "left_out")]);
}

/** `recordedDirs`, with the feed that `root` itself belongs to. */
function knownFeedDirs(ops: FileOps, root: string): Map<string, string> {
  const dirs = recordedDirs(ops, root);
  const own = feedAt(ops, root);
  if (own !== null && !dirs.has(own)) dirs.set(own, root);
  return dirs;
}

/** Where the state of `feedId` is when services over `root` kept it elsewhere than in `dir`, or null. */
function keptElsewhere(ops: FileOps, root: string, feedId: string, dir: string): string | null {
  const was = knownFeedDirs(ops, root).get(feedId) ?? usualDir(root, feedId);
  if (sameDir(was, dir) || feedAt(ops, dir) === feedId) return null;
  return stillHolds(ops, was, feedId) ? was : null;
}

/**
 * Throws when `feedId` would start with nothing in `dir` though
 * `service-feeds.json` in `root` names it. That file is written after the
 * feed's own `service.json`, so its state was there: it may be on a volume
 * that is not mounted. Only a person can say that it is gone for good.
 */
function assertNotAway(ops: FileOps, root: string, feedId: string, dir: string): void {
  const was = recordedDirs(ops, root).get(feedId);
  if (was === undefined || stillHolds(ops, dir, feedId)) return;
  const nowhere = sameDir(was, dir) ? "nothing of it is there now" : `${dir} holds none`;
  throw new Error(
    `feed ${feedId}: its state was in ${was}, and ${nowhere}. Mount or restore it. ${toGiveUp(feedId, stateFiles(root).feeds)}`,
  );
}

const toGiveUp = (feedId: string, file: string): string =>
  `To give up the state of feed ${feedId} for good, remove its entry from ${file}`;

/** Throws when `root` holds a store and nothing says of which feed. */
function assertKnownStore(ops: FileOps, root: string): void {
  if (feedAt(ops, root) === null && hasStore(ops, root))
    throw new Error(
      `${root} holds a store and no service.json, so an earlier version made it. Give the feed it belongs to the state_dir "."`,
    );
}

/** A path that a service writes to or reads, and what tells where that is. */
interface Part {
  path: string;
  ids: string[];
  /** Its name, when a link of each of two feeds may lead to one: nothing in it can clash. */
  shared: string | null;
}

/** A state directory, and the paths in it that are its own. */
interface Place {
  /** Null for the `CADF_STATE_DIR` of several feeds, where a start only reads and writes files. */
  feedId: string | null;
  dir: Part;
  parts: Part[];
  /** The file that names a feed of which nothing is there now; null for every other. */
  awayIn: string | null;
}

function placeOf(feedId: string | null, dir: string, awayIn: string | null = null): Place {
  const part = (path: string, shared: string | null = null) => ({
    path,
    ids: placeIds(path),
    shared,
  });
  const own = [...(feedId === null ? [] : OWN_DIRECTORIES), ...STORE_FILES];
  const shareable = feedId === null ? [] : SHAREABLE_DIRECTORIES;
  const parts = [
    ...Object.values(stateFiles(dir)).map((path) => part(path)),
    ...own.map((name) => part(join(dir, name))),
    ...shareable.map((name) => part(join(dir, name), name)),
  ];
  return { feedId, dir: part(dir), parts, awayIn };
}

/**
 * The feeds that `service-feeds.json` or `service.json` in `at` names and
 * `dirs` does not have. Not one whose directory is another feed's now. One
 * whose directory shows nothing counts: its volume may not be mounted. So does
 * one that cannot be read: it may be left out to go on without it.
 */
function leftOutPlaces(ops: FileOps, at: string, dirs: ReadonlyMap<string, string>): Place[] {
  const known = [...knownFeedDirs(ops, at)];
  const lastIn = (dir: string) => known.find(([, other]) => sameDir(other, dir))?.[0];
  const places: Place[] = [];
  for (const [feedId, dir] of known.filter(([id]) => !dirs.has(id))) {
    let away = false;
    try {
      if ((feedAt(ops, dir) ?? lastIn(dir)) !== feedId) continue;
      away = !stillHolds(ops, dir, feedId);
    } catch {
      // Whatever it holds, it is there.
    }
    places.push(placeOf(feedId, dir, away ? stateFiles(at).feeds : null));
  }
  return places;
}

const ownerOf = ({ feedId }: Place): string =>
  feedId === null ? SERVICE_ENV.stateDir : `feed ${feedId}`;

/** Whether two feeds have one `archive/` or `methodologies/`: the same one, not one inside the other. */
const isShared = (a: Part, b: Part): boolean =>
  a.shared !== null && a.shared === b.shared && a.ids[0] === b.ids[0];

/** Why `inner` cannot be where it is: its directory, or a part of it, is a part of `outer` or inside one. */
function overlap(inner: Place, outer: Place): string | null {
  const inside = [inner.dir, ...inner.parts].find((own) =>
    outer.parts.some((part) => own.ids.includes(part.ids[0] as string) && !isShared(own, part)),
  );
  return inside === undefined
    ? null
    : `${ownerOf(inner)}: ${inside.path} is part of the state of ${ownerOf(outer)} in ${outer.dir.path}`;
}

/** Why the state of `own`, a feed of this start, and of `other` cannot be where they are, or null. */
function clash(own: Place, other: Place, bothStart: boolean): string | null {
  if (own.dir.ids[0] !== other.dir.ids[0]) return overlap(own, other) ?? overlap(other, own);
  if (own.feedId === null || other.feedId === null) return null;
  const [a, b] = [own.dir.path, other.dir.path];
  if (bothStart)
    return `feeds ${own.feedId} and ${other.feedId} have one state directory: ${a}${
      a === b ? "" : ` and ${b} are the same, or would be on a volume that ignores case`
    }`;
  return `feed ${own.feedId}: ${a} ${other.awayIn === null ? "holds" : "is the place of"} the state of feed ${other.feedId}`;
}

/**
 * Throws when a start that keeps its feeds in `dirs` would write into what
 * another feed keeps, or have its own written into. One rule for every pair of
 * the feeds of this start, `root` itself and the feeds left out: neither the
 * directory of one nor a part of it is a part of the other, or inside one.
 * Beside the other's parts, in its directory, is fine, and so are links of
 * both to one `archive/` or `methodologies/`.
 */
function assertApart(ops: FileOps, root: string, dirs: ReadonlyMap<string, string>): void {
  const written = [...[...dirs].map(([id, dir]) => placeOf(id, dir)), placeOf(null, root)];
  const leftOut = [root, ...dirs.values()].flatMap((at) => leftOutPlaces(ops, at, dirs));
  for (const [i, own] of written.entries())
    for (const other of [...written.slice(i + 1), ...leftOut]) {
      const problem = clash(own, other, !leftOut.includes(other));
      if (problem === null) continue;
      const { feedId, awayIn } = other;
      throw new Error(
        awayIn === null ? problem : `${problem}. ${toGiveUp(String(feedId), awayIn)}`,
      );
    }
}

/**
 * Where each feed of `CADF_FEEDS` keeps its state: its `state_dir`, taken from
 * `root`, or `<root>/feeds/<feed_id>`. A feed that `root` itself belongs to,
 * because a service of that one feed was started with it, stays there: to add
 * a second feed moves nothing. Throws rather than start a feed with an empty
 * directory while its state is elsewhere or away (`assertNotAway`), or where it
 * would share files with another (`assertApart`). With no feed in `wanted`,
 * reads nothing.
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
    if (given === undefined && !sameDir(was, dir) && stillHolds(ops, was, feedId)) {
      if (owner !== null)
        throw new Error(
          `feed ${feedId}: both ${was} and ${dir} hold its state; set state_dir to the one to go on with`,
        );
      if (sameDir(was, root)) dir = root;
    }
    dirs.set(feedId, dir);
  }
  // The directory of any of them can have been a CADF_STATE_DIR before, with a record of its own.
  for (const [feedId, dir] of dirs)
    for (const at of [root, ...dirs.values()]) {
      const elsewhere = keptElsewhere(ops, at, feedId, dir);
      if (elsewhere !== null)
        throw new Error(
          `feed ${feedId}: its state is in ${elsewhere}, and ${dir} holds none. Set state_dir to the first, or stop the service and move the state`,
        );
      assertNotAway(ops, at, feedId, dir);
    }
  assertApart(ops, root, dirs);
  if (![...dirs.values()].some((dir) => sameDir(dir, root))) assertKnownStore(ops, root);
  return dirs;
}

/**
 * Throws when a service of the one feed `feedId` would start with nothing in
 * `root`, because a service of several feeds kept that feed's state elsewhere,
 * also when that is away now (`assertNotAway`), or would share files with
 * another feed (`assertApart`).
 */
export function assertFeedIsAt(ops: FileOps, root: string, feedId: string): void {
  const elsewhere = keptElsewhere(ops, root, feedId, root);
  if (elsewhere !== null)
    throw new Error(
      `the state of feed ${feedId} is in ${elsewhere}: set ${SERVICE_ENV.stateDir} to that directory`,
    );
  const owner = feedAt(ops, root);
  if (owner !== null && owner !== feedId)
    throw new Error(
      `${root} holds the state of feed ${owner}: set ${SERVICE_ENV.stateDir} to a directory of its own for feed ${feedId}`,
    );
  assertNotAway(ops, root, feedId, root);
  assertApart(ops, root, new Map([[feedId, root]]));
}

interface FeedDir {
  feedId: string;
  /** From the directory of this file when it is inside it, so that a volume can be mounted elsewhere. */
  stateDir: string;
}

/**
 * Says in `root` where each feed of this start is, for the operator commands,
 * and where the state of a feed is that this start leaves out, as `root` or the
 * directory of a feed of this start says: without that, a later start would give
 * it an empty directory. So only a person takes a feed out of it. No `dirs` is a
 * service of one feed, whose directory is `root` itself.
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
  // Also one whose state is not there now: its volume may not be mounted.
  const leftOut = new Map<string, string>();
  for (const at of [root, ...dirs.values()])
    for (const [feedId, dir] of knownFeedDirs(ops, at))
      if (!now.has(feedId) && !leftOut.has(feedId)) leftOut.set(feedId, dir);
  const file = stateFiles(root).feeds;
  if (dirs.size === 0 && leftOut.size === 0) {
    if (ops.read(file) !== null) await ops.remove(file);
    return;
  }
  ops.makeDir(root);
  await writeJsonFile(ops, file, {
    format: FORMAT,
    feeds: entries(dirs),
    // The one feed comes first: `root` is its directory now, whoever had it before.
    left_out: entries(dirs.size === 0 ? [...now, ...leftOut] : leftOut),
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
