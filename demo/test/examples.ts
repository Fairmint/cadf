/**
 * Runs the Code tab's Node.js snippets as a consumer would: written into a
 * project of their own whose `node_modules/@fairmint/cadf` is this
 * repository's current source, bundled (so no stale build is ever tested),
 * and run with `node` against the synthetic example publisher.
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { BASE, type FakePublisher } from "../../test/consumer/publisher";

const SOURCE = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
const VALIDATE = fileURLToPath(new URL("../../src/validate/index.ts", import.meta.url));
const PRELOAD = fileURLToPath(new URL("./redirect-fetch.mjs", import.meta.url));

/** A new project directory with `@fairmint/cadf` installed from source. */
export async function consumerProject(): Promise<{ dir: string; remove: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "cadf-consumer-"));
  const pkg = join(dir, "node_modules/@fairmint/cadf");
  await mkdir(pkg, { recursive: true });
  await writeFile(
    join(pkg, "package.json"),
    JSON.stringify({
      name: "@fairmint/cadf",
      type: "module",
      exports: { ".": "./index.js", "./validate": "./validate.js" },
    }),
  );
  await build({
    entryPoints: { index: SOURCE, validate: VALIDATE },
    outdir: pkg,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "error",
  });
  return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
}

/** `pub` on a local HTTP server; the preload sends `BASE` requests to it. */
export async function serve(
  pub: FakePublisher,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    const headers: Record<string, string> = {};
    const inm = req.headers["if-none-match"];
    if (typeof inm === "string") headers["if-none-match"] = inm;
    const r = await pub.fetch(`${BASE}${req.url ?? "/"}`, { method: "GET", headers });
    const etag = r.headers.get("etag");
    res.writeHead(r.status, etag ? { etag } : {});
    res.end(await r.text());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

export interface Run {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** `node <file>` in `cwd`, its requests to `BASE` sent to `origin` (and the ledger placeholder's to `env.CADF_TEST_LEDGER_ORIGIN`). */
export function runNode(
  cwd: string,
  file: string,
  origin: string,
  env: Record<string, string> = {},
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", PRELOAD, file], {
      cwd,
      env: { ...process.env, ...env, CADF_TEST_ORIGIN: origin },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
