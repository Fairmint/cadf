/** Several feeds in one service, through its public routes, its state directory and its operator commands. */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ed25519SeedSigner } from "../../src/core/index.js";
import type { DiscoveryDocument, SigningKey } from "../../src/core/types.js";
import { followFeed } from "../../src/index.js";
import type { DeclarationArgs, DeclarationRef, LedgerClient } from "../../src/publisher/index.js";
import { feedsConfigFromEnv } from "../../src/service/feeds-config.js";
import { feedStateDirs } from "../../src/service/state-dir.js";
import { cadf } from "../cli/run.js";
import { statusAt, type TestFeeds, testFeeds, validated } from "../helpers/feeds.js";
import { fetchAt, testService } from "../helpers/service.js";

const stops: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s.stop();
});
function feeds(): TestFeeds {
  const f = testFeeds();
  stops.push(f);
  return f;
}

const both = ["coffee", "tea"] as const;
const person = ["--reason", "late scanner upload", "--author", "ops@example.com"];
const STANDARD = "example-warehouse/stock:grade=standard";

/** Every item of one feed, each of which must verify. */
async function itemsOf(url: string, feedId: string) {
  const { items } = await followFeed("http://feed.test", { feedId, fetch: fetchAt(url) }).sync();
  expect(items.every((i) => i.ok)).toBe(true);
  return items.map((i) => i.verification.item);
}

/** `ledger`, which answers tea's command number `at` never; `reached` settles once it was made. */
function silentLedger(ledger: LedgerClient, at: number, made: boolean) {
  let commands = 0;
  let reach: () => void = () => {};
  const reached = new Promise<void>((done) => {
    reach = done;
  });
  const command = async (args: DeclarationArgs, run: () => Promise<DeclarationRef>) => {
    if (args.feed_id !== "tea" || ++commands < at) return run();
    if (made) await run();
    reach();
    return new Promise<DeclarationRef>(() => {});
  };
  const silent: LedgerClient = Object.assign(Object.create(ledger) as LedgerClient, {
    createDeclaration: (args: DeclarationArgs, id: string) =>
      command(args, () => ledger.createDeclaration(args, id)),
    advanceDeclaration: (current: string, args: DeclarationArgs, id: string) =>
      command(args, () => ledger.advanceDeclaration(current, args, id)),
  });
  return { ledger: silent, reached };
}

/** The bytes of every file under `dir`, by path. */
function filesIn(dir: string): Map<string, string> {
  return new Map(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .map((file) => [relative(dir, file), readFileSync(file, "utf8")]),
  );
}

describe("two feeds in one service", () => {
  it("are published and validated under one base URL, each from its own start", async () => {
    const f = feeds();
    const service = await f.start();
    const asOfs = await Promise.all(
      both.map(async (id) => (await service.sweep(id))?.snapshots.map((s) => s.asOf)),
    );
    expect(asOfs).toEqual([
      ["2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z", "2026-12-04T00:00:00Z"],
      ["2026-12-03T00:00:00Z", "2026-12-04T00:00:00Z"],
    ]);
    const report = await validated(service.url);
    expect(report.findings.filter((x) => /fail|warn/.test(x.status))).toEqual([]);
    expect(report.stats.items).toBe(9 + 2);

    const url = `${service.url}/.well-known/canton-asset-feed.json`;
    const discovery = (await (await fetch(url)).json()) as DiscoveryDocument;
    expect(discovery.feeds.map((x) => x.feed_id)).toEqual([...both]);
    // One seed, and still a key id for each feed.
    const keys = discovery.signing_keys;
    expect(keys.map((k) => k.key_id.split("-")[0])).toEqual([...both]);
    expect(new Set(keys.map((k) => k.public_key)).size).toBe(1);
    expect(f.ledger.active()).toHaveLength(2);
    expect(() => service.sweep("milk")).toThrow("no feed milk");
  });

  it("take a seed, an algorithm and a retired key of their own", async () => {
    const f = feeds();
    Object.assign(f.feeds.tea ?? {}, { signing_seed_env: "TEA_SEED", signing_alg: "ml-dsa-65" });
    f.env.TEA_SEED = "02".repeat(32);
    const first = await f.start();
    await first.sweep("coffee");
    await first.sweep("tea");
    expect((await itemsOf(first.url, "coffee"))[0]?.signature?.alg).toBe("ed25519");
    expect((await itemsOf(first.url, "tea"))[0]?.signature?.alg).toBe("ml-dsa-65");
    await f.stop();

    f.env.TEA_SEED = "03".repeat(32);
    const refusal = await f.start().then(String, (e: Error) => e.message);
    expect(refusal).toMatch(/^feed tea: items of this feed are signed with tea-ml-dsa-65-/);
    expect(refusal).not.toContain("feed coffee");
    f.set("retired.json", refusal.slice(refusal.indexOf("[")));
    Object.assign(f.feeds.tea ?? {}, { retired_keys: "retired.json" });
    const second = await f.start();
    expect((await validated(second.url)).ok).toBe(true);
  });

  it("can share one list of keys, with those that they sign with now", async () => {
    const f = feeds();
    f.env.CADF_SIGNING_SEED = "04".repeat(32);
    const first = await f.start();
    for (const id of both) await first.sweep(id);
    const discovery = await fetch(`${first.url}/.well-known/canton-asset-feed.json`);
    const { signing_keys: old } = (await discovery.json()) as DiscoveryDocument;
    await f.stop();
    f.env.CADF_RETIRED_KEYS = join(f.dir, "all-keys.json");
    f.set("all-keys.json", JSON.stringify(old));
    await f.start();
    await f.stop();
    const retired = old.map((k) => ({
      ...k,
      status: "retired",
      valid_until: "2026-12-04T01:00:00Z",
    }));
    f.set("all-keys.json", JSON.stringify(retired));
    f.env.CADF_SIGNING_SEED = "05".repeat(32);
    f.clock.set("2026-12-05T00:30:00Z");
    const second = await f.start();
    for (const id of both) await second.sweep(id);
    expect(await validated(second.url)).toMatchObject({ ok: true });
  });

  it("do not wait for each other: one whose source fails, or hangs, stays behind alone", async () => {
    const f = feeds();
    f.set("tea-broken");
    const service = await f.start();
    expect(await service.sweep("tea")).toBeNull();
    expect((await service.sweep("coffee"))?.snapshots).toHaveLength(3);
    const report = await validated(service.url);
    expect(report.findings.filter((x) => x.status === "fail")).toEqual([]);
    expect(await itemsOf(service.url, "coffee")).toHaveLength(9);

    const status = await statusAt(service.url);
    expect(status).toEqual({
      feeds: [
        expect.objectContaining({
          feed_id: "coffee",
          last_run: expect.objectContaining({ result: "ok" }),
          newest_published: "2026-12-04T00:00:00Z",
          snapshots_behind: 0,
        }),
        expect.objectContaining({
          feed_id: "tea",
          last_run: expect.objectContaining({ result: "failed" }),
          newest_published: null,
          snapshots_behind: 2,
        }),
      ],
    });
    // Neither the open log nor the status quotes what the source said.
    expect(JSON.stringify([status, f.log.lines])).not.toContain("Acme");
    const failed = f.log.lines.filter((l) => l.level === "error");
    expect(failed.length).toBeGreaterThan(0);
    for (const line of failed) expect(line.data).toMatchObject({ feedId: "tea" });

    // Another day, while a run of tea does not end.
    f.unset("tea-broken");
    f.clock.set("2026-12-05T00:30:00Z");
    const { ledger, reached } = silentLedger(f.ledger, 1, false);
    await f.stop();
    const next = await f.start({ ledger, shutdownWaitMs: 20 });
    void next.sweep("tea");
    await reached;
    expect((await next.sweep("coffee"))?.snapshots.map((s) => s.asOf)).toEqual([
      "2026-12-05T00:00:00Z",
    ]);
    const [coffee, tea] = (await statusAt(next.url)).feeds;
    expect(coffee).toMatchObject({ running_since: null, snapshots_behind: 0 });
    expect(tea).toMatchObject({ running_since: "2026-12-05T00:30:00Z", snapshots_behind: 3 });
    await f.stop();
    expect(f.log.lines).toContainEqual({
      level: "warn",
      message: "cadf stopped before the run in progress ended; the next start resumes it",
      data: { feedId: "tea" },
    });
  });

  it("run on their own schedules from the start", { timeout: 30_000 }, async () => {
    const f = feeds();
    f.set("coffee-broken");
    const service = await f.start({ autoSweep: true });
    await vi.waitFor(
      async () => {
        const { feeds: all } = await statusAt(service.url);
        expect(all.map((x) => x.last_run?.result)).toEqual(["failed", "ok"]);
      },
      { timeout: 20_000 },
    );
  });
});

describe("a restart", () => {
  it("goes on with each feed, and publishes nothing twice", async () => {
    const f = feeds();
    const first = await f.start();
    f.set("tea-broken");
    await first.sweep("coffee");
    await first.sweep("tea");
    await f.stop();
    f.unset("tea-broken");
    const second = await f.start();
    expect((await second.sweep("coffee"))?.snapshots).toEqual([]);
    expect((await second.sweep("tea"))?.snapshots).toHaveLength(2);
    expect(f.ledger.declarations).toHaveLength(3 + 2);
    expect((await validated(second.url)).ok).toBe(true);
  });

  it("finishes what a crash between two steps left, in the feed it left it in", async () => {
    const f = feeds();
    // The second declaration of tea is on the ledger, and the process is gone before it hears so.
    const { ledger, reached } = silentLedger(f.ledger, 2, true);
    const dying = await f.start({ ledger, shutdownWaitMs: 20 });
    await dying.sweep("coffee");
    void dying.sweep("tea");
    await reached;
    // The disk as the next process finds it.
    const disk = join(f.dir, "after-the-crash");
    cpSync(f.stateDir, disk, { recursive: true });
    f.env.CADF_STATE_DIR = disk;

    const next = await f.start();
    expect((await statusAt(next.url)).feeds.map((x) => x.snapshots_behind)).toEqual([0, 1]);
    expect((await next.sweep("coffee"))?.snapshots).toEqual([]);
    expect((await next.sweep("tea"))?.snapshots.map((s) => s.asOf)).toEqual([
      "2026-12-04T00:00:00Z",
    ]);
    expect(f.ledger.declarations).toHaveLength(3 + 2);
    const report = await validated(next.url);
    expect(report.findings.filter((x) => x.status === "fail")).toEqual([]);
    expect(await itemsOf(next.url, "tea")).toHaveLength(2);
  });
});

describe("the operator commands", () => {
  it("name the feed, and correct one feed without touching the other", async () => {
    const f = feeds();
    const service = await f.start();
    for (const id of both) await service.sweep(id);
    const coffee = filesIn(join(f.stateDir, "feeds", "coffee"));
    const env = { CADF_STATE_DIR: f.stateDir };
    const correct = ["correct", "2026-12-03T00:00:00Z", "--series", STANDARD, ...person];
    const freeze = ["freeze", STANDARD, ...person];
    for (const argv of [correct, freeze, ["unfreeze", STANDARD, ...person], ["requests"]])
      expect(await cadf(argv, undefined, env)).toMatchObject({
        code: 2,
        stdout: "",
        stderr: expect.stringMatching(/several feeds: name one with --feed \(coffee, tea\)/),
      });
    const unknown = await cadf([...correct, "--feed", "milk"], undefined, env);
    expect(unknown).toMatchObject({ code: 2, stderr: expect.stringContaining("no feed milk") });

    f.set("tea-value", "41");
    f.clock.advance(1_000);
    expect((await cadf([...correct, "--feed", "tea"], undefined, env)).code).toBe(0);
    expect((await service.sweep("coffee"))?.correction).toBeNull();
    expect((await service.sweep("tea"))?.correction).toMatchObject({ status: "done" });
    expect(filesIn(join(f.stateDir, "feeds", "coffee"))).toEqual(coffee);
    f.clock.advance(60_000);
    const values = (await itemsOf(service.url, "tea")).map((i) => [
      i?.value,
      i?.replaces !== undefined,
    ]);
    expect(values).toContainEqual(["41", true]);
    expect((await itemsOf(service.url, "coffee")).every((i) => i?.replaces === undefined)).toBe(
      true,
    );
    expect((await validated(service.url)).ok).toBe(true);

    const shown = await cadf(["requests", "--feed", "tea"], undefined, env);
    expect(shown.stdout).toMatch(/2026-12-03T00:00:00Z \S+ {2}done, revision 2/);
    // A feed's own directory needs no name.
    const own = ["--state-dir", join(f.stateDir, "feeds", "coffee")];
    expect((await cadf(["requests", ...own])).stdout).toContain("Corrections: none");
    expect((await cadf(["requests", ...own, "--feed", "tea"])).code).toBe(2);
  });

  it("freeze a series to get one feed going", async () => {
    const f = feeds();
    const service = await f.start();
    await service.sweep("tea");
    f.set("tea-broken");
    f.clock.set("2026-12-05T00:30:00Z");
    expect(await service.sweep("tea")).toBeNull();
    const argv = ["freeze", STANDARD, ...person, "--feed", "tea", "--state-dir", f.stateDir];
    expect((await cadf(argv)).code).toBe(0);
    expect((await service.sweep("tea"))?.snapshots.map((s) => s.asOf)).toEqual([
      "2026-12-05T00:00:00Z",
    ]);
    expect((await validated(service.url)).ok).toBe(true);
  });
});

describe("a second feed for a service that has one", () => {
  it("leaves the first feed's state where it is, and the way back is open", async () => {
    const f = feeds();
    const one = testService({
      stateDir: f.stateDir,
      sourcesModule: join(f.dir, "coffee.mjs"),
    });
    stops.push(one);
    const parts = { ledger: f.ledger, clock: f.clock };
    await (await one.start(parts)).sweep();
    await one.stop();
    const before = filesIn(f.stateDir);
    expect([...before.keys()].filter((name) => name.startsWith("feeds"))).toEqual([]);

    const two = await f.start();
    const after = filesIn(f.stateDir);
    for (const [name, text] of before)
      if (name !== "service.json") expect(after.get(name), name).toBe(text);
    expect(readdirSync(join(f.stateDir, "feeds"))).toEqual(["tea"]);
    f.clock.set("2026-12-05T00:30:00Z");
    expect((await two.sweep("coffee"))?.snapshots.map((s) => s.asOf)).toEqual([
      "2026-12-05T00:00:00Z",
    ]);
    expect((await two.sweep("tea"))?.snapshots).toHaveLength(3);
    expect((await validated(two.url)).ok).toBe(true);
    const requests = await cadf(["requests", "--feed", "coffee", "--state-dir", f.stateDir]);
    expect(requests.code).toBe(0);
    await f.stop();

    // Started again as before, it is a service of one feed for the commands too.
    f.clock.set("2026-12-06T00:30:00Z");
    expect((await (await one.start(parts)).sweep())?.snapshots).toHaveLength(1);
    expect((await cadf(["requests", "--state-dir", f.stateDir])).code).toBe(0);
  });

  it("refuses to start a feed with no state while CADF_STATE_DIR holds it", async () => {
    const f = feeds();
    const one = testService({ stateDir: f.stateDir });
    stops.push(one);
    await one.start();
    await one.stop();
    const wanted = (coffee?: string) => () =>
      feedStateDirs(f.stateDir, new Map([["coffee", coffee]]));
    expect(wanted("elsewhere")).toThrow(/feed coffee: its state is in .*elsewhere holds none/);
    expect(wanted(".")().get("coffee")).toBe(f.stateDir);
    cpSync(join(f.stateDir, "service.json"), join(f.stateDir, "feeds/coffee/service.json"));
    expect(wanted()).toThrow(/both .* hold its state/);
    expect(wanted("feeds/coffee")().get("coffee")).toBe(join(f.stateDir, "feeds/coffee"));
  });

  it("finds each feed where the last start left it, and gives none another's directory", async () => {
    const f = feeds();
    const one = testService({ stateDir: f.stateDir, sourcesModule: join(f.dir, "coffee.mjs") });
    stops.push(one);
    await one.start();
    await one.stop();
    const { coffee = {}, tea = {} } = f.feeds;
    await f.start();
    await f.stop();
    const before = filesIn(f.stateDir);
    const refusal = () => f.start().then(String, (e: Error) => e.message);
    f.feeds = { coffee, tea: { ...tea, state_dir: "elsewhere" } };
    expect(await refusal()).toMatch(/feed tea: its state is in .*feeds.tea, and .*holds none/);
    f.feeds = { coffee, tea: { ...tea, state_dir: "." } };
    expect(await refusal()).toMatch(/feed tea: .*state holds the state of feed coffee$/);
    expect(filesIn(f.stateDir)).toEqual(before);

    // Left out for a while, a feed is found again.
    for (const only of [{ tea }, { coffee }]) {
      f.feeds = only;
      await f.start();
      await f.stop();
    }
    f.feeds = { coffee, tea: { ...tea, state_dir: "elsewhere" } };
    expect(await refusal()).toMatch(/feed tea: its state is in .*feeds.tea, and .*holds none/);
    f.feeds = { coffee, tea };
    await f.start();
    expect(readdirSync(join(f.stateDir, "feeds"))).toEqual(["tea"]);
  });

  it("takes every state_dir from CADF_STATE_DIR, the first feed's too", async () => {
    for (const own of [".", "own", join(mkdtempSync(join(tmpdir(), "cadf-own-")), "coffee")]) {
      const f = feeds();
      const { coffee = {}, tea = {} } = f.feeds;
      for (const order of ["first", "last"]) {
        const listed = { ...coffee, state_dir: own };
        f.feeds = order === "first" ? { coffee: listed, tea } : { tea, coffee: listed };
        await f.start();
        await f.stop();
        const given = () => ({ ledger: f.ledger });
        const { feeds: configs, stateDir } = feedsConfigFromEnv(f.env, given);
        expect(stateDir).toBe(f.stateDir);
        expect(configs.get("coffee")?.stateDir).toBe(resolve(f.stateDir, own));
        expect(configs.get("tea")?.stateDir).toBe(join(f.stateDir, "feeds/tea"));
        const env = { CADF_STATE_DIR: f.stateDir };
        for (const feed of ["coffee", "tea"])
          expect((await cadf(["requests", "--feed", feed], undefined, env)).code).toBe(0);
      }
      if (isAbsolute(own)) rmSync(dirname(own), { recursive: true });
    }
  });

  it("finds a feed's own state_dir again after starts without it", async () => {
    const f = feeds();
    const { coffee = {}, tea = {} } = f.feeds;
    f.feeds = { coffee: { ...coffee, state_dir: "." }, tea: { ...tea, state_dir: "own-tea" } };
    await (await f.start()).sweep("tea");
    await f.stop();
    const all = f.feeds;
    const refusal = () => f.start().then(String, (e: Error) => e.message);
    const lost = /feed tea: its state is in .*own-tea, and .*feeds.tea holds none/;
    f.feeds = { coffee };
    await f.start();
    await f.stop();
    f.feeds = { coffee, tea };
    expect(await refusal()).toMatch(lost);
    // A service of the first feed alone does not forget it either, and is one of one feed to the commands.
    const one = testService({ stateDir: f.stateDir, sourcesModule: join(f.dir, "coffee.mjs") });
    stops.push(one);
    await one.start({ ledger: f.ledger, clock: f.clock });
    await one.stop();
    expect((await cadf(["requests"], undefined, { CADF_STATE_DIR: f.stateDir })).code).toBe(0);
    expect(await refusal()).toMatch(lost);
    f.feeds = all;
    expect((await (await f.start()).sweep("tea"))?.snapshots).toEqual([]);
  });

  it("does not take over the directory of another feed for a service of one", async () => {
    const f = feeds();
    f.feeds = { coffee: { ...f.feeds.coffee, state_dir: "." }, tea: f.feeds.tea ?? {} };
    await f.start();
    await f.stop();
    const before = filesIn(f.stateDir);
    const methodologyFile = join(f.dir, "milk.json");
    const milk = JSON.parse(readFileSync(String(f.feeds.coffee?.methodology), "utf8"));
    writeFileSync(methodologyFile, JSON.stringify({ ...milk, feed_id: "milk", name: "milk-0.1" }));
    const sourcesModule = join(f.dir, "coffee.mjs");
    const one = testService({ stateDir: f.stateDir, sourcesModule, methodologyFile });
    stops.push(one);
    await expect(one.start()).rejects.toThrow(/holds the state of feed coffee: set CADF_STATE_DIR/);
    expect(filesIn(f.stateDir)).toEqual(before);
  });

  it("lets one of several feeds go on alone, but only from its own directory", async () => {
    const f = feeds();
    await (await f.start()).sweep("coffee");
    await f.stop();
    const before = filesIn(f.stateDir);
    const parts = { ledger: f.ledger, clock: f.clock };
    const over = testService({ stateDir: f.stateDir });
    const own = join(f.stateDir, "feeds", "coffee");
    const alone = testService({ stateDir: own });
    stops.push(over, alone);
    await expect(over.start(parts)).rejects.toThrow(
      `the state of feed coffee is in ${own}: set CADF_STATE_DIR to that directory`,
    );
    expect(filesIn(f.stateDir)).toEqual(before);
    expect((await (await alone.start(parts)).sweep())?.snapshots).toEqual([]);
  });

  it("asks whose a store of an earlier version is", () => {
    const f = feeds();
    mkdirSync(f.stateDir);
    writeFileSync(join(f.stateDir, "store.json"), "{}");
    const dirs = (dir?: string) =>
      feedStateDirs(
        f.stateDir,
        new Map([
          ["coffee", dir],
          ["tea", undefined],
        ]),
      );
    expect(() => dirs()).toThrow(/holds a store and no service\.json.*state_dir "\."/);
    expect([...dirs(".").values()]).toEqual([f.stateDir, join(f.stateDir, "feeds", "tea")]);
    expect(() => dirs("elsewhere")).toThrow(/holds a store/);
    mkdirSync(join(f.dir, "empty"));
    const same = new Map([
      ["coffee", "x"],
      ["tea", "./x/"],
    ]);
    expect(() => feedStateDirs(join(f.dir, "empty"), same)).toThrow(
      /feeds coffee and tea have one state directory/,
    );
  });
});

describe("sources that are not there at the start", () => {
  it("leave the feed served and behind, and are asked again by its next run", async () => {
    const f = feeds();
    const first = await f.start();
    for (const id of both) await first.sweep(id);
    await f.stop();
    f.set("tea-down");
    f.clock.set("2026-12-05T00:30:00Z");
    const service = await f.start();
    expect((await service.sweep("coffee"))?.snapshots).toHaveLength(1);
    expect(await service.sweep("tea")).toBeNull();
    expect(await itemsOf(service.url, "tea")).toHaveLength(2);
    expect(JSON.stringify(f.log.lines)).not.toContain("Acme");
    expect(f.log.lines).toContainEqual({
      level: "error",
      message: "cadf sources are not available; each run asks for them again",
      data: { feedId: "tea", error: "SourcesUnavailableError" },
    });
    f.unset("tea-down");
    expect((await service.sweep("tea"))?.snapshots).toHaveLength(1);
  });

  it("are closed when the service stops, though no call of their factory succeeded", async () => {
    const f = feeds();
    f.set("tea-down");
    await f.start();
    // The factory may have opened a connection before it threw.
    await f.stop();
    expect(readFileSync(join(f.dir, "tea-closed"), "utf8")).toBe("x");
  });

  it("do not hold back the start of the others when their factory hangs", async () => {
    const f = feeds();
    f.set("hangs.mjs", "export const sources = () => new Promise(() => {});");
    Object.assign(f.feeds.tea ?? {}, { sources: "hangs.mjs", source_timeout_seconds: 0.02 });
    const service = await f.start({ shutdownWaitMs: 20 });
    expect((await service.sweep("coffee"))?.snapshots).toHaveLength(3);
    expect(await service.sweep("tea")).toBeNull();
  });

  it("are opened and closed once when two feeds share the module", async () => {
    const f = feeds();
    Object.assign(f.feeds.tea ?? {}, { sources: "./coffee.mjs" });
    const service = await f.start();
    await service.sweep("tea");
    await f.stop();
    for (const what of ["opened", "closed"])
      expect(readFileSync(join(f.dir, `coffee-${what}`), "utf8")).toBe("x");
    expect(existsSync(join(f.dir, "tea-closed"))).toBe(false);
  });
});

describe("a start that is refused", () => {
  it("names a sources module that does not exist", async () => {
    const f = feeds();
    Object.assign(f.feeds.tea ?? {}, { sources: "none.mjs" });
    await expect(f.start()).rejects.toThrow(/^feed tea: .*none\.mjs/);
  });

  it("names every feed that does not hold, and leaves nothing open", async () => {
    const f = feeds();
    const close = `appendFileSync(${JSON.stringify(join(f.dir, "empty-closed"))}, "x")`;
    f.set(
      "empty.mjs",
      `import { appendFileSync } from "node:fs";
export const sources = {}; export const close = () => ${close};`,
    );
    f.set("bad.mjs", "export const sources = {}; export const close = 1;");
    Object.assign(f.feeds.coffee ?? {}, { sources: "empty.mjs" });
    Object.assign(f.feeds.tea ?? {}, { sources: "bad.mjs" });
    await expect(f.start()).rejects.toThrow(
      /^feed coffee: .*no source for source_key stock.*\nfeed tea: .*`close`, which must be a function$/,
    );
    expect(existsSync(f.stateDir)).toBe(false);
    expect(readFileSync(join(f.dir, "empty-closed"), "utf8")).toBe("x");
  });

  it("changes nothing the operator commands read when another service has the port", async () => {
    const f = feeds();
    const first = await f.start();
    const files = ["service-feeds.json", "feeds/coffee/service.json", "feeds/tea/service.json"];
    const read = () => files.map((file) => readFileSync(join(f.stateDir, file), "utf8"));
    const before = read();
    f.clock.set("2026-12-05T00:30:00Z");
    f.env.CADF_PORT = String(first.port);
    const { tea } = f.feeds;
    delete f.feeds.tea;
    await expect(f.start()).rejects.toThrow("EADDRINUSE");
    Object.assign(f.feeds, { tea });
    await expect(f.start()).rejects.toThrow("EADDRINUSE");
    expect(read()).toEqual(before);
  });

  it("is so for feeds that list one key differently", async () => {
    const f = feeds();
    const retired = (valid_from: string) =>
      JSON.stringify([
        {
          key_id: "old",
          alg: "ed25519",
          public_key: Buffer.alloc(32, 1).toString("base64"),
          status: "retired",
          valid_from,
          valid_until: null,
        },
      ]);
    for (const [id, from] of [
      ["coffee", "2026-01-01T00:00:00Z"],
      ["tea", "2026-02-01T00:00:00Z"],
    ] as const) {
      f.set(`${id}-keys.json`, retired(from));
      Object.assign(f.feeds[id] ?? {}, { retired_keys: `${id}-keys.json` });
    }
    await expect(f.start()).rejects.toThrow("signing key old is listed with different content");
  });

  it("is so for a feed under another's id or methodology name", async () => {
    const f = feeds();
    const text = JSON.parse(readFileSync(String(f.feeds.tea?.methodology), "utf8"));
    f.set("tea.json", JSON.stringify({ ...text, name: "coffee-0.1" }));
    Object.assign(f.feeds.tea ?? {}, { methodology: "tea.json" });
    await expect(f.start()).rejects.toThrow(
      "feed tea: its methodology has the name coffee-0.1, as feed coffee's has",
    );
    f.feeds = { coffee: f.feeds.coffee ?? {}, green: f.feeds.tea ?? {} };
    f.set("tea.json", JSON.stringify(text));
    await expect(f.start()).rejects.toThrow("feed green: its methodology tea-0.1 is of feed tea");
  });

  it("is so for a name that another feed published before", async () => {
    const f = feeds();
    const first = await f.start();
    for (const id of both) await first.sweep(id);
    await f.stop();
    const read = (id: string) => JSON.parse(readFileSync(String(f.feeds[id]?.methodology), "utf8"));
    f.set("coffee.json", JSON.stringify({ ...read("coffee"), name: "coffee-0.2" }));
    f.set("tea.json", JSON.stringify({ ...read("tea"), name: "coffee-0.1" }));
    Object.assign(f.feeds.coffee ?? {}, { methodology: "coffee.json" });
    Object.assign(f.feeds.tea ?? {}, { methodology: "tea.json" });
    await expect(f.start()).rejects.toThrow(
      "feed tea: its methodology has the name coffee-0.1, which feed coffee had before",
    );
  });

  it("is so for a feed that lists the key another signs with", async () => {
    const f = feeds();
    const keyOf = async (url: string) => {
      const doc = await (await fetch(`${url}/.well-known/canton-asset-feed.json`)).json();
      return (doc as DiscoveryDocument).signing_keys.find((k) => k.key_id.startsWith("coffee"));
    };
    const first = await f.start();
    const unused = await keyOf(first.url);
    await first.sweep("coffee");
    const used = await keyOf(first.url);
    // The entry follows the first publication, so an equal one is equal only for now.
    expect(used?.valid_from).not.toBe(unused?.valid_from);
    await f.stop();
    Object.assign(f.feeds.tea ?? {}, { retired_keys: "keys.json" });
    for (const key of [used, unused]) {
      f.set("keys.json", JSON.stringify([key]));
      if (key === unused) f.env.CADF_STATE_DIR = join(f.dir, "new");
      await expect(f.start()).rejects.toThrow(
        `feed coffee: it signs under the key id ${key?.key_id}, which feed tea has too`,
      );
    }
  });

  it("is so for a host's signers that share a key id, unless each feed lists its entry", async () => {
    const f = feeds();
    const signer = ed25519SeedSigner("shared", new Uint8Array(32).fill(5));
    const entry: SigningKey = {
      key_id: "shared",
      alg: "ed25519",
      public_key: Buffer.from(await signer.publicKey()).toString("base64"),
      status: "active",
      valid_from: "2026-12-01T00:00:00Z",
      valid_until: null,
    };
    const start = (...listing: string[]) =>
      f.start({
        parts: (id) => ({ signer, configuredKeys: listing.includes(id) ? [entry] : [] }),
      });
    for (const listing of [[], ["coffee"], ["tea"]])
      await expect(start(...listing)).rejects.toThrow(/: it signs under the key id shared, which/);
    // One entry that never changes: a host could serve two such feeds before, on one FeedHost.
    const service = await start(...both);
    for (const id of both) expect((await service.sweep(id))?.snapshots).not.toEqual([]);
    expect(await validated(service.url)).toMatchObject({ ok: true });
    await f.stop();
    await start(...both);
  });
});

describe("the feeds file", () => {
  const problems = (f: TestFeeds, file: unknown): string => {
    f.set("feeds.json", typeof file === "string" ? file : JSON.stringify(file));
    try {
      feedsConfigFromEnv(f.env, () => ({ ledger: {} }));
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };

  it("gives a feed what it says, and the variables the rest", () => {
    const f = feeds();
    Object.assign(f.env, { CADF_MODE: "full", CADF_SWEEP_MINUTES: "30", TEA: "02".repeat(32) });
    const tea = { ...f.feeds.tea, mode: "root", sweep_minutes: 5, feed_title: "Tea" };
    const own = {
      signing_seed_env: "TEA",
      state_dir: "/srv/tea",
      source_timeout_seconds: 0,
      profiles: ["a,b.json"],
    };
    f.set(
      "feeds.json",
      JSON.stringify({ feeds: { coffee: f.feeds.coffee, tea: { ...tea, ...own } } }),
    );
    const config = feedsConfigFromEnv(f.env, () => ({ ledger: {} }));
    expect(config.stateDir).toBe(f.stateDir);
    expect(config.feeds.get("coffee")).toMatchObject({
      sourcesModule: join(f.dir, "coffee.mjs"),
      stateDir: join(f.stateDir, "feeds", "coffee"),
      mode: "full",
      sweepMinutes: 30,
      feedTitle: null,
      signingSeed: new Uint8Array(32).fill(1),
    });
    expect(config.feeds.get("tea")).toMatchObject({
      profileFiles: [join(f.dir, "a,b.json")],
      stateDir: "/srv/tea",
      mode: "root",
      sweepMinutes: 5,
      sourceTimeoutSeconds: 0,
      feedTitle: "Tea",
      schedule: { every: "P1D", from: "2026-12-03T00:00:00Z" },
      signingSeed: new Uint8Array(32).fill(2),
    });
  });

  it("is refused with every problem at once, and quotes no seed", () => {
    const f = feeds();
    f.env.CADF_PORT = "x";
    f.env.CADF_SOURCES = "sources.mjs";
    f.env.CADF_REPLACES = '{"feed_id":"old"}';
    const seed = "ab".repeat(32);
    const message = problems(f, {
      feeds: {
        coffee: { ...f.feeds.coffee, feed_start: "2026-02-30", base_url: "https://x", colour: 1 },
        tea: { sources: 7, signing_seed: seed, signing_seed_env: "NOT_SET", sweep_minutes: 0 },
        milk: { ...f.feeds.tea, signing_seed_env: seed, profiles: "profile.json" },
        keys: f.feeds.tea,
        "No Id": [],
        milk2: { ...f.feeds.tea, replaces: "tea" },
      },
    });
    expect(message.split("\n- ").slice(1)).toEqual([
      expect.stringMatching(/^CADF_SOURCES is for a service of one feed/),
      expect.stringMatching(/^CADF_REPLACES is for a service of one feed/),
      "feed coffee: base_url is the same for every feed: set CADF_BASE_URL",
      "feed coffee: unknown member colour",
      "feed coffee: feed_start must be YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ",
      "CADF_PORT must be a port number",
      "feed tea: sources must be a text",
      expect.stringMatching(/^feed tea: signing_seed is a secret/),
      "feed tea: methodology is required",
      "feed tea: feed_start is required",
      expect.stringMatching(/^feed tea: sweep_minutes must be a number of minutes from 1/),
      expect.stringMatching(/^feed tea: NOT_SET is required: a new key/),
      "feed milk: profiles must be a list of file names",
      "feed milk: signing_seed_env must be the name of an environment variable",
      "feed keys: this feed id is reserved by the routes",
      "feed No Id: is not a feed id (SPEC 3)",
      "feed No Id: must be an object",
      "feed milk2: replaces must be an object",
    ]);
    expect(message).not.toContain(seed);
  });

  it("is refused when it is not one", () => {
    const f = feeds();
    expect(problems(f, "{")).toMatch(/^CADF_FEEDS: .*feeds\.json is not strict JSON/);
    expect(problems(f, '{"feeds":{"tea":{},"tea":{}}}')).toMatch(/not strict JSON/);
    for (const other of [{}, { feeds: {} }, { feeds: [] }, { feeds: { tea: {} }, more: 1 }])
      expect(problems(f, other)).toMatch(/must be \{ "feeds": /);
    f.env.CADF_FEEDS = join(f.dir, "none.json");
    expect(problems(f, {})).toMatch(/none\.json does not exist/);
  });
});
