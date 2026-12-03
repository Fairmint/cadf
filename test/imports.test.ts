/**
 * The package has no runtime dependencies: every module imports only Node
 * built-ins and its own files. A publisher's database, cloud or SDK code
 * never moves in here (the canton anchor takes a structural ledger API, and
 * the runtime takes stores and sinks as interfaces).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
      : e.name.endsWith(".ts")
        ? [join(dir, e.name)]
        : [],
  );
}

const SPECIFIER =
  /(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"|\bimport\(\s*"([^"]+)"\s*\)/g;

function specifiers(file: string): string[] {
  const text = readFileSync(file, "utf8");
  return [...text.matchAll(SPECIFIER)].map((m) => m[1] ?? m[2] ?? "");
}

describe("imports", () => {
  const files = sources(SRC);

  it("finds the package's modules", () => {
    const dirs = new Set(files.map((f) => relative(SRC, f).split("/")[0]));
    for (const d of ["canton", "core", "publisher", "rules", "runtime", "validate"]) {
      expect(dirs).toContain(d);
    }
  });

  it("import only node built-ins and relative files", () => {
    const outside = files.flatMap((f) =>
      specifiers(f)
        .filter((s) => !s.startsWith("node:") && !s.startsWith("./") && !s.startsWith("../"))
        .map((s) => `${relative(SRC, f)}: ${s}`),
    );
    expect(outside).toEqual([]);
  });

  it("keep the canton anchor and the runtime apart from the validator", () => {
    const crossing = files
      .filter((f) => /^(canton|runtime)\//.test(relative(SRC, f)))
      .flatMap((f) =>
        specifiers(f)
          .filter((s) => /(^|\/)(validate|cli)(\/|\.js$)/.test(s))
          .map((s) => `${relative(SRC, f)}: ${s}`),
      );
    expect(crossing).toEqual([]);
  });
});
