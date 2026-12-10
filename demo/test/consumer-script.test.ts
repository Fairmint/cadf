/**
 * Runs the Code tab's Node.js snippets, filled in as the page fills them,
 * with `node` against the synthetic example publisher. Every test has its
 * own publisher, server and data directory.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { BASE, type FakePublisher, fakePublisher } from "../../test/consumer/publisher";
import { dailyJob, quickstart } from "../src/lib/snippets";
import { consumerProject, type Run, runNode, serve } from "./examples";

const FEED_ID = "example-equity";
const ARCHIVE = "/example-equity/archive/2026-12-31";
const METHODOLOGY = "/methodology/example-equity-0.1";

let project: { dir: string; remove: () => Promise<void> } | undefined;

beforeAll(async () => {
  project = await consumerProject();
  await writeFile(join(project.dir, "cadf-consumer.mjs"), dailyJob(BASE, FEED_ID));
  await writeFile(join(project.dir, "quickstart.mjs"), quickstart(BASE, FEED_ID));
  await writeFile(join(project.dir, "quickstart-one-feed.mjs"), quickstart(BASE, null));
});

afterAll(async () => {
  await project?.remove();
});

/** A publisher of its own, served, and a data directory of its own. */
async function scenario(name: string) {
  if (!project) throw new Error("no project");
  const cwd = project.dir;
  const pub: FakePublisher = fakePublisher();
  const server = await serve(pub);
  onTestFinished(server.close);
  const data = join(cwd, `data-${name}`);
  const run = (file = "cadf-consumer.mjs"): Promise<Run> =>
    runNode(cwd, file, server.origin, { CADF_DATA_DIR: data });
  const read = (file: string) => readFile(join(data, file), "utf8");
  /** The item ids items.jsonl holds, in order; none before it exists. */
  const written = async (): Promise<string[]> => {
    try {
      return (await read("items.jsonl"))
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => (JSON.parse(l) as { item_id: string }).item_id);
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "ENOENT") return [];
      throw e;
    }
  };
  return { pub, run, read, written };
}

describe("the quickstart", () => {
  it("prints the newest verified value of each metric", async () => {
    const { run } = await scenario("quickstart");
    for (const file of ["quickstart.mjs", "quickstart-one-feed.mjs"]) {
      const out = await run(file);
      expect(out.stderr).toBe("");
      expect(out.code).toBe(0);
      // One row per metric; the corrected one shows the correction's value, 151, not 150.
      expect(out.stdout.match(/companies_onboarded_count/g)).toHaveLength(1);
      expect(out.stdout).toMatch(/companies_onboarded_count.*'151'/);
      expect(out.stdout).toMatch(/equity\/valuation_usd.*'1600000000'.*'usd'/);
    }
  });
});

describe("the daily job", () => {
  it("writes each verified item once, then polls from the saved cursor", async () => {
    const { pub, run, read, written } = await scenario("daily");
    const first = await run();
    expect(first.stderr).toBe("");
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("example-equity: 7 received, 6 newly verified, 6 in use");
    const rows = (await read("items.jsonl"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { item_id: string; replaces?: string });
    // The corrected original is replaced by its correction.
    expect(rows).toHaveLength(6);
    expect(rows.filter((r) => r.replaces !== undefined)).toHaveLength(1);
    const state = JSON.parse(await read("state.json"));
    expect(state).toMatchObject({ feedId: FEED_ID, poll: { cursor: "i7" } });

    pub.log.length = 0;
    const second = await run();
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("example-equity: 0 received, 0 newly verified, 6 in use");
    expect(pub.log).toContain("/example-equity/feed.json?since=i7");
    const third = await run();
    expect(third.stdout).toContain("not modified");
    expect(pub.log).toContain("/example-equity/feed.json?since=i7 (If-None-Match)");
    expect(await written()).toHaveLength(6);
  });

  it("exits 1 and writes nothing for an item that fails a check", async () => {
    const { pub, run, written } = await scenario("tampered");
    await run();
    const item = pub.model.items[0];
    if (!item) throw new Error("no items");
    pub.model.items.push({ ...item, item_id: `${String(item.item_id)}:r3`, value: "1" });
    const failed = await run();
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("NOT VERIFIED");
    expect(await written()).toHaveLength(6);
    // Its own bytes fail, which never changes: it is rejected and not checked again.
    const again = await run();
    expect(again.stdout).toContain("0 received");
    expect(again.stderr).toBe("");
    expect(again.code).toBe(0);
  });

  it("exits 2 and saves nothing when the feed cannot be read", async () => {
    const { pub, run, read, written } = await scenario("unreachable");
    pub.model.failPaths.add("/.well-known/canton-asset-feed.json");
    const noDiscovery = await run();
    expect(noDiscovery.code).toBe(2);
    expect(noDiscovery.stderr).toContain("answered HTTP 500");
    await expect(read("state.json")).rejects.toThrow(/ENOENT/);
    pub.model.failPaths.clear();

    expect((await run()).code).toBe(0);
    const state = await read("state.json");
    const items = await read("items.jsonl");
    pub.model.failPaths.add("/example-equity/feed.json");
    const noPage = await run();
    expect(noPage.code).toBe(2);
    expect(noPage.stderr).toContain("answered HTTP 500");
    expect(await read("state.json")).toBe(state);
    expect(await read("items.jsonl")).toBe(items);
    pub.model.failPaths.clear();

    expect((await run()).code).toBe(0);
    expect(await written()).toHaveLength(6);
  });

  it("warns about a page supersession no signed correction backs, and retires nothing", async () => {
    const { pub, run } = await scenario("unconfirmed");
    const target = String(pub.model.items[0]?.item_id);
    pub.model.extraSupersessions = [{ item_id: target, replaced_by: `${target}:r9` }];
    const out = await run();
    expect(out.code).toBe(0);
    expect(out.stderr).toContain(`UNCONFIRMED SUPERSESSION ${target} -> ${target}:r9`);
    // The signed correction's supersession is confirmed, so it is not reported.
    expect(out.stderr.match(/UNCONFIRMED SUPERSESSION/g)).toHaveLength(1);
    expect(out.stdout).toContain("6 in use");
  });

  it("exits 1 while a copy is not verified, and writes it once it verifies", async () => {
    const { pub, run, written } = await scenario("archive-down");
    pub.model.failPaths.add(ARCHIVE);
    expect((await run()).code).toBe(1);
    expect(await written()).toEqual([]);
    // The cursor moved past the items, which are still not verified.
    const second = await run();
    expect(second.stdout).toContain("0 received");
    expect(second.stderr).toContain("7 copies not verified yet");
    expect(second.code).toBe(1);
    pub.model.failPaths.clear();
    expect((await run()).code).toBe(0);
    const ids = await written();
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    expect((await run()).code).toBe(0);
    expect(await written()).toHaveLength(6);
  });

  it("writes a copy that a replay of the same bytes verifies, once", async () => {
    const { pub, run, written } = await scenario("polled-replay");
    pub.model.failPaths.add(METHODOLOGY);
    expect((await run()).code).toBe(1);
    pub.model.failPaths.clear();
    // The publisher serves the first item again, the same bytes, after the cursor.
    const first = pub.model.items[0];
    if (!first) throw new Error("no items");
    pub.model.items.push(structuredClone(first));
    const second = await run();
    expect(second.stdout).toContain("1 received, 6 newly verified");
    expect(second.code).toBe(0);
    const ids = await written();
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
  });

  it("writes the genuine copy of an id even when a tampered copy is served beside it", async () => {
    const { pub, run, written } = await scenario("tampered-copy");
    pub.model.failPaths.add(METHODOLOGY);
    expect((await run()).code).toBe(1);
    pub.model.failPaths.clear();
    const original = pub.model.items[0];
    if (!original) throw new Error("no items");
    const id = String(original.item_id);
    pub.model.items.push({ ...structuredClone(original), value: "1" }, structuredClone(original));
    const second = await run();
    expect(second.stderr).toContain(`NOT VERIFIED ${id}`);
    expect(second.stderr).not.toContain("CONFLICT");
    expect(second.code).toBe(1);
    const ids = await written();
    expect(ids).toContain(id);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
  });
});
