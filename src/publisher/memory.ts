/**
 * In-memory reference implementations of every publisher adapter. They
 * follow each interface's contract exactly (idempotent saves that refuse a
 * different second write, a log with one writer per feed, a ledger
 * idempotent by command id that holds every declaration to the template's
 * `ensure` and builds what `CadfDeclaration_Advance`,
 * `CadfDeclaration_AddObservers` and `CadfDeclaration_RemoveObservers` build,
 * an archive that never overwrites) and serve as the model for persistent
 * adapters.
 */
import { HASH_HEX_RE, sha256Hex, toBase64, utf8 } from "../core/bytes.js";
import { canonicalize } from "../core/canonical-json.js";
import type { DeclarationHistory, HashedItem } from "../core/types.js";
import { seriesKeyOf } from "../rules/engine.js";
import { ArchiveConflictError, type CadfErrorCode } from "./errors.js";
import { isSnapshotComplete } from "./run.js";
import {
  type ActiveDeclaration,
  type ArchiveWriter,
  type Clock,
  type DeclarationArgs,
  type DeclarationRef,
  type LedgerClient,
  type LogRecord,
  type MetricDecision,
  type ObserverChange,
  type PreviousRelease,
  type SnapshotKey,
  type SnapshotState,
  STEPS,
  type StepName,
  type StepOutputs,
  type Store,
} from "./types.js";

function snapshotId(key: SnapshotKey): string {
  return `${key.feed_id}|${key.as_of}|${key.revision}`;
}

function same(a: unknown, b: unknown): boolean {
  return canonicalize(a, { numbers: "allow" }) === canonicalize(b, { numbers: "allow" });
}

/** A saved step was saved again with different content (see `Store.saveStep`). */
export class StepConflictError extends Error {
  readonly code: CadfErrorCode = "step_conflict";

  constructor(key: SnapshotKey, step: StepName) {
    super(
      `step ${step} of ${key.feed_id} ${key.as_of} r${key.revision} is already saved with different content`,
    );
    this.name = "StepConflictError";
  }
}

/** A second writer tried to append to a feed's log (see `Store.appendLog`). */
export class LogConflictError extends Error {
  readonly code: CadfErrorCode = "log_conflict";

  constructor(feedId: string, from: number, size: number) {
    super(`log of ${feedId} has ${size} entries, not ${from}: another writer appended first`);
    this.name = "LogConflictError";
  }
}

/** Everything a `MemoryStore` holds, as JSON-safe data (`MemoryStore.export`). */
export interface MemoryStoreState {
  snapshots: SnapshotState[];
  logs: Record<string, string[]>;
  archived: string[];
  /** Per snapshot id; absent in a state saved before observer changes were kept. */
  observer_changes?: Record<string, ObserverChange[]>;
}

/** What one write leaves in the store: each member replaces what is there, `archived` adds to it. */
export interface StoreChange {
  snapshot?: SnapshotState;
  /** A feed's log: its snapshot ids in order. */
  log?: { feed_id: string; ids: string[] };
  archived?: string[];
  /** The observer changes of the log entry of the snapshot `id`. */
  observer_changes?: { id: string; changes: ObserverChange[] };
}

export class MemoryStore implements Store {
  private readonly snapshots = new Map<string, SnapshotState>();
  /** Per feed, the snapshot ids of its log in order. */
  private readonly logs = new Map<string, string[]>();
  /** The log position of each snapshot id that has one. */
  private readonly positions = new Map<string, number>();
  private readonly archived = new Set<string>();
  /** Per snapshot id, the observer changes of its log entry. */
  private readonly observerChanges = new Map<string, ObserverChange[]>();
  private writes = 0;

  /**
   * A number that grows with every write and every `restore`: what was read
   * at a version is still right while the version is the same, so a reader
   * can keep it (`MemoryFeedReader.fromStore` does).
   */
  version(): number {
    return this.writes;
  }

  /**
   * Makes one write, already checked against the store. A store that persists
   * its state overrides this to save the change first and call it once the
   * change is safe, so nothing is read here that a crash could take back; it
   * must then run its writes one at a time.
   */
  protected write(change: StoreChange): void | Promise<void> {
    this.writes++;
    const { snapshot, log, archived, observer_changes: observers } = change;
    if (snapshot) this.snapshots.set(snapshotId(snapshot.key), snapshot);
    if (log) this.setLog(log.feed_id, log.ids);
    for (const id of archived ?? []) this.archived.add(id);
    if (observers) this.observerChanges.set(observers.id, observers.changes);
  }

  private setLog(feedId: string, ids: string[]): void {
    this.logs.set(feedId, ids);
    for (const [i, id] of ids.entries()) this.positions.set(id, i);
  }

  /** The store's state, for an adapter that persists it after every write. */
  export(): MemoryStoreState {
    return structuredClone({
      snapshots: [...this.snapshots.values()],
      logs: Object.fromEntries(this.logs),
      archived: [...this.archived],
      observer_changes: Object.fromEntries(this.observerChanges),
    });
  }

  /** Replaces the store's state with one `export` returned. */
  restore(state: MemoryStoreState): void {
    this.writes++;
    this.snapshots.clear();
    this.logs.clear();
    this.positions.clear();
    this.archived.clear();
    this.observerChanges.clear();
    for (const s of state.snapshots) this.snapshots.set(snapshotId(s.key), structuredClone(s));
    for (const [feed, ids] of Object.entries(state.logs)) this.setLog(feed, [...ids]);
    for (const id of state.archived) this.archived.add(id);
    for (const [id, changes] of Object.entries(state.observer_changes ?? {}))
      this.observerChanges.set(id, structuredClone(changes));
  }

  private withLogIndex(state: SnapshotState): SnapshotState {
    const index = this.positions.get(snapshotId(state.key));
    const copy = structuredClone(state);
    if (index !== undefined) copy.log_index = index;
    return copy;
  }

  async openSnapshot(key: SnapshotKey, supersedes: string | null): Promise<SnapshotState> {
    const id = snapshotId(key);
    const existing = this.snapshots.get(id);
    if (existing) {
      if (existing.supersedes !== supersedes) {
        throw new Error(`snapshot ${id} exists with a different supersedes`);
      }
      return this.withLogIndex(existing);
    }
    const state: SnapshotState = { key: { ...key }, supersedes };
    await this.write({ snapshot: state });
    return structuredClone(state);
  }

  async loadSnapshot(key: SnapshotKey): Promise<SnapshotState | null> {
    const state = this.snapshots.get(snapshotId(key));
    return state ? this.withLogIndex(state) : null;
  }

  async saveStep<S extends StepName>(
    key: SnapshotKey,
    step: S,
    output: StepOutputs[S],
  ): Promise<void> {
    const state = this.snapshots.get(snapshotId(key));
    if (!state) throw new Error(`snapshot ${snapshotId(key)} is not open`);
    const index = STEPS.indexOf(step);
    const before = index > 0 ? STEPS[index - 1] : undefined;
    if (before && state[before] === undefined) {
      throw new Error(`step ${step} saved before ${before}`);
    }
    const existing = state[step];
    if (existing !== undefined) {
      if (!same(existing, output)) throw new StepConflictError(key, step);
      return;
    }
    await this.write({ snapshot: { ...state, [step]: structuredClone(output) } });
  }

  async discardCompute(key: SnapshotKey): Promise<void> {
    const state = this.snapshots.get(snapshotId(key));
    if (!state) throw new Error(`snapshot ${snapshotId(key)} is not open`);
    if (state.decide !== undefined) {
      throw new Error(`snapshot ${snapshotId(key)} is decided; its compute step is kept`);
    }
    if (state.compute === undefined) return;
    const { compute: _dropped, ...open } = state;
    await this.write({ snapshot: open });
  }

  async listSnapshots(
    feedId: string,
    from: string,
    through: string,
  ): Promise<{ as_of: string; complete: boolean }[]> {
    return this.sorted(feedId)
      .filter(({ key }) => key.revision === 1 && key.as_of >= from && key.as_of <= through)
      .map((s) => ({ as_of: s.key.as_of, complete: isSnapshotComplete(s) }));
  }

  /** Every snapshot of a feed, oldest first. */
  list(feedId: string): SnapshotState[] {
    return this.sorted(feedId).map((s) => this.withLogIndex(s));
  }

  async appendLog(feedId: string, from: number, keys: readonly SnapshotKey[]): Promise<void> {
    const log = this.logs.get(feedId) ?? [];
    const ids = keys.map(snapshotId);
    if (ids.length > 0 && ids.every((id, i) => log[from + i] === id)) return;
    if (log.length !== from) throw new LogConflictError(feedId, from, log.length);
    for (const [i, id] of ids.entries()) {
      const key = keys[i] as SnapshotKey;
      if (key.feed_id !== feedId) throw new Error(`snapshot ${id} is not of feed ${feedId}`);
      if (!this.snapshots.get(id)?.commit) throw new Error(`snapshot ${id} is not committed`);
      if (this.positions.has(id) || ids.indexOf(id) !== i) {
        throw new Error(`snapshot ${id} already holds a log position`);
      }
    }
    if (ids.length > 0) await this.write({ log: { feed_id: feedId, ids: [...log, ...ids] } });
  }

  async loadLog(feedId: string): Promise<LogRecord[]> {
    return (this.logs.get(feedId) ?? []).map((id, index) => {
      const state = this.snapshots.get(id) as SnapshotState;
      const contractId = state.anchor?.contract_id ?? null;
      const history: DeclarationHistory | null = state.log
        ? { ...state.log.declaration_history }
        : null;
      const changes = structuredClone(this.observerChanges.get(id) ?? []);
      const newest = changes.at(-1)?.contract_id ?? contractId;
      return {
        log_index: index,
        key: { ...state.key },
        merkle_root: (state.commit as { root: string }).root,
        contract_id: contractId,
        history,
        observer_changes: changes,
        active: newest !== null && !this.archived.has(`${feedId}|${newest}`),
      };
    });
  }

  async markArchived(feedId: string, contractIds: readonly string[]): Promise<void> {
    const archived = contractIds
      .map((id) => `${feedId}|${id}`)
      .filter((id) => !this.archived.has(id));
    if (archived.length > 0) await this.write({ archived });
  }

  async saveObserverChange(
    feedId: string,
    logIndex: number,
    replaced: string,
    change: ObserverChange,
  ): Promise<void> {
    const id = this.logs.get(feedId)?.[logIndex];
    const anchored = id ? this.snapshots.get(id)?.anchor?.contract_id : undefined;
    if (!id || !anchored) throw new Error(`log entry ${logIndex} of ${feedId} is not anchored`);
    const changes = this.observerChanges.get(id) ?? [];
    const at = changes.findIndex((c) => c.contract_id === change.contract_id);
    if (at >= 0) {
      if (!same(changes[at], change) || (changes[at - 1]?.contract_id ?? anchored) !== replaced)
        throw new Error(`observer change ${change.contract_id} is already saved differently`);
      return;
    }
    const newest = changes.at(-1)?.contract_id ?? anchored;
    if (newest !== replaced)
      throw new Error(`log entry ${logIndex} of ${feedId} is now ${newest}, not ${replaced}`);
    await this.write({
      observer_changes: { id, changes: [...changes, structuredClone(change)] },
    });
  }

  private sorted(feedId: string): SnapshotState[] {
    return [...this.snapshots.values()]
      .filter((s) => s.key.feed_id === feedId)
      .sort((a, b) =>
        a.key.as_of === b.key.as_of
          ? a.key.revision - b.key.revision
          : a.key.as_of < b.key.as_of
            ? -1
            : 1,
      );
  }

  async latestDecided(feedId: string): Promise<string | null> {
    return (
      this.sorted(feedId)
        .filter((s) => s.decide !== undefined)
        .at(-1)?.key.as_of ?? null
    );
  }

  /**
   * The effective decision for a series in each snapshot before `before`, oldest
   * first: that of the latest revision that decided it.
   */
  private effectiveDecisions(
    feedId: string,
    metricKey: string,
    before: string,
  ): { as_of: string; decision: MetricDecision; item: HashedItem | undefined }[] {
    const byAsOf = new Map<
      string,
      { as_of: string; decision: MetricDecision; item: HashedItem | undefined }
    >();
    // In order of `as_of`, then of revision.
    for (const { key, decide, anchor } of this.sorted(feedId)) {
      if (key.as_of >= before || !decide) continue;
      // A correction counts once anchored: a hold recorded after it repeats it, one before it does not.
      if (key.revision > 1 && !anchor) continue;
      const decision = decide.decisions.find((d) => d.metric_key === metricKey);
      if (!decision) continue;
      const item = decide.items.find((i) => seriesKeyOf(i) === metricKey);
      byAsOf.set(key.as_of, { as_of: key.as_of, decision, item });
    }
    return [...byAsOf.values()];
  }

  async loadPreviousRelease(
    feedId: string,
    metricKey: string,
    before: string,
  ): Promise<PreviousRelease | null> {
    const last = this.effectiveDecisions(feedId, metricKey, before)
      .filter(({ decision }) => decision.action === "release" && decision.published_value !== null)
      .at(-1);
    if (!last) return null;
    const { as_of, decision, item } = last;
    if (!item) throw new Error(`release of ${metricKey} on ${as_of} has no item`);
    return {
      metric_key: metricKey,
      as_of,
      published_value: decision.published_value as string,
      value_as_of: item.release.value_as_of,
      released_at: item.release.released_at,
      ...(decision.counted ? { counted: structuredClone(decision.counted) } : {}),
      ...(item.period_start !== undefined ? { period_start: item.period_start } : {}),
      ...(item.period_end !== undefined ? { period_end: item.period_end } : {}),
    };
  }

  async latestWithdrawal(
    feedId: string,
    metricKey: string,
    before: string,
  ): Promise<string | null> {
    const withdrawn = this.effectiveDecisions(feedId, metricKey, before).flatMap(
      ({ decision, item }) =>
        decision.action === "withdraw" && item ? [item.release.value_as_of] : [],
    );
    return withdrawn.sort().at(-1) ?? null;
  }
}

export interface MemoryDeclaration {
  commandId: string;
  args: DeclarationArgs;
  ref: DeclarationRef;
  /** False once archived: by `CadfDeclaration_Advance`, an observer change or `archiveDeclaration`. */
  active: boolean;
}

export interface MemoryLedgerOptions {
  /** Reported as each create's `synchronizer_id` when set; by default none is reported. */
  synchronizerId?: string;
  /** Reported as each create's `template_id` when set; by default none is reported. */
  templateId?: string;
  /**
   * The publisher party (the template's signatory). `DeclarationArgs` does
   * not name it, so the `ensure` clause that the publisher is not an
   * observer is checked only when this is set.
   */
  publisher?: string;
}

/** The ledger's rejection of a command on a declaration that is not active. */
export class InactiveDeclarationError extends Error {
  readonly code: CadfErrorCode = "ledger_head_inactive";

  constructor(contractId: string) {
    super(`CONTRACT_NOT_FOUND: declaration ${contractId} is not active`);
    this.name = "InactiveDeclarationError";
  }
}

/**
 * Aborts unless `next` is what `CadfDeclaration_Advance` on `current`
 * creates: the same feed and observers (the choice copies them; the
 * publisher too, which `DeclarationArgs` does not carry) and a history one
 * entry longer whose `previous` is `current`. The choice takes the log's
 * root from the snapshot and does not check it.
 */
function assertAdvances(currentId: string, current: DeclarationArgs, next: DeclarationArgs): void {
  if (next.feed_id !== current.feed_id) throw new Error("next must be for the same feed");
  if (!same(next.observers, current.observers))
    throw new Error("next must have the same observers");
  const h = next.history;
  if (h.previous !== currentId) throw new Error("next must name this declaration as previous");
  if (Number(h.size) !== Number(current.history.size) + 1)
    throw new Error("next's log must be one entry longer");
}

const POSITIVE_INT_RE = /^[1-9][0-9]*$/;

/**
 * Aborts unless the template's `ensure` accepts `args`, clause by clause.
 * `publisher` is the signatory when the ledger knows it.
 */
function ensure(args: DeclarationArgs, publisher: string | undefined): void {
  if (args.feed_id === "") throw new Error("feedId must not be empty");
  if (!HASH_HEX_RE.test(args.methodology_sha256))
    throw new Error("methodologyHash must be 64 lowercase hex characters");
  if (!HASH_HEX_RE.test(args.merkle_root))
    throw new Error("merkleRoot must be 64 lowercase hex characters");
  if ((args.mode === "root") !== (args.items.length === 0))
    throw new Error("items are empty exactly in root mode");
  if (!POSITIVE_INT_RE.test(args.revision)) throw new Error("revision must be at least 1");
  if ((args.revision === "1") !== (args.supersedes === null))
    throw new Error("revision is 1 exactly when the declaration supersedes none");
  if (new Set(args.observers).size !== args.observers.length)
    throw new Error("observers must not repeat");
  if (publisher !== undefined && args.observers.includes(publisher))
    throw new Error("the publisher must not be an observer");
  const h = args.history;
  if (!POSITIVE_INT_RE.test(h.size)) throw new Error("history.size must be at least 1");
  if (!HASH_HEX_RE.test(h.root))
    throw new Error("history.root must be 64 lowercase hex characters");
  if ((h.size === "1") !== (h.previous === null))
    throw new Error("history.previous is none exactly when the log has one entry");
}

/**
 * A ledger of declarations with an active set. Every write is idempotent by
 * command id; every declaration it creates passes the template's `ensure`,
 * and advance and observer changes check what their choices check.
 */
export class MemoryLedger implements LedgerClient {
  readonly declarations: MemoryDeclaration[] = [];
  /** Command ids of archives already done. */
  readonly archives = new Set<string>();
  /** Number of write calls (create, advance, observer change), duplicates included. */
  calls = 0;
  /** Simulates a reply lost after the ledger committed the next write. */
  loseNextReply = false;

  constructor(
    private readonly clock: Clock,
    private readonly options: MemoryLedgerOptions = {},
  ) {}

  /** The declarations that are active, in creation order. */
  active(): MemoryDeclaration[] {
    return this.declarations.filter((d) => d.active);
  }

  private replay(commandId: string, args: DeclarationArgs): DeclarationRef | null {
    const existing = this.declarations.find((d) => d.commandId === commandId);
    if (!existing) return null;
    if (!same(existing.args, args)) {
      throw new Error(`command ${commandId} was already submitted with different arguments`);
    }
    return { ...existing.ref };
  }

  private reply<T>(value: T): T {
    if (this.loseNextReply) {
      this.loseNextReply = false;
      throw new Error("socket hang up");
    }
    return value;
  }

  private create(args: DeclarationArgs, commandId: string): DeclarationRef {
    ensure(args, this.options.publisher);
    const digest = sha256Hex(utf8(`${commandId}\u0000${canonicalize(args)}`));
    const ref: DeclarationRef = {
      contract_id: `00${digest}`,
      update_id: `1220${sha256Hex(utf8(digest))}`,
      record_time: this.clock
        .now()
        .toISOString()
        .replace(/\.[0-9]{3}Z$/, "Z"),
      created_event_blob: toBase64(utf8(canonicalize(args))),
      ...(this.options.templateId ? { template_id: this.options.templateId } : {}),
      ...(this.options.synchronizerId ? { synchronizer_id: this.options.synchronizerId } : {}),
    };
    this.declarations.push({ commandId, args: structuredClone(args), ref, active: true });
    return { ...ref };
  }

  async createDeclaration(args: DeclarationArgs, commandId: string): Promise<DeclarationRef> {
    this.calls++;
    return this.replay(commandId, args) ?? this.reply(this.create(args, commandId));
  }

  async advanceDeclaration(
    current: string,
    next: DeclarationArgs,
    commandId: string,
  ): Promise<DeclarationRef> {
    this.calls++;
    const replayed = this.replay(commandId, next);
    if (replayed) return replayed;
    const from = this.declarations.find((d) => d.ref.contract_id === current && d.active);
    if (!from) throw new InactiveDeclarationError(current);
    assertAdvances(current, from.args, next);
    // create() checks ensure and only then records the successor. Deactivate the head after that
    // succeeds, so a rejection leaves the head active.
    const created = this.create(next, commandId);
    from.active = false;
    return this.reply(created);
  }

  async changeObservers(
    current: string,
    declaration: DeclarationArgs,
    observers: readonly string[],
    commandId: string,
  ): Promise<DeclarationRef> {
    this.calls++;
    const replayed = this.replay(commandId, { ...declaration, observers: [...observers] });
    if (replayed) return replayed;
    const from = this.declarations.find((d) => d.ref.contract_id === current && d.active);
    if (!from) throw new InactiveDeclarationError(current);
    const before = from.args.observers;
    const removed = before.filter((o) => !observers.includes(o));
    const added = observers.filter((o) => !before.includes(o));
    if ((removed.length === 0) === (added.length === 0))
      throw new Error("an observer change either removes observers or adds them");
    // The order CadfDeclaration_RemoveObservers and CadfDeclaration_AddObservers give.
    const next =
      removed.length > 0 ? before.filter((o) => !removed.includes(o)) : [...before, ...added];
    if (!same(next, observers)) throw new Error(`the change gives observers in the order ${next}`);
    const created = this.create({ ...from.args, observers: next }, commandId);
    from.active = false;
    return this.reply(created);
  }

  async archiveDeclaration(contractId: string, commandId: string): Promise<void> {
    if (this.archives.has(commandId)) return;
    const target = this.declarations.find((d) => d.ref.contract_id === contractId && d.active);
    if (!target) return;
    target.active = false;
    this.archives.add(commandId);
    this.reply(undefined);
  }

  async activeDeclarations(feedId: string): Promise<ActiveDeclaration[]> {
    return this.active()
      .filter((d) => d.args.feed_id === feedId)
      .map((d) => ({
        contract_id: d.ref.contract_id,
        as_of: d.args.as_of,
        merkle_root: d.args.merkle_root,
        observers: [...d.args.observers],
        history: d.args.history ? { ...d.args.history } : null,
      }));
  }
}

/** A versioned archive that never replaces an object: identical bytes return the stored version. */
export class MemoryArchive implements ArchiveWriter {
  readonly objects = new Map<
    string,
    { body: Uint8Array; contentType: string; versionId: string }
  >();

  async put(key: string, body: Uint8Array, contentType: string): Promise<{ versionId: string }> {
    const existing = this.objects.get(key);
    const digest = sha256Hex(body);
    if (existing) {
      if (sha256Hex(existing.body) !== digest) throw new ArchiveConflictError(key);
      return { versionId: existing.versionId };
    }
    const versionId = digest.slice(0, 32);
    this.objects.set(key, { body: new Uint8Array(body), contentType, versionId });
    return { versionId };
  }

  text(key: string): string | undefined {
    const o = this.objects.get(key);
    return o ? new TextDecoder().decode(o.body) : undefined;
  }
}

/** A clock that only moves when told to. */
export class ManualClock implements Clock {
  private current: Date;
  constructor(start: Date | string) {
    this.current = new Date(start);
  }
  now(): Date {
    return new Date(this.current);
  }
  set(to: Date | string): void {
    this.current = new Date(to);
  }
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}
