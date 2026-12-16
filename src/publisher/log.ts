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
 *
 * Every declaration after a feed's first keeps the head's observers. The
 * configured observers reach the head through observer changes when the
 * next snapshot is planned.
 */
import { consistencyProof, type LogEntry, logLeafHash } from "../core/log.js";
import { inclusionPath, merkleRoot } from "../core/merkle.js";
import type { DeclarationHistory, LogProof } from "../core/types.js";
import { compareUtcTimestamps } from "../internal/time.js";
import { snapshotAsOf } from "../rules/dates.js";
import { LogEntryHeldError, PublisherError } from "./errors.js";
import { declarationArgs, type PublisherContext } from "./run.js";
import type { LogOutput, LogRecord, SnapshotKey, SnapshotState } from "./types.js";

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
 * Ledger command id of an observer change of the head `contractId`: stable
 * per declaration and step, so a retried change never acts twice.
 */
export function observerChangeCommandId(
  feedId: string,
  contractId: string,
  step: "remove" | "add",
): string {
  return `cadf-${feedId}-observers-${step}-${contractId.slice(0, 40)}`;
}

/** The newest declaration of a log entry: its last observer change, else the one that anchored it. */
export function newestDeclaration(record: LogRecord): string | null {
  return record.observer_changes.at(-1)?.contract_id ?? record.contract_id;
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

/**
 * Observers of an entry's newest declaration, and the entry's saved snapshot
 * when it has a log step.
 */
async function observersOf(
  ctx: PublisherContext,
  record: LogRecord,
): Promise<{ observers: string[]; state: SnapshotState | null }> {
  const saved = await ctx.adapters.store.loadSnapshot(record.key);
  const state = saved?.log?.history === "log" ? saved : null;
  const change = record.observer_changes.at(-1);
  if (change) return { observers: change.observers, state };
  if (state?.log?.history === "log") return { observers: state.log.observers, state };
  // A declaration from before the log: the ledger holds its observers.
  const active = await ctx.adapters.ledger.activeDeclarations(record.key.feed_id);
  const found = active.find((d) => d.contract_id === record.contract_id);
  if (!found) {
    throw new PublisherError(
      `declaration ${record.contract_id} of ${describe(record.key)} is not active; the log cannot follow it`,
    );
  }
  return { observers: found.observers, state: null };
}

/**
 * Gives the head, the anchored `record` whose snapshot is `state`, the
 * configured observers (SPEC.md section 6, Observer changes): first an
 * observer change that removes the observers no longer configured, then one
 * that adds the new ones, each in its own transaction. A dropped observer
 * sees the removal and nothing after it: not who joins, and no later
 * declaration. Each change has a command id fixed by the declaration it
 * replaces and is saved to the store, so an interrupted run resumes it.
 * Returns the head's newest declaration and its observers.
 */
async function changeObservers(
  ctx: PublisherContext,
  record: LogRecord,
  state: SnapshotState,
  observers: string[],
): Promise<{ head: string; observers: string[] }> {
  const feedId = record.key.feed_id;
  const { store, ledger } = ctx.adapters;
  let head = newestDeclaration(record) as string;
  const wanted = ctx.config.observers ?? [];
  const kept = observers.filter((o) => wanted.includes(o));
  const steps: { step: "remove" | "add"; observers: string[] }[] = [];
  if (kept.length < observers.length) steps.push({ step: "remove", observers: kept });
  const added = wanted.filter((o) => !kept.includes(o));
  if (added.length > 0) steps.push({ step: "add", observers: [...kept, ...added] });
  if (steps.length > 0 && !state.anchor) {
    throw new PublisherError(`the head ${describe(record.key)} has no anchor step`);
  }
  for (const { step, observers: next } of steps) {
    const commandId = observerChangeCommandId(feedId, head, step);
    const args = { ...declarationArgs(ctx, state), observers };
    const ref = await ledger.changeObservers(head, args, next, commandId);
    await store.saveObserverChange(feedId, record.log_index, head, {
      ...ref,
      command_id: commandId,
      observers: next,
    });
    head = ref.contract_id;
    observers = next;
  }
  return { head, observers };
}

/**
 * The `log` step: the snapshot's position in the feed's log and how its
 * declaration enters it. A snapshot that follows a declaration with a history
 * first gives it the configured observers, so the new declaration, which
 * must keep its predecessor's observers, has them.
 */
export async function planLog(ctx: PublisherContext, state: SnapshotState): Promise<LogOutput> {
  const { key } = state;
  const { store } = ctx.adapters;
  const configured = ctx.config.observers ?? [];
  if (new Set(configured).size !== configured.length) {
    throw new PublisherError(`feed ${key.feed_id}: an observer is configured more than once`);
  }
  if ((ctx.config.history ?? "log") === "keep-active") {
    if ((await store.loadLog(key.feed_id)).length > 0) {
      throw new PublisherError(`feed ${key.feed_id} has a log; it cannot go back to keep-active`);
    }
    return { history: "keep-active" };
  }
  if (!state.commit) throw new PublisherError("the log step needs the commit step");
  const { log, index } = await reservePosition(ctx, key);
  const root = merkleRoot(leavesOf(log.slice(0, index + 1)));
  const previous = log[index - 1];
  if (!previous) {
    return {
      history: "log",
      log_index: index,
      declaration_history: { size: "1", root, previous: null },
      action: "create",
      observers: [...(ctx.config.observers ?? [])],
    };
  }
  if (previous.contract_id === null) {
    throw new LogEntryHeldError(`finish ${describe(previous.key)} before ${describe(key)}`);
  }
  const current = await observersOf(ctx, previous);
  if (previous.history === null) {
    // A declaration from before the log cannot change observers, so a dropped
    // observer would see the first declaration with a history.
    if (!sameMembers(current.observers, ctx.config.observers ?? [])) {
      throw new PublisherError(
        `the first declaration with a history keeps the observers of ${previous.contract_id} (${current.observers.join(", ") || "none"}); configure those for ${describe(key)}, then change them`,
      );
    }
    return {
      history: "log",
      log_index: index,
      declaration_history: { size: String(index + 1), root, previous: previous.contract_id },
      action: "advance",
      observers: current.observers,
    };
  }
  if (!current.state) {
    throw new PublisherError(`the head ${describe(previous.key)} has no log step`);
  }
  const { head, observers } = await changeObservers(
    ctx,
    previous,
    current.state,
    current.observers,
  );
  return {
    history: "log",
    log_index: index,
    declaration_history: { size: String(index + 1), root, previous: head },
    action: "advance",
    observers,
  };
}

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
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
 * advanced past, and archives every other declaration of the feed still
 * active that the log now commits to (those from before the log, and any
 * created directly while the head was active), so the head is the feed's one
 * active declaration. Resumable: each archive has its own command
 * id, and a declaration already gone from the ledger is only recorded.
 */
export async function settleLog(ctx: PublisherContext, state: SnapshotState): Promise<void> {
  const plan = state.log;
  if (plan?.history !== "log" || !state.anchor) return;
  const { store, ledger } = ctx.adapters;
  const feedId = state.key.feed_id;
  const previous = plan.declaration_history.previous;
  if (plan.action === "advance" && previous !== null) await store.markArchived(feedId, [previous]);
  const log = await store.loadLog(feedId);
  const earlier = log
    .filter((r) => r.active && r.log_index < plan.log_index)
    .map(newestDeclaration)
    .filter((id): id is string => id !== null);
  if (earlier.length === 0) return;
  const active = new Set((await ledger.activeDeclarations(feedId)).map((d) => d.contract_id));
  for (const id of earlier) {
    if (active.has(id)) await ledger.archiveDeclaration(id, archiveCommandId(feedId, id));
    await store.markArchived(feedId, [id]);
  }
}

/** The log entry that is reserved but not anchored yet (it blocks every later one), or null. */
export async function pendingLogEntry(ctx: PublisherContext): Promise<SnapshotKey | null> {
  if ((ctx.config.history ?? "log") === "keep-active") return null;
  const log = await ctx.adapters.store.loadLog(ctx.methodology.feed_id);
  return log.find((r) => r.contract_id === null)?.key ?? null;
}
