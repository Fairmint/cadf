/**
 * The package has no runtime dependencies: every module imports only Node
 * built-ins and its own files. A publisher's database, cloud or SDK code
 * never moves in here (the canton anchor takes a structural ledger API, and
 * the runtime takes stores and sinks as interfaces).
 */
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sourceFiles, specifiers, specifiersIn } from "./helpers/imports.js";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

describe("the specifier scan", () => {
  it("catches every form a dependency can arrive in", () => {
    const text = [
      'import { a } from "pkg-a";',
      "import type { B } from 'pkg-b';",
      'import "pkg-c";',
      "import 'pkg-d';",
      'export * from "pkg-e";',
      'const f = await import("pkg-f");',
      "const g = require('pkg-g');",
      "const h = require(name);",
      "import {",
      "  i, // a comment; with a semicolon",
      '} from "pkg-i";',
      "// import { j } from 'not-code';",
      '/** import "not-code-either"; */',
      'const k = "is required"; const meta = import.meta.url;',
    ].join("\n");
    expect(specifiersIn(text).sort()).toEqual(
      [
        "pkg-a",
        "pkg-b",
        "pkg-c",
        "pkg-d",
        "pkg-e",
        "pkg-f",
        "pkg-g",
        "<dynamic require>",
        "pkg-i",
      ].sort(),
    );
  });
});

describe("imports", () => {
  const files = sourceFiles(SRC);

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

  it("declare no runtime or peer dependencies", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    for (const field of [
      "dependencies",
      "peerDependencies",
      "optionalDependencies",
      "bundleDependencies",
      "bundledDependencies",
    ]) {
      expect(Object.keys(pkg[field] ?? {}), field).toEqual([]);
    }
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
