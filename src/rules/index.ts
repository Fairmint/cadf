/**
 * `@fairmint/cadf/rules`: the release rule engine (SPEC.md 7): calendar
 * dates, exact decimal arithmetic, and the decision whether and what a
 * metric releases on a day.
 */
export {
  addDays,
  dateOfCutoff,
  dayCutoff,
  daysBetween,
  isQuarterEnd,
  isReleaseDay,
  nextReleaseDate,
  nextReleaseNotBefore,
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
  lagDays,
  previewNextRelease,
  type ReleasePreview,
  type RuleInput,
  type RuleResult,
  seriesKey,
  suppressionString,
  valueDate,
} from "./engine.js";
