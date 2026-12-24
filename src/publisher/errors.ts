/**
 * The errors the package throws, and the safe facts a log may state about any
 * error of a run.
 *
 * An error's message can quote a source's private input, so a default log
 * never holds one. Every error the package makes carries a `code` instead: a
 * fixed word from `CADF_ERROR_CODES` that names the problem and no value. An
 * error a source throws keeps its class (a host recognizes its own, and
 * `SourceNotReadyError`); the publisher attaches where it happened to it, read
 * with `errorContext`.
 */
import type { StepName } from "./types.js";

/**
 * Every code. Stable: a code is never renamed or reused for another problem,
 * and a minor version may add one. docs/operating.md, "Error codes", says
 * what to do about each.
 */
export const CADF_ERROR_CODES = [
  /** A refusal with no code of its own. */
  "refused",
  /** The publisher's configuration cannot work (no feed start, a repeated observer). */
  "config_invalid",
  /** The methodology breaks a rule, or changes what a released series keeps (unit, kind, `series_start`). */
  "methodology_invalid",
  /** The methodology's name was already published with different content. */
  "methodology_name_reused",
  /** The snapshot was decided under another methodology than the ones at hand. */
  "methodology_mismatch",
  /** The snapshot was submitted or anchored under another signing key. */
  "signing_key_mismatch",
  /** A later snapshot is already decided. */
  "snapshot_order",
  /** The correction cannot be made as asked. */
  "correction_refused",
  /** A flow would be corrected no later than the item it replaces was released; retried. */
  "correction_too_early",
  /** An item would say it was released later than it is recorded, or a flow earlier than its last release; retried. */
  "release_too_early",
  /** The signer returned a signature its own public key does not verify. */
  "signature_invalid",
  /** No source, or one of another kind, is registered for a metric. */
  "source_not_registered",
  /** A source threw. */
  "source_failed",
  /** A source's inputs for the snapshot are not there yet; retried. */
  "source_not_ready",
  /** A source will never have the inputs for the snapshot. */
  "source_input_missing",
  /** A source did not answer in `PublisherConfig.sourceTimeoutMs`; retried. */
  "source_timeout",
  /** A source's answer is malformed or is not for what it was asked. */
  "source_answer_invalid",
  /** The local clock is ahead of the ledger's; retried. */
  "clock_skew",
  /** The ledger holds log entries the store does not: the store is an old copy. */
  "store_behind_ledger",
  /** The store returned something its contract rules out. */
  "store_invalid",
  /** Two runs of one feed overlapped. */
  "runs_overlapped",
  /** A saved step differs from the one being saved. */
  "step_conflict",
  /** Another writer appended to the feed's log first. */
  "log_conflict",
  /** An earlier snapshot holds the log entry before this one; retried. */
  "log_entry_held",
  /** The archive holds other bytes under this key. */
  "archive_conflict",
  /** The ledger's API could not be reached, or refused a request; retried. */
  "ledger_unavailable",
  /** The declaration given to the ledger client cannot be written. */
  "ledger_command_invalid",
  /** The ledger's answer is missing something or malformed. */
  "ledger_answer_invalid",
  /** The declaration to advance is no longer active. */
  "ledger_head_inactive",
  /** The ledger holds a declaration that conflicts with the one to write. */
  "ledger_conflict",
  /** An operator freeze changed since it was read. */
  "freeze_conflict",
  /** The run was asked to stop. */
  "run_stopped",
  /** Warning: an item's `released_at` is after its declaration's record time. */
  "released_after_record",
  /** Warning: a metric was left out, since its last release states a `released_at` far ahead. */
  "release_time_ahead",
  /** Warning: the local clock is well behind the feed's newest `published_at`. */
  "published_at_moved",
] as const;

/** A stable, value-free name of a problem. See `CADF_ERROR_CODES`. */
export type CadfErrorCode = (typeof CADF_ERROR_CODES)[number];

export interface PublisherErrorOptions {
  /** Default `refused`. */
  code?: CadfErrorCode;
  cause?: unknown;
}

/** `Error` options with a cause only when one is given, so `"cause" in error` means something. */
function causeOf(options: { cause?: unknown }): ErrorOptions | undefined {
  return options.cause === undefined ? undefined : { cause: options.cause };
}

/** A refusal that running again cannot change (see `runJob`). */
export class PublisherError extends Error {
  readonly code: CadfErrorCode;

  constructor(message: string, options: PublisherErrorOptions = {}) {
    super(message, causeOf(options));
    this.name = "PublisherError";
    this.code = options.code ?? "refused";
  }
}

/**
 * A snapshot waits for another one, which holds a log entry it has not
 * anchored, or is decided and must enter the log or be published first. Not a
 * `PublisherError`: once that snapshot is finished, running again succeeds.
 */
export class LogEntryHeldError extends Error {
  readonly code: CadfErrorCode = "log_entry_held";

  constructor(message: string) {
    super(message);
    this.name = "LogEntryHeldError";
  }
}

/**
 * The feed's log on the ledger holds entries the store does not, so the store
 * is an old copy (a restored backup) or an empty one. Its salts and release
 * times are gone, so no run can continue that log. Not a `PublisherError`: a
 * correction request must not be failed for it, and restoring the right store
 * clears it.
 */
export class StoreBehindLedgerError extends Error {
  readonly code: CadfErrorCode = "store_behind_ledger";

  constructor(message: string) {
    super(message);
    this.name = "StoreBehindLedgerError";
  }
}

/**
 * The local clock is ahead of the ledger's, so an item decided now could state
 * a `released_at` after its declaration's record time, which SPEC.md 4.1 rules
 * out and nothing can repair. Thrown before anything is decided: correct the
 * clock and the next run continues.
 */
export class ClockSkewError extends Error {
  readonly code: CadfErrorCode = "clock_skew";

  constructor(message: string) {
    super(message);
    this.name = "ClockSkewError";
  }
}

/**
 * A flow's correction must be released after the item it replaces (SPEC.md 8),
 * and the clock does not read later than that item's `released_at` yet: the
 * clock ran ahead when it was released, or is behind now. Readers refuse such
 * a correction and every item after it, for good, so it is thrown before
 * anything is decided. Not a `PublisherError`: once that time has passed, running
 * again succeeds.
 */
export class CorrectionTooEarlyError extends Error {
  readonly code: CadfErrorCode = "correction_too_early";

  constructor(message: string) {
    super(message);
    this.name = "CorrectionTooEarlyError";
  }
}

/**
 * The clock reads earlier than a `released_at` an item would follow or state:
 * the clock is behind, or ran ahead when that time was set. Readers would
 * refuse a flow released before its last release, and any item that says it
 * was released after its declaration was recorded, for good. Thrown before the
 * item is decided, or, for a snapshot decided while the clock ran ahead,
 * before it is anchored. Not a `PublisherError`: once that time has passed,
 * running again succeeds. docs/operating.md, "Clocks", says what to do about a
 * time far ahead.
 */
export class ReleaseTooEarlyError extends Error {
  readonly code: CadfErrorCode = "release_too_early";

  constructor(message: string) {
    super(message);
    this.name = "ReleaseTooEarlyError";
  }
}

/**
 * The signer returned a signature that its own public key does not verify, so
 * no reader would accept the item. Thrown before the signatures are saved or
 * archived. Not a `PublisherError`: once the signer works, running again
 * signs the same snapshot.
 */
export class SignatureInvalidError extends Error {
  readonly code: CadfErrorCode = "signature_invalid";

  constructor(message: string) {
    super(message);
    this.name = "SignatureInvalidError";
  }
}

/** A source did not answer in `PublisherConfig.sourceTimeoutMs`. The next run asks again. */
export class SourceTimeoutError extends Error {
  readonly code: CadfErrorCode = "source_timeout";

  constructor(message: string) {
    super(message);
    this.name = "SourceTimeoutError";
  }
}

/** The run's `signal` asked it to stop. What it saved is kept; the next run resumes there. */
export class RunStoppedError extends Error {
  readonly code: CadfErrorCode = "run_stopped";

  constructor(message: string) {
    super(message);
    this.name = "RunStoppedError";
  }
}

/**
 * The archive already holds different bytes under a key. An `ArchiveWriter`
 * throws this one, or its own error named `ArchiveConflictError`.
 */
export class ArchiveConflictError extends Error {
  readonly code: CadfErrorCode = "archive_conflict";

  /** `where`: the file or address that holds the other bytes, for the person who looks at them. */
  constructor(key: string, where?: string) {
    super(
      `archive object ${key} already exists with different content${where ? ` (${where})` : ""}`,
    );
    this.name = "ArchiveConflictError";
  }
}

/**
 * Something wrong with a snapshot that was published all the same (see
 * `SnapshotResult.warnings`). Never thrown.
 */
export class SnapshotWarning extends Error {
  constructor(
    readonly code: CadfErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SnapshotWarning";
  }
}

/** Where a run's error came from. Every member is safe to log: none holds a value or a message. */
export interface ErrorContext {
  code?: CadfErrorCode;
  /** The snapshot step that failed. */
  step?: StepName;
  /** The `source_key` of the source that failed. */
  source?: string;
  /** The series it was computing (`seriesKey`). */
  series?: string;
}

/** Shared across copies of this package, as `SourceNotReadyError`'s brand is. */
const ERROR_CONTEXT: unique symbol = Symbol.for("cadf.ErrorContext") as never;

type Carrier = { [ERROR_CONTEXT]?: ErrorContext; code?: unknown };

function carrierOf(error: unknown): Carrier | null {
  return typeof error === "object" && error !== null ? (error as Carrier) : null;
}

/**
 * Attaches `context` to a thrown error in place, replacing what an earlier
 * throw of the same object attached. The error keeps its class, message and
 * enumerable members. A thrown primitive or a frozen object is left as it is.
 */
export function attachErrorContext(error: unknown, context: ErrorContext): void {
  const carrier = carrierOf(error);
  if (carrier === null) return;
  Reflect.defineProperty(carrier, ERROR_CONTEXT, {
    value: context,
    configurable: true,
    enumerable: false,
  });
}

/**
 * What a log may say about an error of a run: its code, the step, and the
 * source and series of a source's failure. An error's own `code` counts only
 * when it is one of `CADF_ERROR_CODES`, since another library's may hold
 * anything. Empty for an error the package knows nothing about.
 */
export function errorContext(error: unknown): ErrorContext {
  const carrier = carrierOf(error);
  if (carrier === null) return {};
  const own = CADF_ERROR_CODES.find((c) => c === carrier.code);
  return { ...(own === undefined ? {} : { code: own }), ...carrier[ERROR_CONTEXT] };
}
