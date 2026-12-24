/**
 * Operator freezes. Restricted.
 *
 * A freeze holds one series, or every metric carrying a tag (for example all
 * `customer` metrics), at its last released value. It is an input: the job
 * applies the active freezes on top of the methodology file with
 * `effectiveMethodology`, and the rule engine holds the frozen metrics. The
 * result is a methodology with its own name and hash, so a freeze is visible
 * in every declaration it affects and in the archived methodology.
 *
 * A freeze only ever holds. Clearing one returns the metric to the file's
 * rule; it never loosens the file (a metric the file freezes stays frozen).
 *
 * Where freezes are kept is the publisher's business (`FreezeStore`); this
 * module is the pure part every store shares, plus an in-memory store.
 */
import { sha256Hex, utf8 } from "../core/bytes.js";
import { canonicalize } from "../core/canonical-json.js";
import type { CadfErrorCode } from "../publisher/errors.js";
import { methodologyHash } from "../publisher/methodology.js";
import type { ComputeOutput, Methodology } from "../publisher/types.js";
import { findSeries, seriesKey } from "../rules/engine.js";

export type FreezeTargetKind = "series" | "tag";

/** What a freeze holds: one series, or every metric with a tag. */
export interface FreezeTarget {
  kind: FreezeTargetKind;
  /** A series, as `findSeries` reads it, or a metric tag. */
  target: string;
}

/** One version of a target's switch, as a `FreezeStore` keeps it. Restricted. */
export interface FreezeRecord extends FreezeTarget {
  feedId: string;
  version: number;
  frozen: boolean;
  reason: string;
  changedBy: string;
  /** When it was recorded, as the store renders the timestamp. */
  createdAt: string;
}

/** A change of a target's switch, as an operator asks for it. */
export interface FreezeChange extends FreezeTarget {
  feedId: string;
  frozen: boolean;
  reason: string;
  /** Who made the change (the operator's email). Required. */
  changedBy: string;
  /** The target's current version this change was based on (0 when never set). */
  expectedVersion: number;
}

/** The target changed since the version the change was based on. Read it again. */
export class FreezeConflictError extends Error {
  readonly code: CadfErrorCode = "freeze_conflict";

  constructor(target: FreezeTarget, expectedVersion: number) {
    super(
      `freeze of ${target.kind} ${target.target} changed since version ${expectedVersion}; read it again before changing it`,
    );
    this.name = "FreezeConflictError";
  }
}

/** Problems with a freeze target for this methodology (unknown series or tag). */
export function checkFreezeTarget(methodology: Methodology, target: FreezeTarget): string[] {
  if (target.kind === "series") {
    return findSeries(methodology.metrics, target.target) !== null
      ? []
      : [
          `unknown series ${target.target}; known: ${methodology.metrics.map(seriesKey).join(", ")}`,
        ];
  }
  const tags = [...new Set(methodology.metrics.flatMap((m) => m.tags))].sort();
  return tags.includes(target.target)
    ? []
    : [`no metric carries tag ${target.target}; tags: ${tags.join(", ")}`];
}

/**
 * Where a publisher keeps its freeze switches: every change is a new version
 * of its target, and nothing is ever updated in place.
 */
export interface FreezeStore {
  /**
   * Each target's current record (highest version) as it stood at `asOf`
   * (exclusive; default: now), frozen or not, sorted by kind and target.
   */
  load(feedId: string, options?: { asOf?: Date }): Promise<FreezeRecord[]>;
  /** Every version of every target, oldest first. */
  history(feedId: string): Promise<FreezeRecord[]>;
  /**
   * Records a change as the target's next version (check it with
   * `assertFreezeChange` first). Throws `FreezeConflictError` when the
   * target's current version is not `expectedVersion`.
   */
  record(change: FreezeChange): Promise<FreezeRecord>;
}

/** Refuses a change with no author, no reason or an invalid expected version. */
export function assertFreezeChange(change: FreezeChange): void {
  if (change.changedBy.trim() === "") throw new Error("changedBy is required");
  if (change.reason.trim() === "") throw new Error("a freeze change needs a reason");
  if (!Number.isInteger(change.expectedVersion) || change.expectedVersion < 0) {
    throw new Error("expectedVersion must be a non-negative integer");
  }
}

export interface EffectiveMethodologyOptions {
  /**
   * Also apply the freezes in force when the methodology is asked for, on top
   * of those in force at `asOf`. A failing source is noticed after its
   * snapshot's instant, so by default the freeze made in response never covers the stuck
   * one, and every later snapshot waits behind it. With this, a freeze covers every
   * snapshot not yet decided. Clearing one never reaches back: a freeze in force at
   * a snapshot's instant still holds that snapshot. Default false.
   */
  includeCurrent?: boolean;
}

/**
 * The job's `effectiveMethodology(asOf)`: the file plus the freezes the
 * store held at `asOf`, and, with `includeCurrent`, those it holds now.
 */
export function effectiveMethodologyAt(
  store: Pick<FreezeStore, "load">,
  base: Methodology,
  options: EffectiveMethodologyOptions = {},
): (asOf: Date) => Promise<Methodology> {
  return async (asOf) => {
    const atCutoff = await store.load(base.feed_id, { asOf });
    const current = options.includeCurrent ? await store.load(base.feed_id) : [];
    return effectiveMethodology(base, [...atCutoff, ...current]);
  };
}

/**
 * The job's `methodologyFor(sha256, frozen)`: the file plus the freezes the
 * snapshot saved (`ComputeOutput.frozen`), or else the freezes the store
 * held at some time (none, or as each change left them), or at two times
 * together (`EffectiveMethodologyOptions.includeCurrent`), whichever hashes to
 * `sha256`; null when none does. A snapshot already decided finishes only
 * under the methodology it was decided with, whatever the freezes are now.
 *
 * `earlier` lists the feed's earlier methodology files, newest first, tried
 * after `base` in the same way: a snapshot decided before a new file was deployed
 * then still finishes. Pass every file a snapshot may have been decided under
 * and not finished.
 */
export function methodologyWithHash(
  store: Pick<FreezeStore, "history" | "load">,
  base: Methodology,
  earlier: readonly Methodology[] = [],
): (sha256: string, frozen?: ComputeOutput["frozen"]) => Promise<Methodology | null> {
  const files = [base, ...earlier];
  return async (sha256, frozen) => {
    const unfrozen = files.find((m) => methodologyHash(m) === sha256);
    if (unfrozen) return unfrozen;
    if (frozen) {
      for (const file of files) {
        const m = effectiveMethodology(file, savedFreezes(file.feed_id, frozen));
        if (methodologyHash(m) === sha256) return m;
      }
    }
    const feeds = new Map<string, FreezePast>();
    for (const { feed_id: feedId } of files)
      if (!feeds.has(feedId)) feeds.set(feedId, await freezePast(store, feedId));
    // A feed can have hundreds of states, and most days were decided under one: the rest only then.
    for (const setsOf of [(past: FreezePast) => past.states, pairsOf, combinationsOf])
      for (const file of files)
        for (const freezes of setsOf(feeds.get(file.feed_id) as FreezePast)) {
          const m = effectiveMethodology(file, freezes);
          if (methodologyHash(m) === sha256) return m;
        }
    return null;
  };
}

/** What `effectiveMethodology` reads of a freeze. */
type ActiveFreeze = Pick<FreezeRecord, "feedId" | "kind" | "target" | "frozen">;

/** A snapshot's saved freezes; those of the file itself change nothing on top of it. */
function savedFreezes(
  feedId: string,
  { series, tags }: NonNullable<ComputeOutput["frozen"]>,
): ActiveFreeze[] {
  return [
    ...series.map((target) => ({ feedId, kind: "series" as const, target, frozen: true })),
    ...tags.map((target) => ({ feedId, kind: "tag" as const, target, frozen: true })),
  ];
}

/** The targets a list of records freezes, as a key. */
function frozenTargets(freezes: readonly FreezeRecord[]): string {
  const active = freezes.filter((f) => f.frozen).map((f) => `${f.kind}\u0000${f.target}`);
  return [...new Set(active)].sort().join("\u0001");
}

/** What the freezes of one feed were. */
interface FreezePast {
  /** As each change left them, newest first, each set once. */
  readonly states: readonly FreezeRecord[][];
  /** The targets ever frozen, the last one frozen first. */
  readonly frozen: readonly FreezeRecord[];
}

async function freezePast(
  store: Pick<FreezeStore, "history" | "load">,
  feedId: string,
): Promise<FreezePast> {
  const history = await store.history(feedId);
  const changes = [...new Set(history.map((r) => Date.parse(r.createdAt)))].sort((a, b) => b - a);
  const states = new Map<string, FreezeRecord[]>();
  for (const t of changes) {
    // `load` excludes `asOf` itself; a millisecond later includes the change at t.
    const freezes = await store.load(feedId, { asOf: new Date(t + 1) });
    const key = frozenTargets(freezes);
    if (!states.has(key)) states.set(key, freezes);
  }
  const frozen = new Map<string, FreezeRecord>();
  for (const r of [...history].reverse()) {
    const key = frozenTargets([r]);
    if (r.frozen && !frozen.has(key)) frozen.set(key, r);
  }
  return { states: [...states.values()], frozen: [...frozen.values()] };
}

/**
 * Every two of `states` together, each set once: the freezes of a snapshot's instant
 * and those of the run that decided it. Without those that equal one state.
 */
function* pairsOf({ states }: FreezePast): Generator<FreezeRecord[]> {
  const seen = new Set(states.map(frozenTargets));
  for (const [i, a] of states.entries())
    for (const b of states.slice(i + 1)) {
      const both = [...a, ...b];
      const key = frozenTargets(both);
      if (seen.has(key)) continue;
      seen.add(key);
      yield both;
    }
}

/** At most how many targets are tried in every combination, which makes 256 sets. */
const COMBINED_TARGETS = 8;

/**
 * Any set of the targets frozen last: a change recorded while the clock was
 * set back also changes what earlier times say, so no time may give the set a
 * snapshot was decided under. For one that saved no freezes (before version 0.16).
 */
function* combinationsOf({ frozen }: FreezePast): Generator<FreezeRecord[]> {
  const targets = frozen.slice(0, COMBINED_TARGETS);
  for (let set = 1; set < 2 ** targets.length; set++)
    yield targets.filter((_, i) => set & (1 << i));
}

/**
 * A `FreezeStore` in memory, for tests and single-process publishers. Like a
 * database, it hands out copies: changing a returned record never changes
 * what the store holds.
 */
export class MemoryFreezeStore implements FreezeStore {
  private readonly records: FreezeRecord[];

  /** `records` is an earlier store's whole `history`, for one kept in a file. */
  constructor(
    private readonly now: () => Date = () => new Date(),
    records: readonly FreezeRecord[] = [],
  ) {
    this.records = records.map(copyOf);
  }

  async load(feedId: string, options: { asOf?: Date } = {}): Promise<FreezeRecord[]> {
    const asOf = options.asOf?.getTime();
    const current = new Map<string, FreezeRecord>();
    for (const r of this.records) {
      if (r.feedId !== feedId || (asOf !== undefined && Date.parse(r.createdAt) >= asOf)) continue;
      const key = `${r.kind}\u0000${r.target}`;
      const seen = current.get(key);
      if (!seen || r.version > seen.version) current.set(key, r);
    }
    return [...current.values()]
      .map(copyOf)
      .sort((a, b) => compare(a.kind, b.kind) || compare(a.target, b.target));
  }

  async history(feedId: string): Promise<FreezeRecord[]> {
    return this.records
      .filter((r) => r.feedId === feedId)
      .map(copyOf)
      .sort(
        (a, b) =>
          Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
          compare(a.kind, b.kind) ||
          compare(a.target, b.target) ||
          a.version - b.version,
      );
  }

  async record(change: FreezeChange): Promise<FreezeRecord> {
    assertFreezeChange(change);
    const current = this.records
      .filter(
        (r) => r.feedId === change.feedId && r.kind === change.kind && r.target === change.target,
      )
      .reduce((max, r) => Math.max(max, r.version), 0);
    if (current !== change.expectedVersion) {
      throw new FreezeConflictError(change, change.expectedVersion);
    }
    const record: FreezeRecord = {
      feedId: change.feedId,
      kind: change.kind,
      target: change.target,
      version: current + 1,
      frozen: change.frozen,
      reason: change.reason.trim(),
      changedBy: change.changedBy.trim(),
      createdAt: this.now().toISOString(),
    };
    this.records.push(record);
    return copyOf(record);
  }
}

function copyOf(record: FreezeRecord): FreezeRecord {
  return { ...record };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The methodology schema's name limit, and the length of `.freeze-<12 hex>`. */
const METHODOLOGY_NAME_MAX = 128;
const FREEZE_SUFFIX_LENGTH = ".freeze-".length + 12;

/** The name of a methodology `base` with freezes on it; `hash` is 12 hex digits. */
function frozenName(base: string, hash: string): string {
  return `${base.slice(0, METHODOLOGY_NAME_MAX - FREEZE_SUFFIX_LENGTH)}.freeze-${hash}`;
}

/** True when `name` has the form of the names that freezes give the methodology `base`. */
export function isFrozenName(base: string, name: string): boolean {
  const hash = name.slice(-12);
  return /^[0-9a-f]{12}$/.test(hash) && name === frozenName(base, hash);
}

/**
 * The methodology the job runs under: the file plus the active operator
 * freezes. With no active freeze it is the file itself (same name, same
 * hash). Otherwise each frozen series gets `rule.freeze = true`, each frozen
 * tag joins `freeze_tags`, the description says so, and the name gains a
 * `.freeze-<12 hex>` suffix derived from the overlay, so the changed content
 * is never served under the file's name. A base name too long for the suffix
 * to fit the schema's 128 characters is cut to 108, and its suffix is then
 * derived from the overlay and the full base name, so names stay distinct.
 *
 * A freeze naming a series or tag the methodology no longer has is ignored
 * (it is reported by `unknownFreezeTargets`).
 */
export function effectiveMethodology(
  base: Methodology,
  freezes: readonly ActiveFreeze[],
): Methodology {
  const active = freezes.filter((f) => f.frozen && f.feedId === base.feed_id);
  const series = new Set(
    active.filter((f) => f.kind === "series").map((f) => findSeries(base.metrics, f.target)),
  );
  const tags = new Set(active.filter((f) => f.kind === "tag").map((f) => f.target));
  const metrics = base.metrics.map((m) =>
    series.has(seriesKey(m)) && !m.rule?.freeze ? { ...m, rule: { ...m.rule, freeze: true } } : m,
  );
  const baseTags = base.freeze_tags ?? [];
  const knownTags = new Set(base.metrics.flatMap((m) => m.tags ?? []));
  const addedTags = [...tags].filter((t) => knownTags.has(t) && !baseTags.includes(t));
  const frozenSeries = base.metrics
    .filter((m, i) => metrics[i] !== m)
    .map(seriesKey)
    .sort();
  if (frozenSeries.length === 0 && addedTags.length === 0) return base;
  const freezeTags = [...baseTags, ...addedTags].sort();
  const overlay = { series: frozenSeries, tags: [...addedTags].sort() };
  const fits = base.name.length + FREEZE_SUFFIX_LENGTH <= METHODOLOGY_NAME_MAX;
  const hashed = fits ? overlay : { base: base.name, ...overlay };
  const hash = sha256Hex(utf8(canonicalize(hashed))).slice(0, 12);
  const parts = [
    ...overlay.series.map((s) => `series ${s}`),
    ...overlay.tags.map((t) => `every metric tagged ${t}`),
  ];
  return {
    ...base,
    name: frozenName(base.name, hash),
    description: `${base.description ? `${base.description} ` : ""}Operator freeze on top of ${base.name}: ${parts.join(", ")}.`,
    freeze_tags: freezeTags,
    metrics,
  };
}

/** Active freezes whose target the methodology does not have (stale after a methodology change). */
export function unknownFreezeTargets(
  base: Methodology,
  freezes: readonly FreezeRecord[],
): FreezeRecord[] {
  return freezes.filter((f) => f.frozen && checkFreezeTarget(base, f).length > 0);
}

/** Whether each series is frozen, and by what: the file's rule, a file tag, or an operator freeze. */
export function freezeStatus(
  base: Methodology,
  freezes: readonly FreezeRecord[],
): { series: string; frozenBy: string[] }[] {
  const active = freezes.filter((f) => f.frozen);
  return base.metrics.map((m) => {
    const key = seriesKey(m);
    const by: string[] = [];
    if (m.rule?.freeze) by.push("methodology rule");
    for (const t of m.tags ?? [])
      if (base.freeze_tags?.includes(t)) by.push(`methodology tag ${t}`);
    for (const f of active) {
      if (f.kind === "series" && findSeries(base.metrics, f.target) === key)
        by.push(`operator (${f.changedBy})`);
      if (f.kind === "tag" && m.tags?.includes(f.target)) {
        by.push(`operator tag ${f.target} (${f.changedBy})`);
      }
    }
    return { series: key, frozenBy: by };
  });
}
