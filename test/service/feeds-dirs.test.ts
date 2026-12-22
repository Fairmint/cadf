/** The state directories of several feeds: each feed has one of its own, and none starts empty while its state is elsewhere. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startFeeds } from "../../src/service/feeds.js";
import { type FeedsConfig, feedsConfigFromEnv } from "../../src/service/feeds-config.js";
import { nodeFiles } from "../../src/service/files.js";
import { assertFeedIsAt, feedStateDirs, writeFeedDirs } from "../../src/service/state-dir.js";
import { type TestFeeds, testFeeds } from "../helpers/feeds.js";
import { testService } from "../helpers/service.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean();
});

function feeds(): TestFeeds {
  const f = testFeeds();
  cleanups.push(() => f.stop());
  return f;
}

function emptyDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cadf-dirs-"));
  cleanups.push(() => rmSync(dir, { recursive: true }));
  return dir;
}

/** `feedStateDirs` for feeds given as `{ feed: state_dir }`. */
const dirsOf = (root: string, wanted: Record<string, string | undefined>) =>
  Object.fromEntries(feedStateDirs(root, new Map(Object.entries(wanted))));

/** Makes `dir` hold what the service leaves there: whose it is, and a store. */
function keep(dir: string, feed: string | null, store: "index.json" | "store.json" | null): void {
  mkdirSync(join(dir, "store"), { recursive: true });
  if (feed !== null)
    writeFileSync(join(dir, "service.json"), JSON.stringify({ format: 1, feed_id: feed }));
  if (store !== null)
    writeFileSync(join(dir, store === "index.json" ? "store/index.json" : store), "{}");
}

describe("a demo beside feeds that are kept", () => {
  it("leaves each kept feed a directory of its own, in any order", () => {
    const f = feeds();
    const { coffee = {}, tea = {} } = f.feeds;
    const milk = { ...tea };
    const kept = (feedId: string) => (feedId === "coffee" ? {} : { ledger: f.ledger });
    for (const listed of [
      { coffee, tea, milk },
      { tea, milk, coffee },
    ]) {
      f.set("feeds.json", JSON.stringify({ feeds: listed }));
      const { feeds: configs } = feedsConfigFromEnv(f.env, kept);
      expect(configs.get("coffee")?.demo).toBe(true);
      expect(configs.get("tea")?.stateDir).toBe(join(f.stateDir, "feeds/tea"));
      expect(configs.get("milk")?.stateDir).toBe(join(f.stateDir, "feeds/milk"));
    }
    const same = { coffee, tea: { ...tea, state_dir: "x" }, milk: { ...milk, state_dir: "x" } };
    f.set("feeds.json", JSON.stringify({ feeds: same }));
    expect(() => feedsConfigFromEnv(f.env, kept)).toThrow(/tea and milk have one state directory/);
    // What a demo names is not looked at.
    keep(join(f.stateDir, "other"), "cocoa", null);
    const demo = { tea, coffee: { ...coffee, state_dir: "other" } };
    f.set("feeds.json", JSON.stringify({ feeds: demo }));
    expect(() => feedsConfigFromEnv(f.env, kept)).not.toThrow();
  });
});

describe("a start with demo feeds only", () => {
  it("does not look at what is in CADF_STATE_DIR", async () => {
    for (const file of ["store.json", "service.json", "service-feeds.json"]) {
      const f = feeds();
      mkdirSync(f.stateDir);
      f.set(`state/${file}`, "not JSON");
      f.set("feeds.json", JSON.stringify({ feeds: f.feeds }));
      const { env, log, clock } = f;
      const service = await startFeeds(feedsConfigFromEnv(env), {
        env,
        log,
        clock,
        autoSweep: false,
      });
      await service.close();
      expect(readdirSync(f.stateDir)).toEqual([file]);
    }
  });
});

describe("a symbolic link to a state directory", () => {
  it("is that directory, also when it is not there yet", () => {
    const root = emptyDir();
    const volume = emptyDir();
    symlinkSync(volume, join(root, "link"));
    symlinkSync("later", join(root, "dangling"));
    const one = /feeds coffee and tea have one state directory/;
    for (const [coffee, tea] of [
      [volume, "link"],
      [join(volume, "new/coffee"), "link/new/coffee"],
      ["later", "dangling"],
      ["later/a", "dangling/a"],
    ])
      expect(() => dirsOf(root, { coffee, tea }), `${coffee} ${tea}`).toThrow(one);
    // Nothing was made to find that out, and the paths stay as they were given.
    expect(readdirSync(root).sort()).toEqual(["dangling", "link"]);
    expect(dirsOf(root, { coffee: "link/coffee", tea: "link/tea" })).toEqual({
      coffee: join(root, "link/coffee"),
      tea: join(root, "link/tea"),
    });
  });

  it("still finds the state after the directory was moved and linked", async () => {
    const f = feeds();
    await f.start();
    await f.stop();
    const volume = join(emptyDir(), "tea");
    const usual = join(f.stateDir, "feeds/tea");
    renameSync(usual, volume);
    symlinkSync(volume, usual);
    Object.assign(f.feeds.tea ?? {}, { state_dir: volume });
    await f.start();
    expect(existsSync(join(realpathSync(usual), "service.json"))).toBe(true);
  });

  it("that leads nowhere stops only the feed that has it", () => {
    const root = emptyDir();
    symlinkSync("loop", join(root, "loop"));
    expect(() => dirsOf(root, { coffee: "loop" })).toThrow(/ELOOP/);
    expect(dirsOf(root, { coffee: "own" })).toEqual({ coffee: join(root, "own") });
  });
});

describe("a store without service.json", () => {
  it("still keeps its feed where the last start said it is", async () => {
    for (const store of ["index.json", "store.json"] as const)
      for (const was of [".", "own", "feeds/tea"]) {
        const root = emptyDir();
        await writeFeedDirs(nodeFiles, root, new Map([["tea", join(root, was)]]));
        keep(join(root, was), null, store);
        expect(() => dirsOf(root, { tea: "elsewhere" }), was).toThrow(
          /feed tea: its state is in .*elsewhere holds none/,
        );
        expect(dirsOf(root, { tea: was })).toEqual({ tea: join(root, was) });
        if (was === "own")
          expect(() => dirsOf(root, { tea: undefined })).toThrow(/its state is in/);
        else expect(dirsOf(root, { tea: undefined })).toEqual({ tea: join(root, was) });
        if (was !== ".")
          expect(() => assertFeedIsAt(nodeFiles, root, "tea")).toThrow(
            /the state of feed tea is in/,
          );
      }
  });

  it("is given to no other feed", async () => {
    const root = emptyDir();
    await writeFeedDirs(nodeFiles, root, new Map([["tea", join(root, "own")]]));
    keep(join(root, "own"), null, "index.json");
    expect(() => dirsOf(root, { coffee: "own" })).toThrow(
      /feed coffee: .*own holds the state of feed tea/,
    );
    // Once its own state is somewhere else, the directory is free.
    renameSync(join(root, "own"), join(root, "moved"));
    expect(dirsOf(root, { coffee: "own", tea: "moved" })).toEqual({
      coffee: join(root, "own"),
      tea: join(root, "moved"),
    });
  });
});

describe("a feed that a start leaves out", () => {
  it("is found where it was after its link is removed", async () => {
    const f = feeds();
    const { coffee = {}, tea = {} } = f.feeds;
    await f.start();
    await f.stop();
    const volume = join(emptyDir(), "tea");
    const usual = join(f.stateDir, "feeds/tea");
    renameSync(usual, volume);
    symlinkSync(volume, usual);
    for (const listed of [{ coffee, tea: { ...tea, state_dir: volume } }, { coffee }]) {
      f.feeds = listed;
      await f.start();
      await f.stop();
    }
    rmSync(usual);
    f.feeds = { coffee, tea };
    await expect(f.start()).rejects.toThrow(`feed tea: its state is in ${volume}, and ${usual}`);
  });

  it("keeps its usual directory to itself", async () => {
    const f = feeds();
    const { coffee = {}, tea = {} } = f.feeds;
    await (await f.start()).sweep("tea");
    await f.stop();
    const usual = join(f.stateDir, "feeds/tea");
    // The second start takes the record from the first.
    for (let i = 0; i < 2; i++) {
      f.feeds = { coffee };
      await f.start();
      await f.stop();
    }
    const wanted = (milk: string) => () => dirsOf(f.stateDir, { coffee: undefined, milk });
    expect(wanted("feeds/tea/store/snapshots")).toThrow(/is part of the state of feed tea in /);
    rmSync(join(usual, "service.json"));
    expect(wanted("feeds/tea")).toThrow(`feed milk: ${usual} holds the state of feed tea`);
    f.feeds = { coffee, tea };
    expect((await (await f.start()).sweep("tea"))?.snapshots).toEqual([]);
  });

  it("does not stop the others when its state cannot be read", async () => {
    const f = feeds();
    const { coffee = {} } = f.feeds;
    await f.start();
    await f.stop();
    f.set("state/feeds/tea/service.json", "");
    f.feeds = { coffee };
    // The second start takes the record from the first.
    for (let i = 0; i < 2; i++) {
      await f.start();
      await f.stop();
    }
    const milk = () => dirsOf(f.stateDir, { coffee: undefined, milk: "feeds/tea/store" });
    expect(milk).toThrow(/is part of the state of feed tea in /);
  });

  it("is not forgotten where another feed is now", async () => {
    const root = emptyDir();
    const x = join(root, "x");
    await writeFeedDirs(nodeFiles, root, new Map([["tea", x]]));
    expect(() => dirsOf(root, { coffee: "x" })).toThrow(
      `feed coffee: ${x} is the place of the state of feed tea. To give up`,
    );
    // Somebody put another feed's state in its place, such as the wrong volume.
    keep(x, "coffee", "index.json");
    for (let i = 0; i < 2; i++) {
      expect(dirsOf(root, { coffee: "x" })).toEqual({ coffee: x });
      await writeFeedDirs(nodeFiles, root, new Map([["coffee", x]]));
    }
    expect(() => dirsOf(root, { coffee: "x", tea: undefined })).toThrow(
      `feed tea: its state was in ${x}`,
    );
    // The later feed goes on there, also when it lost its service.json, and keeps it to itself.
    rmSync(join(x, "service.json"));
    expect(dirsOf(root, { coffee: "x" })).toEqual({ coffee: x });
    expect(() => dirsOf(root, { milk: "x" })).toThrow(`${x} holds the state of feed coffee`);
    await writeFeedDirs(nodeFiles, x, new Map([["tea", x]]));
    keep(x, "coffee", null);
    await writeFeedDirs(nodeFiles, x, new Map([["coffee", x]]));
    rmSync(join(x, "service.json"));
    expect(dirsOf(x, { coffee: undefined })).toEqual({ coffee: x });
  });

  it("does not take CADF_STATE_DIR from the only feed that is there now", async () => {
    const root = emptyDir();
    keep(root, "tea", "index.json");
    await writeFeedDirs(nodeFiles, root, new Map([["tea", root]]));
    // By hand, tea's state went elsewhere and coffee's came here.
    keep(root, "coffee", "index.json");
    for (let i = 0; i < 2; i++) {
      assertFeedIsAt(nodeFiles, root, "coffee");
      await writeFeedDirs(nodeFiles, root);
    }
    rmSync(join(root, "service.json"));
    expect(() => assertFeedIsAt(nodeFiles, root, "coffee")).not.toThrow();
    expect(dirsOf(root, { coffee: undefined })).toEqual({ coffee: root });
    // Tea is still known, and does not get what is coffee's.
    expect(() => assertFeedIsAt(nodeFiles, root, "tea")).toThrow(
      `${root} holds the state of feed coffee`,
    );
    expect(() => dirsOf(root, { coffee: undefined, tea: undefined })).toThrow(
      `feed tea: its state was in ${root}`,
    );
  });

  it("is a feed's own old directory after a start as the only feed", async () => {
    const root = emptyDir();
    await writeFeedDirs(nodeFiles, root, new Map([["coffee", join(root, "feeds/coffee")]]));
    keep(root, "coffee", "index.json");
    await writeFeedDirs(nodeFiles, root);
    expect(dirsOf(root, { coffee: undefined })).toEqual({ coffee: root });
    keep(join(root, "feeds/coffee"), "coffee", null);
    expect(() => dirsOf(root, { coffee: undefined })).toThrow(/both .* hold its state/);
  });
});

describe("a recorded feed whose directory shows nothing of it", () => {
  /** The volume of `dir` is away: its mount point is there, or is not. */
  const unmount = (dir: string, away: string, mountPoint: boolean) => {
    renameSync(dir, away);
    if (mountPoint) mkdirSync(dir);
  };

  it("does not start with an empty store, there or elsewhere", async () => {
    for (const mountPoint of [true, false]) {
      const f = feeds();
      const { coffee = {}, tea = {} } = f.feeds;
      const volume = join(f.dir, "volume");
      f.feeds = { coffee, tea: { ...tea, state_dir: volume } };
      await (await f.start()).sweep("tea");
      await f.stop();
      unmount(volume, join(f.dir, "away"), mountPoint);
      const before = readdirSync(f.stateDir, { recursive: true }).sort();
      const lost = `feed tea: its state was in ${volume}, and `;
      const file = join(f.stateDir, "service-feeds.json");
      for (const state_dir of [volume, "elsewhere", undefined]) {
        f.feeds = { coffee, tea: state_dir === undefined ? tea : { ...tea, state_dir } };
        await expect(f.start()).rejects.toThrow(lost);
        await expect(f.start()).rejects.toThrow(`remove its entry from ${file}`);
      }
      // Nor as the only feed, in the directory that has the record.
      const sourcesModule = join(f.dir, "tea.mjs");
      const methodologyFile = String(tea.methodology);
      const one = testService({ stateDir: f.stateDir, sourcesModule, methodologyFile });
      cleanups.push(() => one.stop());
      await expect(one.start()).rejects.toThrow(lost);
      expect(readdirSync(f.stateDir, { recursive: true }).sort()).toEqual(before);
      expect(existsSync(volume)).toBe(mountPoint);

      // The others go on without it, and it is still known after that.
      f.feeds = { coffee };
      await f.start();
      await f.stop();
      f.feeds = { coffee, tea };
      await expect(f.start()).rejects.toThrow(lost);
      if (mountPoint) rmSync(volume, { recursive: true });
      renameSync(join(f.dir, "away"), volume);
      f.feeds = { coffee, tea: { ...tea, state_dir: volume } };
      expect((await (await f.start()).sweep("tea"))?.snapshots).toEqual([]);
    }
  });

  it("starts from a restored copy, an emptied store or without its record", async () => {
    const f = feeds();
    await (await f.start()).sweep("tea");
    await f.stop();
    const { coffee = {}, tea = {} } = f.feeds;
    const usual = join(f.stateDir, "feeds/tea");
    renameSync(usual, join(f.dir, "copy"));
    await expect(f.start()).rejects.toThrow(`feed tea: its state was in ${usual}`);
    f.feeds = { coffee, tea: { ...tea, state_dir: join(f.dir, "copy") } };
    expect((await (await f.start()).sweep("tea"))?.snapshots).toEqual([]);
    await f.stop();
    // A new log starts so: service.json stays, the store and the archive go.
    for (const name of ["store", "archive"]) rmSync(join(f.dir, "copy", name), { recursive: true });
    await f.start();
    await f.stop();
    // And so without anything of the old one.
    rmSync(join(f.dir, "copy"), { recursive: true });
    const file = join(f.stateDir, "service-feeds.json");
    const record = JSON.parse(readFileSync(file, "utf8"));
    record.feeds = record.feeds.filter((x: { feed_id: string }) => x.feed_id !== "tea");
    writeFileSync(file, JSON.stringify(record));
    f.feeds = { coffee, tea };
    await f.start();
    expect(existsSync(join(usual, "service.json"))).toBe(true);
  });

  it("is told by the record in the directory it is given too", async () => {
    const root = emptyDir();
    const old = join(root, "old");
    await writeFeedDirs(nodeFiles, old, new Map([["tea", join(root, "volume")]]));
    expect(() => dirsOf(join(root, "new"), { tea: old })).toThrow(
      `feed tea: its state was in ${join(root, "volume")}`,
    );
  });

  it("is told by the record in the directory of another feed of the start", async () => {
    // A coffee service that got tea beside it; then CADF_STATE_DIR moves one level up.
    for (const own of [true, false])
      for (const mountPoint of [true, false]) {
        const f = feeds();
        const { coffee = {}, tea = {} } = f.feeds;
        const top = f.stateDir;
        const old = join(top, "coffee");
        const place = own ? join(f.dir, "volume") : join(old, "feeds/tea");
        f.env.CADF_STATE_DIR = old;
        f.feeds = {
          coffee: { ...coffee, state_dir: "." },
          tea: own ? { ...tea, state_dir: place } : tea,
        };
        await (await f.start()).sweep("tea");
        await f.stop();

        f.env.CADF_STATE_DIR = top;
        const moved = { ...coffee, state_dir: "coffee" };
        const usual = join(top, "feeds/tea");
        const refused = async (error: string) => {
          for (const listed of [
            { coffee: moved, tea },
            { tea, coffee: moved },
          ]) {
            f.feeds = listed;
            await expect(f.start()).rejects.toThrow(error);
          }
          expect(existsSync(usual)).toBe(false);
        };
        await refused(`feed tea: its state is in ${place}, and ${usual} holds none`);
        unmount(place, join(f.dir, "away"), mountPoint);
        const gone = `feed tea: its state was in ${place}, and `;
        await refused(gone);
        await refused(`remove its entry from ${join(old, "service-feeds.json")}`);
        f.feeds = { coffee: moved, tea: { ...tea, state_dir: place } };
        await expect(f.start()).rejects.toThrow(`${gone}nothing of it is there now`);

        // A start without tea takes the record over, so a later one without coffee has it too.
        f.feeds = { coffee: moved };
        await f.start();
        await f.stop();
        f.feeds = { tea };
        await expect(f.start()).rejects.toThrow(gone);
        if (mountPoint) rmSync(place, { recursive: true });
        renameSync(join(f.dir, "away"), place);
        f.feeds = { coffee: moved, tea: { ...tea, state_dir: place } };
        expect((await (await f.start()).sweep("tea"))?.snapshots).toEqual([]);
        await f.stop();
      }
  });

  it("does not start on a store without service.json while its state is elsewhere", async () => {
    const root = emptyDir();
    const coffee = join(root, "coffee");
    const kept = join(root, "kept");
    const old = join(root, "old");
    keep(kept, "tea", "index.json");
    keep(old, null, "store.json");
    await writeFeedDirs(nodeFiles, coffee, new Map([["tea", kept]]));
    expect(() => dirsOf(root, { coffee, tea: old })).toThrow(`feed tea: its state is in ${kept}`);
    rmSync(join(coffee, "service-feeds.json"));
    await writeFeedDirs(nodeFiles, old, new Map([["tea", kept]]));
    expect(() => dirsOf(root, { coffee, tea: old })).toThrow(`feed tea: its state is in ${kept}`);
  });

  it("is not a feed whose first start failed", async () => {
    const f = feeds();
    const taken = await new Promise<Server>((done) => {
      const server = createServer().listen(0, "127.0.0.1", () => done(server));
    });
    cleanups.push(() => new Promise<void>((done) => taken.close(() => done())));
    f.env.CADF_PORT = String((taken.address() as AddressInfo).port);
    for (let i = 0; i < 2; i++) await expect(f.start()).rejects.toThrow(/EADDRINUSE/);
    expect(existsSync(join(f.stateDir, "feeds/tea/store"))).toBe(true);
    f.env.CADF_PORT = "0";
    await f.start();
  });
});

describe("the CADF_STATE_DIR of an earlier service of several feeds", () => {
  it("is still of the feed that was kept in it when service.json is lost", async () => {
    const f = feeds();
    f.feeds = { tea: { ...f.feeds.tea, state_dir: "." } };
    await (await f.start()).sweep("tea");
    await f.stop();
    const old = f.stateDir;
    rmSync(join(old, "service.json"));
    const holds = `${old} holds the state of feed tea`;
    expect(() => assertFeedIsAt(nodeFiles, old, "coffee")).toThrow(holds);
    const other = join(f.dir, "new-state");
    expect(() => dirsOf(other, { coffee: old })).toThrow(holds);
    // The feed itself goes on, also as the only one.
    expect(() => assertFeedIsAt(nodeFiles, old, "tea")).not.toThrow();
    expect(dirsOf(other, { tea: old })).toEqual({ tea: old });
    expect(dirsOf(old, { tea: undefined })).toEqual({ tea: old });
  });

  it("is no feed's directory when it says that the feed is in another", async () => {
    const f = feeds();
    await (await f.start()).sweep("tea");
    await f.stop();
    const old = f.stateDir;
    f.env.CADF_STATE_DIR = join(f.dir, "new-state");
    const tea = f.feeds.tea ?? {};
    f.feeds = { tea: { ...tea, state_dir: old } };
    const usual = join(old, "feeds/tea");
    await expect(f.start()).rejects.toThrow(
      `feed tea: its state is in ${usual}, and ${old} holds none. Set state_dir to the first`,
    );
    expect(existsSync(f.env.CADF_STATE_DIR)).toBe(false);
    f.feeds = { tea: { ...tea, state_dir: usual } };
    expect((await (await f.start()).sweep("tea"))?.snapshots).toEqual([]);
  });
});

describe("a directory inside another feed's", () => {
  it("is refused where the other feed keeps files, and nowhere else", async () => {
    // What a service writes, so that a new directory of it is refused too.
    const one = testService();
    cleanups.push(() => one.stop());
    await (await one.start()).sweep();
    const written = readdirSync(one.config.stateDir);
    expect(written).toContain("store");
    const root = emptyDir();
    const more = ["store/snapshots", "corrections.json", "freezes.json", "store.json"];
    for (const name of [...written, ...more])
      for (const wanted of [
        { coffee: ".", tea: name },
        { tea: name, coffee: "." },
        { coffee: "own", tea: `own/${name}/x` },
      ])
        expect(() => dirsOf(root, wanted), name).toThrow(
          /feed tea: \S+ is part of the state of feed coffee in /,
        );
    // A feed can have the name of a directory.
    expect(() => dirsOf(root, { coffee: "feeds", store: undefined })).toThrow(/feed store: /);
    for (const tea of [undefined, "tea", "stores", "own/tea"])
      expect(() => dirsOf(root, { coffee: ".", tea })).not.toThrow();
  });

  it("is refused through a link, and when the other feed is left out", async () => {
    const root = emptyDir();
    symlinkSync("own/store", join(root, "link"));
    const inside = /feed tea: \S+ is part of the state of feed coffee in \S+own(\.|$)/;
    expect(() => dirsOf(root, { coffee: "own", tea: "link/x" })).toThrow(inside);
    await writeFeedDirs(nodeFiles, root, new Map([["coffee", join(root, "own")]]));
    // Also when nothing of coffee is there: its volume may not be mounted.
    expect(() => dirsOf(root, { tea: "own/store/x" })).toThrow(inside);
    keep(join(root, "own"), "coffee", "index.json");
    expect(() => dirsOf(root, { tea: "own/store/x" })).toThrow(inside);
  });

  it("is refused when the other feed is left out and is the one inside", async () => {
    const root = emptyDir();
    const tea = join(root, "x/requests");
    await writeFeedDirs(nodeFiles, root, new Map([["tea", tea]]));
    keep(tea, "tea", "index.json");
    const inside = `feed tea: ${tea} is part of the state of feed coffee in ${join(root, "x")}`;
    expect(() => dirsOf(root, { coffee: "x" })).toThrow(inside);
    await writeFeedDirs(nodeFiles, join(root, "x"), new Map([["tea", tea]]));
    // It is there also when what it holds cannot be read.
    writeFileSync(join(tea, "service.json"), "");
    expect(() => dirsOf(root, { coffee: "x" })).toThrow(inside);
    expect(() => dirsOf(root, { coffee: "y" })).not.toThrow();
    // The record can be in the feed's own directory, when that was a CADF_STATE_DIR.
    expect(() => dirsOf(emptyDir(), { coffee: join(root, "x") })).toThrow(inside);
  });

  it("is refused to a service of one feed too, before it writes anything", async () => {
    const one = testService();
    cleanups.push(() => one.stop());
    const root = one.config.stateDir;
    const tea = join(root, "requests");
    keep(tea, "tea", "index.json");
    await writeFeedDirs(nodeFiles, root, new Map([["tea", tea]]));
    const before = readdirSync(root).sort();
    await expect(one.start()).rejects.toThrow(
      `feed tea: ${tea} is part of the state of feed coffee in ${root}`,
    );
    expect(readdirSync(root).sort()).toEqual(before);
    // Where the service keeps nothing, another feed's directory is in nobody's way.
    renameSync(tea, join(root, "tea"));
    await writeFeedDirs(nodeFiles, root, new Map([["tea", join(root, "tea")]]));
    await (await one.start()).sweep();
    expect(readdirSync(join(root, "tea")).sort()).toEqual(["service.json", "store"]);
  });

  it("is refused for CADF_STATE_DIR itself", async () => {
    const f = feeds();
    const { coffee = {}, tea = {} } = f.feeds;
    f.env.CADF_STATE_DIR = join(f.stateDir, "requests");
    const inside = `CADF_STATE_DIR: ${f.env.CADF_STATE_DIR} is part of the state of feed coffee in ${f.stateDir}`;
    f.feeds = { coffee: { ...coffee, state_dir: ".." }, tea: { ...tea, state_dir: "../tea" } };
    await expect(f.start()).rejects.toThrow(inside);
    expect(existsSync(f.stateDir)).toBe(false);
    // Nor can a feed have the place of the one file the service writes there.
    const root = emptyDir();
    // or of one that a start reads there, though no feed is in CADF_STATE_DIR itself.
    for (const file of ["service-feeds.json", "service.json", "store.json", "store/index.json"])
      for (const tea of [file, `${file}/x`])
        expect(() => dirsOf(root, { coffee: undefined, tea }), tea).toThrow(
          /feed tea: \S+ is part of the state of CADF_STATE_DIR in /,
        );
    expect(readdirSync(root)).toEqual([]);
    // Beside what the feed keeps it can be.
    expect(() => dirsOf(join(root, "own"), { coffee: ".." })).not.toThrow();
  });

  it("is not what two feeds have whose archives or methodologies are links to one place", () => {
    const root = emptyDir();
    for (const part of ["archive", "methodologies"]) {
      mkdirSync(join(root, "shared", part), { recursive: true });
      for (const feed of ["coffee", "tea"]) {
        mkdirSync(join(root, feed), { recursive: true });
        symlinkSync(join(root, "shared", part), join(root, feed, part), "dir");
      }
    }
    expect(() => dirsOf(root, { coffee: "coffee", tea: "tea" })).not.toThrow();
  });
});

describe("a part of a state directory that is a link", () => {
  /** `coffee/<one>` and `tea/<two>` in a new directory, as links to these paths in it. */
  const linked = (one: string, to: string, two: string, at: string): string => {
    const root = emptyDir();
    for (const [feed, part, target] of [
      ["coffee", one, to],
      ["tea", two, at],
    ] as const) {
      mkdirSync(join(root, feed), { recursive: true });
      symlinkSync(join(root, target), join(root, feed, part), "dir");
    }
    return root;
  };
  const both = { coffee: "coffee", tea: "tea" };
  const clash = /feed (coffee|tea): \S+ is part of the state of feed (tea|coffee) in /;

  it("is refused where two feeds would have one store, request queue or state file", async () => {
    const files = ["service.json", "freezes.json", "corrections.json", "service-feeds.json"];
    for (const part of ["store", "requests", "keys", "store.json", ...files]) {
      const root = linked(part, "shared", part, "shared");
      expect(() => dirsOf(root, both), part).toThrow(clash);
      if (part.endsWith(".json")) continue;
      // Also when it is there, and when the other feed is left out.
      mkdirSync(join(root, "shared"));
      expect(() => dirsOf(root, both), part).toThrow(clash);
      await writeFeedDirs(nodeFiles, root, new Map([["coffee", join(root, "coffee")]]));
      expect(() => dirsOf(root, { tea: "tea" }), part).toThrow(clash);
    }
  });

  it("is refused where a part that feeds may share is inside the other's, or is another part of it", () => {
    for (const [one, to, two, at] of [
      ["archive", "a", "archive", "a/coffee%2Fmethodology%2Fcoffee-0.1.json"],
      ["archive", "a/x", "archive", "a"],
      ["methodologies", "a/x", "archive", "a"],
      ["methodologies", "a", "archive", "a"],
    ] as const)
      expect(() => dirsOf(linked(one, to, two, at), both), `${one} ${two}`).toThrow(clash);
  });

  it("is refused where what one feed keeps to itself is in a part of the other", () => {
    for (const [one, to, two, at] of [
      ["requests", "tea/requests", "keys", "keys"],
      ["store", "shared", "store", "shared/x"],
      ["requests", "shared/x", "archive", "shared"],
      ["archive", "shared/x", "store", "shared"],
      ["keys", "shared", "requests", "shared"],
    ] as const)
      expect(() => dirsOf(linked(one, to, two, at), both), `${one} ${two}`).toThrow(clash);
    // The error names the link that is in the way.
    const root = linked("archive", "big", "store", "big/tea");
    expect(() => dirsOf(root, both)).toThrow(`feed tea: ${join(root, "tea/store")} is part of`);
    // Beside each other they can be, on one volume.
    expect(() => dirsOf(linked("store", "v/a", "store", "v/b"), both)).not.toThrow();
  });
});

describe("two spellings of one name", () => {
  const one = /feeds coffee and tea have one state directory/;
  const spellings = [
    ["data", "DATA"],
    ["caf\u00e9", "cafe\u0301"],
    ["CAF\u00c9/x", "cafe\u0301/X"],
    // Windows leaves these off.
    ["data", "data."],
    ["data/x", "Data. ./x"],
    ["\u03bf\u03b4\u03bf\u03c2", "\u039f\u0394\u039f\u03a3"],
  ] as const;

  it("are one directory while neither is there", () => {
    const root = emptyDir();
    for (const [coffee, tea] of spellings)
      expect(() => dirsOf(root, { coffee, tea }), coffee).toThrow(one);
    expect(() => dirsOf(root, { coffee: "own", tea: "OWN/Requests/x" })).toThrow(
      /feed tea: \S+ is part of the state of feed coffee in /,
    );
    expect(() => dirsOf(root, { tea: "Service.JSON" })).toThrow(/state of CADF_STATE_DIR in /);
    expect(() => dirsOf(root, { coffee: "data", tea: "data2" })).not.toThrow();
  });

  it("are what the volume makes of them once they are there", () => {
    for (const [coffee, tea] of spellings) {
      const root = emptyDir();
      mkdirSync(join(root, coffee), { recursive: true });
      // One that is there tells: a volume that takes both for one finds the other too.
      const same = existsSync(join(root, tea));
      const start = () => dirsOf(root, { coffee, tea });
      if (same) expect(start, coffee).toThrow(one);
      else {
        expect(start, coffee).not.toThrow();
        mkdirSync(join(root, tea), { recursive: true });
        expect(start, coffee).not.toThrow();
      }
    }
  });
});

describe("startFeeds with a configuration of the host's own", () => {
  it("refuses directories that clash before it writes anything", async () => {
    const f = feeds();
    f.set("feeds.json", JSON.stringify({ feeds: f.feeds }));
    const parts = () => ({ ledger: f.ledger });
    const read = feedsConfigFromEnv(f.env, parts);
    const start = (dirs: Record<string, string>) => {
      const config: FeedsConfig = {
        stateDir: f.stateDir,
        feeds: new Map([...read.feeds].map(([id, c]) => [id, { ...c, stateDir: dirs[id] ?? "" }])),
      };
      const { env, log, clock } = f;
      return startFeeds(config, { env, log, clock, parts, autoSweep: false });
    };
    const at = (name: string) => join(f.dir, name);
    await expect(start({ coffee: at("x"), tea: at("x") })).rejects.toThrow(
      /feeds coffee and tea have one state directory/,
    );
    expect(existsSync(at("x"))).toBe(false);
    keep(at("theirs"), "coffee", null);
    await expect(start({ coffee: at("x"), tea: at("theirs") })).rejects.toThrow(
      /feed tea: .*theirs holds the state of feed coffee/,
    );
    expect(existsSync(at("x"))).toBe(false);
    expect(existsSync(f.stateDir)).toBe(false);
    // Its paths are from the working directory, as everywhere else, not from `stateDir`.
    const service = await start({ coffee: relative(process.cwd(), at("y")), tea: at("x") });
    cleanups.unshift(() => service.close());
    expect(existsSync(join(at("y"), "service.json"))).toBe(true);
  });
});
