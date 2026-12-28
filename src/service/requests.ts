/**
 * Operator requests as files. `cadf correct`, `cadf freeze` and `cadf
 * unfreeze` write one file each into `<state>/requests` and change nothing
 * else; the running service takes them up at its next sweep. So the state
 * directory keeps one writer, and an operator needs no port or token, only
 * the directory. Restricted: a request holds a person's reason.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { errorText } from "../internal/util.js";
import type { Methodology } from "../publisher/types.js";
import { checkFreezeTarget, type FreezeTargetKind } from "../runtime/freeze.js";
import type { FileCorrectionQueue } from "./file-corrections.js";
import type { FileFreezeStore } from "./file-freezes.js";
import { errnoOf, type FileOps, isTemporary, nodeFiles } from "./files.js";
import { fromSnake, readJsonFile, type SnakeRecord, toSnake, writeJsonFile } from "./json-file.js";

interface RequestBase {
  /** The file's name without `.json`; a correction keeps it as its id. */
  id: string;
  feedId: string;
  reason: string;
  /** Who asks. */
  author: string;
  createdAt: string;
}

export interface CorrectionOperatorRequest extends RequestBase {
  kind: "correct";
  asOf: string;
  series: string[];
  /** Withdraw the values instead of computing them again. */
  withdraw?: boolean;
}

export interface FreezeOperatorRequest extends RequestBase {
  kind: "freeze" | "unfreeze";
  targetKind: FreezeTargetKind;
  target: string;
}

export type OperatorRequest = CorrectionOperatorRequest | FreezeOperatorRequest;

type NewRequest<T> = T extends RequestBase ? Omit<T, "id" | "createdAt"> : never;
export type NewOperatorRequest = NewRequest<OperatorRequest>;

/** A request the service would not take, with why. Its other members are as they were written. */
export type RefusedRequest = (
  | Partial<CorrectionOperatorRequest>
  | Partial<FreezeOperatorRequest>
  | { kind?: undefined }
) & { id: string; error: string };

export function requestDir(stateDir: string): string {
  return join(stateDir, "requests");
}

function refusedDir(stateDir: string): string {
  return join(requestDir(stateDir), "refused");
}

function fileOf(dir: string, id: string): string {
  return join(dir, `${id}.json`);
}

/**
 * Sorts by time, to the millisecond: requests are taken up in this order, and
 * a script's `cadf unfreeze` and `cadf freeze` fall in one second. Two made
 * at the same moment do not collide.
 */
function newId(now: Date): string {
  return `${now.toISOString().replaceAll(":", "")}-${randomBytes(3).toString("hex")}`;
}

/** Writes a request for the service to take up. The file appears whole or not at all. */
export async function dropRequest(
  stateDir: string,
  request: NewOperatorRequest,
  now: Date = new Date(),
  ops: FileOps = nodeFiles,
): Promise<OperatorRequest> {
  const filed = { ...request, id: newId(now), createdAt: now.toISOString() } as OperatorRequest;
  const dir = requestDir(stateDir);
  ops.makeDir(dir);
  await writeJsonFile(ops, fileOf(dir, filed.id), toSnake(filed));
  return filed;
}

function idsIn(ops: FileOps, dir: string): string[] {
  return ops
    .list(dir)
    .filter((n) => n.endsWith(".json") && !isTemporary(n))
    .map((n) => n.slice(0, -".json".length))
    .sort();
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** The request in `file`, checked, because a person can write one by hand. */
function parseRequest(id: string, value: Record<string, unknown>): OperatorRequest {
  const r = fromSnake<Record<string, unknown>>(value);
  for (const member of ["feedId", "reason", "author", "createdAt"])
    if (!isText(r[member])) throw new Error(`the request has no ${member}`);
  if (r.kind === "correct") {
    if (!isText(r.asOf) || !Array.isArray(r.series) || !r.series.every(isText))
      throw new Error("the correction has no as_of or no series");
    if (r.withdraw !== undefined && typeof r.withdraw !== "boolean")
      throw new Error("the correction's withdraw is not true or false");
  } else if (r.kind === "freeze" || r.kind === "unfreeze") {
    if ((r.targetKind !== "series" && r.targetKind !== "tag") || !isText(r.target))
      throw new Error("the freeze has no target");
  } else throw new Error("the request is not a correct, freeze or unfreeze");
  return { ...r, id } as unknown as OperatorRequest;
}

/** A file in the request directory that is not a readable request, with why. */
export interface UnreadableRequest {
  id: string;
  error: string;
}

function isUnreadable(r: OperatorRequest | UnreadableRequest): r is UnreadableRequest {
  return !("kind" in r);
}

function readRequests(stateDir: string, ops: FileOps): (OperatorRequest | UnreadableRequest)[] {
  const dir = requestDir(stateDir);
  return idsIn(ops, dir).flatMap<OperatorRequest | UnreadableRequest>((id) => {
    try {
      const value = readJsonFile(ops, fileOf(dir, id));
      return value === null ? [] : [parseRequest(id, value)];
    } catch (e) {
      return [{ id, error: errorText(e) }];
    }
  });
}

/** The requests the service has not taken up yet, oldest first, without `unreadableRequests`. */
export function waitingRequests(stateDir: string, ops: FileOps = nodeFiles): OperatorRequest[] {
  return readRequests(stateDir, ops).filter((r): r is OperatorRequest => !isUnreadable(r));
}

/** The files among the waiting requests that cannot be read, or hold no request. */
export function unreadableRequests(
  stateDir: string,
  ops: FileOps = nodeFiles,
): UnreadableRequest[] {
  return readRequests(stateDir, ops).filter(isUnreadable);
}

/** The requests the service refused, oldest first; a file that cannot be read, with that as its error. */
export function refusedRequests(stateDir: string, ops: FileOps = nodeFiles): RefusedRequest[] {
  const dir = refusedDir(stateDir);
  return idsIn(ops, dir).flatMap((id) => {
    try {
      const value = readJsonFile(ops, fileOf(dir, id));
      return value === null
        ? []
        : [{ ...fromSnake<RefusedRequest>(value as SnakeRecord<RefusedRequest>), id }];
    } catch (e) {
      return [{ id, error: errorText(e) }];
    }
  });
}

/** Where the running service records what operators ask for; null for one its host keeps elsewhere. */
export interface RequestTargets {
  methodology: Methodology;
  corrections: FileCorrectionQueue | null;
  freezes: FileFreezeStore | null;
}

async function applyRequest(targets: RequestTargets, request: OperatorRequest): Promise<void> {
  const { methodology, corrections, freezes } = targets;
  if (request.feedId !== methodology.feed_id)
    throw new Error(`the service publishes ${methodology.feed_id}, not ${request.feedId}`);
  const { feedId, reason, author } = request;
  if (request.kind === "correct") {
    if (!corrections) throw new Error("this service's host keeps its own correction requests");
    const { asOf, series, withdraw = false } = request;
    await corrections.request(
      { feedId, asOf, series, withdraw, reason, requestedBy: author },
      request.id,
    );
    return;
  }
  if (!freezes) throw new Error("this service's host keeps its own freezes");
  const target = { kind: request.targetKind, target: request.target };
  const frozen = request.kind === "freeze";
  const current = (await freezes.load(feedId)).find(
    (r) => r.kind === target.kind && r.target === target.target,
  );
  // Taken up already by a run that stopped before it removed the file.
  if (current?.frozen === frozen && current.reason === reason && current.changedBy === author)
    return;
  // An unfreeze may name a target the methodology no longer has: it only clears.
  const problems = frozen ? checkFreezeTarget(methodology, target) : [];
  if (problems.length > 0) throw new Error(problems.join("; "));
  if (!frozen && current?.frozen !== true)
    throw new Error(`no operator freeze holds ${target.kind} ${target.target}`);
  const expectedVersion = current?.version ?? 0;
  await freezes.record({ ...target, feedId, frozen, reason, changedBy: author, expectedVersion });
}

/** What one claim did, for the log: ids and kinds, no reasons. */
export interface ClaimedRequests {
  taken: { id: string; kind: OperatorRequest["kind"] }[];
  refused: { id: string; error: string }[];
  /** Left where they are, with the system's name for why. */
  unreadable: { id: string; errno: string }[];
}

/**
 * Takes up every waiting request, oldest first: records it, then removes its
 * file. A refused one moves to `requests/refused` with why. A process that
 * stops in between finds the file again and records nothing twice.
 *
 * A file it may not read (another user's, with a strict umask) must not hold
 * back a freeze filed after it: it is reported, left, and tried again by the
 * next call. A failed write does stop it, since the next one would fail too.
 */
export async function claimRequests(
  stateDir: string,
  targets: RequestTargets,
  ops: FileOps = nodeFiles,
): Promise<ClaimedRequests> {
  const dir = requestDir(stateDir);
  const claimed: ClaimedRequests = { taken: [], refused: [], unreadable: [] };
  for (const id of idsIn(ops, dir)) {
    const file = fileOf(dir, id);
    let content: Record<string, unknown> | undefined;
    try {
      const value = readJsonFile(ops, file);
      if (value === null) continue;
      content = value;
      const request = parseRequest(id, value);
      await applyRequest(targets, request);
      claimed.taken.push({ id, kind: request.kind });
    } catch (e) {
      const errno = errnoOf(e);
      // A file system error is not the request's fault, so it is no refusal.
      if (errno !== null && content === undefined) {
        claimed.unreadable.push({ id, errno });
        continue;
      }
      if (errno !== null) throw e;
      const error = errorText(e);
      ops.makeDir(refusedDir(stateDir));
      await writeJsonFile(ops, fileOf(refusedDir(stateDir), id), { ...content, id, error });
      claimed.refused.push({ id, error });
    }
    await ops.remove(file);
    await ops.syncDir(dir);
  }
  return claimed;
}
