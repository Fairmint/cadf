/**
 * Adapter interfaces of the CADF publisher (the seven-step run) and
 * the methodology file that configures it.
 *
 * Which metrics a feed publishes, and their release rules, are data in a
 * versioned methodology file. Adding, removing or retuning a metric changes
 * the file only; a new kind of input needs at most a new `MetricSource`
 * registered under a new `source_key`.
 *
 * Names in the methodology types are the JSON member names of the file
 * (snake_case), so the file parses into these types with no mapping and its
 * hash is the hash of exactly what is configured.
 */
import type { CadfJson } from "../core/canonical-json.js";
import type { Signer } from "../core/signing.js";
import type {
  Aggregation,
  Asset,
  CadfItem,
  DeclarationHistory,
  HashedItem,
  Meta,
  MetricKind,
  Network,
  PublicationMode,
  Source,
} from "../core/types.js";
import type { Schedule } from "../rules/schedule.js";
import type { ProfileDefinition } from "../validate/profiles.js";

export type { Signer } from "../core/signing.js";
export type { Schedule } from "../rules/schedule.js";

/* ------------------------------------------------------------------ */
/* Methodology file                                                    */
/* ------------------------------------------------------------------ */

/** One threshold step of `large_change_holdout`. */
export interface HoldoutStep {
  /** The step applies when the `threshold_by` metric's true value is at least this. */
  at_least: string;
  /** A contributor whose change exceeds this is held at its previously counted value. */
  threshold: string;
}

/**
 * The release rule part that keeps one contributor's sudden change out of the
 * published total until a person marks it as disclosed. Points only.
 */
export interface LargeChangeHoldout {
  /**
   * Metric key whose true value selects the step (for example the number of
   * contributors). Absent: always the first step.
   */
  threshold_by?: string;
  /** Steps in ascending `at_least` order; the first step's `at_least` is `0`. */
  steps: HoldoutStep[];
  /** Contributor disclosures that exempt it from the holdout and `max_share`. Absent: none. */
  exempt?: Disclosure[];
}

/**
 * A metric's release rule (SPEC.md section 4 and RULES.md). Every part is
 * optional and an absent one is off. Decimal parameters are strings (no JSON
 * numbers in CADF documents).
 */
export interface ReleaseRule {
  /** The instants whose data may be released. Absent: every snapshot may release a new value. */
  schedule?: Schedule;
  /** Release a value only this long after the instant it describes, for example `P2D` or `PT1H`. */
  lag?: string;
  /** Round the published value down to a multiple of this step. */
  round_down?: string;
  /** Keep the last published value when the new one would be lower. */
  never_decrease?: boolean;
  /** Hold a contributor at its previously counted value when its change exceeds a threshold. */
  large_change_holdout?: LargeChangeHoldout;
  /** Hold out a contributor whose counted value is above this share of the total (for example `0.3`). */
  max_share?: string;
  /** Release only when changes from at least this many distinct contributors have built up. */
  min_contributors?: string;
  /** Operator switch: hold the metric at its last released value. */
  freeze?: boolean;
  /** Rule parts of your own, under a DNS name you control. This library publishes them and applies none. */
  [extension: `${string}/${string}`]: CadfJson;
}

/**
 * One series of the feed: a metric key with fixed dimensions, the source that
 * computes it and the rule that releases it. A metric split by a dimension
 * (one value per currency, say) is one entry per dimension value; each entry's
 * source is told which one it computes (`ComputeRequest.dimensions`).
 */
export interface MethodologyMetric {
  /** Metric key from the profile, or a DNS-prefixed extension key. */
  key: string;
  /** `point` or `flow` (SPEC.md section 3.3). For a profile key, the profile's kind. */
  kind: MetricKind;
  /** Unit of the value, for example `usd` or `count`. For a profile key, the profile's unit. */
  unit: string;
  /** Profile and version, for example `equity-aggregate/0.1`. */
  profile?: string;
  /** Registry key of the `MetricSource` that computes it. This publisher needs one; the format does not. */
  source_key?: string;
  /** Opaque parameters passed to the source, for example a dated list. */
  source_params?: { [key: string]: CadfJson };
  /** What the number is, in words. Public. */
  description: string;
  /** Dimension names and values, part of the series and of each item's id. Absent: none. */
  dimensions?: Record<string, string>;
  /** What the value is about, part of the series and of each item's id. */
  asset: Asset;
  /** What the value adds up, copied to each item. A public aggregate profile requires `publisher`. */
  aggregation?: Aggregation;
  /** Where the data comes from and its license, copied to each item. */
  source?: Source;
  /** Extension members, copied to each item (SPEC.md 3.7). */
  meta?: Meta;
  /** Free labels; `freeze_tags` at file level freezes every metric carrying one. */
  tags?: string[];
  /** The series describes nothing before this instant. This publisher needs it for a flow, whose first period starts here. */
  series_start?: string;
  /** When its value is released, and what is held back. */
  rule?: ReleaseRule;
}

/**
 * A methodology file, parsed (`parseMethodology`): the metrics of a feed and
 * their rules. Its canonical JSON is hashed, served and named by every item
 * decided under it.
 */
export interface Methodology {
  /** Name it is served under: `/methodology/<name>`. Never reused for different content. */
  name: string;
  feed_id: string;
  spec_version: string;
  description?: string;
  /** Freeze every metric with any of these tags (for example `customer`). */
  freeze_tags?: string[];
  metrics: MethodologyMetric[];
}

/* ------------------------------------------------------------------ */
/* Metric sources                                                      */
/* ------------------------------------------------------------------ */

/** A contributor's disclosure state, recorded by a person, never inferred. */
export type Disclosure = "public" | "agreed";

/**
 * One contributor's part of a metric's true value (for example one company's
 * valuation). Restricted: never published.
 */
export interface Contribution {
  /** Opaque, stable id of the contributor inside the publisher. */
  contributor_id: string;
  value: string;
  disclosure: Disclosure | null;
}

/** Hash of an input the value was computed from (SPEC.md, input manifest). */
export interface InputHash {
  /** What was read, for example `table:holdings` or `register:<id>@<version>`. */
  input: string;
  /** SHA-256, 64 lowercase hex. */
  sha256: string;
}

/** Parameters a methodology entry passes to its source (`source_params`). */
export type SourceParams = { [key: string]: CadfJson };

/**
 * A flow's period `[start, end)`: two UTC instants, start before end
 * (SPEC.md section 3.3).
 */
export interface Period {
  readonly start: string;
  readonly end: string;
}

/**
 * What a request says about the series besides its key. The publisher sets
 * `dimensions` and `asset` on every request (frozen copies of the methodology
 * entry's); `dimensions` is optional so a request built by hand stays short.
 */
export interface ComputeRequestSeries {
  /**
   * The entry's dimensions, `{}` for none. `metric_key` is the bare key, so
   * two entries that split one metric differ only here: a source bound to
   * such a metric must read this, or it computes the same total for each.
   */
  readonly dimensions?: Readonly<Record<string, string>>;
  /** The entry's asset. Two entries may name one metric of two assets. */
  readonly asset: Readonly<Asset>;
  /**
   * Aborted when the publisher no longer waits for the answer: the source
   * passed `PublisherConfig.sourceTimeoutMs`, or the run was asked to stop.
   * Pass it to a fetch or a query so the work stops too. Set only when one of
   * the two is in use.
   */
  readonly signal?: AbortSignal;
}

/**
 * What the publisher asks a source for. A point is a level at the exclusive
 * `cutoff`: everything before that instant counts, nothing at or after it. A flow is the amount
 * over `period`, start included, end excluded. The answer echoes
 * `metric_key` as given, without dimensions.
 */
export type ComputeRequest = ComputeRequestSeries &
  (
    | { kind: "point"; metric_key: string; cutoff: Date; params: SourceParams }
    | {
        kind: "flow";
        metric_key: string;
        period: { start: Date; end: Date };
        params: SourceParams;
      }
  );

/** A metric's true value: a level at a cutoff, or an amount over a period. Restricted. */
export interface MetricValue {
  metric_key: string;
  /**
   * The exclusive cutoff, RFC 3339 UTC: for a point, the instant the level
   * describes; for a flow, the end of its period.
   */
  cutoff: string;
  /** A flow's period start, RFC 3339 UTC; absent on a point. */
  period_start?: string;
  /** Decimal string. */
  value: string;
  contributions?: Contribution[];
  input_hashes: InputHash[];
  /** Source-specific cutoff marker, for example a database snapshot time or ledger offset. */
  source_cutoff?: string;
}

/**
 * Computes metric values. Registered by `source_key`; one source may serve
 * many metric keys. `kinds` lists the kinds it computes: the publisher never
 * sends it a request of another kind, and refuses a methodology that binds a
 * metric of another kind to it.
 *
 * A point value echoes the request's `cutoff`. A flow value echoes the
 * period: `period_start` is its start and `cutoff` its end. The publisher
 * refuses a value that does not.
 *
 * `null` means that the source has no value for this request yet. The metric
 * then repeats its last release, or is left out before its first, and the
 * snapshot goes on. A source that throws stops the snapshot, which is tried
 * again.
 */
export interface MetricSource {
  readonly kinds: readonly MetricKind[];
  compute(request: ComputeRequest): Promise<MetricValue | null>;
}

/** The publisher's sources by `source_key`, as the methodology names them. */
export type MetricSourceRegistry = Readonly<Record<string, MetricSource>>;

/* ------------------------------------------------------------------ */
/* Snapshot steps and their saved outputs                              */
/* ------------------------------------------------------------------ */

export const STEPS = [
  "compute",
  "decide",
  "commit",
  "log",
  "anchor",
  "sign",
  "archive",
  "publish",
] as const;
export type StepName = (typeof STEPS)[number];

/** One snapshot: one feed, one instant, one revision (1, or 2+ for a correction). */
export interface SnapshotKey {
  feed_id: string;
  /** The instant described, UTC in whole seconds: everything before it counts, nothing at or after it. */
  as_of: string;
  revision: number;
}

export interface ComputeOutput {
  methodology_sha256: string;
  /**
   * What that methodology freezes, operator freezes included: its frozen series
   * and `freeze_tags`. `methodologyWithHash` rebuilds it from them, whatever the
   * freeze store says later. Absent when it freezes nothing, and in a snapshot
   * computed before version 0.16.
   */
  frozen?: { series: string[]; tags: string[] };
  cutoff: string;
  values: MetricValue[];
}

/**
 * What the rule engine observed for a metric, for alerts and the restricted
 * report. Never published.
 */
export type DecisionOutcome =
  /** The schedule allowed a release and the metric is not frozen: `value_as_of` advanced. */
  | "released"
  /** The published number differs from the previous release (or is the first). */
  | "changed"
  /** A release kept the previous published number. */
  | "unchanged"
  /** At least one contributor was kept at its previously counted value. */
  | "held_out"
  /** `never_decrease` kept a higher previous value. */
  | "decrease_held"
  /** `min_contributors` was not met: a point's counted values did not move; a flow is held. */
  | "min_contributors_not_met"
  /** The rule allows no newer value than the last release yet. */
  | "not_due"
  /** `freeze` (or a `freeze_tags` tag) holds the metric. */
  | "frozen"
  /** A newer value is due and there is none: the source returned `null`, or it is before `series_start`. */
  | "no_value"
  /** The rule needs per-contributor values and the source returned none: held, fail closed. */
  | "rule_input_missing"
  /** Its last release states a time far ahead, which no item may repeat yet: no item in this snapshot. */
  | "release_time_ahead"
  /** A correction took the released value back and gives none. */
  | "withdrawn"
  /** Never released: no item in this snapshot. */
  | "absent";

/** The rule engine's decision for one metric series. Restricted. */
export interface MetricDecision {
  /** Series key: the metric key, plus `:<dims>` when the metric has dimensions (`seriesKey`). */
  metric_key: string;
  /** `withdraw`: a correction took the released value back and gives none. */
  action: "release" | "hold" | "withdraw";
  /** Human-readable reason, for example `no newer value is due`. */
  reason: string;
  /** The true value the decision read, or null when there was none. */
  true_value: string | null;
  /** Value of the item in this snapshot, or null when the metric is absent (never released). */
  published_value: string | null;
  /** Contributor values counted toward the published value, when the rule tracks them. */
  counted?: Contribution[];
  /** Contributors kept at their previous value, with the rule that held them. */
  held_out?: { contributor_id: string; rule: string }[];
  outcomes?: DecisionOutcome[];
  /** A flow's published period (released or repeated); absent on a point and when absent. */
  period_start?: string;
  period_end?: string;
}

export interface DecideOutput {
  decisions: MetricDecision[];
  /** Public items, hashed form (no anchor, no signature). */
  items: HashedItem[];
}

export interface CommitOutput {
  root: string;
  tree_size: number;
  /** In leaf order. `hashed_text` is the exact canonical text hashed. */
  leaves: {
    item_id: string;
    leaf_index: number;
    salt: string;
    hashed_text: string;
    leaf_hash: string;
  }[];
}

/**
 * How a declaration enters the feed's log: `create` for a feed's first
 * declaration, `advance` (`CadfDeclaration_Advance`, which archives the head)
 * for every later one.
 */
export type LogAction = "create" | "advance";

/**
 * The snapshot's place in the feed's log, fixed before anything is submitted
 * so a resumed anchor sends exactly the same command.
 */
export interface LogOutput {
  /** Always `log`: kept so a saved step says what it is. */
  history: "log";
  /** Position of the snapshot's entry in the log, 0 for the first. */
  log_index: number;
  /** The `history` the declaration is created with (its entry is the last). */
  declaration_history: DeclarationHistory;
  action: LogAction;
  /**
   * The declaration's observers: the head's, which an advance keeps
   * (observers change only through `changeObservers`), or the configured
   * ones for a feed's first declaration.
   */
  observers: string[];
  /**
   * The mode and signing key the declaration is submitted with, fixed here so
   * a resumed anchor sends the same command after either was changed in the
   * configuration. Absent on a step an earlier version saved; the configured ones
   * apply then.
   */
  mode?: PublicationMode;
  signing_key_id?: string;
}

/** A declaration as the ledger recorded it. */
export interface DeclarationRef {
  contract_id: string;
  update_id: string;
  record_time: string;
  /** Base64 created-event blob, copied out before the participant prunes. */
  created_event_blob: string;
  /**
   * The created contract's template id in package-id form, as the ledger
   * reported it. Optional: a ledger client may not report it, and a snapshot
   * anchored before it was recorded has none.
   */
  template_id?: string;
  /**
   * The synchronizer the create was committed on, as the ledger reported it.
   * Optional, as `template_id`.
   */
  synchronizer_id?: string;
}

export interface AnchorOutput extends DeclarationRef {
  command_id: string;
  mode: PublicationMode;
  /**
   * The key the declaration names (`DeclarationArgs.signing_key_id`). The sign
   * step must use this key, so a snapshot anchored under one key is never
   * resumed and signed under another.
   */
  signing_key_id: string;
}

export interface SignOutput {
  /** Completed items exactly as served. */
  items: CadfItem[];
}

export interface ArchiveOutput {
  objects: { key: string; version_id: string; sha256: string }[];
}

export interface PublishOutput {
  /**
   * When the snapshot reached the feed, RFC 3339 UTC. The feed's cursor orders
   * by it, so it never goes back: a snapshot published while the local clock
   * is behind the newest published snapshot takes that snapshot's time.
   */
  published_at: string;
}

export interface StepOutputs {
  compute: ComputeOutput;
  decide: DecideOutput;
  commit: CommitOutput;
  log: LogOutput;
  anchor: AnchorOutput;
  sign: SignOutput;
  archive: ArchiveOutput;
  publish: PublishOutput;
}

/**
 * Everything saved for a snapshot so far; a missing step has not completed.
 * `log_index` is the snapshot's position in the feed's log once it holds one
 * (`Store.appendLog`).
 */
export type SnapshotState = {
  key: SnapshotKey;
  supersedes: string | null;
  log_index?: number;
} & Partial<StepOutputs>;

/**
 * A declaration that replaced the head through
 * `CadfDeclaration_RemoveObservers` or `CadfDeclaration_AddObservers`: the
 * same snapshot and history, other observers, no log entry.
 */
export interface ObserverChange extends DeclarationRef {
  command_id: string;
  observers: string[];
}

/** One entry of a feed's log as the store holds it (`Store.loadLog`). */
export interface LogRecord {
  log_index: number;
  key: SnapshotKey;
  /** The snapshot's Merkle root (its commit step). */
  merkle_root: string;
  /** The snapshot's declaration, once anchored. */
  contract_id: string | null;
  /** The declaration's `history` as planned; null while the entry has no log step. */
  history: DeclarationHistory | null;
  /** The declarations that replaced it through observer changes, oldest first. */
  observer_changes: ObserverChange[];
  /**
   * True while its newest declaration (the last observer change, else
   * `contract_id`) is anchored and the publisher has not archived or
   * advanced past it.
   */
  active: boolean;
}

/** Last release of a metric, for the rule engine and held values. */
export interface PreviousRelease {
  metric_key: string;
  /** The snapshot that released it. */
  as_of: string;
  published_value: string;
  value_as_of: string;
  released_at: string;
  counted?: Contribution[];
  /** A flow's released period; absent on a point. */
  period_start?: string;
  period_end?: string;
}

/**
 * Persistence for the run: the saved steps of every snapshot and the feed's
 * log. Implement it over your own database to run several instances or keep
 * years of days; `MemoryStore` models it, and `storeContract`
 * (`@fairmint/cadf/testing`) lists the cases an implementation must pass.
 * Serving the feed reads it through a second interface, `PublicFeedReader`
 * (`@fairmint/cadf/server`). What it holds is restricted (true values,
 * contributors, salts), and it must be durable: the salts and release times
 * exist nowhere else, so a feed whose store is lost or restored from an old
 * copy cannot be continued.
 *
 * Every save is idempotent: saving the same step
 * again with identical content is a no-op, and with different content must
 * throw, so a resumed run can never change what an earlier attempt stored.
 *
 * Concurrency: runs of one feed must not overlap (the operator schedules them
 * one at a time or holds a lock around each run). The store must still make
 * each `saveStep` an atomic insert-if-absent followed by a compare, for
 * example one `INSERT ... ON CONFLICT DO NOTHING` and a read back, never a
 * read then an insert: two writers must not both succeed with different
 * content. The publisher also refuses to finish a snapshot whose decision and
 * compute name different methodologies, which only overlapping runs produce.
 * The feed's log has one writer: `appendLog` refuses a writer that read a log
 * another has since appended to.
 */
export interface Store {
  /** Creates the snapshot row if absent; returns its state. */
  openSnapshot(key: SnapshotKey, supersedes: string | null): Promise<SnapshotState>;
  /** Everything saved for a snapshot, or null when it was never opened. */
  loadSnapshot(key: SnapshotKey): Promise<SnapshotState | null>;
  /**
   * Saves a step's output. It must read back with the same members, ones this
   * version of your store does not know included (a later version may add one).
   */
  saveStep<S extends StepName>(key: SnapshotKey, step: S, output: StepOutputs[S]): Promise<void>;
  /**
   * The latest release of the series `metricKey` (see `seriesKey`) in snapshots
   * before `before` whose decide step is saved, each instant read at its
   * effective revision (a correction's decision replaces the earlier one). A
   * saved decision never changes, so a decided revision 1 snapshot counts even
   * before it is published. A correction (revision 2 or later) counts only
   * once its anchor step is saved: a hold repeats the latest revision recorded
   * on the ledger before it (SPEC.md 4.2), and a correction decided but not
   * yet anchored, for example after a failure, is recorded after the hold. A
   * snapshot whose effective decision is no release (a `hold`, or a
   * correction's `withdraw`) is passed over for the one before it.
   */
  loadPreviousRelease(
    feedId: string,
    metricKey: string,
    before: string,
  ): Promise<PreviousRelease | null>;
  /**
   * The latest `value_as_of` the publisher withdrew for the series, in snapshots
   * before `before`, or null: that of the item of a decision with the action
   * `withdraw`, where that is the snapshot's effective decision for the series,
   * read as in `loadPreviousRelease`. A later correction that gives the value
   * again ends the withdrawal.
   */
  latestWithdrawal(feedId: string, metricKey: string, before: string): Promise<string | null>;
  /**
   * The latest `as_of` of the feed with a saved decide step (any revision), or
   * null. A new snapshot is decided only after every earlier one, since its
   * rules read the releases before it.
   */
  latestDecided(feedId: string): Promise<string | null>;
  /**
   * Drops the saved compute step of a snapshot whose decide step is not saved,
   * returning it to `open`, so it can be computed again: a correction refused
   * at its decide step, or a snapshot computed before the methodology changed
   * or an earlier snapshot released. Nothing has been decided, committed or
   * published from that compute. A no-op when nothing is computed; refuses
   * (throws) once the decide step is saved.
   */
  discardCompute(key: SnapshotKey): Promise<void>;
  /**
   * The revision 1 snapshots opened with an `as_of` from `from` through
   * `through` (both included), oldest first. `complete` when it is published,
   * or decided with no items: nothing is left to do. A run asks on every
   * start, so make it one indexed query.
   */
  listSnapshots(
    feedId: string,
    from: string,
    through: string,
  ): Promise<{ as_of: string; complete: boolean }[]>;
  /**
   * Appends `keys` to the feed's log at positions `from`, `from + 1`, ... in
   * one atomic write. The log has one writer per feed: the append must fail
   * (throw) unless the log holds exactly `from` entries, so of two writers that
   * read the same log only the first appends, for example a transaction with a
   * unique index on (feed, log index) and on the snapshot. Appending entries
   * that are already at those positions is a no-op. Every key must name a
   * snapshot whose commit step is saved, and a snapshot holds at most one
   * position.
   */
  appendLog(feedId: string, from: number, keys: readonly SnapshotKey[]): Promise<void>;
  /**
   * The feed's log, oldest entry first. The last entry's declaration, once
   * anchored, is the head: the active declaration that commits to the log.
   */
  loadLog(feedId: string): Promise<LogRecord[]>;
  /**
   * Records that these declarations are no longer active: the publisher
   * advanced past them or archived them. An id is an entry's newest
   * declaration (`contract_id`, or its last observer change). Idempotent; ids
   * the log does not hold are ignored.
   */
  markArchived(feedId: string, contractIds: readonly string[]): Promise<void>;
  /**
   * Appends `change` to the observer changes of the log entry at `logIndex`,
   * whose newest declaration `replaced` it replaced: that declaration is no
   * longer active, the change is. Saving the same change again is a no-op;
   * the store must refuse (throw) a change of an entry whose newest
   * declaration is not `replaced`.
   */
  saveObserverChange(
    feedId: string,
    logIndex: number,
    replaced: string,
    change: ObserverChange,
  ): Promise<void>;
}

/* ------------------------------------------------------------------ */
/* Ledger, clock                                                       */
/* ------------------------------------------------------------------ */

/** Arguments of a `CadfDeclaration` create (SPEC.md, "Declaration"). */
export interface DeclarationArgs {
  feed_id: string;
  /** RFC 3339 UTC: the instant the snapshot describes. */
  as_of: string;
  spec_version: string;
  profiles: string[];
  methodology_sha256: string;
  mode: PublicationMode;
  merkle_root: string;
  /** Full mode: `<salt hex>:<canonical item>` per leaf in leaf order. Root mode: empty. */
  items: string[];
  signing_key_id: string;
  /** The snapshot revision as a decimal string: "1", or "2" or more for a correction. */
  revision: string;
  /** Contract id of the declaration this one corrects, or null. */
  supersedes: string | null;
  /** Observer parties, resolved from configuration. */
  observers: string[];
  /** The feed's log as of this declaration. */
  history: DeclarationHistory;
}

/** An active declaration of a feed, as the ledger holds it. */
export interface ActiveDeclaration {
  contract_id: string;
  as_of: string;
  merkle_root: string;
  observers: string[];
  /** Null only on a declaration of an earlier release that had none. */
  history: DeclarationHistory | null;
}

/**
 * Writes declarations as the publisher party. Every write MUST be idempotent
 * by `commandId`: a second call with the same id returns the first call's
 * result and never writes twice, also after a lost reply.
 */
export interface LedgerClient {
  /** Creates a feed's first declaration. */
  createDeclaration(args: DeclarationArgs, commandId: string): Promise<DeclarationRef>;
  /**
   * Creates `next` from the active declaration `current` through
   * `CadfDeclaration_Advance`, which archives `current` in the same
   * transaction. `next` has `current`'s observers.
   */
  advanceDeclaration(
    current: string,
    next: DeclarationArgs,
    commandId: string,
  ): Promise<DeclarationRef>;
  /**
   * Replaces the active declaration `current`, whose arguments are
   * `declaration`, with a copy whose observers are `observers`, in a
   * transaction of its own: through `CadfDeclaration_RemoveObservers` when
   * the change removes observers, `CadfDeclaration_AddObservers` when it adds
   * them. A change does one or the other, never both.
   */
  changeObservers(
    current: string,
    declaration: DeclarationArgs,
    observers: readonly string[],
    commandId: string,
  ): Promise<DeclarationRef>;
  /** Archives a declaration. A declaration that is no longer active is left as it is. */
  archiveDeclaration(contractId: string, commandId: string): Promise<void>;
  /**
   * Every active declaration of the feed, now: not from a copy that lags
   * behind the ledger. Before a new snapshot is computed it also tells the
   * publisher whether the store is behind the ledger, and before a snapshot is
   * planned whether an observer change whose reply was lost replaced the head.
   */
  activeDeclarations(feedId: string): Promise<ActiveDeclaration[]>;
  /**
   * Optional. The ledger's time now, or null when it cannot tell (for example
   * the `Date` header of a cheap read). With it the publisher refuses to
   * decide a snapshot while the local clock is more than 2 seconds ahead, since the
   * items would state a `released_at` after their declaration's record time.
   * A held item and a snapshot decided by an earlier run are compared with it
   * too, instead of with the local clock and with no tolerance
   * (`ReleaseTooEarlyError`). One-second resolution is enough, cut and never
   * rounded up. A failed call or an invalid `Date` skips the
   * first check.
   */
  now?(): Promise<Date | null>;
}

/**
 * Immutable archive (for example a versioned, object-locked bucket) of every
 * methodology version and snapshot the feed published. `archiveContract`
 * (`@fairmint/cadf/testing`) lists the cases an implementation must pass.
 */
export interface ArchiveWriter {
  /**
   * Writes an object and returns its version id. Writing the same bytes again
   * succeeds and returns the stored version (a resumed run does, and each snapshot
   * writes its methodology again). Different bytes under a key it holds are
   * refused, never written: throw `ArchiveConflictError`, or an error with
   * that `name`, so the publisher can say that a methodology name was reused.
   */
  put(key: string, body: Uint8Array, contentType: string): Promise<{ versionId: string }>;
  /**
   * Optional. Reads an object's text back, null when absent. The publisher
   * uses it only to recognize a conflict that `put` reported with an error of
   * its own.
   */
  get?(key: string): Promise<string | null>;
}

/** The local clock. It must follow NTP: see `LedgerClient.now`. */
export interface Clock {
  now(): Date;
}

/** Static publisher configuration, resolved at run time (never hardcoded). */
export interface PublisherConfig {
  network: Network;
  mode: PublicationMode;
  /** The URL a methodology version is served at (`feedUrls(base, feedId).methodology`). */
  methodologyUrl: (name: string) => string;
  /**
   * Observer parties of the feed's declarations, resolved from configuration.
   * Default none. A change reaches the head through
   * observer changes before the next snapshot is planned (`changeObservers`).
   * The publisher party is the signatory, not an observer.
   */
  observers?: string[];
  /**
   * The publisher party (the declaration's signatory). When set, a plan that
   * names it as an observer is refused before a log entry is reserved or an
   * observer change is submitted.
   */
  publisherParty?: string;
  /**
   * The snapshots `runThrough` and the feed job publish: one at `from`, then
   * one every `every`, for example `{ every: "P1D", from: "2027-01-01T00:00:00Z" }`.
   * Leave it out to choose each snapshot yourself with `runSnapshot`, for
   * example when something changed.
   */
  schedule?: Schedule;
  /**
   * How long one source may take to answer, in milliseconds. A source that
   * takes longer fails the run with `SourceTimeoutError`, its request's
   * `signal` is aborted, and the next run asks again. Absent (the default):
   * the publisher waits for as long as the source takes, so a source that
   * never answers holds the feed.
   */
  sourceTimeoutMs?: number;
  /**
   * Serve the declaration's `template_id` and `synchronizer_id` in the archive
   * when the ledger client recorded them (SPEC 9.4). Default false: turn it on
   * once the feed's readers accept these members.
   */
  serveDisclosureReference?: boolean;
  /**
   * Profiles by `<profile>/<version>`, for example `bundledProfiles()` and your
   * own (`parseProfile`). With them the publisher refuses a methodology that
   * breaks its profile's rules before it computes a snapshot under it
   * (`checkMethodologyProfiles`). They are added to the bundled profiles and
   * never replace one, since readers check against those; a profile in neither
   * is not checked. Absent (the default): a host calls
   * `checkMethodologyProfiles` itself, and only the kind and unit of a bundled
   * profile's metric are checked.
   */
  profiles?: ReadonlyMap<string, ProfileDefinition>;
}

/**
 * What a publisher supplies to run a feed. The in-memory ones (`MemoryStore`,
 * `MemoryLedger`, `MemoryArchive`) model the store, ledger and archive and are
 * enough for a test; a live feed needs durable ones.
 */
export interface PublisherAdapters {
  /** Computes the true values, by the methodology's `source_key`. */
  sources: MetricSourceRegistry;
  /** Keeps every step of every snapshot. Restricted; back it up after each run. */
  store: Store;
  /** Writes the declarations as the publisher party (`CantonDeclarationLedger`). */
  ledger: LedgerClient;
  /** Signs the items. A snapshot submitted under one key is finished with that key. */
  signer: Signer;
  /** Keeps the published documents for good. */
  archive: ArchiveWriter;
  /** Gives `released_at` and `published_at`. */
  clock: Clock;
  /** Salt source for the commit step; defaults to the platform CSPRNG. Tests only. */
  salt?: () => string;
}
