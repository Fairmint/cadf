/**
 * `@fairmint/cadf/runtime`: the scheduled feed job around the publisher
 * (`runJob`), with corrections, freezes, release previews and alerts behind
 * store and sink interfaces.
 *
 * @module @fairmint/cadf/runtime
 */
export {
  type AlertLog,
  type AlertSink,
  type ErrorDetailOptions,
  errorLogFields,
  logAlertSink,
  previewLines,
} from "./alerts.js";
export {
  type CorrectionRequest,
  CorrectionRequestError,
  type CorrectionStatus,
  checkCorrectionRequest,
  MemoryCorrectionQueue,
  type NewCorrectionRequest,
} from "./corrections.js";
export {
  assertFreezeChange,
  checkFreezeTarget,
  type EffectiveMethodologyOptions,
  effectiveMethodology,
  effectiveMethodologyAt,
  type FreezeChange,
  FreezeConflictError,
  type FreezeRecord,
  type FreezeStore,
  type FreezeTarget,
  type FreezeTargetKind,
  freezeStatus,
  MemoryFreezeStore,
  methodologyWithHash,
  unknownFreezeTargets,
} from "./freeze.js";
export { MemoryPreviewLog, type PreviewLog } from "./previews.js";
export {
  type CorrectionQueue,
  type CorrectionTask,
  type JobDeps,
  type JobResult,
  lastFullDay,
  nextQuarterEnd,
  runJob,
} from "./run.js";
