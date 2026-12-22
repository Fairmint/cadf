/** For an answer about several feeds: what a storage said last, when it fails or is slow. */
import type { FeedServerContext } from "./context.js";

/** How long an answer about several feeds waits for a storage whose last answer it can repeat. */
const WAIT_MS = 2_000;

/** A storage did not answer in time. */
class StorageTimeoutError extends Error {
  constructor() {
    super(`no answer within ${WAIT_MS} ms`);
    this.name = "StorageTimeoutError";
  }
}

/** `reading`; rejects with `StorageTimeoutError` when it takes longer than `WAIT_MS`. */
async function inTime<T>(reading: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new StorageTimeoutError()), WAIT_MS);
  });
  try {
    return await Promise.race([reading, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** One thing read of each feed, by what identifies the feed in the process. */
export class LastKnown<T, K extends object = FeedServerContext> {
  private readonly last = new WeakMap<K, { value: T; begun: number }>();
  private begun = 0;

  /** `unread` is what to give for a feed that never answered, if there is such a value. */
  constructor(private readonly unread?: { value: T }) {}

  /**
   * What `read` gives, or what the feed gave last when it fails or is slow;
   * `missed` hears why. With nothing to give instead it is waited for, and its
   * error is thrown.
   */
  async read(feed: K, read: () => Promise<T>, missed: (error: unknown) => void): Promise<T> {
    const begun = ++this.begun;
    const reading = read().then((value) => {
      // Also when it came late, or a storage that is always slow would never be heard.
      if ((this.last.get(feed)?.begun ?? 0) < begun) this.last.set(feed, { value, begun });
      return value;
    });
    // Looked up when it is needed: another read may have ended while this one waited.
    const instead = (error: unknown): { value: T } | undefined => {
      const last = this.last.get(feed) ?? this.unread;
      if (last) missed(error);
      return last;
    };
    try {
      return await inTime(reading);
    } catch (error) {
      const last = instead(error);
      if (last) return last.value;
    }
    try {
      return await reading;
    } catch (error) {
      const last = instead(error);
      if (last) return last.value;
      throw error;
    }
  }
}
