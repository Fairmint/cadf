/**
 * The extension registry (`extensions/<dns-name>/README.md`, SPEC 3.2): every
 * registered key is a well-formed extension key under its own directory's DNS
 * name, listed once, with a unit and a kind the table's header promises.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isExtensionKey, metricNamespace } from "../src/core/index.js";

const ROOT = join(fileURLToPath(new URL("..", import.meta.url)), "extensions");
const publishers = readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory());

function rows(dns: string): string[][] {
  return readFileSync(join(ROOT, dns, "README.md"), "utf8")
    .split("\n")
    .filter((line) => /^\| `/.test(line))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
}

describe("extensions registry", () => {
  it("has a publisher directory", () => {
    expect(publishers.map((d) => d.name)).toContain("fairmint.com");
  });

  describe.each(publishers.map((d) => d.name))("%s", (dns) => {
    const table = rows(dns);

    it("registers well-formed keys under its own DNS name, once each", () => {
      expect(table.length).toBeGreaterThan(0);
      const keys = table.map(([key]) => (key ?? "").replaceAll("`", ""));
      for (const key of keys) {
        expect(isExtensionKey(key), key).toBe(true);
        expect(metricNamespace(key)).toBe(dns);
      }
      expect(new Set(keys).size).toBe(keys.length);
    });

    it("gives each key a unit, a kind, dimensions and a definition", () => {
      for (const [key, unit, kind, dimensions, definition] of table) {
        expect(unit, key).toMatch(/^`[a-z_]+`$/);
        expect(["point", "flow"], key).toContain(kind);
        expect(dimensions, key).toBeTruthy();
        expect(definition, key).toBeTruthy();
      }
    });
  });
});
