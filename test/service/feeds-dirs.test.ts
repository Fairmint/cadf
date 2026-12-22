/** The state directories of several feeds: each feed has one of its own, and none starts empty while its state is elsewhere. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
    rmSync(join(root, "own"), { recursive: true });
    expect(dirsOf(root, { coffee: "own", tea: undefined })).toEqual({
      coffee: join(root, "own"),
      tea: join(root, "feeds/tea"),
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

  it("is forgotten where another feed is now", async () => {
    const root = emptyDir();
    const at = (feed: string) => new Map([[feed, join(root, "x")]]);
    await writeFeedDirs(nodeFiles, root, at("tea"));
    // Its state was moved away by hand.
    await writeFeedDirs(nodeFiles, root, at("coffee"));
    keep(join(root, "x"), null, "index.json");
    expect(dirsOf(root, { coffee: "x", tea: undefined }).tea).toBe(join(root, "feeds/tea"));
    // The same for a service of one feed, whose directory is `root` itself.
    await writeFeedDirs(nodeFiles, root, new Map([["coffee", join(root, "feeds/coffee")]]));
    keep(root, "coffee", "index.json");
    await writeFeedDirs(nodeFiles, root);
    expect(dirsOf(root, { coffee: undefined })).toEqual({ coffee: root });
    keep(join(root, "feeds/coffee"), "coffee", null);
    expect(() => dirsOf(root, { coffee: undefined })).toThrow(/both .* hold its state/);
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
    for (const name of [...written, "store/snapshots", "corrections.json", "freezes.json"])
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
    const inside = /feed tea: \S+ is part of the state of feed coffee in \S+own$/;
    expect(() => dirsOf(root, { coffee: "own", tea: "link/x" })).toThrow(inside);
    await writeFeedDirs(nodeFiles, root, new Map([["coffee", join(root, "own")]]));
    // Nothing of coffee is there, so nothing can be harmed.
    expect(() => dirsOf(root, { tea: "own/store/x" })).not.toThrow();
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
    // It is there also when what it holds cannot be read.
    writeFileSync(join(tea, "service.json"), "");
    expect(() => dirsOf(root, { coffee: "x" })).toThrow(inside);
    expect(() => dirsOf(root, { coffee: "y" })).not.toThrow();
    // The record can be in the feed's own directory, when that was a CADF_STATE_DIR.
    await writeFeedDirs(nodeFiles, join(root, "x"), new Map([["tea", tea]]));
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
    expect(() => dirsOf(root, { tea: "service-feeds.json" })).toThrow(
      /feed tea: \S+ is part of the state of CADF_STATE_DIR in /,
    );
    // Beside what the feed keeps it can be.
    expect(() => dirsOf(join(root, "own"), { coffee: ".." })).not.toThrow();
  });

  it("is not what two feeds have whose archives, keys or methodologies are links to one place", () => {
    const root = emptyDir();
    for (const part of ["archive", "keys", "methodologies"]) {
      mkdirSync(join(root, "shared", part), { recursive: true });
      for (const feed of ["coffee", "tea"]) {
        mkdirSync(join(root, feed), { recursive: true });
        symlinkSync(join(root, "shared", part), join(root, feed, part), "dir");
      }
    }
    expect(() => dirsOf(root, { coffee: "coffee", tea: "tea" })).not.toThrow();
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
