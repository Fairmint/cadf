/**
 * The feed's history log on the publisher side (SPEC.md section 6, History):
 * every declaration also commits to an append-only log of every snapshot of
 * the feed, in anchoring order, and replaces the one before it.
 *
 * A snapshot's position is reserved in the store (`Store.appendLog`, one
 * writer per feed) and saved as its `log` step before anything is submitted,
 * so a resumed anchor sends the same command. A feed's first declaration
 * starts the log; every later one advances the head, so the feed has one
 * active declaration.
 *
 * Every declaration after a feed's first keeps the head's observers. The
 * configured observers reach the head through observer changes when the
 * next snapshot is planned, after any change an interrupted run left
 * unrecorded. Such a change can still reach the ledger after the plan was
 * saved: the snapshot then advances the copy it made (`afterObserverChange`).
 */
import { consistencyProof, type LogEntry, logLeafHash } from "../core/log.js";
import { inclusionPath, merkleRoot } from "../core/merkle.js";
import type { DeclarationHistory, LogProof } from "../core/types.js";
import { sameInstant } from "../internal/time.js";
import { LogEntryHeldError, PublisherError } from "./errors.js";
import { declarationArgs, type PublisherContext } from "./run.js";
import type {
  ActiveDeclaration,
  LogOutput,
  LogRecord,
  SnapshotKey,
  SnapshotState,
  Store,
} from "./types.js";

function sameKey(a: SnapshotKey, b: SnapshotKey): boolean {
  return a.feed_id === b.feed_id && a.as_of === b.as_of && a.revision === b.revision;
}

function describe(key: SnapshotKey): string {
  return `${key.as_of} r${key.revision}`;
}

/** The template's signatory is not an observer. Checked before anything is saved or submitted. */
function assertPublisherIsNotObserver(ctx: PublisherContext, observers: readonly string[]): void {
  const publisher = ctx.config.publisherParty;
  if (publisher !== undefined && observers.includes(publisher)) {
    throw new PublisherError(
      `feed ${ctx.methodology.feed_id}: the publisher ${publisher} cannot also be an observer`,
      { code: "config_invalid" },
    );
  }
}

/** The log entry of a snapshot (SPEC.md 5.7). */
export function logEntryOf(key: SnapshotKey, merkleRoot: string): LogEntry {
  return { feedId: key.feed_id, asOf: key.as_of, revision: key.revision, merkleRoot };
}

/** Leaf hashes already computed: every run rebuilds the whole log, which only grows. */
const leafCache = new Map<string, string>();
const LEAF_CACHE_LIMIT = 100_000;

function cachedLeaf(record: LogRecord): string {
  const id = `${record.key.feed_id}|${record.key.as_of}|${record.key.revision}|${record.merkle_root}`;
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
 * Whether `declaration` holds the log entry `record`: the declaration that
 * anchored it, or a copy with other observers. An observer change copies
 * everything else, the history included.
 */
export function holdsEntry(declaration: ActiveDeclaration, record: LogRecord): boolean {
  const { history } = declaration;
  return (
    history !== null &&
    record.history !== null &&
    history.size === record.history.size &&
    history.root === record.history.root &&
    history.previous === record.history.previous &&
    declaration.merkle_root === record.merkle_root &&
    sameInstant(declaration.as_of, record.key.as_of)
  );
}

/**
 * The feed's log, each entry's `history` as its declaration has it. A log step is saved once, and
 * an observer change recorded after it replaced the declaration it names as `previous`.
 */
export async function loadFeedLog(store: Store, feedId: string): Promise<LogRecord[]> {
  const log = await store.loadLog(feedId);
  return log.map((record, i) => {
    const before = log[i - 1];
    const previous = before ? newestDeclaration(before) : null;
    return record.history && record.history.previous !== null && previous !== null
      ? { ...record, history: { ...record.history, previous } }
      : record;
  });
}

/** `state` with its log step as `log` has it: the declaration it advances, and that one's observers. */
function withHead(state: SnapshotState, log: readonly LogRecord[]): SnapshotState {
  const plan = state.log;
  const previous = plan && plan.log_index > 0 ? log[plan.log_index - 1] : undefined;
  const change = previous?.observer_changes.at(-1);
  if (!plan || !change || plan.declaration_history.previous === null) return state;
  return {
    ...state,
    log: {
      ...plan,
      declaration_history: { ...plan.declaration_history, previous: change.contract_id },
      observers: [...change.observers],
    },
  };
}

/** `state` with its log step as the feed's log has it now (see `loadFeedLog`). */
export async function withNewestHead(
  ctx: PublisherContext,
  state: SnapshotState,
): Promise<SnapshotState> {
  if (!state.log) return state;
  return withHead(state, await loadFeedLog(ctx.adapters.store, state.key.feed_id));
}

/**
 * For a snapshot whose anchor failed: `state` with the declaration to advance instead, or null when
 * the one it names was not replaced. An observer change that an earlier run submitted can land after
 * this snapshot was planned. It is recorded first, as `changeObservers` does.
 */
export async function afterObserverChange(
  ctx: PublisherContext,
  state: SnapshotState,
): Promise<SnapshotState | null> {
  const plan = state.log;
  if (plan?.action !== "advance") return null;
  const { store } = ctx.adapters;
  const log = await loadFeedLog(store, state.key.feed_id);
  const previous = log[plan.log_index - 1];
  if (!previous) return null;
  const current = await observersOf(ctx, previous, log);
  await changeObservers(ctx, previous, current.state, current.observers, null);
  const next = await withNewestHead(ctx, state);
  return next.log?.declaration_history.previous === plan.declaration_history.previous ? null : next;
}

/** Throws while another snapshot holds an entry of `log` that is not anchored yet. */
function assertNoneHeld(log: readonly LogRecord[], key: SnapshotKey): void {
  const held = log.find((r) => r.contract_id === null && !sameKey(r.key, key));
  if (held === undefined) return;
  throw new LogEntryHeldError(
    `snapshot ${describe(held.key)} holds log entry ${held.log_index} but is not anchored; finish it before ${describe(key)}`,
  );
}

/**
 * Refuses to decide a snapshot while another one may be on the ledger with its
 * reply lost. The store does not count that one's items yet, so a hold decided
 * now could repeat a release that a correction recorded before it replaced.
 */
export async function assertNoEntryHeld(ctx: PublisherContext, key: SnapshotKey): Promise<void> {
  assertNoneHeld(await ctx.adapters.store.loadLog(key.feed_id), key);
}

/** Reserves the snapshot's log position, or finds the one an interrupted run reserved. */
async function reservePosition(
  ctx: PublisherContext,
  key: SnapshotKey,
): Promise<{ log: LogRecord[]; index: number }> {
  const { store } = ctx.adapters;
  let log = await loadFeedLog(store, key.feed_id);
  let index = log.findIndex((r) => sameKey(r.key, key));
  if (index >= 0) return { log, index };
  assertNoneHeld(log, key);
  await store.appendLog(key.feed_id, log.length, [key]);
  log = await loadFeedLog(store, key.feed_id);
  index = log.findIndex((r) => sameKey(r.key, key));
  if (index < 0)
    throw new PublisherError(`log entry of ${describe(key)} missing after append`, {
      code: "store_invalid",
    });
  return { log, index };
}

/** Observers of an entry's newest declaration, and the entry's saved snapshot. */
async function observersOf(
  ctx: PublisherContext,
  record: LogRecord,
  log: readonly LogRecord[],
): Promise<{ observers: string[]; state: SnapshotState }> {
  const saved = await ctx.adapters.store.loadSnapshot(record.key);
  const state = saved && withHead(saved, log);
  if (!state?.log) {
    throw new PublisherError(`the head ${describe(record.key)} has no log step`, {
      code: "store_invalid",
    });
  }
  const change = record.observer_changes.at(-1);
  return { observers: change ? change.observers : state.log.observers, state };
}

/** One observer change: what it does, and the observers it leaves. */
interface ObserverStep {
  step: "remove" | "add";
  observers: string[];
}

/**
 * The one change that leads from the observers `before` to `after`, or null
 * when it takes none or two. The order is the one the choices give.
 */
function singleStep(before: readonly string[], after: readonly string[]): ObserverStep | null {
  const kept = before.filter((o) => after.includes(o));
  const added = after.filter((o) => !before.includes(o));
  if ((kept.length === before.length) === (added.length === 0)) return null;
  return added.length === 0
    ? { step: "remove", observers: kept }
    : { step: "add", observers: [...kept, ...added] };
}

/**
 * The active declarations that may have replaced the head without the store
 * knowing: they hold the head's entry, while the head itself is not active.
 *
 * Empty in every other state. While the head is active nothing replaced it,
 * whatever else is (a declaration made by hand). A client that lists neither
 * the head nor a copy of it says nothing (the head's package may be retired),
 * nor does one that still lists a declaration a recorded change replaced.
 */
async function unrecordedCopies(
  ctx: PublisherContext,
  record: LogRecord,
): Promise<ActiveDeclaration[]> {
  const { ledger } = ctx.adapters;
  // A host's partial client: a change is resumed only by asking for it again.
  if (typeof ledger.activeDeclarations !== "function") return [];
  const active = await ledger.activeDeclarations(record.key.feed_id);
  const head = newestDeclaration(record);
  if (active.some((d) => d.contract_id === head)) return [];
  const recorded = [record.contract_id, ...record.observer_changes.map((c) => c.contract_id)];
  return active.filter((d) => holdsEntry(d, record) && !recorded.includes(d.contract_id));
}

/**
 * Gives the head, the anchored `record` whose snapshot is `state`, the
 * configured observers (SPEC.md section 6, Observer changes): first an
 * observer change that removes the observers no longer configured, then one
 * that adds the new ones, each in its own transaction. A dropped observer
 * sees the removal and nothing after it: not who joins, and no later
 * declaration. Each change has a command id fixed by the declaration it
 * replaces and is saved to the store, so an interrupted run resumes it.
 *
 * The configured observers may have changed again since that run, so a change
 * it submitted and did not save is recorded first, as it was made, and the
 * rest goes on from it. Without that the next declaration would be planned
 * from a head that is gone. With `wanted` null, only that is done.
 * Returns the head's newest declaration and its observers.
 */
async function changeObservers(
  ctx: PublisherContext,
  record: LogRecord,
  state: SnapshotState,
  observers: string[],
  wanted: readonly string[] | null,
): Promise<{ head: string; observers: string[] }> {
  const feedId = record.key.feed_id;
  const { store, ledger } = ctx.adapters;
  let head = newestDeclaration(record) as string;
  const change = async ({ step, observers: next }: ObserverStep): Promise<void> => {
    if (!state.anchor) {
      throw new PublisherError(`the head ${describe(record.key)} has no anchor step`, {
        code: "store_invalid",
      });
    }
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
  };
  await recordInterruptedChange(await unrecordedCopies(ctx, record), head, observers, change);
  if (wanted === null) return { head, observers };
  const kept = observers.filter((o) => wanted.includes(o));
  const added = wanted.filter((o) => !kept.includes(o));
  if (kept.length < observers.length) await change({ step: "remove", observers: kept });
  if (added.length > 0) await change({ step: "add", observers: [...kept, ...added] });
  return { head, observers };
}

/**
 * Repeats the change that made one of `copies` from the head: with the
 * interrupted run's command id and arguments, so the ledger answers with the
 * declaration it holds and writes nothing. A copy made by another command is
 * refused by the ledger client, and the next one is tried: one may have been
 * made by hand beside the publisher's.
 */
async function recordInterruptedChange(
  copies: readonly ActiveDeclaration[],
  head: string,
  observers: readonly string[],
  change: (step: ObserverStep) => Promise<void>,
): Promise<void> {
  if (copies.length === 0) return;
  const failures: unknown[] = [];
  for (const copy of copies) {
    const step = singleStep(observers, copy.observers);
    if (step === null) continue;
    try {
      return await change(step);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
  throw new PublisherError(
    `declaration ${head}, the head in the store, is no longer active, and ${copies.map((c) => c.contract_id).join(", ")} holds its log entry; no observer change of this publisher made that one, or the store is an old copy`,
    { code: "ledger_conflict" },
  );
}

/**
 * The `log` step: the snapshot's position in the feed's log and how its
 * declaration enters it. A snapshot that follows the head first gives it the
 * configured observers, so the new declaration, which keeps its
 * predecessor's observers, has them.
 */
export async function planLog(ctx: PublisherContext, state: SnapshotState): Promise<LogOutput> {
  const { key } = state;
  const configured = ctx.config.observers ?? [];
  if (new Set(configured).size !== configured.length) {
    throw new PublisherError(`feed ${key.feed_id}: an observer is configured more than once`, {
      code: "config_invalid",
    });
  }
  assertPublisherIsNotObserver(ctx, configured);
  if (!state.commit) throw new PublisherError("the log step needs the commit step");
  const { log, index } = await reservePosition(ctx, key);
  const submitted = { mode: ctx.config.mode, signing_key_id: ctx.adapters.signer.keyId };
  const root = merkleRoot(leavesOf(log.slice(0, index + 1)));
  const previous = log[index - 1];
  if (!previous) {
    return {
      history: "log",
      log_index: index,
      declaration_history: { size: "1", root, previous: null },
      action: "create",
      observers: [...(ctx.config.observers ?? [])],
      ...submitted,
    };
  }
  if (previous.contract_id === null) {
    throw new LogEntryHeldError(`finish ${describe(previous.key)} before ${describe(key)}`);
  }
  const current = await observersOf(ctx, previous, log);
  const { head, observers } = await changeObservers(
    ctx,
    previous,
    current.state,
    current.observers,
    configured,
  );
  return {
    history: "log",
    log_index: index,
    declaration_history: { size: String(index + 1), root, previous: head },
    action: "advance",
    observers,
    ...submitted,
  };
}

/** The archive members of a snapshot, as of its own declaration. */
export async function archiveLogMembers(
  ctx: PublisherContext,
  state: SnapshotState,
): Promise<{
  log_index: string;
  history: DeclarationHistory;
  log_proof: LogProof;
  consistency_proof: string[] | null;
}> {
  const plan = state.log;
  if (!plan)
    throw new PublisherError(`snapshot ${describe(state.key)} has no log step`, {
      code: "store_invalid",
    });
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
    consistency_proof: previous ? consistencyProof(leaves, size - 1, size) : null,
  };
}

/**
 * After a snapshot's declaration is anchored: records the declaration it
 * advanced past, and archives the earlier declarations of its own log that
 * are still active, so the head is the feed's one active declaration. A
 * declaration created outside the log is left alone. Resumable: each archive has its own command
 * id, and a declaration already gone from the ledger is only recorded.
 */
export async function settleLog(ctx: PublisherContext, state: SnapshotState): Promise<void> {
  const plan = state.log;
  if (!plan || !state.anchor) return;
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
  const log = await ctx.adapters.store.loadLog(ctx.methodology.feed_id);
  return log.find((r) => r.contract_id === null)?.key ?? null;
}
