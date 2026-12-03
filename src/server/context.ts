/**
 * What every public route answers from. The host builds it (configuration,
 * a reader over its storage, its archive, its active key) and passes it to
 * the handlers; the handlers never reach anything else.
 */
import type { ServingConfig } from "./config.js";
import type { PublicFeedReader } from "./reader.js";
import type { ActiveKey, ArchiveReader, BundledMethodology } from "./sources.js";

export interface FeedServerContext {
  config: ServingConfig;
  bundled: BundledMethodology;
  reader: PublicFeedReader;
  /** The publisher's archive, for older methodology versions; null serves the bundled one only. */
  archive: ArchiveReader | null;
  /** The active signer's public key, or null when no signer is configured. */
  activeKey(): Promise<ActiveKey | null>;
  /** The public root, no trailing slash. */
  baseUrl: string;
  /** First snapshot date (`YYYY-MM-DD`), the `valid_from` of an active key that has signed nothing yet. */
  feedStart: string | null;
  now(): Date;
}

export type FeedHttpStatus = 400 | 404 | 503;

/**
 * A request the feed refuses: 400 (a cursor it did not issue), 404 (no such
 * archive date, methodology or key) or 503 (the feed is not configured yet).
 * The host maps it to its own error response; `message` is safe to show.
 */
export class FeedHttpError extends Error {
  constructor(
    readonly status: FeedHttpStatus,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "FeedHttpError";
  }
}
