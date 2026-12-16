/**
 * The CADF publisher: the steps of a snapshot (compute, decide, commit, log,
 * anchor, sign, archive, publish) over the adapter interfaces.
 *
 * Each step saves its output through the `Store` before the next begins, and
 * every step reads its inputs from what was saved, so a rerun resumes where
 * the last attempt stopped and never recomputes a saved result (one
 * exception: a correction refused at its decide step is computed again, see
 * `runCorrection`). The sign step uses the key the anchor step recorded, so a
 * snapshot is never re-keyed on resume. The ledger
 * command id is derived from feed, date and revision, so a retried anchor
 * cannot create a second declaration. In a feed with a log, the `log` step
 * first gives the head the configured observers (observer changes, each its
 * own ledger command), then fixes the snapshot's log position and the
 * head it advances before the anchor submits anything (see `log.ts`).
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
} from "../core/item.js";
import { inclusionPath, merkleRoot } from "../core/merkle.js";
import {
  type ArchiveSnapshot,
  type CadfItem,
  type HashedItem,
  TIMESTAMP_RE,
} from "../core/types.js";
import {
  addDays,
  dayCutoff,
  daysBetween,
  flowPeriod,
  isReleaseDay,
  nextReleaseDate,
  snapshotAsOf,
} from "../rules/dates.js";
import { isDecimal, normalizeDecimal } from "../rules/decimal.js";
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
import { PublisherError } from "./errors.js";
import { archiveLogMembers, planLog, settleLog } from "./log.js";
import { declarationCommandId, methodologyHash } from "./methodology.js";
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

export interface PublisherContext {
  methodology: Methodology;
  config: PublisherConfig;
  adapters: PublisherAdapters;
}

export interface SnapshotResult {
  key: SnapshotKey;
  /** `empty`: no metric has been released yet, so there is nothing to commit. */
  status: "published" | "empty";
  state: SnapshotState;
}

export { PublisherError };

/** RFC 3339 UTC, whole seconds. */
function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.[0-9]{3}Z$/, "Z");
}

function metricsOf(methodology: Methodology, only?: ReadonlySet<string>): MethodologyMetric[] {
  return methodology.metrics.filter((m) => !only || only.has(seriesKey(m)));
}

function itemSeries(item: HashedItem | CadfItem): string {
  return seriesKey({ key: item.metric, dimensions: item.dimensions });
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

/** What the publisher expects a value to echo: its cutoff, and a flow's period start. */
interface Expected {
  cutoff: string;
  period_start?: string;
}

function sameInstant(a: unknown, b: string): boolean {
  return typeof a === "string" && Date.parse(a) === Date.parse(b);
}

function checkSourceValue(metric: MethodologyMetric, expected: Expected, value: MetricValue): void {
  const where = `source ${metric.source_key} for ${seriesKey(metric)}`;
  if (value.metric_key !== metric.key) {
    throw new PublisherError(`${where} returned metric ${value.metric_key}`);
  }
  if (!sameInstant(value.cutoff, expected.cutoff)) {
    throw new PublisherError(
      `${where} returned cutoff ${String(value.cutoff)}, not ${expected.cutoff}`,
    );
  }
  if (expected.period_start === undefined) {
    if (value.period_start !== undefined) {
      throw new PublisherError(`${where} returned a period_start for a point`);
    }
  } else if (!sameInstant(value.period_start, expected.period_start)) {
    throw new PublisherError(
      `${where} returned period_start ${String(value.period_start)}, not ${expected.period_start}`,
    );
  }
  if (!isDecimal(value.value)) throw new PublisherError(`${where} returned a non-decimal value`);
  for (const c of value.contributions ?? []) {
    if (!isDecimal(c.value)) {
      throw new PublisherError(`${where} returned a non-decimal contribution`);
    }
  }
  for (const h of value.input_hashes) {
    if (!/^[0-9a-f]{64}$/.test(h.sha256)) {
      throw new PublisherError(`${where} returned a malformed input hash`);
    }
  }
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
      throw new PublisherError(`correction of ${series}: the item it replaces has no period`);
    }
    return { start, end };
  }
  if (metric.series_start === undefined) {
    throw new PublisherError(`${series} is a flow and has no series_start`);
  }
  const previous = await ctx.adapters.store.loadPreviousRelease(key.feed_id, series, key.date);
  return flowPeriod(metric.rule, metric.series_start, key.date, previous);
}

/**
 * Computes the true value of every metric the rules read: a point's level at
 * the end of its value date, a flow's amount over the period it would
 * release. A frozen metric is held whatever its value (`decideMetric`), so
 * its source is not called (a failing source then cannot block the snapshot
 * an operator froze it to unblock) and it is decided with no true value,
 * unless a metric that is not frozen reads it as its holdout's
 * `threshold_by` (always a point). A flow is computed only when it can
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
  if (problems.length > 0) throw new PublisherError(problems.join("; "));
  const needed = thresholdInputs(m);
  const earlier = key.revision > 1 ? await earlierItems(ctx, key) : null;
  const values: MetricValue[] = [];
  for (const metric of m.metrics) {
    let request: ComputeRequest;
    let expected: Expected;
    if (metric.kind === "flow") {
      if (options.flows === false) continue;
      const period = await computePeriod(ctx, key, metric, earlier);
      if (!period) continue;
      request = {
        kind: "flow",
        metric_key: metric.key,
        period: { start: new Date(period.start), end: new Date(period.end) },
        params: metric.source_params,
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
      };
      expected = { cutoff: `${addDays(vd, 1)}T00:00:00Z` };
    }
    // checkSources found every source above.
    const source = adapters.sources[metric.source_key] as MetricSourceRegistry[string];
    const value = await source.compute(request);
    checkSourceValue(metric, expected, value);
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
  return {
    methodology_sha256: methodologyHash(m),
    cutoff: `${addDays(key.date, 1)}T00:00:00Z`,
    values,
  };
}

async function stepDecide(
  ctx: PublisherContext,
  key: SnapshotKey,
  compute: ComputeOutput,
  only?: ReadonlySet<string>,
): Promise<DecideOutput> {
  const { methodology: m, config, adapters } = ctx;
  const releasedAt = isoSeconds(adapters.clock.now());
  const hash = compute.methodology_sha256;
  const byKey = new Map(compute.values.map((v) => [v.metric_key, v]));
  const replaces = key.revision > 1 ? await earlierItems(ctx, key) : new Map<string, EarlierItem>();
  const decisions: MetricDecision[] = [];
  const items: HashedItem[] = [];
  for (const metric of metricsOf(m, only)) {
    const series = seriesKey(metric);
    const thresholdBy = metric.rule.large_change_holdout?.threshold_by ?? null;
    const previous = await adapters.store.loadPreviousRelease(key.feed_id, series, key.date);
    if (metric.kind === "flow" && previous?.period_start !== undefined) {
      // SPEC.md 4.4: a flow's series_start never changes once it is released,
      // and its first release started at it.
      const first = previous.first_period_start;
      if (first === undefined) {
        throw new PublisherError(
          `${series}: the store returned a flow release without its first_period_start`,
        );
      }
      if (first !== `${metric.series_start}T00:00:00Z`) {
        throw new PublisherError(
          `${series}: series_start ${metric.series_start} differs from its first released period, which starts ${first}; a released flow keeps its series_start`,
        );
      }
    }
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
      );
    }
    if (!result.release || result.decision.published_value === null) continue;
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
        throw new PublisherError(`correction of ${series}: no earlier item to replace`);
      if (
        metric.kind === "flow" &&
        (!replaced.released ||
          replaced.item.period_start !== item.period_start ||
          replaced.item.period_end !== item.period_end)
      ) {
        throw new PublisherError(
          `correction of ${series}: a flow correction recomputes the period its item released`,
        );
      }
      item.replaces = replaced.item.item_id;
    }
    items.push(item);
  }
  if (key.revision > 1 && items.length === 0) {
    throw new PublisherError("a correction must correct at least one item");
  }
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
    throw new PublisherError("saved commitment does not match its root");
  }
  return {
    root: commit.root,
    tree_size: commit.tree_size,
    leaves: commit.leaves.map((l) => ({ ...l, inclusion_path: inclusionPath(all, l.leaf_index) })),
    padding: commit.padding,
  };
}

/**
 * The declaration a snapshot creates, from its saved steps; once anchored,
 * in the mode and under the key its anchor step recorded.
 */
export function declarationArgs(ctx: PublisherContext, state: SnapshotState): DeclarationArgs {
  const { decide, commit, compute } = state;
  if (!decide || !commit || !compute)
    throw new PublisherError("declaration needs decide and commit");
  const mode = state.anchor?.mode ?? ctx.config.mode;
  const plan = state.log;
  if (!plan) throw new PublisherError("declaration needs the log step");
  const logged = plan.history === "log" ? plan : null;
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
    signing_key_id: state.anchor?.signing_key_id ?? ctx.adapters.signer.keyId,
    revision: String(state.key.revision),
    supersedes: state.supersedes,
    observers: logged ? [...logged.observers] : [...(ctx.config.observers ?? [])],
    history: logged ? { ...logged.declaration_history } : null,
  };
}

async function stepAnchor(ctx: PublisherContext, state: SnapshotState): Promise<AnchorOutput> {
  const commandId = declarationCommandId(state.key);
  const args = declarationArgs(ctx, state);
  const plan = state.log;
  const { ledger } = ctx.adapters;
  // A stored plan is JSON: an action this version does not know is refused, never anchored as a create.
  if (plan?.history === "log" && plan.action !== "create" && plan.action !== "advance")
    throw new PublisherError(
      `snapshot ${state.key.date} r${state.key.revision} was planned with unknown log action ${JSON.stringify(plan.action)}`,
    );
  const ref =
    plan?.history === "log" && plan.action === "advance" && args.history?.previous
      ? await ledger.advanceDeclaration(args.history.previous, args, commandId)
      : await ledger.createDeclaration(args, commandId);
  if (!TIMESTAMP_RE.test(ref.record_time)) {
    throw new PublisherError(`ledger returned a malformed record time ${ref.record_time}`);
  }
  return {
    ...ref,
    command_id: commandId,
    mode: ctx.config.mode,
    signing_key_id: ctx.adapters.signer.keyId,
  };
}

/**
 * Refuses to sign under a key other than the one the declaration names: a
 * snapshot anchored before a key rotation is finished with the key it was
 * anchored under (restore that key's signer), never re-keyed.
 */
function checkSigningKey(ctx: PublisherContext, key: SnapshotKey, anchor: AnchorOutput): void {
  if (anchor.signing_key_id !== ctx.adapters.signer.keyId) {
    throw new PublisherError(
      `snapshot ${key.date} r${key.revision} was anchored under signing key ${anchor.signing_key_id}; resume it with that key, not ${ctx.adapters.signer.keyId}`,
    );
  }
}

async function stepSign(ctx: PublisherContext, state: SnapshotState): Promise<SignOutput> {
  const { decide, commit, anchor } = state;
  if (!decide || !commit || !anchor) throw new PublisherError("sign needs decide, commit, anchor");
  checkSigningKey(ctx, state.key, anchor);
  const commitment = savedCommitment(commit);
  const byId = new Map(decide.items.map((i) => [i.item_id, i]));
  const items: CadfItem[] = [];
  for (const leaf of commitment.leaves) {
    const item = byId.get(leaf.item_id);
    if (!item) throw new PublisherError(`committed item ${leaf.item_id} is not in the decide step`);
    const stamped = stampAnchor(item, anchor, commitment);
    items.push(await signItem(stamped, ctx.adapters.signer));
  }
  return { items };
}

/** Published path of a snapshot's archive object. */
export function archiveSnapshotKey(key: SnapshotKey): string {
  return `${key.feed_id}/archive/${key.date}/r${key.revision}.json`;
}

/** Published path of a methodology version. */
export function archiveMethodologyKey(methodology: Methodology): string {
  return `${methodology.feed_id}/methodology/${methodology.name}.json`;
}

/**
 * The archive entry of a completed snapshot (SPEC.md 9.4). In a feed with a
 * log it carries the log members as of its own declaration (`log`, from
 * `archiveLogMembers`); the server serves `log_proof` against the current head.
 */
export function archiveSnapshot(
  ctx: PublisherContext,
  state: SnapshotState,
  log: Awaited<ReturnType<typeof archiveLogMembers>> = null,
): ArchiveSnapshot {
  const { compute, commit, anchor, sign } = state;
  if (!compute || !commit || !anchor || !sign) throw new PublisherError("archive needs sign");
  return {
    revision: String(state.key.revision),
    as_of: snapshotAsOf(state.key.date),
    methodology_url: ctx.config.methodologyUrl(ctx.methodology.name),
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
      ...(log ? { log_index: log.log_index, history: log.history } : {}),
    },
    ...(log ? { log_proof: log.log_proof, consistency_proof: log.consistency_proof } : {}),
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
  if (key.revision === 1) {
    // The rules read the releases before this date; a later date decided
    // already would leave this one's flow periods overlapping it (SPEC.md 4.4).
    // A past date changes only through a correction. Checked before opening,
    // so a refused date leaves nothing behind.
    const latest = await store.latestDecidedDate(key.feed_id);
    if (latest !== null && latest > key.date && !(await store.loadSnapshot(key))?.decide) {
      throw new PublisherError(
        `snapshot ${key.date}: ${latest} is already decided; a date is decided only after every earlier one, and a past date changes only through a correction`,
      );
    }
  }
  let state = await store.openSnapshot(key, supersedes);
  const save = async <S extends StepName>(step: S, output: StepOutputs[S]): Promise<void> => {
    await store.saveStep(key, step, output);
    state = { ...state, [step]: output };
  };

  const hash = methodologyHash(ctx.methodology);
  if (state.compute && state.compute.methodology_sha256 !== hash && !state.decide) {
    // The methodology changed (a deploy) after this snapshot was computed and
    // before anything was decided from it. Nothing was decided, committed or
    // published, so compute again under the current methodology rather than
    // leaving the day, and every later day, stuck.
    await store.discardCompute(key);
    const { compute: _discarded, ...rest } = state;
    state = rest;
  }
  if (!state.compute) await save("compute", await stepCompute(ctx, key));
  const compute = state.compute;
  if (!compute || compute.methodology_sha256 !== hash) {
    // Decided under another methodology: the archive and declaration must name
    // the methodology the decision used, so only that methodology may finish it.
    throw new PublisherError(
      `snapshot ${key.date} r${key.revision} was decided under methodology ${compute?.methodology_sha256}; resume it with that methodology`,
    );
  }
  if (!state.decide) await save("decide", await stepDecide(ctx, key, compute, only));
  const decide = state.decide;
  if (!decide) throw new PublisherError("decide step missing after save");
  const stale = decide.items.find(
    (i) => i.evidence.methodology_sha256 !== compute.methodology_sha256,
  );
  if (stale) {
    // Only overlapping runs of one feed produce this (see `Store`); fail
    // closed before anything is anchored.
    throw new PublisherError(
      `snapshot ${key.date} r${key.revision}: decided under methodology ${stale.evidence.methodology_sha256} but computed under ${compute.methodology_sha256}; runs of one feed overlapped`,
    );
  }
  if (decide.items.length === 0) return { key, status: "empty", state };
  if (!state.commit) await save("commit", stepCommit(ctx, decide));
  // A snapshot anchored before the feed had a log has no log step and needs none.
  if (!state.log && !state.anchor) {
    const plan = await planLog(ctx, state);
    await save("log", plan);
    if (plan.history === "log") state = { ...state, log_index: plan.log_index };
  }
  if (!state.anchor) await save("anchor", await stepAnchor(ctx, state));
  if (!state.publish) await settleLog(ctx, state);
  if (!state.sign) await save("sign", await stepSign(ctx, state));
  if (!state.archive) await save("archive", await stepArchive(ctx, state));
  if (!state.publish) {
    await save("publish", { published_at: isoSeconds(ctx.adapters.clock.now()) });
  }
  return { key, status: "published", state };
}

/**
 * Runs (or resumes) revision 1 of the snapshot for `date`. A late run
 * publishes the missed day: `as_of` is the day described, and the
 * declaration's record time shows when it was made. Refused once a later date
 * is decided: dates are decided oldest first.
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
 * release rules read the releases before it, so dates run in order. Uses
 * `Store.incompleteDates` when the store offers it.
 */
export async function runThrough(
  ctx: PublisherContext,
  throughDate: string,
): Promise<SnapshotResult[]> {
  const start = ctx.config.feedStart;
  if (!start) throw new PublisherError("config.feedStart is required to run through a date");
  if (throughDate < start) return [];
  const { store } = ctx.adapters;
  const dates = store.incompleteDates
    ? await store.incompleteDates(ctx.methodology.feed_id, start, throughDate)
    : Array.from({ length: daysBetween(start, throughDate) + 1 }, (_, i) => addDays(start, i));
  const results: SnapshotResult[] = [];
  for (const date of dates) {
    const key = { feed_id: ctx.methodology.feed_id, date, revision: 1 };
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
  if (!latest) throw new PublisherError(`no snapshot for ${date} to correct`);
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
 * earlier one. A person starts it; nothing calls it automatically.
 */
export async function runCorrection(
  ctx: PublisherContext,
  date: string,
  series: readonly string[],
  options: CorrectionOptions = {},
): Promise<SnapshotResult> {
  if (series.length === 0) throw new PublisherError("a correction names at least one series");
  const known = new Map(ctx.methodology.metrics.map((m) => [seriesKey(m), m]));
  for (const s of series) {
    const metric = known.get(s);
    if (!metric) throw new PublisherError(`unknown series ${s}`);
    // Checked again at decide; refusing here opens no revision for nothing.
    if (isFrozen(ctx.methodology, metric)) {
      throw new PublisherError(`correction of ${s}: the metric is frozen; nothing to correct`);
    }
    if (!isReleaseDay(metric.rule.schedule, date)) {
      throw new PublisherError(
        `correction of ${s}: ${date} is not a ${metric.rule.schedule} release day; nothing to correct`,
      );
    }
  }
  const feedId = ctx.methodology.feed_id;
  const { store } = ctx.adapters;
  const latest = await latestRevision(ctx, date);
  if (!latest) throw new PublisherError(`no snapshot for ${date} to correct`);
  const checkDecided = (state: SnapshotState): void => {
    // Once a correction's decision is saved, the series it corrects are
    // fixed: refuse a different list rather than silently publishing (or
    // reporting) other series than the caller asked for.
    if (!state.decide) return;
    const decided = new Set(state.decide.items.map(itemSeries));
    if (decided.size !== new Set(series).size || series.some((s) => !decided.has(s))) {
      throw new PublisherError(
        `revision ${state.key.revision} of ${date} is ${state.publish ? "a" : "an unfinished"} correction of ${[...decided].join(", ")}; resume it with those series`,
      );
    }
  };
  const target = options.revision;
  if (target !== undefined) {
    if (target < 2) throw new PublisherError(`a correction's revision is 2 or more, not ${target}`);
    const latestRev = latest.key.revision;
    if (latestRev === target && isSnapshotComplete(latest)) {
      // Already finished (a retry after the revision was published).
      checkDecided(latest);
      return { key: latest.key, status: latest.publish ? "published" : "empty", state: latest };
    }
    const next = latest.publish || latestRev === 1 ? latestRev + 1 : latestRev;
    if (next !== target) {
      throw new PublisherError(
        `revision ${target} of ${date} is not the correction to run (revision ${latestRev} is the latest)`,
      );
    }
  }
  if (!latest.publish) {
    if (latest.key.revision === 1) {
      throw new PublisherError(`finish revision 1 of ${date} before correcting it`);
    }
    // Resume an unfinished correction.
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
    if (!replaced) throw new PublisherError(`correction of ${s}: no earlier item to replace`);
    if (known.get(s)?.kind === "flow" && !replaced.released) {
      throw new PublisherError(
        `correction of ${s}: its item on ${date} repeats an earlier period; only the item that released a period can be corrected`,
      );
    }
  }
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
