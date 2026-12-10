/**
 * Adapter interfaces of the CADF publisher (the seven-step daily run) and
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
  HistoryMode,
  MetricKind,
  Network,
  PublicationMode,
  Trust,
} from "../core/types.js";

export type { Signer } from "../core/signing.js";

/* ------------------------------------------------------------------ */
/* Methodology file                                                    */
/* ------------------------------------------------------------------ */

/** Methodology file format version. */
export const METHODOLOGY_FORMAT = "0.2";

/** When a release is allowed. */
export type Schedule =
  /** Every snapshot. */
  | "daily"
  /** Only the snapshot for a quarter's last day (31 Mar, 30 Jun, 30 Sep, 31 Dec). */
  | "quarter_start";

/** One threshold step of `large_change_holdout`. */
export interface HoldoutStep {
  /** The step applies when the `threshold_by` metric's true value is at least this. */
  at_least: string;
  /** A contributor whose change exceeds this is held at its previously counted value. */
  threshold: string;
}

export interface LargeChangeHoldout {
  /**
   * Metric key whose true value at the cutoff selects the step (for example
   * the register count), or null to always use the first step.
   */
  threshold_by: string | null;
  /** Steps in ascending `at_least` order; the first step's `at_least` is `0`. */
  steps: HoldoutStep[];
  /** Contributor disclosures that exempt it from the holdout and `max_share`. */
  exempt: Disclosure[];
}

/**
 * A metric's release rule. Every part is always present so the file states
 * the whole rule; `null` or `false` turns a part off. Decimal parameters are
 * strings (no JSON numbers in CADF documents).
 */
export interface ReleaseRule {
  schedule: Schedule;
  /** Publish the value for the day this many days before the snapshot date. Unsigned integer string. */
  lag_days: string;
  /** Round the published value down to a multiple of this step, or null. */
  round_down: string | null;
  /** Keep the last published value when the new one would be lower. */
  never_decrease: boolean;
  /** Hold a contributor at its previously counted value when its change exceeds a threshold. */
  large_change_holdout: LargeChangeHoldout | null;
  /** Hold out a contributor whose counted value is above this share of the total (for example `0.3`), or null. */
  max_share: string | null;
  /** Release only when changes from at least this many distinct contributors have built up, or null. */
  min_contributors: string | null;
  /** Operator switch: hold the metric at its last released value. */
  freeze: boolean;
}

export interface MethodologyMetric {
  /** Metric key from the profile, or a DNS-prefixed extension key. */
  key: string;
  /** `point` or `flow` (SPEC.md section 3.3). For a profile key, the profile's kind. */
  kind: MetricKind;
  unit: string;
  /** Profile and version, for example `equity/0.1`. */
  profile: string;
  /** Registry key of the `MetricSource` that computes it. */
  source_key: string;
  /** Opaque parameters passed to the source, for example a dated list. */
  source_params: { [key: string]: CadfJson };
  description: string;
  dimensions: Record<string, string>;
  /** Overrides the methodology's default asset. */
  asset?: Asset;
  trust: Trust;
  aggregation: Aggregation;
  /** Free labels; `freeze_tags` at file level freezes every metric carrying one. */
  tags: string[];
  /** First date the series has data for, if later than the feed's start. Required for a flow. */
  series_start?: string;
  rule: ReleaseRule;
}

export interface Methodology {
  cadf_methodology: typeof METHODOLOGY_FORMAT;
  /** Name it is served under: `/methodology/<name>`. Never reused for different content. */
  name: string;
  feed_id: string;
  spec_version: string;
  description: string;
  /** Default asset of every item. */
  asset: Asset;
  /** Freeze every metric with any of these tags (for example `customer`). */
  freeze_tags: string[];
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
 * A flow's period `[start, end)`: both RFC 3339 UTC midnights
 * (`YYYY-MM-DDT00:00:00Z`), start before end (SPEC.md section 3.3).
 */
export interface Period {
  readonly start: string;
  readonly end: string;
}

/**
 * What the publisher asks a source for. A point is a level at the exclusive
 * `cutoff` (the start of the day after the value date). A flow is the amount
 * over `period`, start included, end excluded.
 */
export type ComputeRequest =
  | { kind: "point"; metric_key: string; cutoff: Date; params: SourceParams }
  | {
      kind: "flow";
      metric_key: string;
      period: { start: Date; end: Date };
      params: SourceParams;
    };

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
 */
export interface MetricSource {
  readonly kinds: readonly MetricKind[];
  compute(request: ComputeRequest): Promise<MetricValue>;
}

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

/** One snapshot: one feed, one UTC day, one revision (1, or 2+ for a correction). */
export interface SnapshotKey {
  feed_id: string;
  /** `YYYY-MM-DD`, the day described. */
  date: string;
  revision: number;
}

export interface ComputeOutput {
  methodology_sha256: string;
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
  /** The schedule does not allow a release in this snapshot. */
  | "not_release_day"
  /** `freeze` (or a `freeze_tags` tag) holds the metric. */
  | "frozen"
  /** No true value for the value date (before `series_start`). */
  | "no_value"
  /** A flow whose value date is not after its last released period: there is nothing new to release. */
  | "no_new_period"
  /** The rule needs per-contributor values and the source returned none: held, fail closed. */
  | "rule_input_missing"
  /** Never released: no item in this snapshot. */
  | "absent";

/** The rule engine's decision for one metric series. Restricted. */
export interface MetricDecision {
  /** Series key: the metric key, plus `:<dims>` when the metric has dimensions (`seriesKey`). */
  metric_key: string;
  action: "release" | "hold";
  /** Human-readable reason, for example `quarter_start: not a release day`. */
  reason: string;
  /** True value for the value date, or null when none was computed. */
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
  padding: { salt: string; leaf_hash: string }[];
}

/**
 * How a declaration enters the feed's log: `create` for a feed's first
 * declaration, `advance` (`CadfDeclaration_Advance`, which archives the head)
 * for every later one. `extend` is only in a plan saved by `@fairmint/cadf`
 * 0.10, which kept the head active; such a snapshot is refused at its anchor
 * step (finish it with 0.10 before upgrading).
 */
export type LogAction = "create" | "advance" | "extend";

/**
 * The snapshot's place in the feed's log, fixed before anything is submitted
 * so a resumed anchor sends exactly the same command. `keep-active`: the
 * feed keeps every declaration active and has no log.
 */
export type LogOutput =
  | { history: "keep-active" }
  | {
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
    };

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
 * (`Store.appendLog`), also for a snapshot anchored before the feed had a log.
 */
export type SnapshotState = {
  key: SnapshotKey;
  supersedes: string | null;
  log_index?: number;
} & Partial<StepOutputs>;

/**
 * A declaration that replaced the head through `CadfDeclaration_ChangeObservers`:
 * the same snapshot and history, other observers, no log entry.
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
  /** The declaration's `history` as created; null for one created without (before the log). */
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
  /** Snapshot date of the release. */
  date: string;
  published_value: string;
  value_as_of: string;
  released_at: string;
  counted?: Contribution[];
  /** A flow's released period; absent on a point. */
  period_start?: string;
  period_end?: string;
  /**
   * A flow's first released period's `period_start`, which is its
   * `series_start` (SPEC.md 4.4); absent on a point. Required on a flow: the
   * publisher refuses a methodology whose `series_start` differs from it.
   */
  first_period_start?: string;
}

/**
 * Persistence for the run. Every save is idempotent: saving the same step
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
  loadSnapshot(key: SnapshotKey): Promise<SnapshotState | null>;
  saveStep<S extends StepName>(key: SnapshotKey, step: S, output: StepOutputs[S]): Promise<void>;
  /**
   * The latest release of the series `metricKey` (see `seriesKey`) in snapshots
   * dated before `beforeDate` whose decide step is saved, each date read at its
   * effective revision (a correction's decision replaces the earlier one). A
   * saved decision never changes, so a decided revision 1 snapshot counts even
   * before it is published. A correction (revision 2 or later) counts only
   * once its anchor step is saved: a hold repeats the latest revision recorded
   * on the ledger before it (SPEC.md 4.4), and a correction decided but not
   * yet anchored, for example after a failure, is recorded after the hold.
   */
  loadPreviousRelease(
    feedId: string,
    metricKey: string,
    beforeDate: string,
  ): Promise<PreviousRelease | null>;
  /**
   * The latest snapshot date of the feed with a saved decide step (any
   * revision), or null. A new date is decided only after every earlier one:
   * the release rules read the releases before it, so deciding an older date
   * after a later one would, for a flow, overlap the later period.
   */
  latestDecidedDate(feedId: string): Promise<string | null>;
  /**
   * Drops the saved compute step of a snapshot whose decide step is not saved,
   * returning it to `open`, so it can be computed again: a correction refused
   * at its decide step, or a snapshot whose methodology changed after compute.
   * Nothing has been decided, committed or published from that compute. A
   * no-op when nothing is computed; refuses
   * (throws) once the decide step is saved.
   */
  discardCompute(key: SnapshotKey): Promise<void>;
  /**
   * Optional. The dates from `from` through `through` (inclusive, oldest
   * first) whose revision 1 snapshot is not complete: no snapshot, or one
   * neither published nor decided with no items. With it, a run reads only
   * those days instead of every day since the feed's start; implement it as
   * one indexed query.
   */
  incompleteDates?(feedId: string, from: string, through: string): Promise<string[]>;
  /** Stored true values of a metric for a date range, for rule replays and lagged metrics. */
  loadMetricValue(feedId: string, metricKey: string, date: string): Promise<MetricValue | null>;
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
  /**
   * Every snapshot of the feed whose anchor step is saved, in any order. Read
   * only when a feed starts its log, to enter its earlier snapshots into it.
   */
  anchoredSnapshots(feedId: string): Promise<SnapshotState[]>;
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
  /** Contract id of the declaration this one corrects, or null. */
  supersedes: string | null;
  /** Observer parties, resolved from configuration. */
  observers: string[];
  /** The feed's log as of this declaration; null on a feed that keeps every declaration active. */
  history: DeclarationHistory | null;
}

/** An active declaration of a feed, as the ledger holds it. */
export interface ActiveDeclaration {
  contract_id: string;
  as_of: string;
  merkle_root: string;
  observers: string[];
  history: DeclarationHistory | null;
}

/**
 * Writes declarations as the publisher party. Every write MUST be idempotent
 * by `commandId`: a second call with the same id returns the first call's
 * result and never writes twice, also after a lost reply.
 */
export interface LedgerClient {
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
   * `declaration`, with a copy whose observers are `observers`, through
   * `CadfDeclaration_ChangeObservers` (cadf-declaration 0.5.0 and later), in
   * a transaction of its own. The change either removes observers or adds
   * them.
   */
  changeObservers(
    current: string,
    declaration: DeclarationArgs,
    observers: readonly string[],
    commandId: string,
  ): Promise<DeclarationRef>;
  /** Archives a declaration. A declaration that is no longer active is left as it is. */
  archiveDeclaration(contractId: string, commandId: string): Promise<void>;
  /** Every active declaration of the feed. */
  activeDeclarations(feedId: string): Promise<ActiveDeclaration[]>;
}

/** Immutable archive (for example a versioned, object-locked bucket). */
export interface ArchiveWriter {
  /** Writes an object; must not overwrite an existing version. Returns its version id. */
  put(key: string, body: Uint8Array, contentType: string): Promise<{ versionId: string }>;
}

export interface Clock {
  now(): Date;
}

/** Static publisher configuration, resolved at run time (never hardcoded). */
export interface PublisherConfig {
  network: Network;
  mode: PublicationMode;
  /** Pad every tree to at least this many leaves with padding leaves; 0 for none. */
  padToTreeSize: number;
  /** The URL a methodology version is served at (`feedUrls(base, feedId).methodology`). */
  methodologyUrl: (name: string) => string;
  /**
   * Observer parties of the feed's declarations, resolved from configuration.
   * Default none. In a feed with a log, a change reaches the head through
   * observer changes before the next snapshot is planned (`changeObservers`).
   */
  observers?: string[];
  /** First snapshot date of the feed; `runThrough` starts here. */
  feedStart?: string;
  /**
   * `log` (default): one active declaration per feed over a log of every
   * snapshot (SPEC.md section 6, History); a feed whose declarations predate
   * the log moves into one on its next snapshot. `keep-active`: every
   * declaration stays active and none carries a history; only for a feed
   * that has no log yet.
   */
  history?: HistoryMode;
  /**
   * Serve the declaration's `template_id` and `synchronizer_id` in the archive
   * when the ledger client recorded them (SPEC 9.4). Default false: a reader on
   * `@fairmint/cadf` 0.6.0 or earlier refuses an archive that carries them, so
   * turn it on only once the feed's readers have upgraded.
   */
  serveDisclosureReference?: boolean;
}

export interface PublisherAdapters {
  sources: MetricSourceRegistry;
  store: Store;
  ledger: LedgerClient;
  signer: Signer;
  archive: ArchiveWriter;
  clock: Clock;
  /** Salt source for the commit step; defaults to the platform CSPRNG. Tests only. */
  salt?: () => string;
}
