/**
 * The package's only runtime dependencies are the two audited `@noble`
 * packages core uses for SHA-256 and Ed25519 (so core runs in a browser), at
 * exact versions. Every other module imports only Node built-ins and its own
 * files. A publisher's database, cloud or SDK code never moves in here (the
 * canton anchor takes a structural ledger API, and the runtime takes stores
 * and sinks as interfaces). The consumer and everything it imports use no
 * Node built-in at all.
 */
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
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
      // Strings and regexes that look like comments hide nothing.
      'const l = "a/*";',
      'import l1 from "pkg-l";',
      'const l2 = "*/";',
      'const m = "see //";import m1 from "pkg-m";',
      "const n = /[\"'`]\\/\\*/; import n1 from 'pkg-n';",
      // Comment markers and import lines inside strings and templates fake nothing.
      "const o = \"import x from 'not-code-o'\";",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source text holding a template literal
      "const p = `${q}import x from 'not-code-p'${`${r}`}`;",
      // String-named bindings.
      'import x, { "quoted" as y } from "pkg-s";',
      'export { "z" as "w" } from "pkg-t";',
      // A multi-line import() call, and one with options.
      'const u = await import(\n  "pkg-u"\n);',
      'const v = await import("pkg-v", { with: { type: "json" } });',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source text holding a template literal
      "const w = import(`pkg-${x}`);",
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
        "pkg-l",
        "pkg-m",
        "pkg-n",
        "pkg-s",
        "pkg-t",
        "pkg-u",
        "<dynamic import>",
        "<dynamic import>",
      ].sort(),
    );
  });
});

describe("imports", () => {
  const files = sourceFiles(SRC);

  it("finds the package's modules", () => {
    const dirs = new Set(files.map((f) => relative(SRC, f).split("/")[0]));
    for (const d of [
      "canton",
      "consumer",
      "core",
      "publisher",
      "rules",
      "runtime",
      "server",
      "validate",
    ]) {
      expect(dirs).toContain(d);
    }
  });

  it("import only node built-ins and relative files, and core also @noble", () => {
    const outside = files.flatMap((f) =>
      specifiers(f)
        .filter((s) => !s.startsWith("node:") && !s.startsWith("./") && !s.startsWith("../"))
        .filter(
          (s) =>
            !(
              relative(SRC, f).startsWith("core/") &&
              /^@noble\/(hashes|curves)\/[a-z0-9-]+\.js$/.test(s)
            ),
        )
        .map((s) => `${relative(SRC, f)}: ${s}`),
    );
    expect(outside).toEqual([]);
  });

  it("the consumer and core reach no node built-in, through any relative import", () => {
    const seen = new Set<string>();
    const builtins: string[] = [];
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const s of specifiers(file)) {
        if (s.startsWith("node:")) builtins.push(`${relative(SRC, file)}: ${s}`);
        else if (s.startsWith("./") || s.startsWith("../"))
          visit(resolve(dirname(file), s.replace(/\.js$/, ".ts")));
      }
    };
    visit(resolve(SRC, "consumer/index.ts"));
    visit(resolve(SRC, "core/index.ts"));
    expect(seen.size).toBeGreaterThan(10);
    expect(builtins).toEqual([]);
  });

  it("declare only @noble/hashes and @noble/curves, pinned, and only the optional peers of the Daml JS bindings", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual(["@noble/curves", "@noble/hashes"]);
    for (const version of Object.values<string>(pkg.dependencies)) {
      expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    }
    for (const field of ["optionalDependencies", "bundleDependencies", "bundledDependencies"]) {
      expect(Object.keys(pkg[field] ?? {}), field).toEqual([]);
    }
    // `@fairmint/cadf/daml-js` (generated, outside src/) uses the consumer's copies; npm installs
    // neither for a consumer that does not import it.
    const peers = ["@daml/types", "@mojotech/json-type-validation"];
    expect(Object.keys(pkg.peerDependencies ?? {}).sort()).toEqual(peers);
    for (const peer of peers) expect(pkg.peerDependenciesMeta?.[peer]?.optional, peer).toBe(true);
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
