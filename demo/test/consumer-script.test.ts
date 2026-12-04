/**
 * Runs examples/cadf-consumer.mjs, the script the Integrate tab shows, as a
 * consumer would: copied into a project of its own whose
 * `node_modules/@fairmint/cadf` is this repository (so it imports the build:
 * `bun run build` at the repository root first), and run with `node`
 * several times against the synthetic example publisher.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BASE, type FakePublisher, fakePublisher } from "./fake-publisher";

const SCRIPT = fileURLToPath(new URL("../examples/cadf-consumer.mjs", import.meta.url));
const PRELOAD = fileURLToPath(new URL("./redirect-fetch.mjs", import.meta.url));
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const BUILD = join(REPO, "dist/consumer/index.js");

let server: Server;
let origin: string;
let pub: FakePublisher;
let project: string;
let dir: string;

beforeAll(async () => {
  if (!existsSync(BUILD))
    throw new Error("the package is not built: run `bun run build` at the repository root");
  pub = fakePublisher();
  server = createServer(async (req, res) => {
    const headers: Record<string, string> = {};
    const inm = req.headers["if-none-match"];
    if (typeof inm === "string") headers["if-none-match"] = inm;
    const r = await pub.fetch(`${BASE}${req.url ?? "/"}`, { method: "GET", headers });
    const etag = r.headers.get("etag");
    res.writeHead(r.status, etag ? { etag } : {});
    res.end(await r.text());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  project = await mkdtemp(join(tmpdir(), "cadf-consumer-"));
  await mkdir(join(project, "node_modules/@fairmint"), { recursive: true });
  await symlink(REPO, join(project, "node_modules/@fairmint/cadf"), "dir");
  await copyFile(SCRIPT, join(project, "cadf-consumer.mjs"));
  dir = join(project, "cadf-data");
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(project, { recursive: true, force: true });
});

function runScript(): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", PRELOAD, "cadf-consumer.mjs"], {
      cwd: project,
      env: {
        ...process.env,
        CADF_BASE_URL: BASE,
        CADF_FEED_ID: "example-equity",
        CADF_DATA_DIR: dir,
        CADF_TEST_ORIGIN: origin,
      },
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

describe("examples/cadf-consumer.mjs", () => {
  it("pulls, verifies and stores the feed, then polls from the stored cursor", async () => {
    const first = await runScript();
    expect(first.stderr).toBe("");
    expect(first.code).toBe(0);
    expect(first.stdout).toContain(
      "example-equity: 6 received, 6 new, 0 replays skipped, 5 effective (1 corrections)",
    );
    const lines = (await readFile(join(dir, "items.jsonl"), "utf8")).trim().split("\n");
    const rows = lines.map((l) => JSON.parse(l) as { item_id: string; replaces: string | null });
    expect(rows).toHaveLength(6);
    expect(rows.filter((r) => r.replaces !== null)).toHaveLength(1);

    const state = JSON.parse(await readFile(join(dir, "state.json"), "utf8"));
    expect(Object.keys(state)).toEqual([`${BASE} example-equity`]);
    expect(state[`${BASE} example-equity`].poll).toEqual({ cursor: "i6", etag: null });

    pub.log.length = 0;
    const second = await runScript();
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("example-equity: 0 received, 0 new");
    expect(pub.log).toContain("/example-equity/feed.json?since=i6");
    const third = await runScript();
    expect(third.stdout).toContain("not modified");
    expect(pub.log).toContain("/example-equity/feed.json?since=i6 (If-None-Match)");
    expect((await readFile(join(dir, "items.jsonl"), "utf8")).trim().split("\n")).toHaveLength(6);
  });

  it("exits 1 and writes nothing for an item that fails verification", async () => {
    const tampered = pub.items[0];
    if (!tampered) throw new Error("no items");
    pub.items.push({ ...tampered, item_id: `${String(tampered.item_id)}:r3`, value: "1" });
    const run = await runScript();
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("NOT VERIFIED");
    expect((await readFile(join(dir, "items.jsonl"), "utf8")).trim().split("\n")).toHaveLength(6);
    // Invalid for good: the store keeps the copy, so every later run exits 1 and names it.
    const again = await runScript();
    expect(again.stdout).toContain("0 received");
    expect(again.code).toBe(1);
    expect(again.stderr).not.toContain("NOT VERIFIED");
    expect(again.stderr).toContain(`not verified yet: ${String(tampered.item_id)}:r3`);
    expect((await readFile(join(dir, "items.jsonl"), "utf8")).trim().split("\n")).toHaveLength(6);
  });

  it("warns about a page supersession no signed correction backs, and retires nothing", async () => {
    pub.items = pub.items.slice(0, 6);
    const target = String(pub.items[0]?.item_id);
    pub.extraSupersessions = [{ item_id: target, replaced_by: `${target}:r9` }];
    dir = join(project, "cadf-data-unconfirmed");
    const run = await runScript();
    pub.extraSupersessions = [];
    expect(run.code).toBe(0);
    expect(run.stderr).toContain(`UNCONFIRMED SUPERSESSION ${target} -> ${target}:r9`);
    // The signed correction's supersession is confirmed, so it is not reported.
    expect(run.stderr.match(/UNCONFIRMED SUPERSESSION/g)).toHaveLength(1);
    expect(run.stdout).toContain("5 effective (1 corrections)");
  });
});

async function itemIds(): Promise<string[]> {
  try {
    const text = await readFile(join(dir, "items.jsonl"), "utf8");
    return text
      .trim()
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => (JSON.parse(l) as { item_id: string }).item_id);
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return [];
    throw e;
  }
}

describe("examples/cadf-consumer.mjs with held copies that are not verified yet", () => {
  const ARCHIVE = "/example-equity/archive/2026-12-31";
  const METHODOLOGY = "/methodology/example-equity-0.1";

  it("keeps exiting 1 while a held copy is unverified, and writes it once it verifies", async () => {
    pub.items = pub.items.slice(0, 6);
    pub.extraSupersessions = [];
    dir = join(project, "cadf-data-archive-down");
    pub.failPaths.add(ARCHIVE);
    try {
      const first = await runScript();
      expect(first.code).toBe(1);
      expect(await itemIds()).toEqual([]);
      // The cursor moved past the items, which are still not verified.
      const second = await runScript();
      expect(second.stdout).toContain("0 received");
      expect(second.code).toBe(1);
      expect(await itemIds()).toEqual([]);
    } finally {
      pub.failPaths.clear();
    }
    const third = await runScript();
    expect(third.code).toBe(0);
    const ids = await itemIds();
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    const fourth = await runScript();
    expect(fourth.code).toBe(0);
    expect(await itemIds()).toHaveLength(6);
  });

  it("writes a copy upgraded by a polled replay, once", async () => {
    const six = pub.items.slice(0, 6);
    pub.items = six;
    dir = join(project, "cadf-data-polled-replay");
    pub.failPaths.add(METHODOLOGY);
    try {
      const first = await runScript();
      expect(first.code).toBe(1);
      expect(await itemIds()).toEqual([]);
    } finally {
      pub.failPaths.clear();
    }
    // The publisher serves the first item again, the same bytes, after the cursor.
    pub.items = [...six, structuredClone(six[0] as (typeof six)[number])];
    try {
      const second = await runScript();
      expect(second.stdout).toContain("1 received, 0 new, 1 replays skipped");
      expect(second.code).toBe(0);
      const ids = await itemIds();
      expect(ids).toHaveLength(6);
      expect(new Set(ids).size).toBe(6);
    } finally {
      pub.items = six;
    }
  });

  it("never writes a conflicted id, even when a polled replay upgrades its held copy", async () => {
    const six = pub.items.slice(0, 6);
    pub.items = six;
    dir = join(project, "cadf-data-conflict-replay");
    pub.failPaths.add(METHODOLOGY);
    try {
      const first = await runScript();
      expect(first.code).toBe(1);
      expect(await itemIds()).toEqual([]);
    } finally {
      pub.failPaths.clear();
    }
    // A different copy of the first item under the same id, then its original bytes again.
    const original = six[0] as (typeof six)[number];
    const id = String(original.item_id);
    pub.items = [...six, { ...structuredClone(original), value: "1" }, structuredClone(original)];
    try {
      const second = await runScript();
      expect(second.stderr).toContain(`CONFLICT ${id}: served with two different contents`);
      expect(second.code).toBe(1);
      const ids = await itemIds();
      expect(ids).not.toContain(id);
      expect(ids).toHaveLength(5);
      expect(new Set(ids).size).toBe(5);
    } finally {
      pub.items = six;
    }
  });
});
