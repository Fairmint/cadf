/**
 * The extension registry (`extensions/<dns-name>/README.md`, SPEC 3.2): every
 * registered key is a well-formed extension key under its own directory's DNS
 * name, listed once, with a unit and a kind (SPEC 3.3) the table's header
 * promises. A retired key keeps its registration: unit, kind, dimensions and definition. A retired key (`## Retired keys`) is never active again, and names
 * the active key that replaces it, or `none`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isExtensionKey, metricNamespace } from "../src/core/index.js";

const ROOT = join(fileURLToPath(new URL("..", import.meta.url)), "extensions");
const publishers = readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory());
const RETIRED_HEADER = [
  "Key",
  "Unit",
  "Kind (as registered)",
  "Dimensions (as registered)",
  "Definition (as registered)",
  "Retired in",
  "Replaced by",
  "Reason",
];

function cells(line: string): string[] {
  return line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
}

/** The key rows of the active table and of the `## Retired keys` table. */
function tables(text: string): {
  active: string[][];
  retired: string[][];
  retiredHeader: string[];
} {
  const [active = "", retired = ""] = text.split(/^## Retired keys$/m);
  const keyRows = (part: string) =>
    part
      .split("\n")
      .filter((line) => /^\| `/.test(line))
      .map(cells);
  const header = retired.split("\n").find((line) => line.startsWith("| Key"));
  return {
    active: keyRows(active),
    retired: keyRows(retired),
    retiredHeader: header ? cells(header) : [],
  };
}

const unquote = (key: string | undefined) => (key ?? "").replaceAll("`", "");

describe("extensions registry", () => {
  it("has a publisher directory", () => {
    expect(publishers.map((d) => d.name)).toContain("fairmint.com");
  });

  it("documents the retired-keys table with the columns every file uses", () => {
    const { retired, retiredHeader } = tables(readFileSync(join(ROOT, "README.md"), "utf8"));
    expect(retiredHeader).toEqual(RETIRED_HEADER);
    expect(retired.length).toBeGreaterThan(0);
  });

  describe.each(publishers.map((d) => d.name))("%s", (dns) => {
    const { active, retired, retiredHeader } = tables(
      readFileSync(join(ROOT, dns, "README.md"), "utf8"),
    );
    const activeKeys = active.map(([key]) => unquote(key));
    const retiredKeys = retired.map(([key]) => unquote(key));

    it("registers well-formed keys under its own DNS name, once each", () => {
      expect(active.length).toBeGreaterThan(0);
      for (const key of [...activeKeys, ...retiredKeys]) {
        expect(isExtensionKey(key), key).toBe(true);
        expect(metricNamespace(key)).toBe(dns);
      }
      expect(new Set([...activeKeys, ...retiredKeys]).size).toBe(
        activeKeys.length + retiredKeys.length,
      );
    });

    it("gives each key a unit, a kind, dimensions and a definition", () => {
      for (const [key, unit, kind, dimensions, definition] of active) {
        expect(unit, key).toMatch(/^`[a-z_]+`$/);
        expect(["point", "flow"], key).toContain(kind);
        expect(dimensions, key).toBeTruthy();
        expect(definition, key).toBeTruthy();
      }
    });

    it("keeps each retired key's registration, and names an active replacement or none", () => {
      if (retired.length === 0) return;
      expect(retiredHeader).toEqual(RETIRED_HEADER);
      for (const [
        key,
        unit,
        kind,
        dimensions,
        definition,
        retiredIn,
        replacedBy,
        reason,
      ] of retired) {
        expect(unit, key).toMatch(/^`[a-z_]+`$/);
        expect(["point", "flow"], key).toContain(kind);
        expect(dimensions, key).toBeTruthy();
        expect(definition, key).toBeTruthy();
        expect(retiredIn, key).toMatch(/^spec \d+\.\d+ \/ cadf \d+\.\d+\.\d+$/);
        expect(reason, key).toBeTruthy();
        if (replacedBy !== "none") expect(activeKeys, key).toContain(unquote(replacedBy));
      }
    });
  });
});
