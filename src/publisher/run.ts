/**
 * The CADF publisher: the steps of a snapshot (compute, decide, commit, log,
 * anchor, sign, archive, publish) over the adapter interfaces.
 *
 * Each step saves its output through the `Store` before the next begins, and
 * every step reads its inputs from what was saved, so a rerun resumes where
 * the last attempt stopped and never recomputes a saved result, except a
 * compute step that nothing was decided from and that no longer holds
 * (`Store.discardCompute`). The sign step uses the key the anchor step
 * recorded, so a snapshot is never re-keyed on resume. The ledger command id
 * is derived from feed, `as_of` and revision, so a retried anchor cannot create a
 * second declaration. The `log` step first gives the head the configured
 * observers (observer changes, each its own ledger command), then fixes the
 * snapshot's log position and the head it advances before the anchor submits
 * anything (see `log.ts`).
 *
 * Nothing here names a metric: the methodology lists the metrics and their
 * rules, and each metric's `source_key` selects a registered `MetricSource`.
 */
import { randomSaltHex, sha256Hex, utf8 } from "../core/bytes.js";
import { canonicalize } from "../core/canonical-json.js";
import {
  type Commitment,
  commitItems,
  fullModeEntry,
  makeItemId,
  signItem,
  stampAnchor,
  verifyItemSignature,
} from "../core/item.js";
import { inclusionPath, merkleRoot } from "../core/merkle.js";
import {
  type ArchiveSnapshot,
  type CadfItem,
  type HashedItem,
  TIMESTAMP_RE,
} from "../core/types.js";
import { isoSeconds } from "../internal/time.js";
import {
  type DecisionReport,
  decideMetric,
  decisionReport,
  findSeries,
  flowPeriod,
  isFrozen,
  previewNextRelease,
  type ReleasePreview,
  ruleOf,
  seriesKey,
  seriesKeyOf,
  suppressionString,
} from "../rules/engine.js";
import { addSeconds, isInstant, nextReleaseAt, valueInstant } from "../rules/schedule.js";
import {
  attachErrorContext,
  errorContext,
  PublisherError,
  ReleaseTooEarlyError,
  SignatureInvalidError,
  type SnapshotWarning,
  StoreBehindLedgerError,
} from "./errors.js";
import {
  archiveMethodology,
  assertClockNotAhead,
  assertEarlierLogged,
  assertItemsReadable,
  assertMethodologyReadable,
  assertRunning,
  assertSeriesKept,
  assertStoreNotBehind,
  publicationTime,
  releasedAfterRecord,
  snapshotsToFinish,
} from "./guards.js";
import {
  afterObserverChange,
  archiveLogMembers,
  assertNoEntryHeld,
  planLog,
  settleLog,
  withNewestHead,
} from "./log.js";
import { archiveMethodologyKey, declarationCommandId, methodologyHash } from "./methodology.js";
import {
  assertAnchorable,
  assertHoldsReleased,
  assertReleasedLater,
  type HeldItem,
  releaseAheadWarning,
  releaseTime,
} from "./release-times.js";
import { askSource, sourceTimeout, type Wanted } from "./source-call.js";
import type {
  AnchorOutput,
  ArchiveOutput,
  CommitOutput,
  ComputeOutput,
  ComputeRequest,
  DecideOutput,
  DeclarationArgs,
  Methodology,
  MethodologyMetric,
  MetricDecision,
  MetricSourceRegistry,
  MetricValue,
  PublisherAdapters,
  PublisherConfig,
  SignOutput,
  SnapshotKey,
  SnapshotState,
  StepName,
  StepOutputs,
} from "./types.js";

/** Everything a run of one feed needs. Build one per methodology version; the rest stays the same. */
export interface PublisherContext {
  /** The methodology to decide under, operator freezes applied (`effectiveMethodology`). */
  methodology: Methodology;
  config: PublisherConfig;
  adapters: PublisherAdapters;
  /**
   * Stops the run when aborted: it is read before each step, and a source being
   * waited for is abandoned. A step that writes to the ledger is always waited
   * for. The run then throws `RunStoppedError`; the next one resumes where it
   * stopped.
   */
  signal?: AbortSignal;
}

/**
 * What a run of one snapshot did: `published` it, all of it or what an earlier
 * run left; found nothing to release in it (`empty`); or did nothing, since it
 * was complete already (`exists`): what changed since is not in it.
 */
export type SnapshotStatus = "published" | "empty" | "exists";

/** The result of a run of one snapshot. */
export interface SnapshotResult {
  key: SnapshotKey;
  status: SnapshotStatus;
  state: SnapshotState;
  /** Problems the run found and published all the same; absent when there are none. */
  warnings?: SnapshotWarning[];
}

function metricsOf(methodology: Methodology, only?: ReadonlySet<string>): MethodologyMetric[] {
  return methodology.metrics.filter((m) => !only || only.has(seriesKey(m)));
}

/**
 * What is wrong with a source registry for a methodology: a `source_key` with
 * no source, or a metric whose kind its source does not compute. Empty when
 * every metric can be computed.
 */
export function checkSources(methodology: Methodology, sources: MetricSourceRegistry): string[] {
  const problems: string[] = [];
  for (const metric of methodology.metrics) {
    if (metric.source_key === undefined) {
      problems.push(`${seriesKey(metric)} names no source_key`);
      continue;
    }
    const source = sources[metric.source_key];
    if (!source) {
      problems.push(`no metric source registered for ${metric.source_key}`);
    } else if (!Array.isArray(source.kinds) || !source.kinds.includes(metric.kind)) {
      problems.push(
        `${seriesKey(metric)} is a ${metric.kind}, and source ${metric.source_key} computes ${Array.isArray(source.kinds) && source.kinds.length > 0 ? source.kinds.join(" and ") : "no kind"}`,
      );
    }
  }
  return [...new Set(problems)];
}

/* ------------------------------------------------------------------ */
/* Steps                                                               */
/* ------------------------------------------------------------------ */

/**
 * Series whose true value must be computed even when frozen: the
 * `threshold_by` series of a metric that is not frozen, whose decision reads it.
 */
function thresholdInputs(m: Methodology): Set<string> {
  const out = new Set<string>();
  for (const metric of m.metrics) {
    const by = ruleOf(metric).large_change_holdout?.threshold_by;
    if (by !== undefined && !isFrozen(m, metric)) out.add(by);
  }
  return out;
}

/** The effective item of a series in the earlier revisions of a snapshot, and what decided it. */
interface EarlierItem {
  item: HashedItem;
  /** Whether the snapshot released the value, also when a correction withdrew it since. */
  released: boolean;
}

/** For a correction: each series' effective item in the revisions of `key.as_of` before `key.revision`. */
async function earlierItems(
  ctx: PublisherContext,
  key: SnapshotKey,
): Promise<Map<string, EarlierItem>> {
  const out = new Map<string, EarlierItem>();
  for (let rev = 1; rev < key.revision; rev++) {
    const state = await ctx.adapters.store.loadSnapshot({ ...key, revision: rev });
    for (const item of state?.decide?.items ?? []) {
      const series = seriesKeyOf(item);
      const decision = state?.decide?.decisions.find((d) => d.metric_key === series);
      out.set(series, { item, released: decision !== undefined && decision.action !== "hold" });
    }
  }
  return out;
}

/**
 * What to compute for `metric` in this snapshot, or null for nothing: frozen,
 * no newer value due, or before `series_start`. A correction of a released
 * item asks again for the same; one of an item that was held, or of a metric
 * that was left out, asks for what was missing (SPEC.md 8).
 * `needed`: only another metric's rule reads the value, due or not.
 */
async function wantedValue(
  ctx: PublisherContext,
  key: SnapshotKey,
  metric: MethodologyMetric,
  earlier: ReadonlyMap<string, EarlierItem> | null,
  needed: boolean,
): Promise<Wanted | null> {
  const series = seriesKey(metric);
  const due = valueInstant(ruleOf(metric), key.as_of);
  const latest: Wanted | null =
    due === null || (metric.series_start !== undefined && due < metric.series_start)
      ? null
      : { cutoff: due };
  const frozen = isFrozen(ctx.methodology, metric);
  if (metric.kind === "point" && needed) return latest;
  if (frozen) return null;
  const replaced = earlier?.get(series);
  if (replaced?.released) {
    const { release, period_start } = replaced.item;
    return {
      cutoff: release.value_as_of,
      ...(period_start === undefined ? {} : { period_start }),
      exact: true,
    };
  }
  const { store } = ctx.adapters;
  const previous = await store.loadPreviousRelease(key.feed_id, series, key.as_of);
  const withdrawn = await store.latestWithdrawal(key.feed_id, series, key.as_of);
  if (metric.kind === "point") {
    const settled = [previous?.value_as_of, withdrawn].some((at) => at && due && due <= at);
    return settled ? null : latest;
  }
  if (metric.series_start === undefined)
    throw new PublisherError(`${series} is a flow and has no series_start`, {
      code: "methodology_invalid",
    });
  const period = flowPeriod(metric, key.as_of, previous, withdrawn);
  return period && { cutoff: period.end, period_start: period.start };
}

/**
 * Whether each saved value is still what this snapshot would release. It is
 * not when an earlier snapshot released after the compute step.
 */
async function valuesStand(
  ctx: PublisherContext,
  key: SnapshotKey,
  compute: ComputeOutput,
): Promise<boolean> {
  const saved = new Map(compute.values.map((v) => [v.metric_key, v]));
  for (const metric of ctx.methodology.metrics) {
    const value = saved.get(seriesKey(metric));
    if (metric.kind !== "flow" || value === undefined) continue;
    const wanted = await wantedValue(ctx, key, metric, null, false);
    // A source may have answered for a part of the period.
    if (!wanted || (value.period_start ?? "") < (wanted.period_start ?? "")) return false;
    if (value.cutoff > wanted.cutoff) return false;
  }
  return true;
}

/**
 * Computes the true value of every metric that may release one: a point's
 * level at the instant its rule allows, a flow's amount over its new period.
 * A metric that is frozen, or whose rule allows nothing newer, is held
 * whatever its value, so its source is not asked, unless another metric's
 * holdout reads it (`threshold_by`, always a point). A source that answers
 * `null` leaves its metric without a value: it is held, and the others go on.
 * `preview` asks for every point's level at `as_of` instead, due or not; with
 * `only`, no other series is computed.
 */
async function stepCompute(
  ctx: PublisherContext,
  key: SnapshotKey,
  options: {
    preview?: boolean;
    only?: ReadonlySet<string> | undefined;
    withdraws?: boolean;
  } = {},
): Promise<ComputeOutput> {
  const { methodology: m, adapters } = ctx;
  const problems = options.withdraws ? [] : checkSources(m, adapters.sources);
  if (problems.length > 0) {
    throw new PublisherError(problems.join("; "), { code: "source_not_registered" });
  }
  const wait = { timeoutMs: sourceTimeout(ctx.config), signal: ctx.signal };
  const needed = thresholdInputs(m);
  const earlier = key.revision > 1 ? await earlierItems(ctx, key) : null;
  const values: MetricValue[] = [];
  for (const metric of options.withdraws ? [] : m.metrics) {
    const series = seriesKey(metric);
    if (options.preview && metric.kind === "flow") continue;
    const corrected = options.only?.has(series) ?? false;
    if (options.only && !corrected && !needed.has(metric.key)) continue;
    const wanted = options.preview
      ? { cutoff: key.as_of }
      : await wantedValue(ctx, key, metric, earlier, needed.has(metric.key) && !corrected);
    if (!wanted) continue;
    const about = {
      dimensions: Object.freeze({ ...metric.dimensions }),
      asset: Object.freeze({ ...metric.asset }),
      params: metric.source_params ?? {},
      metric_key: metric.key,
    };
    const end = new Date(wanted.cutoff);
    const request: ComputeRequest =
      wanted.period_start === undefined
        ? { kind: "point", cutoff: end, ...about }
        : { kind: "flow", period: { start: new Date(wanted.period_start), end }, ...about };
    // checkSources found every source above.
    const source = adapters.sources[metric.source_key ?? ""] as MetricSourceRegistry[string];
    const value = await askSource(source, metric, request, wanted, wait);
    if (value === null) continue;
    values.push({ ...value, metric_key: series });
  }
  const frozen = {
    series: m.metrics.filter((metric) => ruleOf(metric).freeze).map(seriesKey),
    tags: [...(m.freeze_tags ?? [])],
  };
  return {
    methodology_sha256: methodologyHash(m),
    ...(frozen.series.length + frozen.tags.length > 0 ? { frozen } : {}),
    cutoff: key.as_of,
    values,
  };
}

/**
 * The true value of the metric's `threshold_by`, a metric key that one series
 * alone has (`holdoutErrors`), or null when the source had none for the instant
 * asked for: `asOf`'s, or `asOf` itself for a `preview`. An older level could
 * choose a looser threshold than today's, so it is not used.
 */
function thresholdValue(
  m: Methodology,
  metric: MethodologyMetric,
  values: ReadonlyMap<string, MetricValue>,
  asOf: string,
  preview = false,
): string | null {
  const by = ruleOf(metric).large_change_holdout?.threshold_by;
  const entry = by === undefined ? undefined : m.metrics.find((x) => x.key === by);
  const value = entry && values.get(seriesKey(entry));
  if (!value) return null;
  return value.cutoff === (preview ? asOf : valueInstant(ruleOf(entry), asOf)) ? value.value : null;
}

/**
 * Refuses to release in a past snapshot what a later one released already: a
 * point's level at that instant, or at an earlier one, or all or a part of a
 * flow's period, whose amount would count twice.
 */
async function assertNotReleasedSince(
  ctx: PublisherContext,
  series: string,
  { feed_id: feedId, as_of: asOf, period_end: end, release }: HashedItem,
): Promise<void> {
  const { store } = ctx.adapters;
  const latest = await store.latestDecided(feedId);
  let before = latest === null ? null : addSeconds(latest, 1);
  while (before !== null) {
    const later = await store.loadPreviousRelease(feedId, series, before);
    if (!later || later.as_of <= asOf) return;
    const covered =
      end === undefined
        ? later.value_as_of <= release.value_as_of
        : (later.period_start ?? "") < end;
    if (covered) {
      const what = later.period_start
        ? `${later.period_start}/${later.period_end}, which covers a part of it`
        : `the value as of ${later.value_as_of}, not after ${release.value_as_of}`;
      throw new PublisherError(
        `correction of ${series}: the snapshot of ${later.as_of} already released ${what}; correct that one`,
        { code: "correction_refused" },
      );
    }
    before = later.as_of;
  }
}

/** An item of `metric` in the snapshot `key`: `stated` on top of what its methodology entry says. */
function itemOf(
  ctx: PublisherContext,
  key: SnapshotKey,
  metric: MethodologyMetric,
  methodologySha256: string,
  stated: Pick<
    HashedItem,
    "value" | "withdrawn" | "period_start" | "period_end" | "release" | "privacy" | "replaces"
  >,
): HashedItem {
  const { methodology: m, config } = ctx;
  return {
    item_id: makeItemId({
      feedId: m.feed_id,
      metric: metric.key,
      asset: metric.asset,
      dimensions: metric.dimensions ?? {},
      asOf: key.as_of,
      revision: key.revision,
    }),
    feed_id: m.feed_id,
    ...(metric.profile === undefined ? {} : { profile: metric.profile }),
    asset: { ...metric.asset },
    metric: metric.key,
    unit: metric.unit,
    as_of: key.as_of,
    dimensions: { ...metric.dimensions },
    ...stated,
    evidence: {
      methodology: config.methodologyUrl(m.name),
      methodology_sha256: methodologySha256,
    },
    ...(metric.source ? { source: { ...metric.source } } : {}),
    ...(metric.meta ? { meta: { ...metric.meta } } : {}),
  };
}

/** A refusal of `runCorrection` for one series; null when its value can be withdrawn. */
function withdrawalProblem(series: string, earlier: EarlierItem | undefined): string | null {
  if (!earlier) return `withdrawal of ${series}: the snapshot has no item of it`;
  if (earlier.item.withdrawn) return `withdrawal of ${series}: its value is withdrawn already`;
  return earlier.released
    ? null
    : `withdrawal of ${series}: its item repeats an earlier release; correct the snapshot that released it`;
}

/**
 * The decide step of a withdrawal: for each series of `only`, an item that
 * takes back the value this snapshot released, with its `value_as_of` and
 * period, and gives none (SPEC.md 8). No source and no rule has a say.
 */
async function stepWithdraw(
  ctx: PublisherContext,
  key: SnapshotKey,
  compute: ComputeOutput,
  releasedAt: string,
  only: ReadonlySet<string>,
): Promise<DecideOutput> {
  const earlier = await earlierItems(ctx, key);
  const decisions: MetricDecision[] = [];
  const items: HashedItem[] = [];
  for (const metric of metricsOf(ctx.methodology, only)) {
    const series = seriesKey(metric);
    const replaced = earlier.get(series);
    const problem = withdrawalProblem(series, replaced);
    if (!replaced || problem !== null)
      throw new PublisherError(problem ?? "", { code: "correction_refused" });
    const { item: was } = replaced;
    await assertReleasedLater(ctx.adapters.store, [was], releasedAt);
    const { period_start, period_end } = was;
    const period =
      period_start !== undefined && period_end !== undefined ? { period_start, period_end } : {};
    items.push(
      itemOf(ctx, key, metric, compute.methodology_sha256, {
        withdrawn: true,
        ...period,
        release: { value_as_of: was.release.value_as_of, released_at: releasedAt },
        // As every item of the metric has it: its profile may require the block.
        privacy: {
          ...(metric.aggregation === undefined ? {} : { aggregation: metric.aggregation }),
          suppression: suppressionString(metric.rule ?? {}, isFrozen(ctx.methodology, metric)),
        },
        replaces: was.item_id,
      }),
    );
    decisions.push({
      metric_key: series,
      action: "withdraw",
      reason: `the value of ${was.release.value_as_of} is withdrawn`,
      true_value: null,
      published_value: null,
      outcomes: ["withdrawn"],
      ...period,
    });
  }
  assertItemsReadable(ctx.methodology, items);
  return { decisions, items };
}

async function stepDecide(
  ctx: PublisherContext,
  key: SnapshotKey,
  compute: ComputeOutput,
  releasedAt: string,
  only?: ReadonlySet<string>,
): Promise<DecideOutput> {
  const { methodology: m, adapters } = ctx;
  const hash = compute.methodology_sha256;
  const byKey = new Map(compute.values.map((v) => [v.metric_key, v]));
  const replaces = key.revision > 1 ? await earlierItems(ctx, key) : new Map<string, EarlierItem>();
  const decisions: MetricDecision[] = [];
  const items: HashedItem[] = [];
  const held: HeldItem[] = [];
  for (const metric of metricsOf(m, only)) {
    const series = seriesKey(metric);
    const previous = await adapters.store.loadPreviousRelease(key.feed_id, series, key.as_of);
    const result = decideMetric({
      metric,
      frozen: isFrozen(m, metric),
      asOf: key.as_of,
      value: byKey.get(series) ?? null,
      thresholdByValue: thresholdValue(m, metric, byKey, key.as_of),
      previous,
      withdrawnThrough: await adapters.store.latestWithdrawal(key.feed_id, series, key.as_of),
      releasedAt,
    });
    decisions.push(result.decision);
    if (key.revision > 1 && result.decision.action !== "release") {
      // A held value is the previous release: publishing it as this snapshot's
      // correction would revert it to older data.
      throw new PublisherError(
        `correction of ${series}: the rule holds it (${result.decision.reason}); nothing to correct`,
        { code: "correction_refused" },
      );
    }
    if (!result.release || result.decision.published_value === null) continue;
    if (previous && result.decision.action === "hold") held.push({ series, previous });
    const { period_start, period_end } = result.decision;
    const item = itemOf(ctx, key, metric, hash, {
      value: result.decision.published_value,
      ...(period_start !== undefined && period_end !== undefined
        ? { period_start, period_end }
        : {}),
      release: result.release,
      privacy: {
        ...(metric.aggregation === undefined ? {} : { aggregation: metric.aggregation }),
        suppression: result.suppression,
      },
    });
    if (key.revision > 1) {
      const replaced = replaces.get(series);
      const was = replaced?.item;
      // Also when the methodology changed since: another lag, or a flow that became a point.
      if (
        replaced?.released &&
        (was?.release.value_as_of !== item.release.value_as_of ||
          was.period_start !== item.period_start)
      ) {
        throw new PublisherError(
          `correction of ${series}: a correction keeps the value_as_of and the period its item released`,
          { code: "correction_refused" },
        );
      }
      if (!replaced?.released || was?.withdrawn) await assertNotReleasedSince(ctx, series, item);
      if (was) {
        await assertReleasedLater(adapters.store, [was], releasedAt);
        item.replaces = was.item_id;
      }
    }
    items.push(item);
  }
  if (key.revision > 1 && items.length === 0) {
    throw new PublisherError("a correction must correct at least one item", {
      code: "correction_refused",
    });
  }
  const leftOut = await assertHoldsReleased(ctx, held);
  const kept = items.filter((item) => !leftOut.has(seriesKeyOf(item)));
  assertItemsReadable(m, kept);
  return {
    decisions: decisions.map((d) =>
      leftOut.has(d.metric_key)
        ? {
            ...d,
            published_value: null,
            outcomes: [...(d.outcomes ?? []), "release_time_ahead" as const],
          }
        : d,
    ),
    items: kept,
  };
}

function stepCommit(ctx: PublisherContext, decide: DecideOutput): CommitOutput {
  const salt = ctx.adapters.salt ?? randomSaltHex;
  const entries = decide.items.map((item) => ({ item, salt: salt() }));
  const commitment = commitItems(entries);
  return {
    root: commitment.root,
    tree_size: commitment.tree_size,
    leaves: commitment.leaves.map(({ inclusion_path: _p, ...leaf }) => leaf),
  };
}

/** Rebuilds the commitment (with inclusion paths) from the saved commit step. */
function savedCommitment(commit: CommitOutput): Commitment {
  const all = commit.leaves.map((l) => l.leaf_hash);
  if (all.length !== commit.tree_size || merkleRoot(all) !== commit.root) {
    throw new PublisherError("saved commitment does not match its root", { code: "store_invalid" });
  }
  return {
    root: commit.root,
    tree_size: commit.tree_size,
    leaves: commit.leaves.map((l) => ({ ...l, inclusion_path: inclusionPath(all, l.leaf_index) })),
  };
}

/**
 * The declaration a snapshot creates, from its saved steps: in the mode and
 * under the key its anchor step recorded, or, before that, its log step, so a
 * resumed anchor sends what the interrupted one did.
 */
export function declarationArgs(ctx: PublisherContext, state: SnapshotState): DeclarationArgs {
  const { decide, commit, compute } = state;
  if (!decide || !commit || !compute)
    throw new PublisherError("declaration needs decide and commit");
  const plan = state.log;
  if (!plan) throw new PublisherError("declaration needs the log step");
  const mode = state.anchor?.mode ?? plan.mode ?? ctx.config.mode;
  return {
    feed_id: state.key.feed_id,
    as_of: state.key.as_of,
    spec_version: ctx.methodology.spec_version,
    profiles: [...new Set(decide.items.flatMap((i) => i.profile ?? []))].sort(),
    methodology_sha256: compute.methodology_sha256,
    mode,
    merkle_root: commit.root,
    items: mode === "full" ? commit.leaves.map((l) => fullModeEntry(l.salt, l.hashed_text)) : [],
    signing_key_id:
      state.anchor?.signing_key_id ?? plan.signing_key_id ?? ctx.adapters.signer.keyId,
    revision: String(state.key.revision),
    supersedes: state.supersedes,
    observers: [...plan.observers],
    history: { ...plan.declaration_history },
  };
}

async function stepAnchor(ctx: PublisherContext, state: SnapshotState): Promise<AnchorOutput> {
  const commandId = declarationCommandId(state.key);
  const args = declarationArgs(ctx, state);
  const plan = state.log;
  const { ledger } = ctx.adapters;
  checkSigningKey(ctx, state.key, args.signing_key_id, "submitted");
  // A stored plan is JSON: an action this version does not know is refused, never anchored as a create.
  if (plan && plan.action !== "create" && plan.action !== "advance")
    throw new PublisherError(
      `snapshot ${state.key.as_of} r${state.key.revision} was planned with unknown log action ${JSON.stringify(plan.action)}`,
      { code: "store_invalid" },
    );
  const ref =
    plan?.action === "advance" && args.history.previous
      ? await ledger.advanceDeclaration(args.history.previous, args, commandId)
      : await ledger.createDeclaration(args, commandId);
  if (!TIMESTAMP_RE.test(ref.record_time)) {
    throw new PublisherError(`ledger returned a malformed record time ${ref.record_time}`, {
      code: "ledger_answer_invalid",
    });
  }
  return {
    ...ref,
    command_id: commandId,
    mode: args.mode,
    signing_key_id: args.signing_key_id,
  };
}

/**
 * Refuses to go on under a key other than the one the declaration names. A
 * snapshot submitted before a key rotation is finished with the key it was
 * submitted under (restore that key's signer), never re-keyed: its declaration
 * may be on the ledger already, whether or not its reply arrived.
 */
function checkSigningKey(
  ctx: PublisherContext,
  key: SnapshotKey,
  keyId: string,
  done: "submitted" | "anchored",
): void {
  if (keyId !== ctx.adapters.signer.keyId) {
    throw new PublisherError(
      `snapshot ${key.as_of} r${key.revision} was ${done} under signing key ${keyId}; resume it with that key, not ${ctx.adapters.signer.keyId}`,
      { code: "signing_key_mismatch" },
    );
  }
}

/**
 * An anchor as long as the ledger's, naming nothing on it. Canton's contract ids are 138 hex
 * characters and its update ids 68.
 */
const PLACEHOLDER_ANCHOR = {
  contract_id: "0".repeat(138),
  update_id: "0".repeat(68),
  record_time: "1970-01-01T00:00:00.000000Z",
};

/**
 * Signs the snapshot's longest item with a placeholder anchor and drops the result, so that a signer
 * that cannot sign (a lost key, a limit on the message's length, the wrong public key) stops the
 * snapshot before the ledger holds a declaration that only this key could finish.
 */
async function assertSignable(ctx: PublisherContext, state: SnapshotState): Promise<void> {
  const { decide, commit } = state;
  if (!decide || !commit) throw new PublisherError("a trial signature needs decide and commit");
  const longest = commit.leaves.reduce((a, b) =>
    b.hashed_text.length > a.hashed_text.length ? b : a,
  );
  const mode = state.log?.mode ?? ctx.config.mode;
  await signLeaves(ctx, decide, commit, { ...PLACEHOLDER_ANCHOR, mode }, [longest.item_id]);
}

async function stepSign(ctx: PublisherContext, state: SnapshotState): Promise<SignOutput> {
  const { decide, commit, anchor } = state;
  if (!decide || !commit || !anchor) throw new PublisherError("sign needs decide, commit, anchor");
  checkSigningKey(ctx, state.key, anchor.signing_key_id, "anchored");
  return { items: await signLeaves(ctx, decide, commit, anchor) };
}

/** The committed items with `anchor`, signed; only those of `itemIds` when it is given. */
async function signLeaves(
  ctx: PublisherContext,
  decide: DecideOutput,
  commit: CommitOutput,
  anchor: Parameters<typeof stampAnchor>[1],
  itemIds?: readonly string[],
): Promise<CadfItem[]> {
  const commitment = savedCommitment(commit);
  const byId = new Map(decide.items.map((i) => [i.item_id, i]));
  const { signer } = ctx.adapters;
  // A signer allowed to sign but not to read its public key still works, unchecked.
  const publicKey = await signer.publicKey().catch(() => null);
  const items: CadfItem[] = [];
  for (const leaf of commitment.leaves) {
    if (itemIds && !itemIds.includes(leaf.item_id)) continue;
    const item = byId.get(leaf.item_id);
    if (!item) throw new PublisherError(`committed item ${leaf.item_id} is not in the decide step`);
    const stamped = stampAnchor(item, anchor, commitment);
    const signed = await signItem(stamped, signer);
    if (publicKey !== null && !verifyItemSignature(signed, publicKey)) {
      throw new SignatureInvalidError(
        `the signer's signature of ${leaf.item_id} does not verify with its public key (${signer.keyId})`,
      );
    }
    items.push(signed);
  }
  return items;
}

/** Published path of a snapshot's archive object. */
export function archiveSnapshotKey(key: SnapshotKey): string {
  return `${key.feed_id}/archive/${key.as_of}/r${key.revision}.json`;
}

/**
 * The archive entry of a completed snapshot (SPEC.md 9.4), with the log
 * members as of its own declaration (`log`, from `archiveLogMembers`); the
 * server serves `log_proof` against the current head.
 */
export function archiveSnapshot(
  ctx: PublisherContext,
  state: SnapshotState,
  log: Awaited<ReturnType<typeof archiveLogMembers>>,
): ArchiveSnapshot {
  const { compute, commit, anchor, sign } = state;
  if (!compute || !commit || !anchor || !sign) throw new PublisherError("archive needs sign");
  // The URL the signed items name, so that a resumed step writes the same bytes
  // when the configured URL changed in between.
  const named = sign.items[0]?.evidence.methodology;
  return {
    revision: String(state.key.revision),
    as_of: state.key.as_of,
    methodology_url: named ?? ctx.config.methodologyUrl(ctx.methodology.name),
    methodology_sha256: compute.methodology_sha256,
    signing_key_id: anchor.signing_key_id,
    declaration: {
      contract_id: anchor.contract_id,
      update_id: anchor.update_id,
      record_time: anchor.record_time,
      mode: anchor.mode,
      merkle_root: commit.root,
      tree_size: String(commit.tree_size),
      // Full mode: the blob carries the items; every item here is public.
      created_event_blob: anchor.created_event_blob,
      // With the blob, what a party that is not an observer needs to disclose the declaration.
      // Opt-in (`serveDisclosureReference`).
      ...(ctx.config.serveDisclosureReference === true
        ? {
            ...(anchor.template_id ? { template_id: anchor.template_id } : {}),
            ...(anchor.synchronizer_id ? { synchronizer_id: anchor.synchronizer_id } : {}),
          }
        : {}),
      supersedes: state.supersedes,
      log_index: log.log_index,
      history: log.history,
    },
    log_proof: log.log_proof,
    consistency_proof: log.consistency_proof,
    items: sign.items,
  };
}

async function stepArchive(ctx: PublisherContext, state: SnapshotState): Promise<ArchiveOutput> {
  const docs: [string, string][] = [
    [archiveMethodologyKey(ctx.methodology), canonicalize(ctx.methodology)],
    [
      archiveSnapshotKey(state.key),
      canonicalize(archiveSnapshot(ctx, state, await archiveLogMembers(ctx, state))),
    ],
  ];
  const objects: ArchiveOutput["objects"] = [];
  for (const [key, text] of docs) {
    const body = utf8(text);
    const { versionId } = await ctx.adapters.archive.put(key, body, "application/json");
    objects.push({ key, version_id: versionId, sha256: sha256Hex(body) });
  }
  return { objects };
}

/* ------------------------------------------------------------------ */
/* Runs                                                                */
/* ------------------------------------------------------------------ */

async function runKey(
  ctx: PublisherContext,
  key: SnapshotKey,
  supersedes: string | null,
  /** For a correction: the series it corrects, and whether it withdraws their values. */
  correction?: { only: ReadonlySet<string>; withdraw: boolean },
): Promise<SnapshotResult> {
  const only = correction?.only;
  const withdraws = correction?.withdraw === true;
  const { store } = ctx.adapters;
  const before = await store.loadSnapshot(key);
  if (key.revision === 1) {
    // The rules read the releases before this snapshot, and the log keeps its
    // order (SPEC.md 5.7): what is past changes only through a correction.
    // Checked before opening, so a refused snapshot leaves nothing behind.
    if (!isInstant(key.as_of))
      throw new PublisherError(
        `a snapshot's as_of is a UTC instant in whole seconds, not ${key.as_of}`,
        { code: "config_invalid" },
      );
    const latest = await store.latestDecided(key.feed_id);
    if (latest !== null && latest > key.as_of && !before?.decide) {
      throw new PublisherError(
        `snapshot ${key.as_of}: ${latest} is already decided; a new snapshot is later than every earlier one, and a past one changes only through a correction`,
        { code: "snapshot_order" },
      );
    }
    if (!before?.decide) assertMethodologyReadable(ctx);
    if (latest !== null && !before?.log && !isSnapshotComplete(before))
      await assertEarlierLogged(ctx, key);
  } else if (!before?.decide) assertMethodologyReadable(ctx);
  if (!before?.decide) await assertSeriesKept(store, ctx.methodology);
  if (before && isSnapshotComplete(before))
    return { key, status: before.publish ? "exists" : "empty", state: before };
  let state = await store.openSnapshot(key, supersedes);
  /** Runs part of a step unless the run was asked to stop, and says which step an error came from. */
  const within = async <T>(step: StepName, work: () => Promise<T>): Promise<T> => {
    assertRunning(ctx, `the ${step} step of ${key.as_of} r${key.revision}`);
    try {
      return await work();
    } catch (error) {
      // Only a compute error says where in the sources it came from.
      attachErrorContext(error, step === "compute" ? { ...errorContext(error), step } : { step });
      throw error;
    }
  };
  /** Runs a step, saves its output and returns it. */
  const run = <S extends StepName>(
    step: S,
    work: () => Promise<StepOutputs[S]>,
  ): Promise<StepOutputs[S]> =>
    within(step, async () => {
      const output = await work();
      await store.saveStep(key, step, output);
      state = { ...state, [step]: output };
      return output;
    });

  const hash = methodologyHash(ctx.methodology);
  if (
    state.compute &&
    !state.decide &&
    (state.compute.methodology_sha256 !== hash ||
      // A correction keeps its item's period, whatever was released since.
      (key.revision === 1 && !(await valuesStand(ctx, key, state.compute))))
  ) {
    // The methodology changed (a deploy), or an earlier snapshot released, after
    // this snapshot was computed and before anything was decided from it. Nothing
    // was decided, committed or published, so compute again rather than leaving
    // the snapshot, and every later one, stuck or releasing a period twice.
    await store.discardCompute(key);
    const { compute: _discarded, ...rest } = state;
    state = rest;
  }
  /** Whether the ledger was found not ahead of the store; false when it could not be asked. */
  let storeIsCurrent = false;
  if (!state.compute) {
    await run("compute", async () => {
      // Before `as_of` has passed, by either clock, the sources would give part of the data.
      const at = isoSeconds(await assertClockNotAhead(ctx));
      if (key.as_of > at)
        throw new ReleaseTooEarlyError(
          `snapshot ${key.as_of} is of data up to an instant that has not come: it is ${at}`,
        );
      try {
        await assertStoreNotBehind(ctx, key.feed_id);
        storeIsCurrent = true;
      } catch (error) {
        // A ledger that is down does not stop a snapshot from being computed and decided.
        if (error instanceof StoreBehindLedgerError) throw error;
      }
      return stepCompute(ctx, key, { only, withdraws });
    });
  }
  const compute = state.compute;
  if (!compute || compute.methodology_sha256 !== hash) {
    // Decided under another methodology: the archive and declaration must name
    // the methodology the decision used, so only that methodology may finish it.
    throw new PublisherError(
      `snapshot ${key.as_of} r${key.revision} was decided under methodology ${compute?.methodology_sha256}; resume it with that methodology`,
      { code: "methodology_mismatch" },
    );
  }
  if (!state.decide) {
    await run("decide", async () => {
      let now: Date;
      try {
        now = await assertClockNotAhead(ctx);
      } catch (error) {
        // The ledger could not tell the time at the compute step: those values may be from before the snapshot.
        await store.discardCompute(key);
        throw error;
      }
      await assertNoEntryHeld(ctx, key);
      const output =
        only && withdraws
          ? await stepWithdraw(ctx, key, compute, isoSeconds(now), only)
          : await stepDecide(ctx, key, compute, isoSeconds(now), only);
      // Before the decision is saved: a refused name leaves the snapshot free to be computed again.
      await archiveMethodology(ctx);
      return output;
    });
  }
  const decide = state.decide;
  if (!decide)
    throw new PublisherError("decide step missing after save", { code: "store_invalid" });
  const stale = decide.items.find(
    (i) => i.evidence.methodology_sha256 !== compute.methodology_sha256,
  );
  if (stale) {
    // Only overlapping runs of one feed produce this (see `Store`); fail
    // closed before anything is anchored.
    throw new PublisherError(
      `snapshot ${key.as_of} r${key.revision}: decided under methodology ${stale.evidence.methodology_sha256} but computed under ${compute.methodology_sha256}; runs of one feed overlapped`,
      { code: "runs_overlapped" },
    );
  }
  if (decide.items.length === 0) {
    const warning = releaseAheadWarning(state);
    return { key, status: "empty", state, ...(warning ? { warnings: [warning] } : {}) };
  }
  if (!state.commit) await run("commit", async () => stepCommit(ctx, decide));
  if (before?.decide && !state.anchor) {
    // Decided by an earlier run, so by another reading of the clock.
    await within(state.log ? "anchor" : "log", () => assertAnchorable(ctx, state));
  }
  if (!state.anchor) await within("sign", () => assertSignable(ctx, state));
  if (!state.log && !state.anchor) {
    const plan = await run("log", async () => {
      // The last point before an entry is reserved, so the ledger must answer here.
      if (!storeIsCurrent) await assertStoreNotBehind(ctx, key.feed_id);
      return planLog(ctx, state);
    });
    state = { ...state, log_index: plan.log_index };
  }
  state = await withNewestHead(ctx, state);
  if (!state.anchor)
    await run("anchor", async () => {
      for (;;) {
        try {
          return await stepAnchor(ctx, state);
        } catch (error) {
          const moved = await afterObserverChange(ctx, state).catch(() => null);
          if (moved === null) throw error;
          state = moved;
        }
      }
    });
  if (!state.publish) await within("anchor", () => settleLog(ctx, state));
  if (!state.sign) await run("sign", () => stepSign(ctx, state));
  if (!state.archive) await run("archive", () => stepArchive(ctx, state));
  if (state.publish) return { key, status: "published", state };
  const warnings = [releasedAfterRecord(state), releaseAheadWarning(state)];
  await run("publish", async () => {
    const { published_at, warning } = await publicationTime(ctx, key);
    warnings.push(warning);
    return { published_at };
  });
  const found = warnings.filter((w): w is SnapshotWarning => w !== null);
  return { key, status: "published", state, ...(found.length > 0 ? { warnings: found } : {}) };
}

/**
 * Runs (or resumes) revision 1 of the snapshot at `asOf`, a UTC instant in
 * whole seconds that has passed: publish on a schedule, or whenever something
 * changed, as of the first whole second after the change. A second call for one
 * instant publishes nothing (`exists`). Refused once a later one is decided. Throws `LogEntryHeldError`,
 * and goes no further, while an earlier snapshot is decided with items and not
 * in the log, or another one holds a log entry it has not anchored.
 */
export async function runSnapshot(ctx: PublisherContext, asOf: string): Promise<SnapshotResult> {
  return runKey(ctx, { feed_id: ctx.methodology.feed_id, as_of: asOf, revision: 1 }, null);
}

/** A snapshot that is published, or decided with nothing to publish. */
export function isSnapshotComplete(state: SnapshotState | null): boolean {
  return !!state && (!!state.publish || (!!state.decide && state.decide.items.length === 0));
}

/**
 * Runs every snapshot of `config.schedule` through `through` that is not
 * complete, and every other one a run began and did not finish, in the order
 * `snapshotsToFinish` gives.
 */
export async function runThrough(
  ctx: PublisherContext,
  through: string,
): Promise<SnapshotResult[]> {
  const { feed_id } = ctx.methodology;
  const results: SnapshotResult[] = [];
  for (const as_of of await snapshotsToFinish(ctx, through))
    results.push(await runKey(ctx, { feed_id, as_of, revision: 1 }, null));
  return results;
}

async function latestRevision(ctx: PublisherContext, asOf: string): Promise<SnapshotState | null> {
  let latest: SnapshotState | null = null;
  for (let rev = 1; ; rev++) {
    const state = await ctx.adapters.store.loadSnapshot({
      feed_id: ctx.methodology.feed_id,
      as_of: asOf,
      revision: rev,
    });
    if (!state) return latest;
    latest = state;
  }
}

/**
 * The revision `runCorrection` of `asOf` would work on now: an unfinished
 * correction's revision, or the one after the latest published revision.
 * A caller that must not publish two corrections for one request records it
 * before running, then passes it as `options.revision`. Checks nothing else.
 */
export async function nextCorrectionRevision(ctx: PublisherContext, asOf: string): Promise<number> {
  const latest = await latestRevision(ctx, asOf);
  if (!latest)
    throw new PublisherError(`no snapshot for ${asOf} to correct`, { code: "correction_refused" });
  return latest.publish || latest.key.revision === 1
    ? latest.key.revision + 1
    : latest.key.revision;
}

export interface CorrectionOptions {
  /**
   * The revision this correction must be (see `nextCorrectionRevision`). If
   * it is already finished, it is returned as it stands and nothing new is
   * opened, so a request retried after publication cannot produce a second
   * revision. Refused when it is neither the latest revision nor the next one.
   */
  revision?: number;
  /**
   * Withdraws the values instead of giving new ones: the correction says that
   * the publisher states none (SPEC.md 8). No source is asked, and a frozen
   * metric can be withdrawn too. The next snapshots repeat the release before,
   * and none of them gives the value again: only another correction does.
   */
  withdraw?: boolean;
}

/**
 * Starts (or resumes) a correction of the snapshot at `asOf`: a new revision holding only
 * the given series (as `findSeries` reads them), recomputed from the sources and passed
 * through the same release rules, whose declaration supersedes the latest
 * earlier one. It corrects what the snapshot released, and releases what came
 * too late for it: a metric it held or left out. A person starts it; nothing calls it automatically. Throws
 * `CorrectionTooEarlyError`, with no revision opened, while the clock does not
 * read later than the `released_at` of an item it replaces (a refusal for good
 * when that time is wrong and more than a day off).
 */
export async function runCorrection(
  ctx: PublisherContext,
  asOf: string,
  names: readonly string[],
  options: CorrectionOptions = {},
): Promise<SnapshotResult> {
  if (names.length === 0)
    throw new PublisherError("a correction names at least one series", {
      code: "correction_refused",
    });
  // A name nothing fits is refused below, unless the correction is finished already.
  const series = names.map((name) => findSeries(ctx.methodology.metrics, name) ?? name);
  const feedId = ctx.methodology.feed_id;
  const { store } = ctx.adapters;
  const withdraw = options.withdraw === true;
  const correction = { only: new Set(series), withdraw };
  const checkDecided = (state: SnapshotState): void => {
    // Once a correction's decision is saved, the series it corrects are
    // fixed: refuse a different list rather than silently publishing (or
    // reporting) other series than the caller asked for.
    if (!state.decide) return;
    const decided = new Set(state.decide.items.map(seriesKeyOf));
    if (decided.size !== new Set(series).size || series.some((s) => !decided.has(s))) {
      throw new PublisherError(
        `revision ${state.key.revision} of ${asOf} is ${state.publish ? "a" : "an unfinished"} correction of ${[...decided].join(", ")}; resume it with those series`,
        { code: "correction_refused" },
      );
    }
    if (state.decide.items.some((i) => (i.withdrawn === true) !== withdraw))
      throw new PublisherError(
        `revision ${state.key.revision} of ${asOf} ${withdraw ? "gives values" : "withdraws them"}; resume it ${withdraw ? "without" : "with"} \`withdraw\``,
        { code: "correction_refused" },
      );
  };
  // Before anything is opened or saved. The decide step checks the time it releases at again.
  const assertLater = async (earlier: ReadonlyMap<string, EarlierItem>): Promise<void> =>
    assertReleasedLater(
      store,
      series.flatMap((s) => earlier.get(s)?.item ?? []),
      isoSeconds((await releaseTime(ctx)).at),
    );
  const target = options.revision;
  if (target !== undefined && target < 2)
    throw new PublisherError(`a correction's revision is 2 or more, not ${target}`, {
      code: "correction_refused",
    });
  const latest = await latestRevision(ctx, asOf);
  if (latest !== null && latest.key.revision === target && isSnapshotComplete(latest)) {
    // Already finished (a retry after the revision was published). Before the
    // checks below: a freeze or a methodology file made since says nothing
    // about what is already published.
    checkDecided(latest);
    return { key: latest.key, status: "exists", state: latest };
  }
  const known = new Map(ctx.methodology.metrics.map((m) => [seriesKey(m), m]));
  for (const s of series) {
    const metric = known.get(s);
    if (!metric) throw new PublisherError(`unknown series ${s}`, { code: "correction_refused" });
    // Checked again at decide; refusing here opens no revision for nothing.
    if (!withdraw && isFrozen(ctx.methodology, metric)) {
      throw new PublisherError(`correction of ${s}: the metric is frozen; nothing to correct`, {
        code: "correction_refused",
      });
    }
  }
  if (!latest)
    throw new PublisherError(`no snapshot for ${asOf} to correct`, { code: "correction_refused" });
  if (target !== undefined) {
    const latestRev = latest.key.revision;
    const next = latest.publish || latestRev === 1 ? latestRev + 1 : latestRev;
    if (next !== target) {
      throw new PublisherError(
        `revision ${target} of ${asOf} is not the correction to run (revision ${latestRev} is the latest)`,
        { code: "correction_refused" },
      );
    }
  }
  if (!latest.publish) {
    if (latest.key.revision === 1) {
      throw new PublisherError(`finish revision 1 of ${asOf} before correcting it`, {
        code: "correction_refused",
      });
    }
    // Resume an unfinished correction.
    if (!latest.decide) await assertLater(await earlierItems(ctx, latest.key));
    if (!latest.decide && latest.compute) {
      // Refused at its decide step (say the rule left a series absent): the
      // saved true values are what was refused, so compute again from the
      // sources rather than deciding the same values forever. Nothing was
      // decided, committed or published from them.
      await store.discardCompute(latest.key);
    }
    checkDecided(latest);
    return runKey(ctx, latest.key, latest.supersedes, correction);
  }
  if (!latest.anchor)
    throw new PublisherError(`revision ${latest.key.revision} has no declaration`);
  // Check before opening the new revision, so a refused correction leaves no
  // unfinished revision behind.
  const earlier = await earlierItems(ctx, { ...latest.key, revision: latest.key.revision + 1 });
  for (const s of series) {
    const refused = withdraw ? withdrawalProblem(s, earlier.get(s)) : null;
    if (refused !== null) throw new PublisherError(refused, { code: "correction_refused" });
    if (earlier.get(s)?.released) continue;
    const metric = known.get(s) as MethodologyMetric;
    const missing = await wantedValue(ctx, latest.key, metric, earlier, false);
    if (missing === null)
      throw new PublisherError(
        earlier.has(s)
          ? `correction of ${s}: its item at ${asOf} repeats an earlier release, and no newer value was due then; correct the snapshot that released it`
          : `correction of ${s}: the snapshot of ${asOf} left it out, and no value was due then`,
        { code: "correction_refused" },
      );
  }
  await assertLater(earlier);
  return runKey(
    ctx,
    { feed_id: feedId, as_of: asOf, revision: latest.key.revision + 1 },
    latest.anchor.contract_id,
    correction,
  );
}

/** The restricted decision report of a decided snapshot. */
export function snapshotReport(state: SnapshotState): DecisionReport {
  if (!state.decide) throw new PublisherError("snapshot has no decision yet");
  return decisionReport(state.key, state.decide.decisions);
}

/**
 * Restricted preview of what each scheduled point's next release would
 * publish if the true values stayed as they are at `asOf` (for example, a
 * week before a quarter ends). Saves nothing. Flows are skipped: the preview
 * lets a person mark contributors before a holdout or `max_share` applies,
 * and both are invalid on a flow.
 */
export async function previewNextReleases(
  ctx: PublisherContext,
  asOf: string,
): Promise<ReleasePreview[]> {
  const { methodology: m, adapters } = ctx;
  const key = { feed_id: m.feed_id, as_of: asOf, revision: 1 };
  const compute = await stepCompute(ctx, key, { preview: true });
  const byKey = new Map(compute.values.map((v) => [v.metric_key, v]));
  const now = isoSeconds(adapters.clock.now());
  const previews: ReleasePreview[] = [];
  for (const metric of m.metrics) {
    const releaseAt = nextReleaseAt(ruleOf(metric), asOf);
    if (metric.kind === "flow" || releaseAt === null) continue;
    const series = seriesKey(metric);
    const preview = previewNextRelease({
      metric,
      frozen: isFrozen(m, metric),
      asOf,
      value: byKey.get(series) ?? null,
      thresholdByValue: thresholdValue(m, metric, byKey, asOf, true),
      previous: await adapters.store.loadPreviousRelease(m.feed_id, series, releaseAt),
      withdrawnThrough: await adapters.store.latestWithdrawal(m.feed_id, series, releaseAt),
      releasedAt: now,
    });
    if (preview) previews.push(preview);
  }
  return previews;
}
