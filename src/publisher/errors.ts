/** A refusal that running again cannot change (see `runJob`). */
export class PublisherError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublisherError";
  }
}

/**
 * A snapshot cannot take a log entry yet because an earlier one holds the
 * entry before it, unanchored. Not a `PublisherError`: once that snapshot is
 * anchored, running again succeeds.
 */
export class LogEntryHeldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LogEntryHeldError";
  }
}
