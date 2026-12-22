/** `cadf serve` in process: what its log lines hold, and how it stops. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CliOutput } from "../../src/cli/command.js";
import { main } from "../../src/cli.js";
import { EXAMPLE } from "../helpers/service.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cadf-serve-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs a demo over a sources module with this code until its log has `until`, then stops it. */
async function serve(sources: string, until: string, env: Record<string, string> = {}) {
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
  await vi.waitFor(() => expect(lines.map((l) => l.message)).toContain(until));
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

it("keeps each line's own message with CADF_LOG_ERROR_DETAIL", async () => {
  const env = { CADF_LOG_ERROR_DETAIL: "1" };
  const { lines } = await serve(FAILING, "cadf job failed", env);
  for (const message of ["cadf job failed", "cadf sources module did not close"])
    expect(lines).toContainEqual(
      expect.objectContaining({ message, errorMessage: expect.stringContaining("Acme") }),
    );
});
