/**
 * `@fairmint/cadf/rules`: the release rule engine (SPEC.md 4): calendar
 * dates, exact decimal arithmetic, and the decision whether and what a
 * metric releases on a day.
 *
 * @module @fairmint/cadf/rules
 */
export {
  addDays,
  dateOfCutoff,
  dayCutoff,
  daysBetween,
  flowPeriod,
  isQuarterEnd,
  isReleaseDay,
  lagDays,
  nextReleaseDate,
  nextReleaseNotBefore,
  periodValueAsOf,
  snapshotAsOf,
} from "./dates.js";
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
  holdoutThreshold,
  isFrozen,
  previewNextRelease,
  type ReleasePreview,
  type RuleInput,
  type RuleResult,
  seriesKey,
  suppressionString,
  valueDate,
} from "./engine.js";
