/** `cadf validate --cns`: the CNS entry from a fake Scan, then the usual checks. */
import { beforeAll, describe, expect, it } from "vitest";
import type { CliOutput } from "../src/cli/command.js";
import { main } from "../src/cli.js";
import type { HttpClient } from "../src/validate/index.js";
import { validateFeed } from "../src/validate/index.js";
import {
  BASE_URL,
  type FeedFixture,
  httpClient,
  PUBLISHER_PARTY,
  publishedFeed,
} from "./server/fixture.js";

const SCAN = "https://scan.example.net/api/scan";
const NAME = "example-registry.unverified.cns";

let fixture: FeedFixture;
beforeAll(async () => {
  fixture = await publishedFeed();
});

function withScan(status: number, entry: Record<string, unknown> | null): HttpClient {
  const feed = httpClient(() => fixture.context);
  return {
    async get(url, headers) {
      if (!url.startsWith("https://scan.example.net")) return feed.get(url, headers);
      const body = entry
        ? { entry: { name: NAME, user: PUBLISHER_PARTY, url: BASE_URL, ...entry } }
        : {};
      return {
        status,
        header: () => "application/json",
        body: JSON.stringify(body),
      };
    },
  };
}

const run = (http: HttpClient) => validateFeed({ cns: { name: NAME, scanUrl: SCAN }, http });
const failures = (r: Awaited<ReturnType<typeof run>>) =>
  r.findings.filter((f) => f.status === "fail").map((f) => f.message);

describe("validateFeed from a CNS name", () => {
  it("passes when the entry's owner is the discovery document's publisher", async () => {
    const r = await run(withScan(200, {}));
    expect(failures(r)).toEqual([]);
    expect(r.target).toBe(`cns:${NAME}`);
  });

  it("fails when another party owns the entry", async () => {
    const r = await run(withScan(200, { user: "someone-else::1220ffff" }));
    expect(failures(r)).toContainEqual(expect.stringMatching(/owned by someone-else/));
    expect(r.ok).toBe(false);
    expect(r.heads).toEqual([]);
  });

  it("records the feed's head when the binding holds", async () => {
    const r = await run(withScan(200, {}));
    expect(r.heads.length).toBeGreaterThan(0);
  });

  it("fails, and checks nothing else, when Scan has no such entry", async () => {
    const r = await run(withScan(404, null));
    expect(failures(r)).toEqual([expect.stringMatching(/HTTP 404/)]);
    expect(r.stats.pages).toBe(0);
  });

  it("fails an expired entry", async () => {
    const r = await run(withScan(200, { expires_at: "2020-01-01T00:00:00Z" }));
    expect(failures(r)).toEqual([expect.stringMatching(/expired/)]);
  });

  it("fails a plain http Scan URL to a non-loopback host before any request", async () => {
    const requested: string[] = [];
    const http: HttpClient = {
      async get(url) {
        requested.push(url);
        throw new Error("no request expected");
      },
    };
    const r = await validateFeed({ cns: { name: NAME, scanUrl: "http://scan.example.net" }, http });
    expect(failures(r)).toEqual([expect.stringMatching(/not an https URL/)]);
    expect(requested).toEqual([]);
  });

  it("takes exactly one of baseUrl and cns", async () => {
    await expect(validateFeed({})).rejects.toThrow(TypeError);
    await expect(
      validateFeed({ baseUrl: BASE_URL, cns: { name: NAME, scanUrl: SCAN } }),
    ).rejects.toThrow(TypeError);
  });
});

describe("cadf validate --cns usage", () => {
  const usage = async (argv: string[]) => {
    const errors: string[] = [];
    const out: CliOutput = { stdout: () => {}, stderr: (t) => errors.push(t) };
    return { code: await main(argv, {}, out), stderr: errors.join("") };
  };

  it.each([
    ["--cns without --scan-url", ["validate", "--cns", NAME]],
    ["--scan-url without --cns", ["validate", BASE_URL, "--scan-url", SCAN]],
    ["both a base URL and --cns", ["validate", BASE_URL, "--cns", NAME, "--scan-url", SCAN]],
    ["an empty --cns", ["validate", "--cns", "", "--scan-url", SCAN]],
    ["an empty --scan-url", ["validate", "--cns", NAME, "--scan-url", ""]],
  ])("exits 2 for %s", async (_, argv) => {
    const { code, stderr } = await usage(argv);
    expect(code).toBe(2);
    expect(stderr).toMatch(/^[^\n]*(--cns|--scan-url)[^\n]*\nrun cadf validate --help\n$/);
  });
});
