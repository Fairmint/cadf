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
 * is derived from feed, date and revision, so a retried anchor cannot create a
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
  addDays,
  dayCutoff,
  flowPeriod,
  isReleaseDay,
  nextReleaseDate,
  snapshotAsOf,
} from "../rules/dates.js";
import { normalizeDecimal } from "../rules/decimal.js";
import {
  type DecisionReport,
  decideMetric,
  decisionReport,
  isFrozen,
  previewNextRelease,
  type ReleasePreview,
  seriesKey,
  valueDate,
} from "../rules/engine.js";
import {
  attachErrorContext,
  errorContext,
  PublisherError,
  SignatureInvalidError,
  type SnapshotWarning,
  StoreBehindLedgerError,
} from "./errors.js";
import {
  archiveMethodology,
  assertClockNotAhead,
  assertEarlierDaysLogged,
  assertItemsReadable,
  assertLaterDaysPublished,
  assertMethodologyReadable,
  assertRunning,
  assertSeriesKept,
  assertStoreNotBehind,
  datesToFinish,
  forgetSettled,
  loggedDaysFirst,
  publicationTime,
  releasedAfterRecord,
} from "./guards.js";
import { archiveLogMembers, assertNoEntryHeld, planLog, settleLog } from "./log.js";
import { archiveMethodologyKey, declarationCommandId, methodologyHash } from "./methodology.js";
import {
  assertAnchorable,
  assertNotBeforeLastRelease,
  assertReleasedLater,
  itemSeries,
  type NextItem,
  releaseTime,
} from "./release-times.js";
import { askSource, type Expected, sourceTimeout } from "./source-call.js";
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
  Period,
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

/** What a run of one snapshot did. */
export interface SnapshotResult {
  key: SnapshotKey;
  /** `empty`: no metric has been released yet, so there is nothing to commit. */
  status: "published" | "empty";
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
    const by = metric.rule.large_change_holdout?.threshold_by ?? null;
    if (by !== null && !isFrozen(m, metric)) out.add(by);
  }
  return out;
}

/** The effective item of a series in the earlier revisions of a date, and whether it released. */
interface EarlierItem {
  item: HashedItem;
  released: boolean;
}

/** For a correction: each series' effective item in the revisions of `key.date` before `key.revision`. */
async function earlierItems(
  ctx: PublisherContext,
  key: SnapshotKey,
): Promise<Map<string, EarlierItem>> {
  const out = new Map<string, EarlierItem>();
  for (let rev = 1; rev < key.revision; rev++) {
    const state = await ctx.adapters.store.loadSnapshot({ ...key, revision: rev });
    for (const item of state?.decide?.items ?? []) {
      const series = itemSeries(item);
      const decision = state?.decide?.decisions.find((d) => d.metric_key === series);
      out.set(series, { item, released: decision?.action === "release" });
    }
  }
  return out;
}

/**
 * The period a flow's compute covers on this snapshot, or null for none:
 * frozen, not a release day, or nothing new (`flowPeriod`). A correction
 * recomputes the period of the item it replaces, never a new one (SPEC.md 8).
 */
async function computePeriod(
  ctx: PublisherContext,
  key: SnapshotKey,
  metric: MethodologyMetric,
  earlier: ReadonlyMap<string, EarlierItem> | null,
): Promise<Period | null> {
  const series = seriesKey(metric);
  if (isFrozen(ctx.methodology, metric) || !isReleaseDay(metric.rule.schedule, key.date)) {
    return null;
  }
  if (earlier) {
    const replaced = earlier.get(series);
    if (!replaced?.released) return null;
    const { period_start: start, period_end: end } = replaced.item;
    if (start === undefined || end === undefined) {
      throw new PublisherError(`correction of ${series}: the item it replaces has no period`, {
        code: "correction_refused",
      });
    }
    return { start, end };
  }
  if (metric.series_start === undefined) {
    throw new PublisherError(`${series} is a flow and has no series_start`, {
      code: "methodology_invalid",
    });
  }
  const previous = await ctx.adapters.store.loadPreviousRelease(key.feed_id, series, key.date);
  return flowPeriod(metric.rule, metric.series_start, key.date, previous);
}

/**
 * Whether each flow's saved value still covers the period this date releases
 * now. It does not when an earlier date was released after the compute step:
 * the new release has taken the start of that period.
 */
async function periodsStand(
  ctx: PublisherContext,
  key: SnapshotKey,
  compute: ComputeOutput,
): Promise<boolean> {
  const saved = new Map(compute.values.map((v) => [v.metric_key, v]));
  for (const metric of ctx.methodology.metrics) {
    if (metric.kind !== "flow") continue;
    const period = await computePeriod(ctx, key, metric, null);
    const value = saved.get(seriesKey(metric));
    if (period?.start !== value?.period_start || period?.end !== value?.cutoff) return false;
  }
  return true;
}

/**
 * Computes the true value of every metric the rules read: a point's level at
 * the end of its value date, a flow's amount over the period it would
 * release. A frozen metric is held whatever its value (`decideMetric`), so
 * its source is not called (a failing source then cannot block the snapshot
 * an operator froze it to unblock) and it is decided with no true value,
 * unless a metric that is not frozen reads it as its holdout's
 * `threshold_by` (always a point). Whether a freeze recorded after the day's
 * cutoff counts is the host's choice (`effectiveMethodologyAt`). A flow is computed only when it can
 * release: on a release day, unfrozen, with a new period. `flows: false`
 * skips flows (the preview).
 */
async function stepCompute(
  ctx: PublisherContext,
  key: SnapshotKey,
  options: { flows?: boolean } = {},
): Promise<ComputeOutput> {
  const { methodology: m, adapters } = ctx;
  const problems = checkSources(m, adapters.sources);
  if (problems.length > 0) {
    throw new PublisherError(problems.join("; "), { code: "source_not_registered" });
  }
  const wait = { timeoutMs: sourceTimeout(ctx.config), signal: ctx.signal };
  const needed = thresholdInputs(m);
  const earlier = key.revision > 1 ? await earlierItems(ctx, key) : null;
  const values: MetricValue[] = [];
  for (const metric of m.metrics) {
    let request: ComputeRequest;
    let expected: Expected;
    const series = {
      dimensions: Object.freeze({ ...metric.dimensions }),
      asset: Object.freeze({ ...(metric.asset ?? m.asset) }),
    };
    if (metric.kind === "flow") {
      if (options.flows === false) continue;
      const period = await computePeriod(ctx, key, metric, earlier);
      if (!period) continue;
      request = {
        kind: "flow",
        metric_key: metric.key,
        period: { start: new Date(period.start), end: new Date(period.end) },
        params: metric.source_params,
        ...series,
      };
      expected = { cutoff: period.end, period_start: period.start };
    } else {
      const vd = valueDate(metric.rule, key.date);
      if (metric.series_start !== undefined && vd < metric.series_start) continue;
      if (isFrozen(m, metric) && !needed.has(seriesKey(metric))) continue;
      request = {
        kind: "point",
        metric_key: metric.key,
        cutoff: dayCutoff(vd),
        params: metric.source_params,
        ...series,
      };
      expected = { cutoff: `${addDays(vd, 1)}T00:00:00Z` };
    }
    // checkSources found every source above.
    const source = adapters.sources[metric.source_key] as MetricSourceRegistry[string];
    const value = await askSource(source, metric, request, expected, wait);
    const { period_start: _echoed, ...rest } = value;
    values.push({
      ...rest,
      metric_key: seriesKey(metric),
      cutoff: expected.cutoff,
      ...(expected.period_start !== undefined ? { period_start: expected.period_start } : {}),
      value: normalizeDecimal(value.value),
      ...(value.contributions
        ? {
            contributions: value.contributions.map((c) => ({
              ...c,
              value: normalizeDecimal(c.value),
            })),
          }
        : {}),
    });
  }
  const frozen = {
    series: m.metrics.filter((metric) => metric.rule.freeze).map(seriesKey),
    tags: [...m.freeze_tags],
  };
  return {
    methodology_sha256: methodologyHash(m),
    ...(frozen.series.length + frozen.tags.length > 0 ? { frozen } : {}),
    cutoff: `${addDays(key.date, 1)}T00:00:00Z`,
    values,
  };
}

async function stepDecide(
  ctx: PublisherContext,
  key: SnapshotKey,
  compute: ComputeOutput,
  releasedAt: string,
  only?: ReadonlySet<string>,
): Promise<DecideOutput> {
  const { methodology: m, config, adapters } = ctx;
  const hash = compute.methodology_sha256;
  const byKey = new Map(compute.values.map((v) => [v.metric_key, v]));
  const replaces = key.revision > 1 ? await earlierItems(ctx, key) : new Map<string, EarlierItem>();
  const decisions: MetricDecision[] = [];
  const items: HashedItem[] = [];
  const next: NextItem[] = [];
  for (const metric of metricsOf(m, only)) {
    const series = seriesKey(metric);
    const thresholdBy = metric.rule.large_change_holdout?.threshold_by ?? null;
    const previous = await adapters.store.loadPreviousRelease(key.feed_id, series, key.date);
    const result = decideMetric({
      metric,
      frozen: isFrozen(m, metric),
      date: key.date,
      value: byKey.get(series) ?? null,
      thresholdByValue: thresholdBy === null ? null : (byKey.get(thresholdBy)?.value ?? null),
      previous,
      releasedAt,
    });
    decisions.push(result.decision);
    if (key.revision > 1 && result.decision.action !== "release") {
      // A held value is the previous release: publishing it as this date's
      // correction would revert the date to older data.
      throw new PublisherError(
        `correction of ${series}: the rule holds it (${result.decision.reason}); nothing to correct`,
        { code: "correction_refused" },
      );
    }
    if (!result.release || result.decision.published_value === null) continue;
    if (previous) next.push({ series, previous, hold: result.decision.action === "hold" });
    const item: HashedItem = {
      item_id: makeItemId({
        feedId: m.feed_id,
        metric: metric.key,
        dimensions: metric.dimensions,
        date: key.date,
        revision: key.revision,
      }),
      feed_id: m.feed_id,
      profile: metric.profile,
      asset: metric.asset ?? m.asset,
      metric: metric.key,
      value: result.decision.published_value,
      unit: metric.unit,
      as_of: snapshotAsOf(key.date),
      ...(result.decision.period_start !== undefined && result.decision.period_end !== undefined
        ? { period_start: result.decision.period_start, period_end: result.decision.period_end }
        : {}),
      dimensions: { ...metric.dimensions },
      trust: metric.trust,
      release: result.release,
      privacy: {
        visibility: "public",
        aggregation: metric.aggregation,
        suppression: result.suppression,
      },
      evidence: { methodology: config.methodologyUrl(m.name), methodology_sha256: hash },
    };
    if (key.revision > 1) {
      const replaced = replaces.get(series);
      if (!replaced)
        throw new PublisherError(`correction of ${series}: no earlier item to replace`, {
          code: "correction_refused",
        });
      // A point too: a methodology that made a flow a point must not correct the flow's item.
      if (
        (metric.kind === "flow" && !replaced.released) ||
        replaced.item.period_start !== item.period_start ||
        replaced.item.period_end !== item.period_end
      ) {
        throw new PublisherError(
          `correction of ${series}: a correction keeps the period its item released, and a point has none`,
          { code: "correction_refused" },
        );
      }
      await assertReleasedLater(adapters.store, [replaced.item], releasedAt);
      item.replaces = replaced.item.item_id;
    }
    items.push(item);
  }
  if (key.revision > 1 && items.length === 0) {
    throw new PublisherError("a correction must correct at least one item", {
      code: "correction_refused",
    });
  }
  // A correction has its own rule: later than the item it replaces.
  if (key.revision === 1) await assertNotBeforeLastRelease(ctx, key.feed_id, next, releasedAt);
  assertItemsReadable(m, items);
  return { decisions, items };
}

function stepCommit(ctx: PublisherContext, decide: DecideOutput): CommitOutput {
  const salt = ctx.adapters.salt ?? randomSaltHex;
  const entries = decide.items.map((item) => ({ item, salt: salt() }));
  const padCount = Math.max(0, ctx.config.padToTreeSize - entries.length);
  const commitment = commitItems(
    entries,
    Array.from({ length: padCount }, () => salt()),
  );
  return {
    root: commitment.root,
    tree_size: commitment.tree_size,
    leaves: commitment.leaves.map(({ inclusion_path: _p, ...leaf }) => leaf),
    padding: commitment.padding,
  };
}

/** Rebuilds the commitment (with inclusion paths) from the saved commit step. */
function savedCommitment(commit: CommitOutput): Commitment {
  const all = [...commit.leaves.map((l) => l.leaf_hash), ...commit.padding.map((p) => p.leaf_hash)];
  if (all.length !== commit.tree_size || merkleRoot(all) !== commit.root) {
    throw new PublisherError("saved commitment does not match its root", { code: "store_invalid" });
  }
  return {
    root: commit.root,
    tree_size: commit.tree_size,
    leaves: commit.leaves.map((l) => ({ ...l, inclusion_path: inclusionPath(all, l.leaf_index) })),
    padding: commit.padding,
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
    as_of: snapshotAsOf(state.key.date),
    spec_version: ctx.methodology.spec_version,
    profiles: [...new Set(decide.items.map((i) => i.profile))].sort(),
    methodology_sha256: compute.methodology_sha256,
    mode,
    merkle_root: commit.root,
    items:
      mode === "full"
        ? [
            ...commit.leaves.map((l) => fullModeEntry(l.salt, l.hashed_text)),
            ...commit.padding.map((p) => fullModeEntry(p.salt, "")),
          ]
        : [],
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
      `snapshot ${state.key.date} r${state.key.revision} was planned with unknown log action ${JSON.stringify(plan.action)}`,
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
      `snapshot ${key.date} r${key.revision} was ${done} under signing key ${keyId}; resume it with that key, not ${ctx.adapters.signer.keyId}`,
      { code: "signing_key_mismatch" },
    );
  }
}

async function stepSign(ctx: PublisherContext, state: SnapshotState): Promise<SignOutput> {
  const { decide, commit, anchor } = state;
  if (!decide || !commit || !anchor) throw new PublisherError("sign needs decide, commit, anchor");
  checkSigningKey(ctx, state.key, anchor.signing_key_id, "anchored");
  const commitment = savedCommitment(commit);
  const byId = new Map(decide.items.map((i) => [i.item_id, i]));
  const { signer } = ctx.adapters;
  // A signer allowed to sign but not to read its public key still works, unchecked.
  const publicKey = await signer.publicKey().catch(() => null);
  const items: CadfItem[] = [];
  for (const leaf of commitment.leaves) {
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
  return { items };
}

/** Published path of a snapshot's archive object. */
export function archiveSnapshotKey(key: SnapshotKey): string {
  return `${key.feed_id}/archive/${key.date}/r${key.revision}.json`;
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
    as_of: snapshotAsOf(state.key.date),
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
    padding_leaves: commit.padding.map((p) => p.leaf_hash),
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
  only?: ReadonlySet<string>,
): Promise<SnapshotResult> {
  const { store } = ctx.adapters;
  const before = await store.loadSnapshot(key);
  if (key.revision === 1) {
    // The rules read the releases before this date; a later date decided
    // already would leave this one's flow periods overlapping it (SPEC.md 4.4).
    // A past date changes only through a correction. Checked before opening,
    // so a refused date leaves nothing behind.
    const latest = await store.latestDecidedDate(key.feed_id);
    if (latest !== null && latest > key.date && !before?.decide) {
      throw new PublisherError(
        `snapshot ${key.date}: ${latest} is already decided; a date is decided only after every earlier one, and a past date changes only through a correction`,
        { code: "date_order" },
      );
    }
    if (!before?.decide) {
      assertMethodologyReadable(ctx);
      forgetSettled(store, key);
    }
    if (latest !== null && !before?.log && !isSnapshotComplete(before))
      await assertEarlierDaysLogged(ctx, key, latest);
  } else if (!before?.decide) assertMethodologyReadable(ctx);
  if (!before?.decide) await assertSeriesKept(store, ctx.methodology);
  if (key.revision > 1 && !before?.log) await assertLaterDaysPublished(ctx, key);
  let state = await store.openSnapshot(key, supersedes);
  /** Runs part of a step unless the run was asked to stop, and says which step an error came from. */
  const within = async <T>(step: StepName, work: () => Promise<T>): Promise<T> => {
    assertRunning(ctx, `the ${step} step of ${key.date} r${key.revision}`);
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
      (key.revision === 1 && !(await periodsStand(ctx, key, state.compute))))
  ) {
    // The methodology changed (a deploy), or an earlier date was released, after
    // this snapshot was computed and before anything was decided from it. Nothing
    // was decided, committed or published, so compute again rather than leaving
    // the day, and every later day, stuck or releasing an earlier period twice.
    await store.discardCompute(key);
    const { compute: _discarded, ...rest } = state;
    state = rest;
  }
  /** Whether the ledger was found not ahead of the store; false when it could not be asked. */
  let storeIsCurrent = false;
  if (!state.compute) {
    await run("compute", async () => {
      // By a clock that is ahead the day may not be over yet, and the sources would give part of it.
      await assertClockNotAhead(ctx);
      try {
        await assertStoreNotBehind(ctx, key.feed_id);
        storeIsCurrent = true;
      } catch (error) {
        // A ledger that is down does not stop a day from being computed and decided.
        if (error instanceof StoreBehindLedgerError) throw error;
      }
      return stepCompute(ctx, key);
    });
  }
  const compute = state.compute;
  if (!compute || compute.methodology_sha256 !== hash) {
    // Decided under another methodology: the archive and declaration must name
    // the methodology the decision used, so only that methodology may finish it.
    throw new PublisherError(
      `snapshot ${key.date} r${key.revision} was decided under methodology ${compute?.methodology_sha256}; resume it with that methodology`,
      { code: "methodology_mismatch" },
    );
  }
  if (!state.decide) {
    await run("decide", async () => {
      let now: Date;
      try {
        now = await assertClockNotAhead(ctx);
      } catch (error) {
        // The ledger could not tell the time at the compute step: those values may be of a part of the day.
        await store.discardCompute(key);
        throw error;
      }
      await assertNoEntryHeld(ctx, key);
      const output = await stepDecide(ctx, key, compute, isoSeconds(now), only);
      // Before the decision is saved: a refused name leaves the day free to be computed again.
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
      `snapshot ${key.date} r${key.revision}: decided under methodology ${stale.evidence.methodology_sha256} but computed under ${compute.methodology_sha256}; runs of one feed overlapped`,
      { code: "runs_overlapped" },
    );
  }
  if (decide.items.length === 0) return { key, status: "empty", state };
  if (!state.commit) await run("commit", async () => stepCommit(ctx, decide));
  if (before?.decide && !state.anchor) {
    // Decided by an earlier run, so by another reading of the clock, or by an earlier version.
    await within(state.log ? "anchor" : "log", async () => {
      // Whether a last release's time is wrong is known once it is anchored.
      if (!state.log) await assertNoEntryHeld(ctx, key);
      const earlier =
        key.revision > 1 ? await earlierItems(ctx, key) : new Map<string, EarlierItem>();
      const replaced = decide.items.flatMap((i) => earlier.get(itemSeries(i))?.item ?? []);
      await assertAnchorable(ctx, state, replaced);
    });
  }
  if (!state.log && !state.anchor) {
    const plan = await run("log", async () => {
      // The last point before an entry is reserved, so the ledger must answer here.
      if (!storeIsCurrent) await assertStoreNotBehind(ctx, key.feed_id);
      return planLog(ctx, state);
    });
    state = { ...state, log_index: plan.log_index };
  }
  if (!state.anchor) await run("anchor", () => stepAnchor(ctx, state));
  if (!state.publish) await within("anchor", () => settleLog(ctx, state));
  if (!state.sign) await run("sign", () => stepSign(ctx, state));
  if (!state.archive) await run("archive", () => stepArchive(ctx, state));
  if (state.publish) return { key, status: "published", state };
  const warnings = [releasedAfterRecord(state)];
  await run("publish", async () => {
    const { published_at, warning } = await publicationTime(ctx, key);
    warnings.push(warning);
    return { published_at };
  });
  const found = warnings.filter((w): w is SnapshotWarning => w !== null);
  return { key, status: "published", state, ...(found.length > 0 ? { warnings: found } : {}) };
}

/**
 * Runs (or resumes) revision 1 of the snapshot for `date`. A late run
 * publishes the missed day: `as_of` is the day described, and the
 * declaration's record time shows when it was made. Refused once a later date
 * is decided: dates are decided oldest first. Throws `LogEntryHeldError`, and
 * goes no further, while an earlier day is decided with items and not in the
 * log, or another snapshot holds a log entry it has not anchored.
 */
export async function runSnapshot(ctx: PublisherContext, date: string): Promise<SnapshotResult> {
  return runKey(ctx, { feed_id: ctx.methodology.feed_id, date, revision: 1 }, null);
}

/** A snapshot that is published, or decided with nothing to publish. */
export function isSnapshotComplete(state: SnapshotState | null): boolean {
  return !!state && (!!state.publish || (!!state.decide && state.decide.items.length === 0));
}

/**
 * Runs every snapshot from `config.feedStart` through `throughDate` that is
 * not complete, oldest first (the daily job and the hourly sweep). Each date's
 * release rules read the releases before it, so dates run in order. A day that
 * has its log entry already is finished before the others, also one after
 * `throughDate` (the clock was set back). Uses `Store.incompleteDates` when the
 * store offers it.
 */
export async function runThrough(
  ctx: PublisherContext,
  throughDate: string,
): Promise<SnapshotResult[]> {
  const start = ctx.config.feedStart;
  if (!start)
    throw new PublisherError("config.feedStart is required to run through a date", {
      code: "config_invalid",
    });
  const { store } = ctx.adapters;
  const { feed_id } = ctx.methodology;
  const results: SnapshotResult[] = [];
  const dates = throughDate < start ? [] : await datesToFinish(store, feed_id, start, throughDate);
  for (const date of await loggedDaysFirst(store, feed_id, dates, throughDate)) {
    const key = { feed_id, date, revision: 1 };
    if (isSnapshotComplete(await store.loadSnapshot(key))) continue;
    results.push(await runKey(ctx, key, null));
  }
  return results;
}

async function latestRevision(ctx: PublisherContext, date: string): Promise<SnapshotState | null> {
  let latest: SnapshotState | null = null;
  for (let rev = 1; ; rev++) {
    const state = await ctx.adapters.store.loadSnapshot({
      feed_id: ctx.methodology.feed_id,
      date,
      revision: rev,
    });
    if (!state) return latest;
    latest = state;
  }
}

/**
 * The revision `runCorrection` of `date` would work on now: an unfinished
 * correction's revision, or the one after the latest published revision.
 * A caller that must not publish two corrections for one request records it
 * before running, then passes it as `options.revision`. Checks nothing else.
 */
export async function nextCorrectionRevision(ctx: PublisherContext, date: string): Promise<number> {
  const latest = await latestRevision(ctx, date);
  if (!latest)
    throw new PublisherError(`no snapshot for ${date} to correct`, { code: "correction_refused" });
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
}

/**
 * Starts (or resumes) a correction of `date`: a new revision holding only
 * the given series (see `seriesKey`), recomputed from the sources and passed
 * through the same release rules, whose declaration supersedes the latest
 * earlier one. A person starts it; nothing calls it automatically. Throws
 * `CorrectionTooEarlyError`, with no revision opened, while the clock does not
 * read later than the `released_at` of a flow item it replaces (a refusal for
 * good when that time is wrong and more than a day off), and
 * `LogEntryHeldError` while a later day is decided and not published.
 */
export async function runCorrection(
  ctx: PublisherContext,
  date: string,
  series: readonly string[],
  options: CorrectionOptions = {},
): Promise<SnapshotResult> {
  if (series.length === 0)
    throw new PublisherError("a correction names at least one series", {
      code: "correction_refused",
    });
  const feedId = ctx.methodology.feed_id;
  const { store } = ctx.adapters;
  const checkDecided = (state: SnapshotState): void => {
    // Once a correction's decision is saved, the series it corrects are
    // fixed: refuse a different list rather than silently publishing (or
    // reporting) other series than the caller asked for.
    if (!state.decide) return;
    const decided = new Set(state.decide.items.map(itemSeries));
    if (decided.size !== new Set(series).size || series.some((s) => !decided.has(s))) {
      throw new PublisherError(
        `revision ${state.key.revision} of ${date} is ${state.publish ? "a" : "an unfinished"} correction of ${[...decided].join(", ")}; resume it with those series`,
        { code: "correction_refused" },
      );
    }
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
  const latest = await latestRevision(ctx, date);
  if (latest !== null && latest.key.revision === target && isSnapshotComplete(latest)) {
    // Already finished (a retry after the revision was published). Before the
    // checks below: a freeze or a methodology file made since says nothing
    // about what is already published.
    checkDecided(latest);
    return { key: latest.key, status: latest.publish ? "published" : "empty", state: latest };
  }
  const known = new Map(ctx.methodology.metrics.map((m) => [seriesKey(m), m]));
  for (const s of series) {
    const metric = known.get(s);
    if (!metric) throw new PublisherError(`unknown series ${s}`, { code: "correction_refused" });
    // Checked again at decide; refusing here opens no revision for nothing.
    if (isFrozen(ctx.methodology, metric)) {
      throw new PublisherError(`correction of ${s}: the metric is frozen; nothing to correct`, {
        code: "correction_refused",
      });
    }
    if (!isReleaseDay(metric.rule.schedule, date)) {
      throw new PublisherError(
        `correction of ${s}: ${date} is not a ${metric.rule.schedule} release day; nothing to correct`,
        { code: "correction_refused" },
      );
    }
  }
  if (!latest)
    throw new PublisherError(`no snapshot for ${date} to correct`, { code: "correction_refused" });
  if (target !== undefined) {
    const latestRev = latest.key.revision;
    const next = latest.publish || latestRev === 1 ? latestRev + 1 : latestRev;
    if (next !== target) {
      throw new PublisherError(
        `revision ${target} of ${date} is not the correction to run (revision ${latestRev} is the latest)`,
        { code: "correction_refused" },
      );
    }
  }
  if (!latest.publish) {
    if (latest.key.revision === 1) {
      throw new PublisherError(`finish revision 1 of ${date} before correcting it`, {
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
    return runKey(ctx, latest.key, latest.supersedes, new Set(series));
  }
  if (!latest.anchor)
    throw new PublisherError(`revision ${latest.key.revision} has no declaration`);
  // Check before opening the new revision, so a refused correction leaves no
  // unfinished revision behind for the date.
  const earlier = await earlierItems(ctx, { ...latest.key, revision: latest.key.revision + 1 });
  for (const s of series) {
    const replaced = earlier.get(s);
    if (!replaced)
      throw new PublisherError(`correction of ${s}: no earlier item to replace`, {
        code: "correction_refused",
      });
    if (known.get(s)?.kind === "flow" && !replaced.released) {
      throw new PublisherError(
        `correction of ${s}: its item on ${date} repeats an earlier period; only the item that released a period can be corrected`,
        { code: "correction_refused" },
      );
    }
  }
  await assertLater(earlier);
  return runKey(
    ctx,
    { feed_id: feedId, date, revision: latest.key.revision + 1 },
    latest.anchor.contract_id,
    new Set(series),
  );
}

/** The restricted decision report of a decided snapshot. */
export function snapshotReport(state: SnapshotState): DecisionReport {
  if (!state.decide) throw new PublisherError("snapshot has no decision yet");
  return decisionReport(state.key, state.decide.decisions);
}

/**
 * Restricted preview of what each point's next release would publish if
 * the true values stayed as they are at `date` (for example, a week before a
 * quarter ends, what the quarter start would release). Uses the snapshot's
 * saved compute step when there is one, otherwise computes the points. Saves
 * nothing. Flows are skipped: the preview lets a person mark contributors
 * before a holdout or `max_share` applies, and both are invalid on a flow.
 */
export async function previewNextReleases(
  ctx: PublisherContext,
  date: string,
): Promise<ReleasePreview[]> {
  const { methodology: m, adapters } = ctx;
  const key = { feed_id: m.feed_id, date, revision: 1 };
  const saved = await adapters.store.loadSnapshot(key);
  const compute =
    saved?.compute && saved.compute.methodology_sha256 === methodologyHash(m)
      ? saved.compute
      : await stepCompute(ctx, key, { flows: false });
  const byKey = new Map(compute.values.map((v) => [v.metric_key, v]));
  const now = isoSeconds(adapters.clock.now());
  const previews: ReleasePreview[] = [];
  for (const metric of m.metrics) {
    if (metric.kind === "flow") continue;
    const series = seriesKey(metric);
    const releaseDate = nextReleaseDate(metric.rule.schedule, date);
    const thresholdBy = metric.rule.large_change_holdout?.threshold_by ?? null;
    previews.push(
      previewNextRelease({
        metric,
        frozen: isFrozen(m, metric),
        date,
        value: byKey.get(series) ?? null,
        thresholdByValue: thresholdBy === null ? null : (byKey.get(thresholdBy)?.value ?? null),
        previous: await adapters.store.loadPreviousRelease(m.feed_id, series, releaseDate),
        releasedAt: now,
      }),
    );
  }
  return previews;
}
