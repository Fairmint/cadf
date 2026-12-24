/**
 * `@fairmint/cadf/rules`: the release rule engine (SPEC.md 4): release
 * schedules, exact decimal arithmetic, and the decision whether and what a
 * metric releases in a snapshot.
 *
 * @module @fairmint/cadf/rules
 */
export {
  decCmp,
  decMul,
  decRoundDown,
  decSub,
  decSum,
  isDecimal,
  normalizeDecimal,
} from "./decimal.js";
export {
  countContributors,
  type DecisionReport,
  decideMetric,
  decisionReport,
  findSeries,
  flowPeriod,
  holdoutThreshold,
  isFrozen,
  previewNextRelease,
  type ReleasePreview,
  type RuleInput,
  type RuleResult,
  ruleOf,
  type SeriesRef,
  seriesKey,
  seriesKeyOf,
  suppressionString,
} from "./engine.js";
export {
  addDuration,
  addSeconds,
  durationSeconds,
  isInstant,
  isScheduled,
  latestScheduled,
  nextReleaseAt,
  nextScheduled,
  type Schedule,
  scheduledBetween,
  secondsBetween,
  toInstant,
  valueInstant,
} from "./schedule.js";
