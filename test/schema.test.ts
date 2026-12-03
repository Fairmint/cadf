import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkMethodology,
  compareDecimal,
  declarationCommandId,
  parseMethodology,
} from "../src/publisher/methodology.js";
import type { Methodology } from "../src/publisher/types.js";
import { SchemaRegistry } from "../src/validate/json-schema.js";
import { type DocumentKind, validateDocument } from "../src/validate/schemas.js";

const read = (p: string) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));

const EXAMPLES: Record<string, DocumentKind> = {
  "item.json": "servedItem",
  "feed.json": "feed",
  "discovery.json": "discovery",
  "archive.json": "archive",
  "methodology.json": "methodology",
};

describe("spec examples validate against the schemas", () => {
  it("covers every example file", () => {
    const files = readdirSync(new URL("../spec/examples/", import.meta.url));
    expect(files.sort()).toEqual(Object.keys(EXAMPLES).sort());
  });
  for (const [file, kind] of Object.entries(EXAMPLES)) {
    it(file, () => {
      expect(validateDocument(kind, read(`spec/examples/${file}`))).toEqual([]);
    });
  }
  it("DNS-prefixed extension keys validate", () => {
    for (const metric of [
      "example.com/cap_tables_count",
      "example.org/companies_onboarded",
      "data.example-registry.co.uk/ledger_transactions_count",
    ]) {
      const x = read("spec/examples/item.json");
      x.metric = metric;
      x.item_id = `example-equity:${metric}:all:2026-12-31`;
      expect(validateDocument("servedItem", x)).toEqual([]);
    }
  });
  it("profiles validate", () => {
    expect(validateDocument("profile", read("spec/profiles/equity/profile.json"))).toEqual([]);
  });
});

describe("schemas reject broken documents", () => {
  const item = () => read("spec/examples/item.json");
  const cases: [string, (x: Record<string, any>) => void][] = [
    ["a numeric value", (x) => (x.value = 150)],
    ["a decimal with an exponent", (x) => (x.value = "1e9")],
    ["a company-level member", (x) => (x.company = "acme")],
    ["a missing release block", (x) => delete x.release],
    ["a bad salt", (x) => (x.evidence.anchor.leaf_salt = "00")],
    ["a numeric leaf index", (x) => (x.evidence.anchor.leaf_index = 0)],
    ["an unsigned served item", (x) => delete x.signature],
    ["an unanchored served item", (x) => delete x.evidence.anchor],
    ["a bad item id", (x) => (x.item_id = "nope")],
    ["a revision 1 suffix", (x) => (x.item_id = `${x.item_id}:r1`)],
  ];
  for (const [name, mutate] of cases) {
    it(name, () => {
      const x = item();
      mutate(x);
      expect(validateDocument("servedItem", x).length).toBeGreaterThan(0);
    });
  }
  for (const metric of [
    "Example.com/cap_tables_count",
    "example..com/cap_tables_count",
    "-example.com/cap_tables_count",
    "example.123/cap_tables_count",
    "example.com/Cap_tables",
    "example.com/a/b",
  ]) {
    it(`a malformed metric key ${metric}`, () => {
      const x = item();
      x.metric = metric;
      x.item_id = `example-equity:${metric}:all:2026-12-31`;
      const errors = validateDocument("servedItem", x).map((e) => e.path);
      expect(errors).toContain("$.item_id");
      expect(errors).toContain("$.metric");
    });
  }
  it("a hashed item validates as an item but not as a served item", () => {
    const x = item();
    delete x.signature;
    delete x.evidence.anchor;
    expect(validateDocument("item", x)).toEqual([]);
    expect(validateDocument("servedItem", x).length).toBeGreaterThan(0);
  });
});

describe("methodology", () => {
  const m = (): Methodology => read("spec/examples/methodology.json");
  it("parses strictly", () => {
    const text = readFileSync(
      new URL("../spec/examples/methodology.json", import.meta.url),
      "utf8",
    );
    expect(parseMethodology(text).feed_id).toBe("example-equity");
    expect(() => parseMethodology(text.replace('"lag_days": "2"', '"lag_days": 2'))).toThrow();
  });
  it("finds cross-field problems", () => {
    const x = m();
    x.metrics.push({ ...(x.metrics[0] as Methodology["metrics"][number]) });
    const holdout = x.metrics[3]?.rule.large_change_holdout;
    if (!holdout) throw new Error("fixture");
    holdout.threshold_by = "equity/unknown";
    holdout.steps = [
      { at_least: "5", threshold: "1" },
      { at_least: "1", threshold: "2" },
    ];
    const problems = checkMethodology(x);
    expect(problems.join("\n")).toMatch(/listed twice/);
    expect(problems.join("\n")).toMatch(/unknown metric/);
    expect(problems.join("\n")).toMatch(/start at 0/);
    expect(problems.join("\n")).toMatch(/ascend/);
  });
  it("rejects schema violations", () => {
    const x = m() as unknown as Record<string, any>;
    x.metrics[0].rule.schedule = "hourly";
    expect(checkMethodology(x).length).toBeGreaterThan(0);
  });
  it("derives command ids", () => {
    expect(declarationCommandId({ feed_id: "f", date: "2026-12-31", revision: 2 })).toBe(
      "cadf-f-2026-12-31-r2",
    );
  });
  it("compares decimals", () => {
    expect(compareDecimal("10", "9")).toBe(1);
    expect(compareDecimal("0.30", "0.3")).toBe(0);
    expect(compareDecimal("-1", "0")).toBe(-1);
    expect(compareDecimal("-2", "-1.5")).toBe(-1);
    expect(compareDecimal("1.25", "1.3")).toBe(-1);
  });
});

describe("JSON Schema subset validator", () => {
  it("refuses unsupported keywords", () => {
    const r = new SchemaRegistry();
    expect(() => r.add({ $id: "https://x.invalid/a", minimum: 1 })).toThrow(/unsupported/);
  });
  it("supports oneOf, not, if/then, uniqueItems, const and refs", () => {
    const r = new SchemaRegistry();
    r.add({
      $id: "https://x.invalid/a",
      $defs: { s: { type: "string" } },
      type: "object",
      properties: {
        one: { oneOf: [{ $ref: "#/$defs/s" }, { const: "x" }] },
        no: { not: { type: "null" } },
        list: { type: "array", uniqueItems: true },
        // Built from text: biome forbids a literal `then` member.
        cond: JSON.parse('{"if":{"const":"a"},"then":{"minLength":2},"else":{"maxLength":0}}'),
      },
    });
    expect(r.validate("https://x.invalid/a", { one: 5 })).toHaveLength(1);
    expect(r.validate("https://x.invalid/a", { one: "y", no: "z", list: ["1", "2"] })).toEqual([]);
    expect(r.validate("https://x.invalid/a", { one: "x" })).toHaveLength(1);
    expect(
      r.validate("https://x.invalid/a", { no: null, list: ["1", "1"], cond: "b" }),
    ).toHaveLength(3);
    expect(r.validate("https://x.invalid/a", { cond: "a" })).toHaveLength(1);
  });
});
