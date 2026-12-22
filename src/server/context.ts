/**
 * What every public route answers from. The host builds it (configuration,
 * a reader over its storage, its archive, its active key) and passes it to
 * the handlers; the handlers never reach anything else.
 */
import type { ServingConfig } from "./config.js";
import type { PublicFeedReader } from "./reader.js";
import type { ActiveKey, ArchiveReader, BundledMethodology } from "./sources.js";

/** One feed's context: what its routes answer from. */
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
  /**
   * Told why the reader's last answer was repeated: on a host of several feeds
   * its reader failed or was too slow for a publisher-wide route. Log the
   * error's class only; its message can quote restricted data.
   */
  onRepeated?(error: unknown): void;
}

/**
 * Every feed one base URL serves (SPEC.md 9). The publisher-wide routes
 * (discovery, methodology, keys) answer for all of them; the feed-scoped
 * routes take a feed id. Every feed shares the base URL, network, publisher,
 * observers and declaration package id. A single `FeedServerContext` is a
 * host of one feed wherever a host is expected.
 */
export interface FeedHost {
  feeds: readonly FeedServerContext[];
}

export type FeedHttpStatus = 400 | 404 | 503;

/**
 * A request the feed refuses: 400 (a cursor it did not issue), 404 (no such
 * feed, archive date, methodology, key or log) or 503 (the feed is not
 * configured yet, a host's feeds disagree on what they must share, or the
 * reader's log does not rebuild to its head).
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
