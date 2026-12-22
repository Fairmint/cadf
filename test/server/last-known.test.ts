import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LastKnown } from "../../src/server/last-known.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** A read that ends when the test says so. */
function pending<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { read: vi.fn(() => promise), resolve, reject };
}
const down = new Error("down");
/** Longer than a read runs before another one may begin. */
const GIVEN_UP = 61_000;

describe("LastKnown, when reads of one feed overlap", () => {
  it("shares the one that runs, and gives each what it got", async () => {
    const feed = {};
    const known = new LastKnown<string, object>();
    await known.read(feed, async () => "old", vi.fn());
    const first = pending<string>();
    const second = pending<string>();
    const answers = [first, second].map(({ read }) => known.read(feed, read, vi.fn()));
    first.resolve("new");
    expect(await Promise.all(answers)).toEqual(["new", "new"]);
    expect(second.read).not.toHaveBeenCalled();
    // Of another feed it is another read, and one that ended is not given again.
    expect(await known.read({}, async () => "other", vi.fn())).toBe("other");
    expect(await known.read(feed, async () => "newer", vi.fn())).toBe("newer");
  });

  it.each(["fails", "is slow"])("gives each the last answer while it %s", async (how) => {
    const feed = {};
    const known = new LastKnown<string, object>();
    await known.read(feed, async () => "old", vi.fn());
    const first = pending<string>();
    const missed = vi.fn();
    const answers = [1, 2].map(() => known.read(feed, first.read, missed));
    if (how === "fails") first.reject(down);
    else await vi.advanceTimersByTimeAsync(2_000);
    expect(await Promise.all(answers)).toEqual(["old", "old"]);
    expect(missed).toHaveBeenCalledTimes(2);
    expect(first.read).toHaveBeenCalledOnce();
    if (how === "fails") return;
    // One that is always slow is heard all the same.
    first.resolve("new");
    expect(await known.read(feed, () => Promise.reject(down), vi.fn())).toBe("new");
  });

  it("reads for each of a feed that had no answer yet, so one that never ends holds up no other", async () => {
    const feed = {};
    const known = new LastKnown<string, object>();
    const lost = pending<string>();
    const answer = known.read(feed, lost.read, vi.fn());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await known.read(feed, async () => "new", vi.fn())).toBe("new");
    // The one that waits gets what the later one got.
    lost.reject(down);
    expect(await answer).toBe("new");
  });

  it("keeps the newest answer of a feed that had none yet, in whatever order they end", async () => {
    const feed = {};
    const known = new LastKnown<string, object>();
    const reads = [1, 2, 3].map(() => pending<string>());
    for (const { read } of reads) {
      void known.read(feed, read, vi.fn());
      await vi.advanceTimersByTimeAsync(1_000);
    }
    const last = () => known.read(feed, () => Promise.reject(down), vi.fn());
    reads[1]?.resolve("second");
    // Something to repeat now, although a newer read still runs.
    const repeated = last();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await repeated).toBe("second");
    reads[0]?.resolve("first");
    await vi.advanceTimersByTimeAsync(0);
    reads[2]?.reject(down);
    await vi.advanceTimersByTimeAsync(0);
    expect(await last()).toBe("second");
  });

  it("throws when no read ever gave anything", async () => {
    const known = new LastKnown<string, object>();
    await expect(known.read({}, () => Promise.reject(down), vi.fn())).rejects.toBe(down);
  });

  it("begins another when one never ends, so a storage that is back is heard", async () => {
    const feed = {};
    const known = new LastKnown<string, object>();
    await known.read(feed, async () => "old", vi.fn());
    const lost = pending<string>();
    void known.read(feed, lost.read, vi.fn());
    await vi.advanceTimersByTimeAsync(GIVEN_UP);
    expect(await known.read(feed, async () => "new", vi.fn())).toBe("new");
    // What the lost one says after all is older.
    lost.resolve("old");
    expect(await known.read(feed, () => Promise.reject(down), vi.fn())).toBe("new");
  });

  it("does not gather waiters on one that never ends", async () => {
    const feed = {};
    const known = new LastKnown<string, object>();
    await known.read(feed, async () => "old", vi.fn());
    const lost = new Promise<string>(() => {});
    const waits = vi.spyOn(lost, "then");
    for (let i = 0; i < 50; i++) {
      const answer = known.read(feed, () => lost, vi.fn());
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await answer).toBe("old");
    }
    expect(waits.mock.calls.length).toBeLessThan(5);
  });

  it("begins few when none ends", async () => {
    const feed = {};
    const known = new LastKnown<string, object>();
    await known.read(feed, async () => "old", vi.fn());
    const hangs = vi.fn(() => new Promise<string>(() => {}));
    for (let s = 0; s < 3_600; s += 10) {
      void known.read(feed, hangs, vi.fn());
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(hangs.mock.calls.length).toBeLessThan(10);
    // And the last wait is no longer than ten minutes.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(await known.read(feed, async () => "new", vi.fn())).toBe("new");
  });
});
