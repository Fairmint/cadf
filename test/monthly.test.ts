/** The monthly recipe of docs/publishing.md, over two month ends. */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { monthly } from "../examples/monthly.js";
import type { CadfItem } from "../src/core/types.js";
import { MemoryStore } from "../src/publisher/index.js";
import { logAlertSink, runJob } from "../src/runtime/index.js";
import { recordedLog } from "./helpers/service.js";
import { smallFeed } from "./helpers/small-feed.js";

it("releases a point and a flow at month ends and holds them in between", async () => {
  const store = new MemoryStore();
  const { ctx, clock } = await smallFeed(store);
  clock.set("2027-02-03T00:30:00Z");
  const log = recordedLog();
  await runJob(
    {
      ...monthly(ctx.methodology, ["example.com/parts", "example.com/moves"]),
      context: (m) => ({ ...ctx, methodology: m }),
      alerts: logAlertSink(log),
    },
    clock.now(),
  );
  expect(log.lines.filter((l) => l.level === "error")).toEqual([]);
  const items: CadfItem[] = [];
  for (const { key } of await store.loadLog("small"))
    items.push(...((await store.loadSnapshot(key))?.sign?.items ?? []));

  const parts = items.filter((i) => i.metric === "example.com/parts");
  // Nothing before the first month end, then an item a day that names the month end's data.
  expect(parts[0]?.as_of.slice(0, 10)).toBe("2026-12-31");
  const releases = new Map(parts.map((i) => [i.release.value_as_of, i.value]));
  expect([...releases.keys()]).toEqual(["2026-12-31", "2027-01-31"]);
  expect(parts).toHaveLength(34);

  const periods = items
    .filter((i) => i.metric === "example.com/moves")
    .map((i) => `${i.period_start} ${i.period_end}`);
  expect([...new Set(periods)]).toEqual([
    "2026-12-01T00:00:00Z 2027-01-01T00:00:00Z",
    "2027-01-01T00:00:00Z 2027-02-01T00:00:00Z",
  ]);
  expect(new Set(items.map((i) => i.evidence.methodology)).size).toBe(2);
});

it("is the function docs/publishing.md shows", () => {
  const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const code = read("examples/monthly.ts").replace(/^\/\*\*[\s\S]*?\*\/\n/, "");
  expect(read("docs/publishing.md")).toContain(`\`\`\`ts\n${code}\`\`\``);
});
