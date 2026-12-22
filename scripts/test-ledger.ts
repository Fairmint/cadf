/**
 * `bun run test:ledger`: runs test/live against a real Canton ledger. It
 * builds the DAR of daml/, starts a local sandbox with it on free ports, runs
 * the tests with the sandbox's Ledger JSON API in `CADF_TEST_LEDGER_URL`, and
 * stops the sandbox. Arguments go to vitest.
 *
 * Needs Java 17 or later and `dpm` with the SDK of daml/daml.yaml, on the path
 * or in ~/.dpm (daml/README.md, "Build and test").
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort } from "../test/live/sandbox.js";

const START_LIMIT_MS = 240_000;
const root = fileURLToPath(new URL("..", import.meta.url));
// dpm runs from here, so that it takes the SDK daml/daml.yaml pins.
const daml = join(root, "daml");
const installed = join(homedir(), ".dpm", "bin", "dpm");
const dpm = existsSync(installed) ? installed : "dpm";

function run(command: string, args: string[], cwd: string, env = process.env): number {
  const { status, error } = spawnSync(command, args, { cwd, env, stdio: "inherit" });
  if (error) throw new Error(`${command} could not run: ${error.message}`);
  return status ?? 1;
}

/** Builds the DAR of the version daml/daml.yaml names. */
function buildDar(): string {
  if (run(dpm, ["build"], daml) !== 0) throw new Error("the DAR did not build");
  const version = /^version:\s*(\S+)/m.exec(readFileSync(join(daml, "daml.yaml"), "utf8"))?.[1];
  return join(daml, ".daml", "dist", `cadf-declaration-${version}.dar`);
}

/** Starts a sandbox that keeps its files in `dir`. It is ready once it wrote `ready`. */
async function spawnSandbox(dar: string, dir: string, jsonPort: number, ready: string) {
  const args = ["sandbox", "--no-tty", "--dar", dar, "--json-api-port", String(jsonPort)];
  args.push("--canton-port-file", ready, "--log-file-name", join(dir, "canton.log"));
  const others = ["ledger-api", "admin-api", "sequencer-public", "sequencer-admin"];
  for (const node of [...others, "mediator-admin"])
    args.push(`--${node}-port`, String(await freePort()));
  const out = openSync(join(dir, "sandbox.log"), "w");
  // A process group of its own: dpm starts Java, does not pass a signal on, and both must end.
  const sandbox = spawn(dpm, args, { cwd: daml, detached: true, stdio: ["ignore", out, out] });
  closeSync(out);
  return sandbox;
}

function stop({ pid, exitCode }: ChildProcess): void {
  if (pid === undefined || exitCode !== null) return;
  process.kill(-pid);
}

async function untilReady(sandbox: ChildProcess, ready: string): Promise<void> {
  let ended = false;
  sandbox.once("error", () => {
    ended = true;
  });
  for (const limit = Date.now() + START_LIMIT_MS; !existsSync(ready); ) {
    if (interrupted) throw new Error("interrupted");
    if (ended || sandbox.exitCode !== null) throw new Error("the sandbox did not start");
    if (Date.now() > limit) throw new Error("the sandbox did not get ready");
    await new Promise((done) => setTimeout(done, 500));
  }
}

// Ctrl-C ends vitest; the sandbox is stopped below, so this process must outlive it.
let interrupted = false;
process.on("SIGINT", () => {
  interrupted = true;
});
const dir = mkdtempSync(join(tmpdir(), "cadf-sandbox-"));
let sandbox: ChildProcess | null = null;
try {
  const dar = buildDar();
  const port = await freePort();
  const ready = join(dir, "ports.json");
  sandbox = await spawnSandbox(dar, dir, port, ready);
  try {
    await untilReady(sandbox, ready);
  } catch (error) {
    console.error(readFileSync(join(dir, "sandbox.log"), "utf8").slice(-8_000));
    throw error;
  }
  const env = { ...process.env, CADF_TEST_LEDGER_URL: `http://127.0.0.1:${port}` };
  const vitest = join(root, "node_modules", "vitest", "vitest.mjs");
  process.exitCode = run("node", [vitest, "run", "test/live", ...process.argv.slice(2)], root, env);
} finally {
  if (sandbox) stop(sandbox);
  rmSync(dir, { recursive: true, force: true });
}
