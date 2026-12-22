/** Running `cadf` in process: what it wrote, and the feed its global `fetch` reads. */
import { vi } from "vitest";
import type { CliOutput } from "../../src/cli/command.js";
import { main } from "../../src/cli.js";
import type { TestFeed } from "../../src/testing/index.js";

export interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `cadf` with `argv`. `flush` stands in for the pipe stdout goes to. */
export async function cadf(
  argv: readonly string[],
  flush?: () => Promise<void>,
  env: Record<string, string> = {},
): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const out: CliOutput = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    ...(flush ? { flush } : {}),
  };
  const code = await main(argv, env, out);
  return { code, stdout, stderr };
}

/** Makes the platform's `fetch` read `feed`, except for URLs `fails` picks, which answer 503. */
export function serve(feed: TestFeed, fails: (url: string) => boolean = () => false): void {
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
    fails(url) ? new Response("later", { status: 503 }) : feed.fetch(url, init),
  );
}

/** Retries wait about a second in all; a request's own deadline, 30 seconds, stays. */
export function withoutRetryDelays(): void {
  const real = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", (f: () => void, ms = 0) => real(f, ms > 5_000 ? ms : 0));
}
