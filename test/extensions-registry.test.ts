/**
 * The extension registry, `extensions/<dns-name>/README.md` (SPEC.md 3.2).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isExtensionKey, metricNamespace } from "../src/core/index.js";

const ROOT = join(fileURLToPath(new URL("..", import.meta.url)), "extensions");
const publishers = readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory());

function cells(line: string): string[] {
  return line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
}

const keyRows = (text: string): string[][] =>
  text
    .split("\n")
    .filter((line) => /^\| `/.test(line))
    .map(cells);

const unquote = (key: string | undefined) => (key ?? "").replaceAll("`", "");

describe("extensions registry", () => {
  it("has a publisher directory", () => {
    expect(publishers.map((d) => d.name)).toContain("fairmint.com");
  });

  describe.each(publishers.map((d) => d.name))("%s", (dns) => {
    const text = readFileSync(join(ROOT, dns, "README.md"), "utf8");
    const rows = keyRows(text);
    const keys = rows.map(([key]) => unquote(key));

    it("lists only the keys in use", () => {
      expect(text).not.toMatch(/^#+ .*retired/im);
    });

    it("registers well-formed keys under its own DNS name, once each", () => {
      expect(rows.length).toBeGreaterThan(0);
      for (const key of keys) {
        expect(isExtensionKey(key), key).toBe(true);
        expect(metricNamespace(key)).toBe(dns);
      }
      expect(new Set(keys).size).toBe(keys.length);
    });

    it("gives each key a unit, a kind, dimensions and a definition", () => {
      for (const [key, unit, kind, dimensions, definition] of rows) {
        expect(unit, key).toMatch(/^`[a-z_]+`$/);
        expect(["point", "flow"], key).toContain(kind);
        expect(dimensions, key).toBeTruthy();
        expect(definition, key).toBeTruthy();
      }
    });
  });
});
