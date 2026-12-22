/** `cadf serve` in process: what its log lines hold, and how it stops. */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CliOutput } from "../../src/cli/command.js";
import { main } from "../../src/cli.js";
import { EXAMPLE } from "../helpers/service.js";
import { cadf } from "./run.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cadf-serve-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs a demo over a sources module with this code until its log has `until`, or that ends, then stops it. */
async function serve(
  sources: string,
  until: string | Promise<unknown>,
  env: Record<string, string> = {},
) {
  const lines: Record<string, unknown>[] = [];
  const other = { stdout: "", stderr: "" };
  const out: CliOutput = {
    log: (text) => void lines.push(JSON.parse(text)),
    stdout: (text) => {
      other.stdout += text;
    },
    stderr: (text) => {
      other.stderr += text;
    },
  };
  const module = join(dir, "sources.mjs");
  writeFileSync(module, sources);
  const stopped = process.listeners("SIGTERM");
  const code = main(
    ["serve"],
    {
      CADF_METHODOLOGY: join(EXAMPLE, "methodology.json"),
      CADF_SOURCES: module,
      CADF_BASE_URL: "http://feed.test",
      CADF_FEED_START: new Date(Date.now() - 864e5).toISOString().slice(0, 10),
      CADF_STATE_DIR: join(dir, "state"),
      CADF_HOST: "127.0.0.1",
      CADF_PORT: "0",
      ...env,
    },
    out,
  );
  if (typeof until === "string")
    await vi.waitFor(() => expect(lines.map((l) => l.message)).toContain(until), {
      timeout: 20_000,
    });
  else await until;
  // Only what the command listens with: the test runner may listen too.
  for (const listener of process.listeners("SIGTERM"))
    if (!stopped.includes(listener)) listener("SIGTERM");
  return { code: await code, lines, ...other };
}

const FAILING = `
const source = (kind) => ({ kinds: [kind], compute() { throw new Error("Acme"); } });
export const sources = { stock: source("point"), shipments: source("flow") };
export async function close() { throw new Error("Acme pool"); }
`;

const WORKING = `
const iso = (date) => date.toISOString().replace(".000Z", "Z");
const compute = async (r) => ({
  metric_key: r.metric_key, cutoff: iso(r.cutoff), value: "40", input_hashes: [],
});
export const sources = { stock: { kinds: ["point"], compute } };
`;

it("exits 0 when it is stopped and the sources module cannot close, and logs no message", async () => {
  const { code, lines, stdout, stderr } = await serve(FAILING, "cadf job failed");
  expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(lines.at(-1)).toEqual({
    level: "error",
    message: "cadf sources module did not close",
    error: "Error",
  });
  expect(JSON.stringify(lines)).not.toContain("Acme");
});

it("publishes the feeds of CADF_FEEDS, and names the feed in each line", async () => {
  const start = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  const feed = (methodology: string, sources: string) => ({
    methodology: join(EXAMPLE, methodology),
    profiles: [join(EXAMPLE, "profile.json")],
    sources,
    feed_start: start,
  });
  const file = join(dir, "feeds.json");
  const plain = join(dir, "plain.mjs");
  writeFileSync(plain, WORKING);
  const feeds = {
    coffee: feed("methodology.json", "sources.mjs"),
    tea: feed("tea-methodology.json", "plain.mjs"),
  };
  writeFileSync(file, JSON.stringify({ feeds }));
  const env = { CADF_FEEDS: file, CADF_METHODOLOGY: "", CADF_SOURCES: "" };
  const { code, lines } = await serve(FAILING, "cadf snapshot", env);
  expect(code).toBe(0);
  expect(lines).toContainEqual(
    expect.objectContaining({ message: "serving", feeds: ["coffee", "tea"] }),
  );
  expect(lines).toContainEqual(
    expect.objectContaining({ message: "cadf snapshot", feedId: "tea" }),
  );
  expect(lines.filter((l) => l.feedId === "coffee" && l.message === "cadf snapshot")).toEqual([]);
  expect(JSON.stringify(lines)).not.toContain("Acme");
});

it("exits 2 with every problem of the feeds file", async () => {
  const file = join(dir, "feeds.json");
  writeFileSync(file, '{"feeds":{"coffee":{"colour":"brown"}}}');
  const { code, stderr } = await cadf(["serve"], undefined, { CADF_FEEDS: file });
  expect(code).toBe(2);
  expect(stderr).toContain("CADF_BASE_URL is required");
  expect(stderr).toContain("feed coffee: unknown member colour");
  expect(stderr).toContain("feed coffee: methodology is required");
});

it("keeps each line's own message with CADF_LOG_ERROR_DETAIL", async () => {
  const env = { CADF_LOG_ERROR_DETAIL: "1" };
  const { lines } = await serve(FAILING, "cadf job failed", env);
  for (const message of ["cadf job failed", "cadf sources module did not close"])
    expect(lines).toContainEqual(
      expect.objectContaining({ message, errorMessage: expect.stringContaining("Acme") }),
    );
});

it("exits 0 when it is stopped before the sources module has loaded, and serves nothing", async () => {
  const closed = join(dir, "closed");
  const slow = `
import { writeFileSync } from "node:fs";
export const sources = async () => {
  process.emit("cadf-test-opening");
  await new Promise((done) => process.once("cadf-test-open", done));
  const source = (kind) => ({ kinds: [kind], compute() { throw new Error("Acme"); } });
  return { stock: source("point"), shipments: source("flow") };
};
export const close = () => writeFileSync(${JSON.stringify(closed)}, "");
`;
  const opening = new Promise((done) => process.once("cadf-test-opening" as "exit", done));
  const { code, lines, stderr } = await serve(slow, opening);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  expect(lines.map((l) => l.message)).not.toContain("serving");
  // For a caller that goes on: what was opened late is closed.
  process.emit("cadf-test-open" as "exit", 0);
  await vi.waitFor(() => expect(existsSync(closed)).toBe(true));
});
