/**
 * The module specifiers each source file imports at run time, for the purity
 * tests. esbuild parses the package once (every `.ts` file under `src/` as an
 * entry point) and its metafile lists each file's imports as written, so
 * comments and strings never fake or hide one. Type-only imports are erased
 * by then: they reach nothing at run time.
 */
import { readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SRC = join(ROOT, "src");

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

let imports: Map<string, string[]> | undefined;

function importsByFile(): Map<string, string[]> {
  if (imports) return imports;
  const { metafile } = buildSync({
    entryPoints: sourceFiles(SRC),
    absWorkingDir: ROOT,
    bundle: true,
    write: false,
    metafile: true,
    outdir: "out",
    format: "esm",
    platform: "neutral",
    // Keep every bare specifier as written; only relative files are followed.
    external: ["*"],
    logLevel: "silent",
  });
  imports = new Map(
    Object.entries(metafile.inputs).map(([path, input]) => [
      resolve(ROOT, path),
      input.imports.map((i) => i.original ?? i.path),
    ]),
  );
  return imports;
}

/** The specifiers `file` (an absolute path under `src/`) imports at run time. */
export function specifiers(file: string): string[] {
  const found = importsByFile().get(resolve(file));
  if (found === undefined) throw new Error(`${relative(ROOT, file)} is not a source file`);
  return found;
}
