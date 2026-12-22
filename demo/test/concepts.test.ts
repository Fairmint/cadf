import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const CONCEPTS = fileURLToPath(new URL("../../docs/concepts.md", import.meta.url));

/** The anchors GitHub gives a page's headings: lower case, no punctuation, spaces as hyphens. */
function anchorsOf(file: string): Set<string> {
  return new Set(
    [...readFileSync(file, "utf8").matchAll(/^#+ (.+)$/gm)].map(([, heading = ""]) =>
      heading
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .replace(/\s/g, "-"),
    ),
  );
}

// The page sends first-time readers to it, and its glossary is nothing but links.
it("every link of the concepts page leads to a file and a heading that exist", () => {
  const links = [
    ...readFileSync(CONCEPTS, "utf8").matchAll(/\]\((?!https?:)([^)#]*)(?:#([^)]+))?\)/g),
  ];
  expect(links.length).toBeGreaterThan(20);
  const broken = links.flatMap(([link, path = "", anchor]) => {
    const file = path === "" ? CONCEPTS : join(dirname(CONCEPTS), path);
    if (!existsSync(file)) return [link];
    return anchor !== undefined && !anchorsOf(file).has(anchor) ? [link] : [];
  });
  expect(broken).toEqual([]);
});
