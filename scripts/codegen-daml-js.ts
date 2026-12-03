/**
 * Writes `daml-js/`: the Daml JS bindings of the CadfDeclaration DAR, published as
 * `@fairmint/cadf/daml-js` so tools that read the ledger through `@daml/types` (Canton Ops' choice
 * panel, for one) recognize `Cadf.Declaration:CadfDeclaration`.
 *
 * It runs `dpm codegen-js` on the DAR built from `daml/` (`dpm build --all` first), copies the
 * `cadf-declaration` package and every `@daml.js/*` package it requires, and points those requires
 * at the copies (`daml-js/deps/<name>/`), so the bindings need only `@daml/types` and
 * `@mojotech/json-type-validation`, the consumer's own copies (peer dependencies: the template
 * registry of `@daml/types` is module state, so the bindings must share the consumer's instance).
 * Nothing else is changed: the output is codegen's. The daml workflow regenerates it and fails on a
 * difference.
 *
 * Usage: bun scripts/codegen-daml-js.ts [path/to/cadf-declaration-<version>.dar]
 */
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const out = join(root, "daml-js");

const version = /^version:\s*(\S+)\s*$/m.exec(
  readFileSync(join(root, "daml/daml.yaml"), "utf8"),
)?.[1];
if (!version) throw new Error("daml/daml.yaml has no version");
const main = `cadf-declaration-${version}`;
// Absolute: dpm runs from daml/, not from where this was started.
const dar = resolve(process.argv[2] ?? join(root, `daml/.daml/dist/${main}.dar`));
if (!existsSync(dar)) throw new Error(`${dar} not found: run dpm build --all in daml/ first`);

const generated = mkdtempSync(join(tmpdir(), "cadf-daml-js-"));
try {
  // From daml/, so dpm runs the SDK daml/daml.yaml pins; elsewhere it runs its default SDK, whose
  // codegen output differs.
  execFileSync("dpm", ["codegen-js", dar, "-o", generated], {
    cwd: join(root, "daml"),
    stdio: ["ignore", "ignore", "inherit"],
  });

  const requirePattern = /(['"])@daml\.js\/([\w.-]+)\1/g;

  /** Every file under `dir`, relative to it, sorted. */
  const filesUnder = (dir: string, prefix = ""): string[] =>
    readdirSync(join(dir, prefix))
      .sort()
      .flatMap((name) => {
        const rel = join(prefix, name);
        return statSync(join(dir, rel)).isDirectory() ? filesUnder(dir, rel) : [rel];
      });

  // The packages to copy: the main one, then each @daml.js package a copied file requires.
  const packages = [main];
  for (let i = 0; i < packages.length; i++) {
    const lib = join(generated, packages[i] as string, "lib");
    for (const file of filesUnder(lib)) {
      for (const [, , dep] of readFileSync(join(lib, file), "utf8").matchAll(requirePattern)) {
        if (dep && !packages.includes(dep)) packages.push(dep);
      }
    }
  }

  rmSync(out, { recursive: true, force: true });
  for (const pkg of packages) {
    const lib = join(generated, pkg, "lib");
    const dest = pkg === main ? out : join(out, "deps", pkg);
    cpSync(lib, dest, { recursive: true });
    for (const file of filesUnder(lib)) {
      const path = join(dest, file);
      const text = readFileSync(path, "utf8").replace(
        requirePattern,
        (_, quote: string, dep: string) => {
          // A module specifier, so forward slashes whatever the platform.
          let target = relative(dirname(path), join(out, "deps", dep))
            .split("\\")
            .join("/");
          if (!target.startsWith(".")) target = `./${target}`;
          return `${quote}${target}${quote}`;
        },
      );
      writeFileSync(path, text);
    }
  }
  // The package is ESM ("type": "module"); codegen's output is CommonJS.
  writeFileSync(join(out, "package.json"), `${JSON.stringify({ type: "commonjs" }, null, 2)}\n`);
  console.log(`daml-js/: ${packages.join(", ")}`);
} finally {
  rmSync(generated, { recursive: true, force: true });
}
