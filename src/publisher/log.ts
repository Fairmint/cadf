/**
 * The feed's history log on the publisher side (SPEC.md section 6, History):
 * every declaration also commits to an append-only log of every snapshot of
 * the feed, in anchoring order, and replaces the one before it.
 *
 * A snapshot's position is reserved in the store (`Store.appendLog`, one
 * writer per feed) and saved as its `log` step before anything is submitted,
 * so a resumed anchor sends the same command. A feed whose declarations
 * predate the log enters all of them, in anchoring order, ahead of its next
 * snapshot, which advances the newest of them; the others are archived once
 * that declaration is anchored, because the log now commits to them.
 */
import { consistencyProof, type LogEntry, logLeafHash } from "../core/log.js";
import { inclusionPath, merkleRoot } from "../core/merkle.js";
import type { DeclarationHistory, LogProof } from "../core/types.js";
import { compareUtcTimestamps } from "../internal/time.js";
import { snapshotAsOf } from "../rules/dates.js";
import { LogEntryHeldError, PublisherError } from "./errors.js";
import type { PublisherContext } from "./run.js";
import type { LogAction, LogOutput, LogRecord, SnapshotKey, SnapshotState } from "./types.js";

function sameKey(a: SnapshotKey, b: SnapshotKey): boolean {
  return a.feed_id === b.feed_id && a.date === b.date && a.revision === b.revision;
}

function describe(key: SnapshotKey): string {
  return `${key.date} r${key.revision}`;
}

/** The log entry of a snapshot (SPEC.md 5.7). */
export function logEntryOf(key: SnapshotKey, merkleRoot: string): LogEntry {
  return { feedId: key.feed_id, asOf: snapshotAsOf(key.date), revision: key.revision, merkleRoot };
}

/** Leaf hashes already computed: every run rebuilds the whole log, which only grows. */
const leafCache = new Map<string, string>();
const LEAF_CACHE_LIMIT = 100_000;

function cachedLeaf(record: LogRecord): string {
  const id = `${record.key.feed_id}|${record.key.date}|${record.key.revision}|${record.merkle_root}`;
  let leaf = leafCache.get(id);
  if (leaf === undefined) {
    if (leafCache.size >= LEAF_CACHE_LIMIT) leafCache.clear();
    leaf = logLeafHash(logEntryOf(record.key, record.merkle_root));
    leafCache.set(id, leaf);
  }
  return leaf;
}

/** Leaf hashes of the log's entries, in order. */
function leavesOf(records: readonly LogRecord[]): string[] {
  return records.map(cachedLeaf);
}

/**
 * Ledger command id that archives a declaration the log has taken over:
 * stable per declaration, so a retried archive never acts twice.
 */
export function archiveCommandId(feedId: string, contractId: string): string {
  return `cadf-${feedId}-archive-${contractId.slice(0, 40)}`;
}

/**
 * Anchoring order (SPEC.md 6, History): the record time of each declaration's
 * creating transaction, then as_of, then revision. Anyone can rebuild it from
 * the ledger, unlike the publication order.
 */
function anchoringOrder(a: SnapshotState, b: SnapshotState): number {
  const at = (s: SnapshotState) => s.anchor?.record_time ?? "";
  return (
    compareUtcTimestamps(at(a), at(b)) ||
    compareUtcTimestamps(snapshotAsOf(a.key.date), snapshotAsOf(b.key.date)) ||
    a.key.revision - b.key.revision
  );
}

/** Snapshots anchored before the feed had a log, in anchoring order. */
async function earlierSnapshots(ctx: PublisherContext, key: SnapshotKey): Promise<SnapshotKey[]> {
  const anchored = await ctx.adapters.store.anchoredSnapshots(key.feed_id);
  return anchored
    .filter((s) => !sameKey(s.key, key))
    .sort(anchoringOrder)
    .map((s) => s.key);
}

/** Reserves the snapshot's log position, or finds the one an interrupted run reserved. */
async function reservePosition(
  ctx: PublisherContext,
  key: SnapshotKey,
): Promise<{ log: LogRecord[]; index: number }> {
  const { store } = ctx.adapters;
  let log = await store.loadLog(key.feed_id);
  let index = log.findIndex((r) => sameKey(r.key, key));
  if (index >= 0) return { log, index };
  const unanchored = log.find((r) => r.contract_id === null);
  if (unanchored) {
    throw new LogEntryHeldError(
      `snapshot ${describe(unanchored.key)} holds log entry ${unanchored.log_index} but is not anchored; finish it before ${describe(key)}`,
    );
  }
  const earlier = log.length === 0 ? await earlierSnapshots(ctx, key) : [];
  await store.appendLog(key.feed_id, log.length, [...earlier, key]);
  log = await store.loadLog(key.feed_id);
  index = log.findIndex((r) => sameKey(r.key, key));
  if (index < 0) throw new PublisherError(`log entry of ${describe(key)} missing after append`);
  return { log, index };
}

/** Observers of the declaration a snapshot follows. */
async function observersOf(ctx: PublisherContext, previous: LogRecord): Promise<string[]> {
  const saved = await ctx.adapters.store.loadSnapshot(previous.key);
  if (saved?.log?.history === "log") return saved.log.observers;
  // A declaration from before the log: the ledger holds its observers.
  const active = await ctx.adapters.ledger.activeDeclarations(previous.key.feed_id);
  const found = active.find((d) => d.contract_id === previous.contract_id);
  if (!found) {
    throw new PublisherError(
      `declaration ${previous.contract_id} of ${describe(previous.key)} is not active; the log cannot follow it`,
    );
  }
  return found.observers;
}

/**
 * A consuming advance shows the next declaration to the current one's
 * observers, so a full-mode feed advances only when every one of them also
 * observes the next; otherwise it extends and the current stays active.
 */
async function actionAfter(
  ctx: PublisherContext,
  previous: LogRecord,
  observers: readonly string[],
): Promise<LogAction> {
  if (ctx.config.mode === "root") return "advance";
  const before = await observersOf(ctx, previous);
  return before.every((o) => observers.includes(o)) ? "advance" : "extend";
}

/** The `log` step: the snapshot's position in the feed's log and how its declaration enters it. */
export async function planLog(ctx: PublisherContext, state: SnapshotState): Promise<LogOutput> {
  const { key } = state;
  const { store } = ctx.adapters;
  if ((ctx.config.history ?? "log") === "keep-active") {
    if ((await store.loadLog(key.feed_id)).length > 0) {
      throw new PublisherError(`feed ${key.feed_id} has a log; it cannot go back to keep-active`);
    }
    return { history: "keep-active" };
  }
  if (!state.commit) throw new PublisherError("the log step needs the commit step");
  const { log, index } = await reservePosition(ctx, key);
  const root = merkleRoot(leavesOf(log.slice(0, index + 1)));
  const observers = [...(ctx.config.observers ?? [])];
  const previous = log[index - 1];
  if (!previous) {
    return {
      history: "log",
      log_index: index,
      declaration_history: { size: "1", root, previous: null },
      action: "create",
      observers,
      mode: ctx.config.mode,
    };
  }
  if (previous.contract_id === null) {
    throw new LogEntryHeldError(`finish ${describe(previous.key)} before ${describe(key)}`);
  }
  return {
    history: "log",
    log_index: index,
    declaration_history: {
      size: String(index + 1),
      root,
      previous: previous.contract_id,
    },
    action: await actionAfter(ctx, previous, observers),
    observers,
    mode: ctx.config.mode,
  };
}

/**
 * Before the anchor: a snapshot is anchored in the mode its log step was
 * planned under, since the action depends on it (a root-mode Advance past a
 * dropped observer would show that observer a full-mode declaration).
 */
export function checkLogMode(ctx: PublisherContext, state: SnapshotState): void {
  const plan = state.log;
  if (plan?.history !== "log") return;
  const { key } = state;
  const mode = ctx.config.mode;
  if (plan.mode !== mode)
    throw new PublisherError(
      `snapshot ${key.date} r${key.revision} was planned in ${plan.mode} mode; resume it with that mode, not ${mode}`,
    );
}

/** The archive members of a snapshot in a feed with a log, as of its own declaration. */
export async function archiveLogMembers(
  ctx: PublisherContext,
  state: SnapshotState,
): Promise<{
  log_index: string;
  history: DeclarationHistory;
  log_proof: LogProof;
  consistency_proof: string[] | null;
} | null> {
  const plan = state.log;
  if (plan?.history !== "log") return null;
  const log = (await ctx.adapters.store.loadLog(state.key.feed_id)).slice(0, plan.log_index + 1);
  const leaves = leavesOf(log);
  const size = leaves.length;
  const previous = log[size - 2];
  return {
    log_index: String(plan.log_index),
    history: plan.declaration_history,
    log_proof: {
      head_size: String(size),
      head_root: plan.declaration_history.root,
      inclusion_path: inclusionPath(leaves, plan.log_index),
    },
    // Only a previous declaration that carries a history has a log to be consistent with.
    consistency_proof: previous?.history != null ? consistencyProof(leaves, size - 1, size) : null,
  };
}

/**
 * After a snapshot's declaration is anchored: records the declaration it
 * advanced past, and archives the declarations from before the log that the
 * log now commits to. Resumable: each archive has its own command id, and a
 * declaration already gone from the ledger is only recorded.
 */
export async function settleLog(ctx: PublisherContext, state: SnapshotState): Promise<void> {
  const plan = state.log;
  if (plan?.history !== "log" || !state.anchor) return;
  const { store, ledger } = ctx.adapters;
  const feedId = state.key.feed_id;
  const previous = plan.declaration_history.previous;
  if (plan.action === "advance" && previous !== null) await store.markArchived(feedId, [previous]);
  const log = await store.loadLog(feedId);
  const legacy = log.filter(
    (r) => r.active && r.history === null && r.contract_id !== null && r.log_index < plan.log_index,
  );
  if (legacy.length === 0) return;
  const active = new Map((await ledger.activeDeclarations(feedId)).map((d) => [d.contract_id, d]));
  for (const record of legacy) {
    const id = record.contract_id as string;
    const declaration = active.get(id);
    if (declaration) {
      // An observer the head does not have would lose a full-mode declaration it was shown.
      const kept =
        state.anchor.mode === "full" &&
        !declaration.observers.every((o) => plan.observers.includes(o));
      if (kept) continue;
      await ledger.archiveDeclaration(id, archiveCommandId(feedId, id));
    }
    await store.markArchived(feedId, [id]);
  }
}

/** The log entry that is reserved but not anchored yet (it blocks every later one), or null. */
export async function pendingLogEntry(ctx: PublisherContext): Promise<SnapshotKey | null> {
  if ((ctx.config.history ?? "log") === "keep-active") return null;
  const log = await ctx.adapters.store.loadLog(ctx.methodology.feed_id);
  return log.find((r) => r.contract_id === null)?.key ?? null;
}
