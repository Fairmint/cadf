/** `cadf export` after a gap so long that one sync has more to say than a function call takes. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type * as Consumer from "../../src/consumer/index.js";
import { createTestFeed } from "../../src/testing/index.js";
import { cadf, serve } from "./run.js";

const LEFT_OUT = 200_000;

vi.mock("../../src/consumer/index.js", async (original) => {
  const consumer = await original<typeof Consumer>();
  return {
    ...consumer,
    followFeed: (...args: Parameters<typeof consumer.followFeed>) => {
      const feed = consumer.followFeed(...args);
      const sync = feed.sync.bind(feed);
      const unserved = Array.from({ length: LEFT_OUT }, (_, i) => `item-${i}`);
      return Object.assign(feed, { sync: async () => ({ ...(await sync()), unserved }) });
    },
  };
});

const dir = mkdtempSync(join(tmpdir(), "cadf-export-many-"));
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

it("writes the rows and names a few of the items the pages left out", async () => {
  const feed = await createTestFeed({ snapshots: 1 });
  serve(feed);
  const out = join(dir, "items.jsonl");
  const { code, stderr } = await cadf(["export", feed.baseUrl, "--out", out]);
  expect(stderr).toContain("item-0");
  expect(stderr).toMatch(/and \d+ more/);
  expect(code).toBe(0);
  expect(readFileSync(out, "utf8").trim().split("\n")).toHaveLength(feed.items().length);
});
