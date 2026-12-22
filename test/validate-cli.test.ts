import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CliOutput } from "../src/cli/command.js";
import { main } from "../src/cli.js";
import type { ValidationReport } from "../src/validate/index.js";
import {
  buildModel,
  type FixtureServer,
  must,
  startFixtureServer,
} from "./fixtures/feed-server.js";

let server: FixtureServer;
let stdout: string;
let stderr: string;
const out: CliOutput = {
  stdout: (text) => {
    stdout += text;
  },
  stderr: (text) => {
    stderr += text;
  },
};
const run = (argv: string[], env: Record<string, string> = {}) => main(argv, env, out);

beforeAll(async () => {
  server = await startFixtureServer();
});
afterAll(async () => {
  await server.close();
});
beforeEach(async () => {
  stdout = "";
  stderr = "";
  server.model = await buildModel(server.base);
});

describe("cadf validate", () => {
  it("exits 0 and prints PASS for a conforming feed", async () => {
    expect(await run(["validate", server.base, "--since", "start"])).toBe(0);
    expect(stdout).toMatch(/RESULT: PASS/);
    expect(stderr).toBe("");
  });

  it("exits 1 and reports the failure for a broken feed", async () => {
    const items = must(server.model?.snapshots[0]).items;
    must(must(items[0]).signature).sig = must(must(items[1]).signature).sig;
    expect(await run(["validate", server.base, "--since", "start", "--json"])).toBe(1);
    const report = JSON.parse(stdout) as ValidationReport;
    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => f.message)).toContainEqual(
      expect.stringMatching(/bad signature/),
    );
  });

  it("passes its options on: --feed, --date, --verbose and --max-pages", async () => {
    const argv = ["validate", server.base, "--feed", "example-equity", "--date", "2027-01-01"];
    expect(await run([...argv, "--verbose", "--max-pages", "5", "--json"])).toBe(0);
    const report = JSON.parse(stdout) as ValidationReport;
    expect(report.findings.some((f) => f.status === "pass")).toBe(true);
    expect(await run(["validate", server.base, "--feed", "no-such-feed"])).toBe(1);
  });

  it("reads extra profiles from --profile files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadf-cli-"));
    const invalid = join(dir, "invalid.json");
    writeFileSync(invalid, '{"name": 1}');
    expect(await run(["validate", server.base, "--profile", invalid])).toBe(2);
    expect(await run(["validate", server.base, "--profile", join(dir, "missing.json")])).toBe(2);
    expect(stderr).not.toBe("");
  });

  it("reads the heads recorded in --state and writes them back, creating the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadf-cli-"));
    const file = join(dir, "heads.json");
    const other = {
      feed_id: "other-feed",
      size: "3",
      root: "a".repeat(64),
      contract_id: "00other",
      seen_at: "2027-01-01T00:00:00Z",
    };
    writeFileSync(file, JSON.stringify({ heads: [other] }));
    await run(["validate", server.base, "--state", file, "--json"]);
    const report = JSON.parse(stdout) as ValidationReport;
    expect(report.heads).toContainEqual(other);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ heads: report.heads });

    const created = join(dir, "new.json");
    await run(["validate", server.base, "--state", created]);
    expect(JSON.parse(readFileSync(created, "utf8")).heads).toBeInstanceOf(Array);
  });

  it("exits 2 and keeps the saved heads when --state cannot be written", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadf-cli-"));
    const file = join(dir, "heads.json");
    const saved = {
      heads: [
        {
          feed_id: "other-feed",
          size: "3",
          root: "a".repeat(64),
          contract_id: "00other",
          seen_at: "2027-01-01T00:00:00Z",
        },
      ],
    };
    writeFileSync(file, JSON.stringify(saved));
    // The temporary file it writes first cannot be created.
    mkdirSync(`${file}.tmp`);
    expect(await run(["validate", server.base, "--state", file])).toBe(2);
    // The report is printed before the write error.
    expect(stdout).toMatch(/RESULT: /);
    expect(stderr).toMatch(/--state .*heads.json could not be written/);
    // Byte for byte: a write in place would leave the file reformatted.
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify(saved));

    stdout = "";
    stderr = "";
    expect(await run(["validate", server.base, "--state", file, "--json"])).toBe(2);
    expect((JSON.parse(stdout) as ValidationReport).findings).toBeInstanceOf(Array);
    expect(stderr).toMatch(/could not be written/);
  });

  it("exits 2 on a --state file that is not a list of heads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadf-cli-"));
    const notJson = join(dir, "not.json");
    writeFileSync(notJson, "{");
    expect(await run(["validate", server.base, "--state", notJson])).toBe(2);
    const wrong = join(dir, "wrong.json");
    writeFileSync(wrong, JSON.stringify({ heads: [{ size: 1 }] }));
    expect(await run(["validate", server.base, "--state", wrong])).toBe(2);
    expect(stderr).toMatch(/--state .*wrong.json is not/);
    expect(stdout).toBe("");
  });

  it("prints usage and exits 0 for --help", async () => {
    expect(await run(["--help"])).toBe(0);
    expect(await run(["validate", "-h"])).toBe(0);
    expect(stdout).toMatch(/^usage: cadf validate/);
    expect(stdout).toMatch(/CADF_LEDGER_OAUTH_AUDIENCE\/CADF_LEDGER_OAUTH_SCOPE/);
    expect(stdout).toMatch(/--state names a JSON file of the heads/);
  });

  it.each<[string, string[], Record<string, string>, RegExp]>([
    ["no base URL", ["validate"], {}, /usage:/],
    ["an unknown command", ["check", "https://x.example"], {}, /usage:/],
    ["an unknown option", ["validate", "https://x.example", "--bogus"], {}, /bogus/],
    ["a malformed --date", ["validate", "https://x.example", "--date", "27-1-1"], {}, /--date/],
    ["--max-pages 0", ["validate", "https://x.example", "--max-pages", "0"], {}, /--max-pages/],
    ["--max-pages abc", ["validate", "https://x.example", "--max-pages", "abc"], {}, /--max-pages/],
    ["--disclosure alone", ["validate", "https://x.example", "--disclosure"], {}, /--ledger/],
    [
      "--ledger without its URL",
      ["validate", "https://x.example", "--ledger"],
      {},
      /CADF_LEDGER_JSON_API_URL/,
    ],
    [
      "--disclosure without its party",
      ["validate", "https://x.example", "--ledger", "--disclosure"],
      { CADF_LEDGER_JSON_API_URL: "http://ledger.invalid" },
      /CADF_LEDGER_ACT_AS/,
    ],
  ])("exits 2 on a usage error: %s", async (_, argv, env, message) => {
    expect(await run(argv, env)).toBe(2);
    expect(stderr).toMatch(message);
    expect(stdout).toBe("");
  });
});
