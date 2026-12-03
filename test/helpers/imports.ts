/**
 * Module specifiers a source file reaches, for the purity tests. A small
 * tokenizer reads the file, so comments, strings, template literals and regex
 * literals hide nothing and fake nothing. It reports `import ... from` and
 * `export ... from` (string-named bindings included), a side-effect
 * `import "x"`, `import("x")` and `require("x")`, with either quote style. A
 * dynamic `import(...)` or `require(...)` whose argument is not a lone string
 * literal is reported as `<dynamic import>` / `<dynamic require>` so a test
 * can refuse it.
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

type Token =
  | { kind: "name"; text: string }
  | { kind: "string"; value: string }
  | { kind: "template" }
  | { kind: "regex" }
  | { kind: "number" }
  | { kind: "punct"; text: string };

/** Words after which a `/` starts a regex literal, not a division. */
const BEFORE_REGEX = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

function tokens(src: string): Token[] {
  const out: Token[] = [];
  /** Brace depth at each `${` of an open template literal. */
  const templates: number[] = [];
  let depth = 0;
  let i = 0;

  const regexAllowed = (): boolean => {
    const prev = out[out.length - 1];
    if (prev === undefined) return true;
    if (prev.kind === "name") return BEFORE_REGEX.has(prev.text);
    if (prev.kind === "punct") return !/^[)\]}]$/.test(prev.text);
    return false;
  };

  /** Reads template text from `i` (after "`" or "}") to "`" or "${". */
  const templateText = (): void => {
    while (i < src.length) {
      const c = src[i];
      if (c === "\\") i += 2;
      else if (c === "`") {
        i++;
        return;
      } else if (c === "$" && src[i + 1] === "{") {
        i += 2;
        templates.push(depth);
        depth++;
        return;
      } else i++;
    }
  };

  while (i < src.length) {
    const c = src[i] as string;
    const next = src[i + 1];
    if (/\s/.test(c)) i++;
    else if (c === "/" && next === "/") {
      const end = src.indexOf("\n", i);
      i = end < 0 ? src.length : end;
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === '"' || c === "'") {
      let value = "";
      i++;
      while (i < src.length && src[i] !== c && src[i] !== "\n") {
        if (src[i] === "\\") {
          value += src.slice(i, i + 2);
          i += 2;
        } else value += src[i++];
      }
      i++;
      out.push({ kind: "string", value });
    } else if (c === "`") {
      i++;
      templateText();
      out.push({ kind: "template" });
    } else if (c === "/" && regexAllowed()) {
      let inClass = false;
      i++;
      while (i < src.length && src[i] !== "\n") {
        const r = src[i];
        if (r === "\\") i += 2;
        else {
          i++;
          if (r === "[") inClass = true;
          else if (r === "]") inClass = false;
          else if (r === "/" && !inClass) break;
        }
      }
      while (i < src.length && /[\w$]/.test(src[i] as string)) i++;
      out.push({ kind: "regex" });
    } else if (/[A-Za-z_$]/.test(c)) {
      const start = i;
      while (i < src.length && /[\w$]/.test(src[i] as string)) i++;
      out.push({ kind: "name", text: src.slice(start, i) });
    } else if (/[0-9]/.test(c)) {
      while (i < src.length && /[\w.]/.test(src[i] as string)) i++;
      out.push({ kind: "number" });
    } else if (c === "{") {
      depth++;
      i++;
      out.push({ kind: "punct", text: c });
    } else if (c === "}") {
      depth--;
      i++;
      if (templates.length > 0 && templates[templates.length - 1] === depth) {
        templates.pop();
        templateText();
        out.push({ kind: "template" });
      } else out.push({ kind: "punct", text: c });
    } else {
      i++;
      out.push({ kind: "punct", text: c });
    }
  }
  return out;
}

const isName = (t: Token | undefined, text: string): boolean =>
  t?.kind === "name" && t.text === text;
const isPunct = (t: Token | undefined, text: string): boolean =>
  t?.kind === "punct" && t.text === text;

/**
 * The specifier of the `import`/`export` clause starting after token `k`:
 * names, `*`, `,` and `{ ... }` groups (whose bindings may be strings), up to
 * `from "x"`. Undefined when the statement has no `from`.
 */
function fromClause(ts: Token[], k: number): string | undefined {
  let j = k + 1;
  while (j < ts.length) {
    const t = ts[j];
    const after = ts[j + 1];
    if (isName(t, "from") && after?.kind === "string") return after.value;
    if (isPunct(t, "{")) {
      let nest = 1;
      j++;
      while (j < ts.length && nest > 0) {
        if (isPunct(ts[j], "{")) nest++;
        else if (isPunct(ts[j], "}")) nest--;
        j++;
      }
    } else if (t?.kind === "name" || isPunct(t, "*") || isPunct(t, ",")) j++;
    else return undefined;
  }
  return undefined;
}

export function specifiersIn(text: string): string[] {
  const ts = tokens(text);
  const out: string[] = [];
  ts.forEach((t, k) => {
    if (t.kind !== "name") return;
    const next = ts[k + 1];
    if ((t.text === "import" || t.text === "require") && isPunct(next, "(")) {
      const arg = ts[k + 2];
      out.push(
        arg?.kind === "string" && isPunct(ts[k + 3], ")") ? arg.value : `<dynamic ${t.text}>`,
      );
    } else if (t.text === "import" && next?.kind === "string") {
      out.push(next.value);
    } else if (t.text === "import" || t.text === "export") {
      const s = fromClause(ts, k);
      if (s !== undefined) out.push(s);
    }
  });
  return out;
}

export function specifiers(file: string): string[] {
  return specifiersIn(readFileSync(file, "utf8"));
}
