import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { compareMethodologies } from "../../src/cli/check.js";
import { parseMethodology } from "../../src/publisher/index.js";
import { EXAMPLE } from "../helpers/service.js";
import { cadf } from "./run.js";

const dir = mkdtempSync(join(tmpdir(), "cadf-check-"));
const METHODOLOGY = join(EXAMPLE, "methodology.json");
const PROFILE = ["--profile", join(EXAMPLE, "profile.json")];

type Json = any;
function edited(edit: (m: Json) => void): Json {
  const m = JSON.parse(readFileSync(METHODOLOGY, "utf8"));
  edit(m);
  return m;
}
function fileOf(name: string, content: unknown): string {
  const file = join(dir, name);
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

const check = (...argv: string[]) => cadf(["check", ...argv]);

describe("cadf check", () => {
  it("passes the example with its profile, its sources and itself as the previous version", async () => {
    const all = [METHODOLOGY, ...PROFILE, "--sources", join(EXAMPLE, "sources.mjs")];
    const { code, stdout } = await check(...all, "--previous", METHODOLOGY);
    expect(stdout).toMatch(/methodology coffee-0\.1 of feed coffee, sha256 [0-9a-f]{64}\n/);
    expect(stdout).toContain(
      "  example-warehouse/stock:registry-scoped/example%3Acoffee:grade=premium\n",
    );
    expect(stdout.endsWith("RESULT: PASS\n")).toBe(true);
    expect(code).toBe(0);
  });

  it("warns, and passes, when the profile is not given", async () => {
    const { code, stdout } = await check(METHODOLOGY);
    expect(stdout).toMatch(/warning: .*example-warehouse\/0\.1 is not known/);
    expect(code).toBe(0);
  });

  it("exits 1 with every problem of the file, its profile and its sources", async () => {
    const file = fileOf(
      "bad-unit.json",
      edited((m) => {
        m.metrics[0].unit = "count";
        m.metrics[2].source_key = "none";
      }),
    );
    const sources = join(EXAMPLE, "sources.mjs");
    const { code, stdout } = await check(file, ...PROFILE, "--sources", sources, "--json");
    const report = JSON.parse(stdout);
    expect(code).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.errors).toEqual([
      expect.stringContaining("unit count is not the profile's tonnes"),
      expect.stringContaining("no source for source_key none"),
    ]);
    const schema = await check(
      fileOf(
        "no-name.json",
        edited((m) => delete m.name),
      ),
    );
    expect(schema).toMatchObject({ code: 1, stdout: expect.stringContaining("name") });
    const text = await check(fileOf("not.json", "{"));
    expect(text).toMatchObject({ code: 1, stdout: expect.stringContaining("not strict JSON") });
  });

  it("reports a sources module that does not load", async () => {
    const module = fileOf("broken.mjs", 'throw new Error("no database");\n');
    const { code, stdout } = await check(METHODOLOGY, "--sources", module);
    expect(code).toBe(1);
    expect(stdout).toContain("error: the sources module does not load: no database");
  });

  it("closes a module whose factory fails", async () => {
    const module = fileOf(
      "half-open.mjs",
      `export const sources = () => { throw new Error("no such table"); };
export const close = () => { throw new Error("close was called"); };
`,
    );
    const { code, stdout } = await check(METHODOLOGY, "--sources", module);
    expect(code).toBe(1);
    expect(stdout).toContain("error: the sources module does not load: no such table");
    expect(stdout).toContain("close was called");
  });

  it("reports why a module does not load when its close hangs", async () => {
    const module = fileOf(
      "hangs.mjs",
      `export const sources = () => { throw new Error("no such table"); };
export const close = () => new Promise(() => {});
`,
    );
    const { code, stdout } = await check(METHODOLOGY, "--sources", module);
    expect(code).toBe(1);
    expect(stdout).toContain("error: the sources module does not load: no such table");
    expect(stdout).toContain("warning: the sources module did not close within 3 seconds");
  });

  it("tells a module that does not close from one that does not load", async () => {
    const module = fileOf(
      "unclosed.mjs",
      `export { sources } from ${JSON.stringify(pathToFileURL(join(EXAMPLE, "sources.mjs")).href)};
export const close = () => { throw new Error("pool is busy"); };
`,
    );
    const { code, stdout } = await check(METHODOLOGY, ...PROFILE, "--sources", module);
    expect(stdout).toContain("warning: the sources module does not close: pool is busy");
    expect(code).toBe(0);
  });

  it("exits 2 when it cannot check", async () => {
    expect((await check()).code).toBe(2);
    expect((await check(METHODOLOGY, "extra")).code).toBe(2);
    expect((await check(METHODOLOGY, "--compute")).code).toBe(2);
    const missing = await check(join(dir, "missing.json"));
    expect(missing).toMatchObject({ code: 2, stdout: "" });
    expect(missing.stderr).toContain("missing.json could not be read");
    expect((await check(METHODOLOGY, "--previous", join(dir, "missing.json"))).code).toBe(2);
    expect((await check(METHODOLOGY, "--profile", METHODOLOGY)).code).toBe(2);
    const module = await check(METHODOLOGY, "--sources", join(dir, "missing.mjs"));
    expect(module).toMatchObject({ code: 2, stdout: "" });
    expect(module.stderr).toContain("missing.mjs could not be read");
  });
});

describe("cadf check --feeds", () => {
  const entry = (methodology: string, sources = join(EXAMPLE, "sources.mjs")) => ({
    methodology,
    profiles: [join(EXAMPLE, "profile.json")],
    sources,
    feed_start: "2027-01-02T00:00:00Z",
  });
  const feeds = (all: Json) => fileOf("feeds.json", { feeds: all });
  const tea = entry(join(EXAMPLE, "tea-methodology.json"));

  it("checks every feed with its own sources and profiles", async () => {
    const file = feeds({ coffee: entry(METHODOLOGY), tea });
    const { code, stdout } = await check("--feeds", file);
    expect(stdout).toMatch(/of feed coffee, sha256[\s\S]*of feed tea, sha256/);
    expect(stdout).not.toContain("warning:");
    expect(stdout.endsWith("RESULT: PASS\n")).toBe(true);
    expect(code).toBe(0);
    const one = await check("--feeds", file, "--feed", "tea", "--json");
    expect(Object.keys(JSON.parse(one.stdout).feeds)).toEqual(["tea"]);
  });

  it("names the feed of each problem, and what two feeds cannot share", async () => {
    const same = edited((m) => {
      m.feed_id = "tea";
      m.metrics[0].unit = "count";
    });
    const file = feeds({
      coffee: { ...entry(METHODOLOGY), feed_start: "soon" },
      tea: entry(fileOf("same-name.json", same)),
      milk: {},
    });
    const { code, stdout } = await check("--feeds", file, "--json");
    const report = JSON.parse(stdout);
    expect(code).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.feeds.coffee.errors).toEqual([
      "feed_start must be YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ",
    ]);
    expect(report.feeds.tea.errors).toEqual([expect.stringContaining("unit count is not")]);
    expect(report.feeds.milk.errors).toEqual([
      "methodology is required",
      "sources is required",
      "feed_start is required",
    ]);
    expect(report.errors).toEqual([
      expect.stringMatching(/^feed tea: its methodology has the name coffee-0\.1/),
    ]);
  });

  it("reports a name that a freeze can give another feed, as the start does", async () => {
    const frozen = "coffee-0.1.freeze-0123456789ab";
    const named = JSON.parse(readFileSync(tea.methodology, "utf8"));
    const file = feeds({
      coffee: entry(METHODOLOGY),
      tea: entry(fileOf("frozen-name.json", { ...named, name: frozen })),
    });
    const { code, stdout } = await check("--feeds", file, "--json");
    expect(JSON.parse(stdout).errors).toEqual([
      `feed coffee: an operator freeze can give its methodology the name ${frozen}, which feed tea has; give one of them another`,
    ]);
    expect(code).toBe(1);
  });

  it("reports an entry that is no object, whatever the feed's name", async () => {
    const { code, stdout } = await check("--feeds", feeds({ tea, constructor: 1 }));
    expect(stdout).toContain("error: feed constructor: must be an object");
    expect(code).toBe(1);
  });

  it("opens a module that feeds share once, and closes it after the last of them", async () => {
    const log = join(dir, "shared-log");
    const module = fileOf(
      "shared.mjs",
      `import { appendFileSync } from "node:fs";
import { sources as example } from ${JSON.stringify(join(EXAMPLE, "sources.mjs"))};
const log = (word) => appendFileSync(${JSON.stringify(log)}, word);
let ended = false;
export const sources = () => {
  if (ended) throw new Error("the pool has ended");
  log("open ");
  return example;
};
export const close = () => {
  ended = true;
  log("close ");
  throw new Error("pool is busy");
};
`,
    );
    const teaToo = entry(join(EXAMPLE, "tea-methodology.json"), "./shared.mjs");
    const file = feeds({ coffee: entry(METHODOLOGY, module), tea: teaToo });
    const { code, stdout } = await check("--feeds", file, "--json");
    expect(readFileSync(log, "utf8")).toBe("open close ");
    const report = JSON.parse(stdout);
    for (const id of ["coffee", "tea"])
      expect(report.feeds[id]).toMatchObject({
        errors: [],
        warnings: ["the sources module does not close: pool is busy"],
      });
    expect(code).toBe(0);
  });

  it("goes on after a file of one feed that cannot be read, and names the feed", async () => {
    const bad = {
      none: entry(join(dir, "none.json")),
      sourceless: { ...tea, sources: "none.mjs" },
      profileless: { ...tea, profiles: ["none.json"] },
      misprofiled: { ...tea, profiles: [METHODOLOGY] },
    };
    const file = feeds({ ...bad, coffee: entry(METHODOLOGY) });
    const { code, stdout, stderr } = await check("--feeds", file, "--json");
    expect({ code, stderr }).toEqual({ code: 1, stderr: "" });
    const report = JSON.parse(stdout);
    expect(report.feeds.coffee).toMatchObject({ ok: true, errors: [] });
    const errorsOf = (id: string) => report.feeds[id].errors;
    expect(errorsOf("none")).toEqual([
      expect.stringMatching(/^the methodology .*none\.json could not be read/),
    ]);
    expect(errorsOf("sourceless")).toEqual([
      expect.stringMatching(/^the sources module .*none\.mjs could not be read/),
    ]);
    expect(errorsOf("profileless")).toEqual([
      expect.stringMatching(/^profile file .*none\.json does not exist/),
    ]);
    expect(errorsOf("misprofiled")).toEqual([expect.stringContaining("methodology.json: ")]);
    // What could be read is checked all the same.
    expect(report.feeds.sourceless.methodology.name).toBe("tea-0.1");
    const text = await check("--feeds", file);
    expect(text.stdout).toMatch(
      /^feed none, .*none\.json: not a methodology\nerror: the methodology/,
    );
    expect(text.stdout).not.toMatch(/--sources|--profile/);
  });

  it("compares one feed with its version before", async () => {
    const file = feeds({
      coffee: entry(
        fileOf(
          "next.json",
          edited((m) => (m.name = "x")),
        ),
      ),
      tea,
    });
    const next = ["--previous", METHODOLOGY];
    expect((await check("--feeds", file, "--feed", "coffee", ...next)).code).toBe(0);
    expect((await check("--feeds", file, "--feed", "tea", ...next)).code).toBe(1);
    expect((await check("--feeds", file, ...next)).code).toBe(2);
  });

  it("exits 2 when it cannot check", async () => {
    const file = feeds({ tea });
    expect((await check("--feeds", file, METHODOLOGY)).code).toBe(2);
    expect((await check("--feeds", file, ...PROFILE)).code).toBe(2);
    expect((await check("--feeds", file, "--feed", "milk")).code).toBe(2);
    expect((await check(METHODOLOGY, "--feed", "coffee")).code).toBe(2);
    expect((await check("--feeds", join(dir, "none.json"))).stderr).toContain("does not exist");
  });
});

describe("--previous", () => {
  const TODAY = "2026-12-11T00:00:00Z";
  const compare = (edit: (m: Json) => void, before: (m: Json) => void = () => {}) =>
    compareMethodologies(
      parseMethodology(JSON.stringify(edited(before))),
      parseMethodology(JSON.stringify(edited(edit))),
      TODAY,
    );
  const next = (m: Json) => {
    m.name = "coffee-0.2";
  };

  it("needs a new name for new content", () => {
    expect(compare((m) => (m.description = "Other.")).errors).toEqual([
      expect.stringContaining("the name coffee-0.1 did not"),
    ]);
    expect(compare(next)).toEqual({ errors: [], warnings: [] });
  });

  it("keeps the kind and the unit of a series", () => {
    const { errors } = compare((m) => {
      next(m);
      m.metrics[0].unit = "kilograms";
      m.metrics[2].kind = "point";
      delete m.metrics[2].series_start;
    });
    expect(errors).toEqual([
      expect.stringMatching(
        /^example-warehouse\/stock:registry-scoped\/example%3Acoffee:grade=standard: unit changed from tonnes/,
      ),
      expect.stringMatching(
        /^example-warehouse\/shipped:registry-scoped\/example%3Acoffee: kind changed from flow to point/,
      ),
    ]);
  });

  it("keeps the series_start of a flow that may have been released", () => {
    const move = (m: Json) => {
      next(m);
      m.metrics[2].series_start = "2026-12-05T00:00:00Z";
    };
    expect(compare(move).errors).toEqual([expect.stringContaining("keeps its series_start")]);
    const unreleased = compare(move, (m) => {
      m.metrics[2].series_start = TODAY;
    });
    expect(unreleased.errors).toEqual([]);
    expect(unreleased.warnings).toEqual([expect.stringContaining("never released")]);
  });

  it("warns of a series that ends, and refuses another feed", () => {
    const { warnings } = compare((m) => {
      next(m);
      m.metrics.pop();
    });
    expect(warnings).toEqual([
      "example-warehouse/shipped:registry-scoped/example%3Acoffee is no longer published",
    ]);
    expect(compare((m) => (m.feed_id = "tea")).errors).toHaveLength(1);
  });
});
