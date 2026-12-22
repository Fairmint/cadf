/**
 * Every ```ts block in the README and the guides type-checks against src/.
 * A block may be preceded by a hidden `<!-- prelude ... -->` comment that
 * declares what the block assumes (a `host`, a `methodology`, ...); it is
 * prepended to the block and never shown on the page.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DOCS = [
  "README.md",
  ...readdirSync(join(ROOT, "docs"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/${name}`),
];
const BLOCK_RE = /(?:<!-- prelude\n([\s\S]*?)-->\n)?```ts\n([\s\S]*?)```/g;

function snippets(file: string): { name: string; code: string }[] {
  const text = readFileSync(join(ROOT, file), "utf8");
  return [...text.matchAll(BLOCK_RE)].map((m, i) => ({
    name: `${file.replace(/[^a-z0-9]+/gi, "-")}-${i + 1}.ts`,
    code: `${m[1] ?? ""}${m[2]}\nexport {};\n`,
  }));
}

it("every TypeScript sample in the docs compiles", () => {
  const dir = join(ROOT, "node_modules", ".cache", "doc-snippets");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const all = DOCS.flatMap(snippets);
  expect(all.length).toBeGreaterThan(5);
  for (const { name, code } of all) writeFileSync(join(dir, name), code);
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      extends: "../../../tsconfig.test.json",
      // Samples show a call without using every value it returns.
      compilerOptions: { noUnusedLocals: false, module: "ESNext", target: "ES2022" },
      include: ["*.ts"],
    }),
  );
  let output = "";
  try {
    execFileSync(join(ROOT, "node_modules", ".bin", "tsc"), ["-p", dir], { encoding: "utf8" });
  } catch (error) {
    output = String((error as { stdout?: string }).stdout ?? error);
  }
  expect(output).toBe("");
}, 60_000);

it("every syncFeed sample passes the recorded heads back in", () => {
  // Without them a consumer never checks that the log extends what it saw before.
  const calls = DOCS.flatMap(snippets).flatMap(({ code }) => [
    ...code.matchAll(/syncFeed\(\{([^}]*)\}\)/g),
  ]);
  expect(calls.length).toBeGreaterThan(0);
  for (const [, args] of calls) expect(args).toMatch(/\bheads\b/);
});
