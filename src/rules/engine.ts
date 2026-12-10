/**
 * The CADF release-rule engine (SPEC.md section 4). Pure: it decides, for one
 * metric series and one snapshot date, whether the published value changes,
 * and to what. Every rule part is generic and configured in the methodology;
 * no metric is named here.
 */

import type { Release } from "../core/types.js";
import type {
  Contribution,
  DecisionOutcome,
  Disclosure,
  LargeChangeHoldout,
  Methodology,
  MethodologyMetric,
  MetricDecision,
  MetricValue,
  PreviousRelease,
  ReleaseRule,
} from "../publisher/types.js";
import {
  addDays,
  isReleaseDay,
  lagDays,
  nextReleaseDate,
  nextReleaseNotBefore,
  periodValueAsOf,
} from "./dates.js";
import { decCmp, decMul, decRoundDown, decSub, decSum, normalizeDecimal } from "./decimal.js";

/** Series key of a metric: its key, plus `:<k=v,...>` (sorted) when it has dimensions. */
export function seriesKey(metric: Pick<MethodologyMetric, "key" | "dimensions">): string {
  const dims = Object.entries(metric.dimensions)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`);
  return dims.length === 0 ? metric.key : `${metric.key}:${dims.join(",")}`;
}

/** True when the metric is frozen by its rule or by a file-level `freeze_tags` tag. */
export function isFrozen(
  methodology: Pick<Methodology, "freeze_tags">,
  metric: MethodologyMetric,
): boolean {
  return metric.rule.freeze || metric.tags.some((t) => methodology.freeze_tags.includes(t));
}

/** The date whose data a snapshot for `date` publishes under this rule. */
export function valueDate(rule: ReleaseRule, date: string): string {
  return addDays(date, -lagDays(rule));
}

/**
 * `privacy.suppression`: the configured rule parts in SPEC.md table order,
 * joined by `; `. Parts are listed whether or not they changed the number
 * this time, so the string never reveals that a part fired.
 */
export function suppressionString(rule: ReleaseRule, frozen: boolean): string {
  const parts: string[] = [rule.schedule];
  if (lagDays(rule) > 0) parts.push(`lag_days-${lagDays(rule)}`);
  if (rule.round_down !== null) parts.push(`round_down-${normalizeDecimal(rule.round_down)}`);
  if (rule.never_decrease) parts.push("never_decrease");
  if (rule.large_change_holdout !== null) parts.push("large_change_holdout");
  if (rule.max_share !== null) parts.push(`max_share-${normalizeDecimal(rule.max_share)}`);
  if (rule.min_contributors !== null) {
    parts.push(`min_contributors-${normalizeDecimal(rule.min_contributors)}`);
  }
  if (frozen) parts.push("freeze");
  return parts.join("; ");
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
  if (holdout.threshold_by === null) return first.threshold;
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
  /** Snapshot date `YYYY-MM-DD`. */
  date: string;
  /**
   * The true value, or null when none was computed. A point's is the level
   * at the end of `valueDate(rule, date)`. A flow's is the amount over the
   * period it would release (`flowPeriod`), `[period_start, cutoff)`; null
   * when there is no new period.
   */
  value: MetricValue | null;
  /** True value of the holdout's `threshold_by` metric in this snapshot, or null. */
  thresholdByValue: string | null;
  /** The series' latest release before `date`, or null. */
  previous: PreviousRelease | null;
  /** The release decision time, `released_at` of a new release. */
  releasedAt: string;
}

export interface RuleResult {
  decision: MetricDecision;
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
  // `max_share` uses the holdout's exemption list; with no holdout configured,
  // no contributor is exempt from it. A disclosed contributor (its figure is
  // already public, or it agreed) may exceed the share: the cap protects
  // contributors whose figure is not disclosed.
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

  if (rule.max_share !== null) {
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
    rule.large_change_holdout !== null || rule.max_share !== null || rule.min_contributors !== null
  );
}

/** Decides one metric series for one snapshot, by the point or flow rules of its kind. */
export function decideMetric(input: RuleInput): RuleResult {
  if (input.previous) {
    const hasPeriod =
      input.previous.period_start !== undefined || input.previous.period_end !== undefined;
    if (hasPeriod !== (input.metric.kind === "flow")) {
      throw new Error(
        `${seriesKey(input.metric)} is a ${input.metric.kind}, but its previous release ${hasPeriod ? "has a" : "has no"} period`,
      );
    }
  }
  return input.metric.kind === "flow" ? decideFlow(input) : decidePoint(input);
}

/** SPEC.md 4.2 and 4.3: a level, held at its last release between releases. */
function decidePoint(input: RuleInput): RuleResult {
  const { metric, frozen, date, value, previous } = input;
  const rule = metric.rule;
  const suppression = suppressionString(rule, frozen);
  const nextNotBefore = frozen ? null : nextReleaseNotBefore(rule.schedule, date);
  const series = seriesKey(metric);
  const trueValue = value ? normalizeDecimal(value.value) : null;

  const hold = (reason: string, outcomes: DecisionOutcome[]): RuleResult => {
    if (!previous) {
      return {
        decision: {
          metric_key: series,
          action: "hold",
          reason: `${reason}; never released, absent`,
          true_value: trueValue,
          published_value: null,
          outcomes: [...outcomes, "absent"],
        },
        release: null,
        suppression,
      };
    }
    return {
      decision: {
        metric_key: series,
        action: "hold",
        reason,
        true_value: trueValue,
        published_value: previous.published_value,
        ...(previous.counted ? { counted: previous.counted } : {}),
        outcomes,
      },
      release: {
        schedule: rule.schedule,
        value_as_of: previous.value_as_of,
        released_at: previous.released_at,
        next_release_not_before: nextNotBefore,
      },
      suppression,
    };
  };

  if (frozen) return hold("freeze: held at the last released value", ["frozen"]);
  if (!isReleaseDay(rule.schedule, date)) {
    return hold(`${rule.schedule}: not a release day`, ["not_release_day"]);
  }
  if (!value || trueValue === null) return hold("no true value for the value date", ["no_value"]);

  const reasons: string[] = [`${rule.schedule}: release day`];
  const outcomes: DecisionOutcome[] = ["released"];
  let total = trueValue;
  let counted: Contribution[] | undefined;
  let heldOut: { contributor_id: string; rule: string }[] = [];

  if (usesContributors(rule)) {
    if (!value.contributions) {
      return hold("rule needs per-contributor values and the source returned none", [
        "rule_input_missing",
      ]);
    }
    const result = countContributors(
      rule,
      value.contributions,
      previous?.counted,
      input.thresholdByValue,
    );
    if (
      rule.min_contributors !== null &&
      decCmp(String(result.changed_contributors), rule.min_contributors) < 0
    ) {
      if (!previous) {
        return hold(
          `min_contributors-${rule.min_contributors}: ${result.changed_contributors} changed`,
          ["min_contributors_not_met"],
        );
      }
      // A release day: value_as_of advances, the number and counted values stay.
      reasons.push(`min_contributors-${rule.min_contributors} not met; previous value kept`);
      outcomes.push("min_contributors_not_met", "unchanged");
      return {
        decision: {
          metric_key: series,
          action: "release",
          reason: reasons.join("; "),
          true_value: trueValue,
          published_value: previous.published_value,
          ...(previous.counted ? { counted: previous.counted } : {}),
          outcomes,
        },
        release: {
          schedule: rule.schedule,
          value_as_of: valueDate(rule, date),
          released_at: input.releasedAt,
          next_release_not_before: nextNotBefore,
        },
        suppression,
      };
    }
    total = result.total;
    counted = result.counted;
    heldOut = result.held_out;
    if (heldOut.length > 0) {
      outcomes.push("held_out");
      reasons.push(`${heldOut.length} contributor(s) held at their previously counted value`);
    }
  }

  let published = total;
  if (rule.round_down !== null) published = decRoundDown(published, rule.round_down);
  if (rule.never_decrease && previous && decCmp(published, previous.published_value) < 0) {
    published = previous.published_value;
    outcomes.push("decrease_held");
    reasons.push("never_decrease: lower value held");
  }
  outcomes.push(
    previous && decCmp(published, previous.published_value) === 0 ? "unchanged" : "changed",
  );

  return {
    decision: {
      metric_key: series,
      action: "release",
      reason: reasons.join("; "),
      true_value: trueValue,
      published_value: published,
      ...(counted ? { counted } : {}),
      ...(heldOut.length > 0 ? { held_out: heldOut } : {}),
      outcomes,
    },
    release: {
      schedule: rule.schedule,
      value_as_of: valueDate(rule, date),
      released_at: input.releasedAt,
      next_release_not_before: nextNotBefore,
    },
    suppression,
  };
}

/**
 * SPEC.md 4.4: an amount over `[period_start, period_end)`. A release
 * publishes the value over the period the source computed, unrounded so
 * adjacent periods add up (`round_down` is invalid on a flow); a hold repeats the value, period, `value_as_of` and
 * `released_at` of the series' last release.
 */
function decideFlow(input: RuleInput): RuleResult {
  const { metric, frozen, date, value, previous } = input;
  const rule = metric.rule;
  const suppression = suppressionString(rule, frozen);
  const nextNotBefore = frozen ? null : nextReleaseNotBefore(rule.schedule, date);
  const series = seriesKey(metric);
  const trueValue = value ? normalizeDecimal(value.value) : null;

  const hold = (reason: string, outcomes: DecisionOutcome[]): RuleResult => {
    if (!previous) {
      return {
        decision: {
          metric_key: series,
          action: "hold",
          reason: `${reason}; never released, absent`,
          true_value: trueValue,
          published_value: null,
          outcomes: [...outcomes, "absent"],
        },
        release: null,
        suppression,
      };
    }
    const { period_start, period_end } = previous;
    if (period_start === undefined || period_end === undefined) {
      throw new Error(`the previous release of flow ${series} has no period`);
    }
    return {
      decision: {
        metric_key: series,
        action: "hold",
        reason,
        true_value: trueValue,
        published_value: previous.published_value,
        outcomes,
        period_start,
        period_end,
      },
      release: {
        schedule: rule.schedule,
        value_as_of: previous.value_as_of,
        released_at: previous.released_at,
        next_release_not_before: nextNotBefore,
      },
      suppression,
    };
  };

  if (frozen) return hold("freeze: held at the last released period", ["frozen"]);
  if (!isReleaseDay(rule.schedule, date)) {
    return hold(`${rule.schedule}: not a release day`, ["not_release_day"]);
  }
  if (!value || trueValue === null) {
    return previous
      ? hold("no new period: the value date is not after the last released period", [
          "no_new_period",
        ])
      : hold("no true value for the value date", ["no_value"]);
  }
  if (value.period_start === undefined) {
    throw new Error(`the true value of flow ${series} has no period_start`);
  }
  const period = { start: value.period_start, end: value.cutoff };

  if (rule.min_contributors !== null) {
    if (!value.contributions) {
      // SPEC 4.4: a flow is held only when its gate failed; an unevaluated gate
      // did not, so the snapshot waits until the amount can be decided.
      throw new Error(
        `${series} is a flow with min_contributors and the source returned no per-contributor values; it cannot be held for that`,
      );
    }
    const seen = new Set<string>();
    let active = 0;
    for (const c of value.contributions) {
      if (seen.has(c.contributor_id)) throw new Error(`duplicate contributor ${c.contributor_id}`);
      seen.add(c.contributor_id);
      if (decCmp(c.value, "0") !== 0) active++;
    }
    if (decCmp(String(active), rule.min_contributors) < 0) {
      return hold(`min_contributors-${rule.min_contributors}: ${active} contributed`, [
        "min_contributors_not_met",
      ]);
    }
  }

  if (rule.round_down !== null) {
    throw new Error(`${series} is a flow and must not set round_down (SPEC 4.4)`);
  }
  const published = trueValue;
  return {
    decision: {
      metric_key: series,
      action: "release",
      reason: `${rule.schedule}: release day; period ${period.start}/${period.end}`,
      true_value: trueValue,
      published_value: published,
      outcomes: [
        "released",
        previous && decCmp(published, previous.published_value) === 0 ? "unchanged" : "changed",
      ],
      period_start: period.start,
      period_end: period.end,
    },
    release: {
      schedule: rule.schedule,
      value_as_of: periodValueAsOf(period),
      released_at: input.releasedAt,
      next_release_not_before: nextNotBefore,
    },
    suppression,
  };
}

export interface ReleasePreview {
  metricKey: string;
  /** Snapshot date of the next release the schedule allows. */
  releaseDate: string;
  /** What that release would publish if the true values stayed as they are now. Restricted. */
  decision: MetricDecision;
}

/**
 * Restricted preview: what the next release would publish if today's true
 * values held until then. Sent before a quarter ends so a person can mark a
 * contributor public or agreed in time. `input.date` is today's snapshot date.
 * Points only: the rules a person acts on before a release (a holdout,
 * `max_share`) are invalid on a flow.
 */
export function previewNextRelease(input: RuleInput): ReleasePreview {
  if (input.metric.kind === "flow") {
    throw new Error(`${seriesKey(input.metric)} is a flow; previews are for points`);
  }
  const releaseDate = nextReleaseDate(input.metric.rule.schedule, input.date);
  const result = decideMetric({ ...input, date: releaseDate });
  return {
    metricKey: result.decision.metric_key,
    releaseDate,
    decision: result.decision,
  };
}

/** A restricted decision report, for the operator and the release alert. Never published. */
export interface DecisionReport {
  restricted: true;
  feedId: string;
  date: string;
  revision: number;
  metrics: MetricDecision[];
  /** One line per metric, for the alert. Names no contributor. */
  summary: string[];
}

export function decisionReport(
  key: { feed_id: string; date: string; revision: number },
  decisions: readonly MetricDecision[],
): DecisionReport {
  return {
    restricted: true,
    feedId: key.feed_id,
    date: key.date,
    revision: key.revision,
    metrics: decisions.map((d) => ({ ...d })),
    summary: decisions.map((d) => {
      const tags = (d.outcomes ?? []).join(", ");
      const held = d.held_out?.length ? `, ${d.held_out.length} held out` : "";
      return `${d.metric_key}: ${d.action} ${d.published_value ?? "(absent)"} [${tags}${held}]`;
    }),
  };
}
