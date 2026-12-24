/**
 * Runs the first example of the README, and the commands of docs/publishing.md and
 * docs/several-feeds.md that publish and check a feed, as written, in a directory where this
 * repository's build is the installed package. Only the port differs, so
 * that it does not meet a service of yours.
 */
import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import type { FeedsStatus, ServiceStatus } from "../src/service/index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** A project that installed the package: its build, its examples and its dependencies. */
function installedProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "cadf-quickstart-"));
  const pkg = join(dir, "node_modules", "@fairmint", "cadf");
  mkdirSync(pkg, { recursive: true });
  const tsc = join(ROOT, "node_modules", "typescript", "bin", "tsc");
  execFileSync(process.execPath, [tsc, "-p", ROOT, "--outDir", join(pkg, "dist")], { cwd: ROOT });
  cpSync(join(ROOT, "package.json"), join(pkg, "package.json"));
  const { files } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  for (const file of files as string[])
    if (file.startsWith("examples/")) cpSync(join(ROOT, file), join(pkg, file));
  // A junction needs no privilege on Windows; elsewhere the type says nothing.
  const noble = join("node_modules", "@noble");
  symlinkSync(join(ROOT, noble), join(dir, noble), "junction");
  return dir;
}

/** The same project with `cadf` on npx's path, and an `npm install` that has nothing to do. */
function projectWithCommands(): string {
  const dir = installedProject();
  const cli = join(dir, "node_modules", "@fairmint", "cadf", "dist", "cli.js");
  const bin = join(dir, "node_modules", ".bin");
  mkdirSync(bin);
  chmodSync(cli, 0o755);
  symlinkSync(cli, join(bin, "cadf"));
  mkdirSync(join(dir, "shims"));
  writeFileSync(join(dir, "shims", "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return dir;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const address = probe.address();
  await new Promise((done) => probe.close(done));
  return typeof address === "object" && address ? address.port : 0;
}

function blocks(file: string, heading: string): string[] {
  const page = readFileSync(join(ROOT, "docs", file), "utf8");
  const section = page.split(`## ${heading}\n`)[1]?.split("\n## ")[0] ?? "";
  return [...section.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
}

it("the first example of the README runs as written", async () => {
  const section = readFileSync(join(ROOT, "README.md"), "utf8").split("## Try it\n")[1] ?? "";
  const [, code = ""] = section.match(/```js\n([\s\S]*?)```/) ?? [];
  const dir = installedProject();
  writeFileSync(join(dir, "try.mjs"), code);
  const { stdout } = await promisify(execFile)(process.execPath, ["try.mjs"], { cwd: dir });
  expect(stdout).toMatch(/^[1-9]\d* items verified, nothing held back: true\n/);
  expect(stdout).toContain("equity-aggregate/holders_count");
}, 40_000);

// These commands are for a POSIX shell, as the page says.
const onPosix = it.skipIf(process.platform === "win32");

/**
 * Runs the two commands under `heading` of `file` until every feed of the service is
 * `ok`, and returns what the service logged and what the validator printed.
 */
async function publishAndValidate(file: string, heading: string, feeds: number) {
  const [first = "", second = "", ...more] = blocks(file, heading);
  expect(more).toEqual([]);
  const dir = projectWithCommands();
  const port = await freePort();
  const at = (script: string) => script.replaceAll("localhost:8080", `localhost:${port}`);
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("CADF_"));
  const env = {
    ...Object.fromEntries(inherited),
    PATH: `${join(dir, "shims")}:${process.env.PATH}`,
    CADF_PORT: String(port),
  };
  let service: ChildProcess | undefined;
  let output = "";
  try {
    // A group of its own, so that it ends with the shell and npx around it.
    service = spawn("sh", ["-ec", at(first)], { cwd: dir, env, detached: true });
    for (const stream of [service.stdout, service.stderr])
      stream?.on("data", (chunk) => {
        output += chunk;
      });
    await vi.waitFor(
      async () => {
        const response = await fetch(`http://localhost:${port}/status`);
        const status = (await response.json()) as ServiceStatus | FeedsStatus;
        const all = "feeds" in status ? status.feeds : [status];
        expect(all.map((s) => s.last_run?.result)).toEqual(Array(feeds).fill("ok"));
      },
      { timeout: 20_000, interval: 50 },
    );
    expect(output).not.toMatch(/"level":"(error)"/);

    const { stdout } = await promisify(execFile)("sh", ["-ec", at(second)], { cwd: dir, env });
    expect(stdout).toMatch(/RESULT: PASS/);
    expect(stdout).not.toMatch(/is not known to this validator/);
    expect(existsSync(join(dir, "cadf-state"))).toBe(false);
    return { output, stdout };
  } catch (error) {
    throw new Error(`the service printed:\n${output}`, { cause: error });
  } finally {
    if (service?.pid !== undefined) process.kill(-service.pid, "SIGTERM");
  }
}

onPosix(
  "the publisher quickstart works as written",
  async () => {
    const { output } = await publishAndValidate("publishing.md", "Quickstart", 1);
    expect(output.match(/"cadf snapshot"/g)).toHaveLength(4);
  },
  40_000,
);

onPosix(
  "the example of several feeds in one service works as written",
  async () => {
    const { output, stdout } = await publishAndValidate("several-feeds.md", "Try it", 2);
    // From `cadf check`, before the service starts.
    expect(output).toMatch(/feed coffee, sha256[\s\S]*feed tea, sha256[\s\S]*RESULT: PASS/);
    expect(output.match(/"cadf snapshot","feedId":"coffee"/g)).toHaveLength(4);
    expect(output.match(/"cadf snapshot","feedId":"tea"/g)).toHaveLength(2);
    expect(output).toContain('"feeds":["coffee","tea"]');
    for (const feed of ["coffee", "tea"]) expect(stdout).toContain(feed);
  },
  40_000,
);
