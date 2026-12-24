import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliOutput } from "../src/cli/command.js";
import { main } from "../src/cli.js";
import { LEDGER_ENV } from "../src/cli-env.js";
import type { ValidationReport } from "../src/validate/index.js";
import * as validator from "../src/validate/validator.js";
import { withoutRetryDelays } from "./cli/run.js";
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
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
beforeEach(async () => {
  stdout = "";
  stderr = "";
  server.model = await buildModel(server.base);
});

describe("cadf validate", () => {
  it("exits 0 and prints PASS for a conforming feed", async () => {
    expect(await run(["validate", server.base, "--since", "start"])).toBe(0);
    expect(stdout).toMatch(/^cadf [0-9.]+, CADF specification 0\.5\n/);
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

  it("passes its options on: --feed, --as-of, --verbose and --max-pages", async () => {
    const argv = [
      "validate",
      server.base,
      "--feed",
      "example-equity",
      "--as-of",
      "2027-01-02T00:00:00Z",
    ];
    expect(await run([...argv, "--verbose", "--max-pages", "5", "--json"])).toBe(0);
    const report = JSON.parse(stdout) as ValidationReport;
    expect(report.findings.some((f) => f.status === "pass")).toBe(true);
    expect(await run(["validate", server.base, "--feed", "no-such-feed"])).toBe(1);
  });

  it("shows the token of a restricted feed to the feed's host alone", async () => {
    const seen = new Map<string, string | null>();
    const real = globalThis.fetch;
    const elsewhere = "https://atom.example.com";
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const { origin } = new URL(url);
      seen.set(origin, new Headers(init.headers).get("authorization"));
      if (origin === elsewhere) return new Response(null, { status: 404 });
      const response = await real(url, init);
      if (!url.endsWith("/canton-asset-feed.json")) return response;
      const document = (await response.json()) as { feeds: Record<string, unknown>[] };
      must(document.feeds[0]).atom_url = `${elsewhere}/atom.xml`;
      return Response.json(document);
    });
    const token = { CADF_FEED_TOKEN: "s3cret" };
    await main(["validate", server.base, "--since", "start"], token, out);
    expect(Object.fromEntries(seen)).toEqual({
      [new URL(server.base).origin]: "Bearer s3cret",
      [elsewhere]: null,
    });
    vi.unstubAllGlobals();
    // A name could lead anywhere, and a broken token is not repeated.
    const cns = ["validate", "--cns", "a.unverified.cns", "--scan-url", "https://scan.example.com"];
    expect(await run(cns, token)).toBe(2);
    expect(await run(["validate", server.base], { CADF_FEED_TOKEN: "s3cret two" })).toBe(2);
    expect(stderr).toContain("CADF_FEED_TOKEN is not a bearer token");
    expect(stdout + stderr).not.toContain("s3cret");
  });

  it("reads extra profiles from --profile files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadf-cli-"));
    const invalid = join(dir, "invalid.json");
    writeFileSync(invalid, '{"name": 1}');
    expect(await run(["validate", server.base, "--profile", invalid])).toBe(2);
    expect(stderr).toMatch(/--profile .*invalid.json: .*numbers are not allowed/);
    stderr = "";
    expect(await run(["validate", server.base, "--profile", join(dir, "missing.json")])).toBe(2);
    expect(stderr).toMatch(/--profile .*missing.json could not be read: ENOENT/);
  });

  it("fails a feed of another party or network than --party and --network name", async () => {
    const { publisher, network } = must(server.model).discovery;
    const same = ["--party", publisher.party_id, "--network", network];
    expect(await run(["validate", server.base, ...same])).toBe(0);
    stdout = "";
    expect(await run(["validate", server.base, "--party", "other::1220"])).toBe(1);
    expect(stdout).toMatch(/names publisher .*expected other::1220/);
    stdout = "";
    expect(await run(["validate", server.base, "--network", "mainnet-2"])).toBe(1);
    expect(stdout).toMatch(/names network .*expected mainnet-2/);
  });

  it("fails a feed with fewer items than --min-items, in the text and the JSON", async () => {
    expect(await run(["validate", server.base, "--min-items", "1"])).toBe(0);
    stdout = "";
    expect(await run(["validate", server.base, "--min-items", "1000", "--json"])).toBe(1);
    const report = JSON.parse(stdout) as ValidationReport;
    expect(report.ok).toBe(false);
    expect(report.counts["feed.paging"].fail).toBe(1);
    expect(report.findings.at(-1)?.message).toMatch(/fewer than --min-items 1000/);
    stdout = "";
    await run(["validate", server.base, "--min-items", "1000"]);
    expect(stdout).toMatch(/RESULT: FAIL/);
  });

  it("passes --max-log-pages on", async () => {
    const seen = vi.spyOn(validator, "validateFeed");
    await run(["validate", server.base, "--max-log-pages", "7"]);
    expect(seen.mock.lastCall?.[0].maxLogPages).toBe(7);
  });

  it("ends the whole run at --timeout, records nothing and exits 1", async () => {
    vi.stubGlobal("fetch", (_: string, init: RequestInit) => {
      return new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    });
    const file = join(mkdtempSync(join(tmpdir(), "cadf-cli-")), "heads.json");
    const argv = ["validate", server.base, "--timeout", "0.02", "--state", file];
    expect(await run(argv)).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/not finished after 0.02 second/);
    expect(existsSync(file)).toBe(false);
  });

  it("tells a host that does not answer from a feed that fails, in the text and the JSON", async () => {
    withoutRetryDelays();
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
    });
    expect(await run(["validate", server.base])).toBe(1);
    expect(stdout).toMatch(/ECONNREFUSED/);
    expect(stdout).toMatch(/RESULT: FAIL .*this may be an outage/);
    stdout = "";
    expect(await run(["validate", server.base, "--json"])).toBe(1);
    expect(JSON.parse(stdout).reachable).toBe(false);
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
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      heads: report.heads,
      keys: report.keys,
    });

    const created = join(dir, "new.json");
    await run(["validate", server.base, "--state", created]);
    expect(JSON.parse(readFileSync(created, "utf8")).heads).toBeInstanceOf(Array);
  });

  it("writes the --state file a link names, and keeps the link", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadf-cli-"));
    const link = join(dir, "heads.json");
    symlinkSync("saved.json", link);
    await run(["validate", server.base, "--state", link]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "saved.json"), "utf8")).heads).toBeInstanceOf(Array);
  });

  it("exits 2 and keeps the saved heads when --state cannot be written", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadf-cli-"));
    const file = join(dir, `heads-${"x".repeat(235)}.json`);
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
    // The temporary file it writes first cannot be created: its name is too long.
    expect(await run(["validate", server.base, "--state", file])).toBe(2);
    // The report is printed before the write error.
    expect(stdout).toMatch(/RESULT: /);
    expect(stderr).toMatch(/--state .*heads-x+\.json could not be written/);
    // Byte for byte: a write in place would leave the file reformatted.
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify(saved));

    stdout = "";
    stderr = "";
    expect(await run(["validate", server.base, "--state", file, "--json"])).toBe(2);
    expect((JSON.parse(stdout) as ValidationReport).findings).toBeInstanceOf(Array);
    expect(stderr).toMatch(/could not be written/);
  });

  it("writes no --state file it could not read: a path through a missing directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadf-cli-"));
    const saved = join(dir, "heads.json");
    writeFileSync(saved, "saved");
    symlinkSync("missing/../heads.json", join(dir, "link.json"));
    for (const path of [`${dir}/missing/../heads.json`, join(dir, "link.json")]) {
      expect(await run(["validate", server.base, "--state", path]), path).toBe(2);
      expect(readFileSync(saved, "utf8")).toBe("saved");
    }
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
    // It holds heads too, but writing this command's over it would lose the rest.
    const other = join(dir, "export.json");
    writeFileSync(other, JSON.stringify({ version: 3, store: {}, heads: [] }));
    expect(await run(["validate", server.base, "--state", other])).toBe(2);
    expect(stderr).toMatch(/is the state of cadf export/);
    expect(stdout).toBe("");
  });

  it("lists the ledger variables and the exit codes in its help", async () => {
    expect(await run(["validate", "-h"])).toBe(0);
    expect(stdout).toMatch(/^usage: cadf validate/);
    for (const name of Object.values(LEDGER_ENV)) expect(stdout).toContain(name);
    expect(stdout).toMatch(/Exit codes:\n {2}0 .*\n {2}1 [\s\S]*\n {2}2 /);
  });

  it("answers a mistake with the message and where the help is, and no more", async () => {
    expect(await run(["validate", "https://x.example", "--profle", "x"])).toBe(2);
    expect(stderr).toBe("Unknown option '--profle'\nrun cadf validate --help\n");
  });

  it.each<[string, string[], Record<string, string>, RegExp]>([
    ["no base URL", ["validate"], {}, /needs the feed's base URL/],
    [
      "a base URL without scheme",
      ["validate", "x.example"],
      {},
      /did you mean https:\/\/x.example/,
    ],
    ["a local one", ["validate", "localhost:4000"], {}, /did you mean http:\/\/localhost:4000/],
    ["no URL at all", ["validate", "feed"], {}, /"feed" is not an http\(s\) URL/],
    ["another scheme", ["validate", "ftp://x.example"], {}, /is not an http\(s\) URL/],
    ["two base URLs", ["validate", "https://x.example", "https://y.example"], {}, /takes one/],
    ["an empty value", ["validate", "https://x.example", "--feed", ""], {}, /--feed needs a value/],
    ["--timeout 0", ["validate", "https://x.example", "--timeout", "0"], {}, /--timeout/],
    ["--min-items x", ["validate", "https://x.example", "--min-items", "x"], {}, /--min-items/],
    [
      "--max-log-pages 0",
      ["validate", "https://x.example", "--max-log-pages", "0"],
      {},
      /--max-log/,
    ],
    ["an unknown option", ["validate", "https://x.example", "--bogus"], {}, /bogus/],
    ["a malformed --as-of", ["validate", "https://x.example", "--as-of", "27-1-1"], {}, /--as-of/],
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
