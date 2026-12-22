/** For an answer about several feeds: what a storage said last, when it fails or is slow. */
import type { FeedServerContext } from "./context.js";

/** How long an answer about several feeds waits for a storage whose last answer it can repeat. */
const WAIT_MS = 2_000;

/**
 * How long a read runs before another of the same may begin. One that never
 * ends (a lost connection) must not hide a storage that is back, and each may
 * hold a connection of a pool, so the time doubles while none ends.
 */
const FIRST_RETRY_MS = 60_000;
const MAX_RETRY_MS = 600_000;

/** A storage did not answer in time. */
class StorageTimeoutError extends Error {
  constructor() {
    super(`no answer within ${WAIT_MS} ms`);
    this.name = "StorageTimeoutError";
  }
}

/** The newest read of a feed, while it runs. */
interface Running<T> {
  reading: Promise<T>;
  /** Told when `reading` ends. A set, not handlers on `reading`: those stay on one that never ends. */
  waiting: Set<() => void>;
  /** By `performance.now`. */
  begun: number;
  /** How long it runs before another may begin. */
  retryMs: number;
}

/** What `running` reads; rejects with `StorageTimeoutError` when that takes longer than `WAIT_MS`. */
async function inTime<T>({ reading, waiting }: Running<T>): Promise<T> {
  await new Promise<void>((ended, fail) => {
    const done = () => {
      clearTimeout(timer);
      ended();
    };
    const timer = setTimeout(() => {
      waiting.delete(done);
      fail(new StorageTimeoutError());
    }, WAIT_MS);
    waiting.add(done);
  });
  return reading;
}

/** One thing read of each feed, by what identifies the feed in the process. */
export class LastKnown<T, K extends object = FeedServerContext> {
  private readonly last = new WeakMap<K, { value: T; begun: number }>();
  private readonly running = new WeakMap<K, Running<T>>();

  /** `unread` is what to give for a feed that never answered, if there is such a value. */
  constructor(private readonly unread?: { value: T }) {}

  /**
   * The read of `feed` that runs, or a new one. Shared only with something to
   * repeat: without, all who share one that never ends would wait for good.
   */
  private reading(feed: K, read: () => Promise<T>): Running<T> {
    const before = this.unread || this.last.has(feed) ? this.running.get(feed) : undefined;
    const begun = performance.now();
    if (before && begun - before.begun < before.retryMs) return before;
    const retryMs = before ? Math.min(2 * before.retryMs, MAX_RETRY_MS) : FIRST_RETRY_MS;
    const running: Running<T> = { reading: read(), waiting: new Set(), begun, retryMs };
    this.running.set(feed, running);
    const ended = () => {
      for (const done of running.waiting) done();
      if (this.running.get(feed) === running) this.running.delete(feed);
    };
    running.reading.then((value) => {
      // Also when it came late, or a storage that is always slow would never be heard.
      if ((this.last.get(feed)?.begun ?? begun) <= begun) this.last.set(feed, { value, begun });
      ended();
    }, ended);
    return running;
  }

  /**
   * What `read` gives, or what the feed gave last when it fails or is slow;
   * `missed` hears why. A read of the feed that runs already is waited for in
   * place of a new one. With nothing to give instead each call reads for
   * itself, waits to the end, and throws the error.
   */
  async read(feed: K, read: () => Promise<T>, missed: (error: unknown) => void): Promise<T> {
    const running = this.reading(feed, read);
    // Looked up when it is needed: another read may have ended while this one waited.
    const instead = (error: unknown): { value: T } | undefined => {
      const last = this.last.get(feed) ?? this.unread;
      if (last) missed(error);
      return last;
    };
    try {
      return await inTime(running);
    } catch (error) {
      const last = instead(error);
      if (last) return last.value;
    }
    try {
      return await running.reading;
    } catch (error) {
      const last = instead(error);
      if (last) return last.value;
      throw error;
    }
  }
}
