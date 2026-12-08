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
import { methodologyHash } from "../publisher/methodology.js";
import type { Methodology } from "../publisher/types.js";
import { seriesKey } from "../rules/engine.js";

export type FreezeTargetKind = "series" | "tag";

export interface FreezeTarget {
  kind: FreezeTargetKind;
  /** A series key (`seriesKey`) or a metric tag. */
  target: string;
}

export interface FreezeRecord extends FreezeTarget {
  feedId: string;
  version: number;
  frozen: boolean;
  reason: string;
  changedBy: string;
  /** When it was recorded, as the store renders the timestamp. */
  createdAt: string;
}

export interface FreezeChange extends FreezeTarget {
  feedId: string;
  frozen: boolean;
  reason: string;
  /** Who made the change (the operator's email). Required. */
  changedBy: string;
  /** The target's current version this change was based on (0 when never set). */
  expectedVersion: number;
}

export class FreezeConflictError extends Error {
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
    const known = methodology.metrics.map(seriesKey);
    return known.includes(target.target)
      ? []
      : [`unknown series ${target.target}; known: ${known.join(", ")}`];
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

/**
 * The job's `effectiveMethodology(asOf)`: the file plus the freezes the
 * store held at `asOf`.
 */
export function effectiveMethodologyAt(
  store: Pick<FreezeStore, "load">,
  base: Methodology,
): (asOf: Date) => Promise<Methodology> {
  return async (asOf) => effectiveMethodology(base, await store.load(base.feed_id, { asOf }));
}

/**
 * The job's `methodologyFor(sha256)`: the file plus the freezes the store
 * held at some time (none, or as each change left them), whichever hashes to
 * `sha256`; null when none does. A snapshot already decided finishes only
 * under the methodology it was decided with, whatever the freezes are now.
 */
export function methodologyWithHash(
  store: Pick<FreezeStore, "history" | "load">,
  base: Methodology,
): (sha256: string) => Promise<Methodology | null> {
  return async (sha256) => {
    if (methodologyHash(base) === sha256) return base;
    const changes = [
      ...new Set((await store.history(base.feed_id)).map((r) => Date.parse(r.createdAt))),
    ].sort((a, b) => b - a);
    for (const t of changes) {
      // `load` excludes `asOf` itself; a millisecond later includes the change at t.
      const m = effectiveMethodology(
        base,
        await store.load(base.feed_id, { asOf: new Date(t + 1) }),
      );
      if (methodologyHash(m) === sha256) return m;
    }
    return null;
  };
}

/**
 * A `FreezeStore` in memory, for tests and single-process publishers. Like a
 * database, it hands out copies: changing a returned record never changes
 * what the store holds.
 */
export class MemoryFreezeStore implements FreezeStore {
  private readonly records: FreezeRecord[] = [];

  constructor(private readonly now: () => Date = () => new Date()) {}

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
  freezes: readonly FreezeRecord[],
): Methodology {
  const active = freezes.filter((f) => f.frozen && f.feedId === base.feed_id);
  const series = new Set(active.filter((f) => f.kind === "series").map((f) => f.target));
  const tags = new Set(active.filter((f) => f.kind === "tag").map((f) => f.target));
  const metrics = base.metrics.map((m) =>
    series.has(seriesKey(m)) && !m.rule.freeze ? { ...m, rule: { ...m.rule, freeze: true } } : m,
  );
  const knownTags = new Set(base.metrics.flatMap((m) => m.tags));
  const addedTags = [...tags].filter((t) => knownTags.has(t) && !base.freeze_tags.includes(t));
  const frozenSeries = base.metrics
    .filter((m, i) => metrics[i] !== m)
    .map(seriesKey)
    .sort();
  if (frozenSeries.length === 0 && addedTags.length === 0) return base;
  const freezeTags = [...base.freeze_tags, ...addedTags].sort();
  const overlay = { series: frozenSeries, tags: [...addedTags].sort() };
  const fits = base.name.length + FREEZE_SUFFIX_LENGTH <= METHODOLOGY_NAME_MAX;
  const hashed = fits ? overlay : { base: base.name, ...overlay };
  const suffix = sha256Hex(utf8(canonicalize(hashed))).slice(0, 12);
  const prefix = fits ? base.name : base.name.slice(0, METHODOLOGY_NAME_MAX - FREEZE_SUFFIX_LENGTH);
  const parts = [
    ...overlay.series.map((s) => `series ${s}`),
    ...overlay.tags.map((t) => `every metric tagged ${t}`),
  ];
  return {
    ...base,
    name: `${prefix}.freeze-${suffix}`,
    description: `${base.description} Operator freeze on top of ${base.name}: ${parts.join(", ")}.`,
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
    if (m.rule.freeze) by.push("methodology rule");
    for (const t of m.tags) if (base.freeze_tags.includes(t)) by.push(`methodology tag ${t}`);
    for (const f of active) {
      if (f.kind === "series" && f.target === key) by.push(`operator (${f.changedBy})`);
      if (f.kind === "tag" && m.tags.includes(f.target)) {
        by.push(`operator tag ${f.target} (${f.changedBy})`);
      }
    }
    return { series: key, frozenBy: by };
  });
}
