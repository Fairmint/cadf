/**
 * In-memory reference implementations of every publisher adapter. They
 * follow each interface's contract exactly (idempotent saves that refuse a
 * different second write, a ledger idempotent by command id, an archive that
 * never overwrites) and serve as the model for persistent adapters.
 */
import { sha256Hex, toBase64, utf8 } from "../core/bytes.js";
import { canonicalize } from "../core/canonical-json.js";
import { addDays } from "../rules/dates.js";
import { seriesKey } from "../rules/engine.js";
import { isSnapshotComplete } from "./run.js";
import {
  type ArchiveWriter,
  type Clock,
  type DecideOutput,
  type DeclarationArgs,
  type DeclarationRef,
  type LedgerClient,
  type MetricValue,
  type PreviousRelease,
  type SnapshotKey,
  type SnapshotState,
  STEPS,
  type StepName,
  type StepOutputs,
  type Store,
} from "./types.js";

function snapshotId(key: SnapshotKey): string {
  return `${key.feed_id}|${key.date}|${key.revision}`;
}

function same(a: unknown, b: unknown): boolean {
  return canonicalize(a, { numbers: "allow" }) === canonicalize(b, { numbers: "allow" });
}

export class StepConflictError extends Error {
  constructor(key: SnapshotKey, step: StepName) {
    super(
      `step ${step} of ${key.feed_id} ${key.date} r${key.revision} is already saved with different content`,
    );
    this.name = "StepConflictError";
  }
}

export class MemoryStore implements Store {
  private readonly snapshots = new Map<string, SnapshotState>();

  async openSnapshot(key: SnapshotKey, supersedes: string | null): Promise<SnapshotState> {
    const id = snapshotId(key);
    const existing = this.snapshots.get(id);
    if (existing) {
      if (existing.supersedes !== supersedes) {
        throw new Error(`snapshot ${id} exists with a different supersedes`);
      }
      return structuredClone(existing);
    }
    const state: SnapshotState = { key: { ...key }, supersedes };
    this.snapshots.set(id, state);
    return structuredClone(state);
  }

  async loadSnapshot(key: SnapshotKey): Promise<SnapshotState | null> {
    const state = this.snapshots.get(snapshotId(key));
    return state ? structuredClone(state) : null;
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
    (state as Partial<StepOutputs>)[step] = structuredClone(output);
  }

  async discardCompute(key: SnapshotKey): Promise<void> {
    const state = this.snapshots.get(snapshotId(key));
    if (!state) throw new Error(`snapshot ${snapshotId(key)} is not open`);
    if (state.decide !== undefined) {
      throw new Error(`snapshot ${snapshotId(key)} is decided; its compute step is kept`);
    }
    delete state.compute;
  }

  async incompleteDates(feedId: string, from: string, through: string): Promise<string[]> {
    const out: string[] = [];
    for (let date = from; date <= through; date = addDays(date, 1)) {
      const state = this.snapshots.get(snapshotId({ feed_id: feedId, date, revision: 1 }));
      if (!isSnapshotComplete(state ?? null)) out.push(date);
    }
    return out;
  }

  /** Every snapshot of a feed, oldest date and revision first. */
  list(feedId: string): SnapshotState[] {
    return this.sorted(feedId).map((s) => structuredClone(s));
  }

  private sorted(feedId: string): SnapshotState[] {
    return [...this.snapshots.values()]
      .filter((s) => s.key.feed_id === feedId)
      .sort((a, b) =>
        a.key.date === b.key.date
          ? a.key.revision - b.key.revision
          : a.key.date < b.key.date
            ? -1
            : 1,
      );
  }

  async loadPreviousRelease(
    feedId: string,
    metricKey: string,
    beforeDate: string,
  ): Promise<PreviousRelease | null> {
    const byDate = new Map<string, { decide: DecideOutput }[]>();
    for (const s of this.sorted(feedId)) {
      if (s.key.date >= beforeDate || !s.decide) continue;
      byDate.set(s.key.date, [...(byDate.get(s.key.date) ?? []), { decide: s.decide }]);
    }
    const dates = [...byDate.entries()].sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0));
    for (const [date, revisions] of dates) {
      // Effective decision: the latest revision that decided this series.
      let found: PreviousRelease | null = null;
      for (const { decide } of revisions) {
        const decision = decide.decisions.find((d) => d.metric_key === metricKey);
        if (!decision) continue;
        if (decision.action !== "release" || decision.published_value === null) {
          found = null;
          continue;
        }
        const item = decide.items.find(
          (i) => seriesKey({ key: i.metric, dimensions: i.dimensions }) === metricKey,
        );
        if (!item) throw new Error(`release of ${metricKey} on ${date} has no item`);
        found = {
          metric_key: metricKey,
          date,
          published_value: decision.published_value,
          value_as_of: item.release.value_as_of,
          released_at: item.release.released_at,
          ...(decision.counted ? { counted: structuredClone(decision.counted) } : {}),
        };
      }
      if (found) return found;
    }
    return null;
  }

  async loadMetricValue(
    feedId: string,
    metricKey: string,
    date: string,
  ): Promise<MetricValue | null> {
    const cutoff = `${addDays(date, 1)}T00:00:00Z`;
    let found: MetricValue | null = null;
    for (const s of this.sorted(feedId)) {
      const v = s.compute?.values.find((x) => x.metric_key === metricKey && x.cutoff === cutoff);
      if (v) found = v;
    }
    return found ? structuredClone(found) : null;
  }
}

export interface MemoryDeclaration {
  command_id: string;
  args: DeclarationArgs;
  ref: DeclarationRef;
}

export interface MemoryLedgerOptions {
  /** Reported as each create's `synchronizer_id` when set; by default none is reported. */
  synchronizerId?: string;
  /** Reported as each create's `template_id` when set; by default none is reported. */
  templateId?: string;
}

/** A ledger that records declarations; idempotent by command id, with no archive. */
export class MemoryLedger implements LedgerClient {
  readonly declarations: MemoryDeclaration[] = [];
  /** Number of `createDeclaration` calls, duplicates included. */
  calls = 0;

  constructor(
    private readonly clock: Clock,
    private readonly options: MemoryLedgerOptions = {},
  ) {}

  async createDeclaration(args: DeclarationArgs, commandId: string): Promise<DeclarationRef> {
    this.calls++;
    const existing = this.declarations.find((d) => d.command_id === commandId);
    if (existing) {
      if (!same(existing.args, args)) {
        throw new Error(`command ${commandId} was already submitted with different arguments`);
      }
      return { ...existing.ref };
    }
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
    this.declarations.push({ command_id: commandId, args: structuredClone(args), ref });
    return { ...ref };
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
      if (sha256Hex(existing.body) !== digest)
        throw new Error(`archive object ${key} already exists`);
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
