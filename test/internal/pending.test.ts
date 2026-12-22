import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pending } from "../../src/internal/pending.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("Pending", () => {
  it.each(["resolves", "rejects"])("tells every wait that it ended when it %s", async (how) => {
    let settle = (): void => {};
    const pending = new Pending(
      new Promise<void>((ok, fail) => {
        settle = how === "resolves" ? ok : () => fail(new Error("down"));
      }),
    );
    const early = pending.endsWithin(10);
    const waits = [pending.endsWithin(1_000), pending.endsWithin(5_000)];
    await vi.advanceTimersByTimeAsync(10);
    expect(await early).toBe(false);
    settle();
    expect(await Promise.all(waits)).toEqual([true, true]);
    expect(await pending.endsWithin(1)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("puts nothing on a promise that never ends, however many gave up", async () => {
    const lost = new Promise<void>(() => {});
    const handlers = vi.spyOn(lost, "then");
    const pending = new Pending(lost);
    for (let i = 0; i < 50; i++) {
      const wait = pending.endsWithin(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await wait).toBe(false);
    }
    expect(handlers).toHaveBeenCalledOnce();
  });
});
