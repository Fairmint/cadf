import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { itemTable } from "../../src/cli/table.js";
import type { CadfItem } from "../../src/core/types.js";

const page = JSON.parse(
  readFileSync(new URL("../../spec/examples/feed.json", import.meta.url), "utf8"),
) as { items: CadfItem[] };

it("writes a table of any length", () => {
  const item = page.items[0] as CadfItem;
  // More rows than a function call takes arguments.
  const lines = itemTable(Array<CadfItem>(200_000).fill(item)).trimEnd().split("\n");
  expect(lines).toHaveLength(200_001);
  expect(lines.at(-1)).toContain(item.metric);
});
