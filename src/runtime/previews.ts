/**
 * Which release previews the feed job has sent. Restricted.
 *
 * Every run sends the preview of a coming release until one is recorded as
 * sent, so a failed preview, or a process that dies before sending it, loses
 * nothing. Where the record is kept is the publisher's business (a row next to
 * its snapshots); `MemoryPreviewLog` serves tests and single-process publishers.
 */

/** Remembers which release previews were sent, so each is sent at least once and rarely twice. */
export interface PreviewLog {
  /** Whether the preview of the release at `releaseAt` was sent. */
  sent(feedId: string, releaseAt: string): Promise<boolean>;
  /**
   * Records the preview of the release at `releaseAt` as sent, from the
   * snapshot at `asOf`. Idempotent: recording it again keeps the first record.
   */
  markSent(feedId: string, releaseAt: string, asOf: string): Promise<void>;
}

/** A `PreviewLog` in memory, for tests and single-process publishers. */
export class MemoryPreviewLog implements PreviewLog {
  private readonly records = new Map<string, string>();

  async sent(feedId: string, releaseAt: string): Promise<boolean> {
    return this.records.has(`${feedId}\u0000${releaseAt}`);
  }

  async markSent(feedId: string, releaseAt: string, asOf: string): Promise<void> {
    const key = `${feedId}\u0000${releaseAt}`;
    if (!this.records.has(key)) this.records.set(key, asOf);
  }
}
