/**
 * The feed's history log as served (SPEC.md 9.4 and 9.5): the log document,
 * and the log members of each archive snapshot. Both are computed from the
 * reader's `PublishedLog` at serve time, so `log_proof` always names the
 * current head.
 */
import { logLeafHash } from "../core/log.js";
import type {
  ArchiveSnapshot,
  DeclarationHistory,
  LogConsistencyDocument,
  LogDocument,
  Network,
} from "../core/types.js";
import { SPEC_VERSION } from "../core/types.js";
import { MAX_LOG_PAGE_SIZE } from "./config.js";
import { FeedHttpError } from "./context.js";
import type { PublisherIdentity } from "./documents.js";
import { LogTree } from "./log-tree.js";
import type { PublishedLog, PublishedLogEntry } from "./reader.js";

/** A log checked for serving: its entries rebuild to the head's root. */
export interface ServedLog {
  feedId: string;
  log: PublishedLog;
  head: PublishedLogEntry;
  /** Leaf hashes, in log order. */
  leaves: string[];
}

function snapshotId(asOf: string, revision: number): string {
  return `${asOf} r${revision}`;
}

function unavailable(message: string): FeedHttpError {
  return new FeedHttpError(503, "log_unavailable", message);
}

function entryProblem(entries: readonly PublishedLogEntry[]): string | null {
  for (const [i, e] of entries.entries()) {
    if (e.logIndex !== i) return `entry ${i} has log index ${e.logIndex}`;
    if (e.history.size !== String(i + 1)) return `entry ${i} has history size ${e.history.size}`;
  }
  return null;
}

/** What is computed once per served log: its tree, and its entries by snapshot. */
interface LogIndex {
  tree: LogTree;
  bySnapshot: ReadonlyMap<string, PublishedLogEntry>;
}

const indexes = new WeakMap<ServedLog, LogIndex>();

function indexOf(served: ServedLog): LogIndex {
  const kept = indexes.get(served);
  if (kept) return kept;
  const index: LogIndex = {
    tree: new LogTree(served.leaves),
    bySnapshot: new Map(served.log.entries.map((e) => [snapshotId(e.asOf, e.revision), e])),
  };
  indexes.set(served, index);
  return index;
}

/** The checked form of each log object a reader returned. */
const checked = new WeakMap<PublishedLog, ServedLog>();

/**
 * Checks the reader's log before anything is served from it: entries
 * numbered from 0, the last one the head with a `history` of that size, and
 * the leaves rebuild to its root. A log that does not is the host's failure
 * (503 `log_unavailable`): serving it would make every snapshot fail.
 *
 * A log object is checked once: a reader that returns the same object again
 * saves hashing the whole log on every request (`PublicFeedReader.feedLog`).
 */
export function servedLog(feedId: string, log: PublishedLog): ServedLog {
  const kept = checked.get(log);
  if (
    kept?.feedId === feedId &&
    kept.leaves.length === log.entries.length &&
    kept.head === log.entries.at(-1)
  )
    return kept;
  const served = checkLog(feedId, log);
  checked.set(log, served);
  return served;
}

function checkLog(feedId: string, log: PublishedLog): ServedLog {
  const last = log.entries.at(-1);
  if (!last) throw unavailable(`the log of ${feedId} has no head`);
  const problem = entryProblem(log.entries);
  if (problem) throw unavailable(`the log of ${feedId} is malformed: ${problem}`);
  const leaves = log.entries.map((e) =>
    logLeafHash({
      feedId,
      asOf: e.asOf,
      revision: e.revision,
      merkleRoot: e.merkleRoot,
    }),
  );
  const served: ServedLog = { feedId, log, head: last, leaves };
  if (indexOf(served).tree.root() !== last.history.root)
    throw unavailable(`the log of ${feedId} does not rebuild to its head's root`);
  return served;
}

/**
 * An entry's `history` as its declaration has it. A publisher saves its plan
 * once, and an observer change that landed after it replaced the declaration
 * the plan names: `previous` is the newest one of the entry before.
 */
function historyOf(served: ServedLog, entry: PublishedLogEntry): DeclarationHistory {
  const before = served.log.entries[entry.logIndex - 1];
  const newest = before?.observerChanges?.at(-1);
  if (newest === undefined || entry.history.previous === newest) return entry.history;
  const replaced = [before?.contractId, ...(before?.observerChanges ?? [])];
  return replaced.some((id) => id === entry.history.previous)
    ? { ...entry.history, previous: newest }
    : entry.history;
}

/** A page of log entries: `limit` entries from `start`. */
export interface LogPage {
  start: number;
  limit: number;
}

/**
 * The log document (SPEC.md 9.5), one page of it: the head and the entries
 * of `page` (default: the first `MAX_LOG_PAGE_SIZE`), with `next_start` when
 * more follow.
 */
export function buildLog(args: {
  served: ServedLog;
  publisher: PublisherIdentity;
  network: Network;
  page?: LogPage;
}): LogDocument {
  const { served, publisher } = args;
  const { head, log } = served;
  const h = log.head;
  const { start, limit } = args.page ?? { start: 0, limit: MAX_LOG_PAGE_SIZE };
  if (start >= log.entries.length)
    throw new FeedHttpError(
      400,
      "invalid_start",
      `start must be below the log's ${log.entries.length} entries`,
    );
  const end = Math.min(start + limit, log.entries.length);
  return {
    spec_version: SPEC_VERSION,
    feed_id: served.feedId,
    publisher: {
      party_id: publisher.partyId,
      display_name: publisher.displayName,
      ...(publisher.cnsName ? { cns_name: publisher.cnsName } : {}),
    },
    network: args.network,
    generated_at: h.recordTime,
    head: {
      contract_id: head.observerChanges?.at(-1) ?? head.contractId,
      update_id: h.updateId,
      record_time: h.recordTime,
      mode: h.mode,
      merkle_root: head.merkleRoot,
      history: historyOf(served, head),
      created_event_blob: h.createdEventBlob,
      // The log is new, so no older reader refuses these; the archive's opt-in does not apply.
      ...(h.templateId ? { template_id: h.templateId } : {}),
      ...(h.synchronizerId ? { synchronizer_id: h.synchronizerId } : {}),
      ...(h.observers ? { observers: [...h.observers] } : {}),
    },
    entries: log.entries.slice(start, end).map((e) => ({
      log_index: String(e.logIndex),
      as_of: e.asOf,
      revision: String(e.revision),
      merkle_root: e.merkleRoot,
      contract_id: e.contractId,
      ...(e.observerChanges?.length ? { observer_changes: [...e.observerChanges] } : {}),
      active: e.active,
    })),
    ...(end < log.entries.length ? { next_start: String(end) } : {}),
  };
}

/**
 * `/<feed_id>/log/consistency?from=<m>` (SPEC.md 9.5): the RFC 9162 proof
 * that the log of `from` entries is a prefix of the head's, so a reader that
 * recorded a head checks the feed without reading every entry.
 */
export function buildLogConsistency(served: ServedLog, from: number): LogConsistencyDocument {
  const size = served.leaves.length;
  if (from < 1 || from > size)
    throw new FeedHttpError(
      400,
      "invalid_from",
      `from must be from 1 to the log's ${size} entries`,
    );
  return {
    from: String(from),
    to: String(size),
    head_root: served.head.history.root,
    proof: indexOf(served).tree.consistencyProof(from, size),
  };
}

type LogMembers = Required<Pick<ArchiveSnapshot, "log_proof">> &
  Pick<ArchiveSnapshot, "consistency_proof"> & {
    log_index: string;
    history: DeclarationHistory;
  };

/**
 * Finds archive snapshots in the log by `as_of` and revision. Every published
 * snapshot is a log entry (SPEC.md 9.4); one the log does not hold is the
 * host's failure (503 `log_unavailable`).
 */
export function logMembersFinder(
  served: ServedLog,
): (snapshot: { asOf: string; revision: number; contractId: string }) => LogMembers {
  const { bySnapshot } = indexOf(served);
  return (snapshot) => {
    const entry = bySnapshot.get(snapshotId(snapshot.asOf, snapshot.revision));
    if (!entry)
      throw unavailable(
        `${snapshotId(snapshot.asOf, snapshot.revision)} is published but not in the log of ${served.feedId}`,
      );
    if (entry.contractId !== snapshot.contractId)
      throw unavailable(
        `log entry ${entry.logIndex} names ${entry.contractId}, not the declaration of ${snapshotId(snapshot.asOf, snapshot.revision)}`,
      );
    return logMembers(served, entry);
  };
}

function logMembers(served: ServedLog, entry: PublishedLogEntry): LogMembers {
  const { head } = served;
  const { tree } = indexOf(served);
  const i = entry.logIndex;
  return {
    log_index: String(i),
    history: historyOf(served, entry),
    log_proof: {
      head_size: head.history.size,
      head_root: head.history.root,
      inclusion_path: tree.inclusionPath(i),
    },
    consistency_proof: i === 0 ? null : tree.consistencyProof(i, i + 1),
  };
}
