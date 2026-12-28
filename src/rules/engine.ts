/**
 * The CADF release-rule engine (SPEC.md section 4). Pure: it decides, for one
 * metric series and one snapshot, whether the published value changes,
 * and to what. Every rule part is configured in the methodology; no metric is
 * named here.
 */

import { assetText, dimensionsText } from "../core/item.js";
import type { HashedItem, Release } from "../core/types.js";
import type {
  Contribution,
  DecisionOutcome,
  Disclosure,
  LargeChangeHoldout,
  Methodology,
  MethodologyMetric,
  MetricDecision,
  MetricValue,
  Period,
  PreviousRelease,
  ReleaseRule,
} from "../publisher/types.js";
import { decCmp, decMul, decRoundDown, decSub, decSum, normalizeDecimal } from "./decimal.js";
import { nextReleaseAt, valueInstant } from "./schedule.js";

/** A series: a metric key, an asset and dimensions (SPEC.md 3.3). */
export type SeriesRef = Pick<MethodologyMetric, "key" | "asset" | "dimensions">;

/** Series key: `<metric key>:<asset>`, plus `:<dims>` when it has dimensions, as in its item ids. */
export function seriesKey(series: SeriesRef): string {
  const dims = dimensionsText(series.dimensions);
  const key = `${series.key}:${assetText(series.asset)}`;
  return dims === "all" ? key : `${key}:${dims}`;
}

/** The `seriesKey` of an item. */
export function seriesKeyOf(item: Pick<HashedItem, "metric" | "asset" | "dimensions">): string {
  return seriesKey({ key: item.metric, asset: item.asset, dimensions: item.dimensions });
}

/**
 * The series a person means by `name`: its `seriesKey`, or the same without
 * the asset (`<metric key>[:<dims>]`) when one series alone fits. Null for none.
 */
export function findSeries(metrics: readonly SeriesRef[], name: string): string | null {
  if (metrics.some((m) => seriesKey(m) === name)) return name;
  const short = metrics.filter((m) => {
    const dims = dimensionsText(m.dimensions);
    return name === (dims === "all" ? m.key : `${m.key}:${dims}`);
  });
  return short.length === 1 && short[0] ? seriesKey(short[0]) : null;
}

/** The metric's release rule; one without a rule releases its value with every snapshot. */
export function ruleOf(metric: Pick<MethodologyMetric, "rule">): ReleaseRule {
  return metric.rule ?? {};
}

/** True when the metric is frozen by its rule or by a file-level `freeze_tags` tag. */
export function isFrozen(
  methodology: Pick<Methodology, "freeze_tags">,
  metric: Pick<MethodologyMetric, "rule" | "tags">,
): boolean {
  const { freeze_tags: frozen = [] } = methodology;
  return ruleOf(metric).freeze === true || (metric.tags ?? []).some((t) => frozen.includes(t));
}

/**
 * `privacy.suppression` as this publisher writes it: the rule parts that can
 * hold something back, joined by `; `, or `none`. Parts are listed whether or
 * not they changed the number this time, so the text never says that one did.
 */
export function suppressionString(rule: ReleaseRule, frozen: boolean): string {
  const parts: string[] = [];
  if (rule.round_down) parts.push(`round_down-${normalizeDecimal(rule.round_down)}`);
  if (rule.never_decrease) parts.push("never_decrease");
  if (rule.large_change_holdout) parts.push("large_change_holdout");
  if (rule.max_share) parts.push(`max_share-${normalizeDecimal(rule.max_share)}`);
  if (rule.min_contributors) parts.push(`min_contributors-${rule.min_contributors}`);
  if (frozen) parts.push("freeze");
  return parts.join("; ") || "none";
}

/**
 * The period a flow releases in the snapshot at `asOf`: from the end of its
 * last released period, or `series_start` before the first, to the instant
 * its rule allows. Null when there is nothing new. A withdrawn period
 * (`RuleInput.withdrawnThrough`) stays a gap.
 */
export function flowPeriod(
  metric: SeriesRef & Pick<MethodologyMetric, "rule" | "series_start">,
  asOf: string,
  previous: Pick<PreviousRelease, "period_end"> | null,
  withdrawnThrough: string | null = null,
): Period | null {
  const released = previous ? previous.period_end : metric.series_start;
  if (released === undefined)
    throw new Error(
      `flow ${seriesKey(metric)} has no ${previous ? "period_end in its last release" : "series_start"}`,
    );
  const start =
    withdrawnThrough !== null && withdrawnThrough > released ? withdrawnThrough : released;
  const end = valueInstant(ruleOf(metric), asOf);
  return end !== null && end > start ? { start, end } : null;
}

/**
 * The holdout threshold: the last step whose `at_least` is at most the
 * `threshold_by` metric's true value. With no `threshold_by`, the first step.
 * When the selecting value is unknown, the smallest threshold of any step
 * (the strictest choice).
 */
export function holdoutThreshold(
  holdout: LargeChangeHoldout,
  thresholdByValue: string | null,
): string {
  const [first, ...rest] = holdout.steps;
  if (!first) throw new Error("large_change_holdout has no steps");
  if (holdout.threshold_by === undefined) return first.threshold;
  if (thresholdByValue === null) {
    return rest.reduce(
      (min, s) => (decCmp(s.threshold, min) < 0 ? s.threshold : min),
      first.threshold,
    );
  }
  let chosen = first.threshold;
  for (const step of holdout.steps) {
    if (decCmp(thresholdByValue, step.at_least) >= 0) chosen = step.threshold;
  }
  return chosen;
}

export interface RuleInput {
  /** The methodology entry; its `kind` selects the point or the flow rules. */
  metric: MethodologyMetric;
  /** From `isFrozen`. */
  frozen: boolean;
  /** The snapshot's instant. */
  asOf: string;
  /**
   * The true value, or null when there is none: nothing new to release, or
   * the source has no value yet. A point's is the level at
   * `valueInstant(rule, asOf)` or before it, a flow's the amount over
   * `flowPeriod` or a part of it; `cutoff` and `period_start` say which.
   */
  value: MetricValue | null;
  /** True value of the holdout's `threshold_by` metric in this snapshot, or null. */
  thresholdByValue: string | null;
  /** The series' latest release before `asOf`, or null. */
  previous: PreviousRelease | null;
  /**
   * The latest `value_as_of` the publisher withdrew (`Store.latestWithdrawal`),
   * or null. A snapshot releases nothing up to it: only a correction gives a
   * withdrawn value again. Default null.
   */
  withdrawnThrough?: string | null;
  /** The release decision time, `released_at` of a new release. */
  releasedAt: string;
}

export interface RuleResult {
  /** Never a `withdraw`: only a person's correction takes a value back. */
  decision: MetricDecision & { action: "release" | "hold" };
  /** The item's `release` block, or null when the metric is absent. */
  release: Release | null;
  /** The item's `privacy.suppression`. */
  suppression: string;
}

interface ContributorResult {
  total: string;
  counted: Contribution[];
  held_out: { contributor_id: string; rule: string }[];
  changed_contributors: number;
}

/**
 * Steps 2 to 5 of the contributor algorithm: value each contributor, hold
 * out large changes and concentrations at the previously counted value, and
 * sum. A contributor that left the scope is valued at 0.
 */
export function countContributors(
  rule: ReleaseRule,
  contributions: readonly Contribution[],
  previousCounted: readonly Contribution[] | undefined,
  thresholdByValue: string | null,
): ContributorResult {
  const prev = new Map((previousCounted ?? []).map((c) => [c.contributor_id, c.value]));
  const seen = new Set<string>();
  interface Row {
    id: string;
    value: string;
    before: string;
    disclosure: Disclosure | null;
    counted: string;
    held: string | null;
  }
  const rows: Row[] = [];
  for (const c of contributions) {
    if (seen.has(c.contributor_id)) throw new Error(`duplicate contributor ${c.contributor_id}`);
    seen.add(c.contributor_id);
    const value = normalizeDecimal(c.value);
    const before = prev.get(c.contributor_id) ?? "0";
    rows.push({
      id: c.contributor_id,
      value,
      before,
      disclosure: c.disclosure,
      counted: value,
      held: null,
    });
  }
  for (const [id, before] of prev) {
    if (!seen.has(id))
      rows.push({ id, value: "0", before, disclosure: null, counted: "0", held: null });
  }
  rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const holdout = rule.large_change_holdout;
  // `max_share` uses the holdout's exemption list (empty without a holdout): a
  // disclosed contributor's figure is already public, or it agreed, and the cap
  // protects contributors whose figure is not disclosed.
  const exemptList: readonly Disclosure[] = holdout?.exempt ?? [];
  const isExempt = (r: Row) => r.disclosure !== null && exemptList.includes(r.disclosure);
  const threshold = holdout ? holdoutThreshold(holdout, thresholdByValue) : null;

  // The holdout tests the signed change `V - C > T`: a large decrease passes
  // (`never_decrease`, when configured, holds the total). With no previous
  // release every C is 0, so the first release holds out every contributor
  // above the threshold until it is disclosed or the threshold grows past it.
  for (const r of rows) {
    if (threshold !== null && !isExempt(r) && decCmp(decSub(r.value, r.before), threshold) > 0) {
      r.counted = r.before;
      r.held = "large_change_holdout";
    }
  }

  if (rule.max_share !== undefined) {
    const share = rule.max_share;
    for (;;) {
      const total = decSum(rows.map((r) => r.counted));
      if (decCmp(total, "0") <= 0) break;
      const limit = decMul(share, total);
      const violators = rows.filter(
        (r) => !isExempt(r) && decCmp(r.counted, r.before) !== 0 && decCmp(r.counted, limit) > 0,
      );
      if (violators.length === 0) break;
      for (const r of violators) {
        r.counted = r.before;
        r.held = "max_share";
      }
    }
  }

  return {
    total: decSum(rows.map((r) => r.counted)),
    counted: rows
      .filter((r) => !(decCmp(r.counted, "0") === 0 && decCmp(r.value, "0") === 0))
      .map((r) => ({ contributor_id: r.id, value: r.counted, disclosure: r.disclosure })),
    held_out: rows.flatMap((r) => (r.held ? [{ contributor_id: r.id, rule: r.held }] : [])),
    changed_contributors: rows.filter((r) => decCmp(r.counted, r.before) !== 0).length,
  };
}

function usesContributors(rule: ReleaseRule): boolean {
  return (
    rule.large_change_holdout !== undefined ||
    rule.max_share !== undefined ||
    rule.min_contributors !== undefined
  );
}

/** What a new release publishes, before it is written as a decision. */
interface Released {
  value: string;
  reasons: string[];
  outcomes: DecisionOutcome[];
  counted?: Contribution[];
  heldOut?: { contributor_id: string; rule: string }[];
}

/** Why a value that is due is held all the same. */
interface Held {
  reason: string;
  outcomes: DecisionOutcome[];
}

/**
 * Decides one metric series for one snapshot: a new release when its rule
 * allows a newer value and there is one, else a repeat of the last release,
 * or no item before the first.
 */
export function decideMetric(input: RuleInput): RuleResult {
  const { metric, frozen, asOf, value, previous, withdrawnThrough = null } = input;
  const rule = ruleOf(metric);
  const series = seriesKey(metric);
  const flow = metric.kind === "flow";
  if (previous && (previous.period_end !== undefined) !== flow) {
    throw new Error(
      `${series} is a ${metric.kind}, but its previous release ${flow ? "has no" : "has a"} period`,
    );
  }
  const suppression = suppressionString(rule, frozen);
  const trueValue = value ? normalizeDecimal(value.value) : null;
  const due = valueInstant(rule, asOf);
  const next = frozen ? null : nextReleaseAt(rule, asOf);
  const base = { metric_key: series, true_value: trueValue };

  const hold = ({ reason, outcomes }: Held, upToDate = false): RuleResult => {
    if (!previous)
      return {
        decision: {
          ...base,
          action: "hold",
          reason: `${reason}; never released, absent`,
          published_value: null,
          outcomes: [...outcomes, "absent"],
        },
        release: null,
        suppression,
      };
    return {
      decision: {
        ...base,
        action: "hold",
        reason,
        published_value: previous.published_value,
        ...(previous.counted ? { counted: previous.counted } : {}),
        outcomes,
        ...periodOf(previous.period_start, previous.period_end),
      },
      release: {
        value_as_of: previous.value_as_of,
        released_at: previous.released_at,
        ...(upToDate && next !== null ? { next_release_not_before: next } : {}),
      },
      suppression,
    };
  };

  if (frozen) return hold({ reason: "freeze: held at the last release", outcomes: ["frozen"] });
  /** Whether a value of `instant` is no news: released already, or withdrawn. */
  const settled = (instant: string): boolean =>
    (previous !== null && instant <= previous.value_as_of) ||
    (withdrawnThrough !== null && instant <= withdrawnThrough);
  if (due === null || settled(due))
    return hold({ reason: "no newer value is due", outcomes: ["not_due"] }, true);
  // A source may answer with an earlier level than asked, one released already included.
  if (!value || trueValue === null || settled(value.cutoff))
    return hold({ reason: `no value for ${due}`, outcomes: ["no_value"] });
  if (flow && value.period_start === undefined)
    throw new Error(`the true value of flow ${series} has no period_start`);

  const result = flow
    ? releaseFlow(series, rule, value, trueValue)
    : releasePoint(input, rule, value, trueValue);
  if ("reason" in result) return hold(result);
  const unchanged = previous !== null && decCmp(result.value, previous.published_value) === 0;
  return {
    decision: {
      ...base,
      action: "release",
      reason: [`value of ${value.cutoff}`, ...result.reasons].join("; "),
      published_value: result.value,
      ...(result.counted ? { counted: result.counted } : {}),
      ...(result.heldOut?.length ? { held_out: result.heldOut } : {}),
      outcomes: ["released", ...result.outcomes, unchanged ? "unchanged" : "changed"],
      ...(flow ? periodOf(value.period_start, value.cutoff) : {}),
    },
    release: {
      value_as_of: value.cutoff,
      released_at: input.releasedAt,
      // With an earlier level than was due, the one that is due can still come at any time.
      ...(next === null || value.cutoff < due ? {} : { next_release_not_before: next }),
    },
    suppression,
  };
}

function periodOf(
  start: string | undefined,
  end: string | undefined,
): Pick<MetricDecision, "period_start" | "period_end"> {
  return start === undefined || end === undefined ? {} : { period_start: start, period_end: end };
}

const NO_CONTRIBUTIONS: Held = {
  reason: "rule needs per-contributor values and the source returned none",
  outcomes: ["rule_input_missing"],
};

/** The value of a point's new release under the rule parts of RULES.md. */
function releasePoint(
  { previous, thresholdByValue }: RuleInput,
  rule: ReleaseRule,
  value: MetricValue,
  trueValue: string,
): Released | Held {
  const reasons: string[] = [];
  const outcomes: DecisionOutcome[] = [];
  let published = trueValue;
  let counted: Contribution[] | undefined;
  let heldOut: { contributor_id: string; rule: string }[] = [];

  if (usesContributors(rule)) {
    if (!value.contributions) return NO_CONTRIBUTIONS;
    const result = countContributors(
      rule,
      value.contributions,
      previous?.counted,
      thresholdByValue,
    );
    if (
      rule.min_contributors !== undefined &&
      decCmp(String(result.changed_contributors), rule.min_contributors) < 0
    ) {
      const unmet = `min_contributors-${rule.min_contributors}: ${result.changed_contributors} changed`;
      if (!previous) return { reason: unmet, outcomes: ["min_contributors_not_met"] };
      // Released all the same: value_as_of advances, the number and the counted values stay.
      return {
        value: previous.published_value,
        ...(previous.counted ? { counted: previous.counted } : {}),
        reasons: [`${unmet}; previous value kept`],
        outcomes: ["min_contributors_not_met"],
      };
    }
    published = result.total;
    counted = result.counted;
    heldOut = result.held_out;
    if (heldOut.length > 0) {
      outcomes.push("held_out");
      reasons.push(`${heldOut.length} contributor(s) held at their previously counted value`);
    }
  }

  if (rule.round_down !== undefined) published = decRoundDown(published, rule.round_down);
  if (rule.never_decrease && previous && decCmp(published, previous.published_value) < 0) {
    published = previous.published_value;
    outcomes.push("decrease_held");
    reasons.push("never_decrease: lower value held");
  }
  return { value: published, ...(counted ? { counted } : {}), heldOut, reasons, outcomes };
}

/** A flow's new release: the exact amount, so that periods add up, or held by `min_contributors`. */
function releaseFlow(
  series: string,
  rule: ReleaseRule,
  value: MetricValue,
  trueValue: string,
): Released | Held {
  if (rule.round_down !== undefined)
    throw new Error(`${series} is a flow and must not set round_down (RULES.md)`);
  if (rule.min_contributors !== undefined) {
    if (!value.contributions) return NO_CONTRIBUTIONS;
    const seen = new Set<string>();
    let active = 0;
    for (const c of value.contributions) {
      if (seen.has(c.contributor_id)) throw new Error(`duplicate contributor ${c.contributor_id}`);
      seen.add(c.contributor_id);
      if (decCmp(c.value, "0") !== 0) active++;
    }
    if (decCmp(String(active), rule.min_contributors) < 0)
      return {
        reason: `min_contributors-${rule.min_contributors}: ${active} contributed`,
        outcomes: ["min_contributors_not_met"],
      };
  }
  return {
    value: trueValue,
    reasons: [`period ${value.period_start}/${value.cutoff}`],
    outcomes: [],
  };
}

export interface ReleasePreview {
  metricKey: string;
  /** The earliest snapshot that can hold the next release. */
  releaseAt: string;
  /** What that release would publish if the true values stayed as they are now. Restricted. */
  decision: MetricDecision;
}

/**
 * Restricted preview: what the next scheduled release would publish if
 * today's true values held until then, so a person can act before it (mark a
 * contributor public or agreed). Null without a schedule. Points only: the
 * rule parts a person acts on are invalid on a flow.
 */
export function previewNextRelease(input: RuleInput): ReleasePreview | null {
  if (input.metric.kind === "flow")
    throw new Error(`${seriesKey(input.metric)} is a flow; previews are for points`);
  const releaseAt = nextReleaseAt(ruleOf(input.metric), input.asOf);
  if (releaseAt === null) return null;
  // The level read now stands for the one that will be due then.
  const cutoff = valueInstant(ruleOf(input.metric), releaseAt) ?? releaseAt;
  const value = input.value && { ...input.value, cutoff };
  const { decision } = decideMetric({ ...input, value, asOf: releaseAt });
  return { metricKey: decision.metric_key, releaseAt, decision };
}

/** A restricted decision report, for the operator and the release alert. Never published. */
export interface DecisionReport {
  restricted: true;
  feedId: string;
  asOf: string;
  revision: number;
  metrics: MetricDecision[];
  /** One line per metric, for the alert. Names no contributor. */
  summary: string[];
}

export function decisionReport(
  key: { feed_id: string; as_of: string; revision: number },
  decisions: readonly MetricDecision[],
): DecisionReport {
  return {
    restricted: true,
    feedId: key.feed_id,
    asOf: key.as_of,
    revision: key.revision,
    metrics: decisions.map((d) => ({ ...d })),
    summary: decisions.map((d) => {
      const tags = (d.outcomes ?? []).join(", ");
      const held = d.held_out?.length ? `, ${d.held_out.length} held out` : "";
      return `${d.metric_key}: ${d.action} ${d.published_value ?? "(absent)"} [${tags}${held}]`;
    }),
  };
}
