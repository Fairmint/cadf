/** The Markdown pages: their links, the versions they name, and the modules the README lists. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const pages = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "*.md"], { cwd: ROOT })
  .toString()
  .split("\n")
  .filter((path) => path !== "" && existsSync(join(ROOT, path)));

/** Without fenced blocks: they hold no link and no heading. */
const prose = (path: string) => read(path).replace(/^ *```[\s\S]*?^ *```$/gm, "");
/** Without code spans either, for reading links. */
const linked = (path: string) => prose(path).replace(/(?<!\[)`[^`\n]*`/g, "");

/** The anchors GitHub gives a page's headings: lower case, no punctuation, spaces as hyphens. */
function anchorsOf(path: string): Set<string> {
  const seen = new Map<string, number>();
  const anchors = [...prose(path).matchAll(/^#+ (.+)$/gm)].map(([, heading = ""]) => {
    const anchor = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const times = seen.get(anchor) ?? 0;
    seen.set(anchor, times + 1);
    return times === 0 ? anchor : `${anchor}-${times}`;
  });
  return new Set(anchors);
}

it("every relative link leads to a file and a heading that exist", () => {
  expect(pages.length).toBeGreaterThan(15);
  const broken = pages.flatMap((page) =>
    [...linked(page).matchAll(/\]\((?!\w+:)([^)\s#]*)(?:#([^)\s]+))?\)/g)].flatMap(
      ([link, path = "", anchor]) => {
        const target = path === "" ? page : normalize(join(dirname(page), path));
        if (!existsSync(join(ROOT, target))) return [`${page}: ${link}`];
        if (anchor === undefined || !target.endsWith(".md")) return [];
        return anchorsOf(target).has(anchor) ? [] : [`${page}: ${link}`];
      },
    ),
  );
  expect(broken).toEqual([]);
});

it("the docs index and llms.txt list every guide, and llms.txt links to files that exist", () => {
  const guides = pages.filter((p) => /^docs\/[^/]+\.md$/.test(p) && p !== "docs/README.md");
  const index = read("docs/README.md");
  const linkedFiles = [
    ...read("llms.txt").matchAll(
      /\]\(https:\/\/raw\.githubusercontent\.com\/Fairmint\/cadf\/main\/([^)]+)\)/g,
    ),
  ].map((m) => m[1] ?? "");
  expect(guides.filter((p) => !index.includes(`](${p.slice("docs/".length)})`))).toEqual([]);
  expect(guides.filter((p) => !linkedFiles.includes(p))).toEqual([]);
  expect(linkedFiles.filter((path) => !existsSync(join(ROOT, path)))).toEqual([]);
});

it("the docs name the version package.json has", () => {
  const { version } = JSON.parse(read("package.json")) as { version: string };
  const minor = version.split(".").slice(0, 2).join(".");
  const pins = pages
    .filter((page) => page !== "CHANGELOG.md")
    .flatMap((page) =>
      [...read(page).matchAll(/@fairmint\/cadf@(\d+\.\d+)/g)].map((m) => [page, m[1]]),
    );
  expect(pins.length).toBeGreaterThan(0);
  for (const [page, pin] of pins) expect(pin, page).toBe(minor);
  expect(read("docs/compatibility.md")).toMatch(new RegExp(`^\\| ${minor} \\|`, "m"));
  expect(read("CHANGELOG.md")).toMatch(new RegExp(`^## ${minor}\\.\\d+$`, "m"));
});

it("the README lists every entry point of the package", () => {
  const { exports } = JSON.parse(read("package.json")) as { exports: Record<string, unknown> };
  const readme = read("README.md");
  for (const name of Object.keys(exports).filter((name) => name !== "./package.json"))
    expect(readme, name).toContain(`\`@fairmint/cadf${name.slice(1)}\``);
});

it("the API reference has a page for every module of the package", () => {
  const { exports } = JSON.parse(read("package.json")) as { exports: Record<string, unknown> };
  // The root is the consumer; the Daml bindings are generated, and described in daml/README.md.
  const modules = Object.keys(exports).filter((e) => /^\.\/[a-z]+$/.test(e));
  const { entryPoints } = JSON.parse(read("api-docs/typedoc.json")) as { entryPoints: string[] };
  expect([...entryPoints].sort()).toEqual(
    modules.map((m) => `../src${m.slice(1)}/index.ts`).sort(),
  );
  for (const m of modules)
    expect(read(`src${m.slice(1)}/index.ts`)).toContain(
      `\n * @module @fairmint/cadf${m.slice(1)}\n`,
    );
});
