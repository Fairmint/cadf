/**
 * Module specifiers a source file reaches, for the purity tests. It catches
 * every form a dependency can arrive in: `import ... from`, `export ... from`,
 * a side-effect `import "x"`, `import("x")` and `require("x")`, with either
 * quote style. A dynamic `import(...)` or `require(...)` whose argument is not
 * a string literal is reported as `<dynamic import>` / `<dynamic require>` so
 * a test can refuse it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Every `.ts` file under `dir`, recursively. */
export function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sourceFiles(join(dir, e.name))
      : e.name.endsWith(".ts")
        ? [join(dir, e.name)]
        : [],
  );
}

/**
 * The text without comments (doc examples hold import lines): block comments,
 * and `//` to the end of the line where it follows whitespace or punctuation
 * (so the `//` of a URL in a string, after `:`, stays).
 */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[\s,;{}()[\]])\/\/.*$/gm, "$1");
}

const STATIC = /(?:^|[\n;])\s*(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']/g;
const SIDE_EFFECT = /(?:^|[\n;])\s*import\s*["']([^"']+)["']/g;
const CALL = /\b(import|require)\s*\(\s*(?:["']([^"']+)["']\s*\))?/g;

export function specifiersIn(text: string): string[] {
  const src = code(text);
  const out = [...src.matchAll(STATIC), ...src.matchAll(SIDE_EFFECT)].map((m) => m[1] ?? "");
  for (const m of src.matchAll(CALL)) out.push(m[2] ?? `<dynamic ${m[1]}>`);
  return out;
}

export function specifiers(file: string): string[] {
  return specifiersIn(readFileSync(file, "utf8"));
}
