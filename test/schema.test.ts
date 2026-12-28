import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkMethodology,
  declarationCommandId,
  parseMethodology,
} from "../src/publisher/methodology.js";
import type { Methodology } from "../src/publisher/types.js";
import { SchemaRegistry } from "../src/validate/json-schema.js";
import { type DocumentKind, validateDocument } from "../src/validate/schemas.js";

const read = (p: string) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));

const EXAMPLES: Record<string, DocumentKind> = {
  "item.json": "servedItem",
  "item-flow.json": "servedItem",
  "feed.json": "feed",
  "discovery.json": "discovery",
  "archive.json": "archive",
  "log.json": "log",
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
      "example.com/registers_count",
      "example.org/companies_onboarded",
      "data.example-registry.co.uk/ledger_transactions_count",
    ]) {
      const x = read("spec/examples/item.json");
      x.metric = metric;
      x.item_id = `example-equity:${metric}:registry-scoped/example%3Aall-registers:all:2027-01-01T00:00:00Z`;
      expect(validateDocument("servedItem", x)).toEqual([]);
    }
  });
  it("profiles validate", () => {
    expect(
      validateDocument("profile", read("spec/profiles/equity-aggregate/profile.json")),
    ).toEqual([]);
  });
});

describe("schemas reject broken documents", () => {
  const item = () => read("spec/examples/item.json");
  const cases: [string, (x: Record<string, any>) => void][] = [
    ["a numeric value", (x) => (x.value = 150)],
    ["a decimal with an exponent", (x) => (x.value = "1e9")],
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
    "Example.com/registers_count",
    "example..com/registers_count",
    "-example.com/registers_count",
    "example.123/registers_count",
    "example.com/Cap_tables",
    "example.com/a/b",
  ]) {
    it(`a malformed metric key ${metric}`, () => {
      const x = item();
      x.metric = metric;
      x.item_id = `example-equity:${metric}:registry-scoped/example%3Aall-registers:all:2027-01-01T00:00:00Z`;
      const errors = validateDocument("servedItem", x).map((e) => e.path);
      expect(errors).toContain("$.item_id");
      expect(errors).toContain("$.metric");
    });
  }
  const flowCases: [string, (x: Record<string, any>) => void][] = [
    ["a period_start without period_end", (x) => delete x.period_end],
    ["a period_end without period_start", (x) => delete x.period_start],
    ["a period boundary with an offset", (x) => (x.period_end = "2026-12-19T00:00:00+01:00")],
    ["a period boundary with a fraction", (x) => (x.period_end = "2026-12-19T00:00:00.000Z")],
    ["a period boundary that is a date", (x) => (x.period_start = "2026-12-19")],
  ];
  for (const [name, mutate] of flowCases) {
    it(name, () => {
      const x = read("spec/examples/item-flow.json");
      mutate(x);
      expect(validateDocument("servedItem", x).length).toBeGreaterThan(0);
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

describe("history log members", () => {
  const H = "a".repeat(64);
  const snapshot = (): Record<string, any> => {
    const s = read("spec/examples/archive.json").snapshots[0];
    for (const k of ["log_proof", "consistency_proof"]) delete s[k];
    for (const k of ["log_index", "history"]) delete s.declaration[k];
    return s;
  };
  const archive = (s: Record<string, any>) => ({
    ...read("spec/examples/archive.json"),
    spec_version: "0.6",
    snapshots: [s],
  });
  const withLog = (s: Record<string, any>) => {
    s.declaration.log_index = "0";
    s.declaration.history = { size: "1", root: H, previous: null };
    s.log_proof = { head_size: "1", head_root: H, inclusion_path: [] };
    s.consistency_proof = null;
    return s;
  };
  /** Entry 1, which follows a previous declaration and its log. */
  const second = (s: Record<string, any>) => {
    withLog(s).declaration.log_index = "1";
    s.declaration.history = { size: "2", root: H, previous: "00previous" };
    s.consistency_proof = [H];
    return s;
  };
  it("a snapshot with its log members validates, first or later", () => {
    expect(validateDocument("archive", archive(withLog(snapshot())))).toEqual([]);
    expect(validateDocument("archive", archive(second(snapshot())))).toEqual([]);
    // The log gives the same proof, so an archive may leave it out.
    const noProof = withLog(snapshot());
    delete noProof.log_proof;
    expect(validateDocument("archive", archive(noProof))).toEqual([]);
  });
  const archiveCases: [string, (s: Record<string, any>) => void][] = [
    ["no log members at all", () => {}],
    ["no history", (s) => delete withLog(s).declaration.history],
    ["a null history", (s) => (withLog(s).declaration.history = null)],
    ["no consistency_proof", (s) => delete withLog(s).consistency_proof],
    ["a null consistency_proof past entry 0", (s) => (second(s).consistency_proof = null)],
    [
      "a null history.previous past entry 0",
      (s) => (second(s).declaration.history.previous = null),
    ],
    ["a consistency_proof at entry 0", (s) => (withLog(s).consistency_proof = [H])],
    ["a history.previous at entry 0", (s) => (withLog(s).declaration.history.previous = "00x")],
    ["log_proof without log_index", (s) => delete withLog(s).declaration.log_index],
    ["log_index without history", (s) => delete withLog(s).declaration.history],
    ["a log of size 0", (s) => (withLog(s).declaration.history.size = "0")],
    ["a numeric head size", (s) => (withLog(s).log_proof.head_size = 1)],
    [
      "a sided consistency proof",
      (s) => (withLog(s).consistency_proof = [{ hash: H, side: "left" }]),
    ],
  ];
  for (const [name, mutate] of archiveCases) {
    it(`rejects an archive snapshot with ${name}`, () => {
      const s = snapshot();
      mutate(s);
      expect(
        validateDocument("archive", JSON.parse(JSON.stringify(archive(s)))).length,
      ).toBeGreaterThan(0);
    });
  }
  it("rejects a log document whose entries are empty or whose head has no history", () => {
    const empty = read("spec/examples/log.json");
    empty.entries = [];
    expect(validateDocument("log", empty).length).toBeGreaterThan(0);
    const noHistory = read("spec/examples/log.json");
    delete noHistory.head.history;
    expect(validateDocument("log", noHistory).length).toBeGreaterThan(0);
  });
  it("requires the log_url of every feed", () => {
    const d = read("spec/examples/discovery.json");
    expect(validateDocument("discovery", d)).toEqual([]);
    delete d.feeds[0].log_url;
    expect(validateDocument("discovery", d).length).toBeGreaterThan(0);
  });
  it("refuses a version before 0.5", () => {
    for (const version of ["0.3", "0.4"]) {
      const x = read("spec/examples/log.json");
      x.spec_version = version;
      expect(validateDocument("log", x).length).toBeGreaterThan(0);
    }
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
    expect(() =>
      parseMethodology(text.replace('"round_down": "1000"', '"round_down": 1000')),
    ).toThrow();
  });
  it("finds cross-field problems", () => {
    const x = m();
    x.metrics.push({ ...(x.metrics[0] as Methodology["metrics"][number]) });
    const holdout = x.metrics[3]?.rule?.large_change_holdout;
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
  const flowEntry = (x: Record<string, any>) =>
    x.metrics.find((e: { kind: string }) => e.kind === "flow");
  const kindCases: [string, (x: Record<string, any>) => void][] = [
    ["an entry without kind", (x) => delete x.metrics[0].kind],
    ["an unknown kind", (x) => (x.metrics[0].kind = "level")],
    ["a flow with never_decrease", (x) => (flowEntry(x).rule = { never_decrease: true })],
    ["a flow with max_share", (x) => (flowEntry(x).rule = { max_share: "0.3" })],
    [
      "a flow with a large change holdout",
      (x) => {
        const { large_change_holdout } = x.metrics[3].rule;
        flowEntry(x).rule = { large_change_holdout };
      },
    ],
    ["spec version 0.4", (x) => (x.spec_version = "0.4")],
    ["spec version 1.0", (x) => (x.spec_version = "1.0")],
    ["an entry without an asset", (x) => delete x.metrics[0].asset],
    // Members a reader ignores: in a publisher's own file they are mistakes.
    ["an unknown member", (x) => (x.default_asset = {})],
    ["a rule part with a typing error", (x) => (x.metrics[0].rule = { round_dwn: "10" })],
  ];
  for (const [name, mutate] of kindCases) {
    it(`refuses ${name}`, () => {
      const x = m() as unknown as Record<string, any>;
      mutate(x);
      expect(checkMethodology(x).length).toBeGreaterThan(0);
    });
  }
  it("accepts a point without series_start and with every level rule part", () => {
    const x = m() as unknown as Record<string, any>;
    expect(x.metrics[3].kind).toBe("point");
    expect(x.metrics[3].series_start).toBeUndefined();
    expect(validateDocument("methodology", x)).toEqual([]);
  });
  it("rejects schema violations", () => {
    const x = m() as unknown as Record<string, any>;
    x.metrics[0].rule = { schedule: "hourly" };
    expect(checkMethodology(x).length).toBeGreaterThan(0);
  });
  it("derives command ids", () => {
    expect(declarationCommandId({ feed_id: "f", as_of: "2027-01-01T00:00:00Z", revision: 2 })).toBe(
      "cadf-f-2027-01-01T00:00:00Z-r2",
    );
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

  it("finds repeated array items whatever their member order, in one pass", () => {
    const r = new SchemaRegistry();
    r.add({ $id: "https://x.invalid/u", type: "array", uniqueItems: true });
    const errors = (value: unknown) =>
      r.validate("https://x.invalid/u", value).map((e) => e.message);
    expect(errors([{ a: "1", b: ["2"] }, "x", { b: ["2"], a: "1" }, { a: "1", b: ["2"] }])).toEqual(
      ["items 0 and 2 are equal", "items 0 and 3 are equal"],
    );
    // Alike as text, different as JSON.
    expect(errors(["1", 1, true, "true", null, [], {}, { "0": "a" }, ["a"], [["a"]]])).toEqual([]);
    const many = Array.from({ length: 100_000 }, (_, i) => ({ item_id: `i${i}` }));
    const started = performance.now();
    expect(errors(many)).toEqual([]);
    // Comparing each pair would take minutes.
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("stops at 100 problems, and an unknown value never hides another problem", () => {
    const r = new SchemaRegistry();
    const id = "https://x.invalid/many";
    r.add({ $id: id, type: "array", uniqueItems: true, items: { type: "string", maxLength: 1 } });
    const errors = r.validate(
      id,
      Array.from({ length: 100_000 }, () => 1),
    );
    expect(errors).toHaveLength(101);
    expect(errors.at(-1)).toEqual({ path: "$", message: "has more problems than are listed" });
    const list = "https://x.invalid/list";
    r.add({ $id: list, type: "array", items: { enum: ["a"] } });
    const mixed = r.validate(list, [...Array.from({ length: 150 }, () => "later"), 1]);
    expect(mixed).toHaveLength(151);
    expect(mixed.filter((e) => !e.unknownValue).map((e) => e.path)).toEqual(["$[150]"]);
  });
});
