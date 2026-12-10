/**
 * The feed's history log as served (SPEC.md 9.4 and 9.5): the log document,
 * and the log members of each archive snapshot. Both are computed from the
 * reader's `PublishedLog` at serve time, so `log_proof` always names the
 * current head.
 */
import { consistencyProof, logLeafHash } from "../core/log.js";
import { inclusionPath, merkleRoot } from "../core/merkle.js";
import type {
  ArchiveSnapshot,
  CadfItem,
  DeclarationHistory,
  LogConsistencyDocument,
  LogDocument,
  Network,
  PublicationMode,
} from "../core/types.js";
import { SPEC_VERSION } from "../core/types.js";
import { snapshotAsOf } from "../rules/dates.js";
import { MAX_LOG_PAGE_SIZE } from "./config.js";
import { FeedHttpError } from "./context.js";
import type { PublisherIdentity } from "./documents.js";
import type { PublishedLog, PublishedLogEntry } from "./reader.js";

type HeadEntry = PublishedLogEntry & { history: DeclarationHistory };

/** A log checked for serving: its entries rebuild to the head's root. */
export interface ServedLog {
  feedId: string;
  log: PublishedLog;
  head: HeadEntry;
  /** Leaf hashes, in log order. */
  leaves: string[];
}

function snapshotId(date: string, revision: number): string {
  return `${date} r${revision}`;
}

function unavailable(message: string): FeedHttpError {
  return new FeedHttpError(503, "log_unavailable", message);
}

function entryProblem(entries: readonly PublishedLogEntry[]): string | null {
  for (const [i, e] of entries.entries()) {
    if (e.logIndex !== i) return `entry ${i} has log index ${e.logIndex}`;
    if (e.history !== null && e.history.size !== String(i + 1))
      return `entry ${i} has history size ${e.history.size}`;
  }
  return null;
}

/**
 * Checks the reader's log before anything is served from it: entries
 * numbered from 0, the last one the head with a `history` of that size, and
 * the leaves rebuild to its root. A log that does not is the host's failure
 * (503 `log_unavailable`): serving it would make every snapshot fail.
 */
export function servedLog(feedId: string, log: PublishedLog): ServedLog {
  const last = log.entries.at(-1);
  if (!last?.history) throw unavailable(`the log of ${feedId} has no head`);
  const problem = entryProblem(log.entries);
  if (problem) throw unavailable(`the log of ${feedId} is malformed: ${problem}`);
  const leaves = log.entries.map((e) =>
    logLeafHash({
      feedId,
      asOf: snapshotAsOf(e.date),
      revision: e.revision,
      merkleRoot: e.merkleRoot,
    }),
  );
  if (merkleRoot(leaves) !== last.history.root)
    throw unavailable(`the log of ${feedId} does not rebuild to its head's root`);
  return { feedId, log, head: { ...last, history: last.history }, leaves };
}

/**
 * The created-event blob as served (SPEC.md 9.4): always in root mode; in
 * full mode only when every item is known and public, because the blob
 * carries the items.
 */
export function servedBlob(
  mode: PublicationMode,
  blob: string | null,
  items: readonly CadfItem[] | null,
): string | null {
  if (mode === "root") return blob;
  const allPublic =
    items !== null && items.length > 0 && items.every((i) => i.privacy.visibility === "public");
  return allPublic ? blob : null;
}

/** A page of log entries: `limit` entries from `start`. */
export interface LogPage {
  start: number;
  limit: number;
}

/**
 * The log document (SPEC.md 9.5), one page of it: the head and the entries
 * of `page` (default: the first `MAX_LOG_PAGE_SIZE`), with `next_start` when
 * more follow. `blob` is the head's blob after `servedBlob`.
 */
export function buildLog(args: {
  served: ServedLog;
  publisher: PublisherIdentity;
  network: Network;
  blob: string | null;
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
      history: head.history,
      created_event_blob: args.blob,
      // The log is new, so no older reader refuses these; the archive's opt-in does not apply.
      ...(h.templateId ? { template_id: h.templateId } : {}),
      ...(h.synchronizerId ? { synchronizer_id: h.synchronizerId } : {}),
      ...(h.observers ? { observers: [...h.observers] } : {}),
    },
    entries: log.entries.slice(start, end).map((e) => ({
      log_index: String(e.logIndex),
      as_of: snapshotAsOf(e.date),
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
    proof: consistencyProof(served.leaves, from, size),
  };
}

type LogMembers = Pick<ArchiveSnapshot, "log_proof" | "consistency_proof"> & {
  log_index: string;
  history: DeclarationHistory | null;
};

/**
 * Finds archive snapshots in the log by date and revision. Answers null for
 * a snapshot the log does not hold (published before the feed's log started
 * and not entered yet), which is then served without log members.
 */
export function logMembersFinder(
  served: ServedLog,
): (snapshot: { date: string; revision: number; contractId: string }) => LogMembers | null {
  const byId = new Map(served.log.entries.map((e) => [snapshotId(e.date, e.revision), e]));
  return (snapshot) => {
    const entry = byId.get(snapshotId(snapshot.date, snapshot.revision));
    if (!entry) return null;
    if (entry.contractId !== snapshot.contractId)
      throw unavailable(
        `log entry ${entry.logIndex} names ${entry.contractId}, not the declaration of ${snapshotId(snapshot.date, snapshot.revision)}`,
      );
    return logMembers(served, entry);
  };
}

function logMembers(served: ServedLog, entry: PublishedLogEntry): LogMembers {
  const { leaves, head } = served;
  const i = entry.logIndex;
  const previous = served.log.entries[i - 1];
  // Only a previous declaration that carries a history has a log to be consistent with.
  const consistent = entry.history?.previous != null && previous?.history != null;
  return {
    log_index: String(i),
    history: entry.history,
    log_proof: {
      head_size: head.history.size,
      head_root: head.history.root,
      inclusion_path: inclusionPath(leaves, i),
    },
    consistency_proof: consistent ? consistencyProof(leaves, i, i + 1) : null,
  };
}
