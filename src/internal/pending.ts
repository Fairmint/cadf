/** A promise that many wait for, each for a limited time. */

/**
 * `promise`, for waits that give up. One that gave up leaves nothing behind: a
 * handler on a promise that never ends (a lost connection) would stay for good.
 */
export class Pending<T> {
  private readonly waiting = new Set<() => void>();
  private over = false;

  constructor(readonly promise: Promise<T>) {
    const end = () => {
      this.over = true;
      for (const done of this.waiting) done();
    };
    promise.then(end, end);
  }

  /** Whether it ended, either way, within `ms`. */
  async endsWithin(ms: number): Promise<boolean> {
    if (this.over) return true;
    return new Promise((answer) => {
      const done = () => {
        clearTimeout(timer);
        answer(true);
      };
      const timer = setTimeout(() => {
        this.waiting.delete(done);
        answer(false);
      }, ms);
      this.waiting.add(done);
    });
  }
}
