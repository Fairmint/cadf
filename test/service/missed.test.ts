import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FeedSources } from "../../src/service/feeds.js";
import { warnOfMissed } from "../../src/service/process.js";
import { SourcesUnavailableError } from "../../src/service/sources-module.js";
import { recordedLog } from "../helpers/service.js";
import { smallMethodology } from "../helpers/small-feed.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("warns once a minute for each kind of error of a storage, and counts what it left out", async () => {
  const log = recordedLog();
  const missed = warnOfMissed(log, "missed");
  const lines = () => log.lines.splice(0).map(({ data }) => data);
  for (let i = 0; i < 100; i++) missed(new Error("down"));
  missed(new TypeError("other"));
  expect(lines()).toEqual([{ error: "Error" }, { error: "TypeError" }]);
  await vi.advanceTimersByTimeAsync(60_000);
  for (let i = 0; i < 3; i++) missed(new Error("down"));
  missed(new TypeError("other"));
  expect(lines()).toEqual([{ error: "Error", left_out: 99 }, { error: "TypeError" }]);
});

it("asks a sources factory that does not end once, whoever waits for it", async () => {
  const methodology = smallMethodology();
  let fail = (_: Error): void => {};
  const open = vi.fn(
    () =>
      new Promise<never>((_, no) => {
        fail = no;
      }),
  );
  const sources = new FeedSources(methodology, "s.mjs", { open }, 1_000);
  for (let i = 0; i < 5; i++) {
    const late = expect(sources.ready()).rejects.toThrow(SourcesUnavailableError);
    await vi.advanceTimersByTimeAsync(1_000);
    await late;
  }
  expect(open).toHaveBeenCalledOnce();
  fail(new Error("down"));
  await vi.advanceTimersByTimeAsync(0);
  // One that failed is asked again.
  const again = expect(sources.ready()).rejects.toThrow(SourcesUnavailableError);
  await vi.advanceTimersByTimeAsync(1_000);
  await again;
  expect(open).toHaveBeenCalledTimes(2);
});
