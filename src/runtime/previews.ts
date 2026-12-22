/**
 * Which quarter-start release previews the feed job has sent. Restricted.
 *
 * The job sends the week-before preview after the preview day's snapshot is
 * complete. That snapshot is durable and the preview is not, so a failed
 * preview, or a process that dies between publishing the day and sending it,
 * would otherwise lose the alert: later runs skip a complete day. With a
 * `PreviewLog`, every run checks the preview day again while its quarter end
 * is not past, and sends the preview until one is recorded as sent.
 *
 * Where the record is kept is the publisher's business (a row next to its
 * snapshots); `MemoryPreviewLog` serves tests and single-process publishers.
 */

/** Remembers which release previews were sent, so each is sent at least once and rarely twice. */
export interface PreviewLog {
  /** Whether the preview of the release on `quarterEnd` was sent. */
  sent(feedId: string, quarterEnd: string): Promise<boolean>;
  /**
   * Records the preview of the release on `quarterEnd` as sent, from the
   * snapshot of `date`. Idempotent: recording it again keeps the first record.
   */
  markSent(feedId: string, quarterEnd: string, date: string): Promise<void>;
}

/** A `PreviewLog` in memory, for tests and single-process publishers. */
export class MemoryPreviewLog implements PreviewLog {
  private readonly records = new Map<string, string>();

  async sent(feedId: string, quarterEnd: string): Promise<boolean> {
    return this.records.has(`${feedId}\u0000${quarterEnd}`);
  }

  async markSent(feedId: string, quarterEnd: string, date: string): Promise<void> {
    const key = `${feedId}\u0000${quarterEnd}`;
    if (!this.records.has(key)) this.records.set(key, date);
  }
}
