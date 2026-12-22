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
  return { read: () => promise, resolve, reject };
}
const down = new Error("down");

describe("LastKnown, when reads of one feed overlap", () => {
  it.each(["fails", "is slow"])("gives what another read got while this one %s", async (how) => {
    const feed = {};
    const known = new LastKnown<string, object>();
    await known.read(feed, async () => "old", vi.fn());
    const first = pending<string>();
    const missed = vi.fn();
    const answer = known.read(feed, first.read, missed);
    await known.read(feed, async () => "new", vi.fn());
    if (how === "fails") first.reject(down);
    else await vi.advanceTimersByTimeAsync(2_000);
    expect(await answer).toBe("new");
    expect(missed).toHaveBeenCalledOnce();
  });

  it.each([
    0, 5_000,
  ])("does so for a feed that had no answer yet, failing after %i ms", async (ms) => {
    const feed = {};
    const known = new LastKnown<string, object>();
    const first = pending<string>();
    const answer = known.read(feed, first.read, vi.fn());
    await vi.advanceTimersByTimeAsync(ms);
    await known.read(feed, async () => "new", vi.fn());
    first.reject(down);
    expect(await answer).toBe("new");
  });

  it("throws when no read ever gave anything", async () => {
    const known = new LastKnown<string, object>();
    await expect(known.read({}, () => Promise.reject(down), vi.fn())).rejects.toBe(down);
  });

  it("does not let a late answer replace that of a read which began after it", async () => {
    const feed = {};
    const known = new LastKnown<string, object>();
    const slow = pending<string>();
    const answer = known.read(feed, slow.read, vi.fn());
    await known.read(feed, async () => "new", vi.fn());
    slow.resolve("old");
    expect(await answer).toBe("old");
    expect(await known.read(feed, () => Promise.reject(down), vi.fn())).toBe("new");
  });
});
