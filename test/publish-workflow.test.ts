/** Which merges release: the paths publish.yml looks for must be the ones that ship. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");

it("a change of any packaged file releases, except the build and the texts that wait", () => {
  const pattern = /shipped="\$\(grep -E '([^']+)'/.exec(read(".github/workflows/publish.yml"))?.[1];
  const shipped = new RegExp(`${pattern}`);
  const { files } = JSON.parse(read("package.json")) as { files: string[] };
  // dist is built from src; the two texts ship with the next release.
  const waits = ["dist", "README.md", "CHANGELOG.md"];
  const kept = files.filter((path) => !waits.includes(path));
  expect(kept.length).toBeGreaterThan(5);
  const missed = kept.filter((path) => !shipped.test(path) && !shipped.test(`${path}/file`));
  expect(missed).toEqual([]);
  for (const path of [
    "docs/cli.md",
    "README.md",
    "test/core.test.ts",
    "examples/publish-and-serve.ts",
  ])
    expect(shipped.test(path), path).toBe(false);
});
