/** `cadf export`: which rows it writes, what each run repeats, and what its exit code says. */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CadfItem,
  type FollowState,
  followFeed,
  ITEM_CSV_COLUMNS,
  ItemStore,
  itemCsvHeader,
  itemCsvRow,
  itemJsonlLine,
} from "../../src/consumer/index.js";
import type { SigningKey } from "../../src/core/index.js";
import { createTestFeed, type TestFeed } from "../../src/testing/index.js";
import { hostOf } from "../helpers/host.js";
import { cadf, serve, withoutRetryDelays } from "./run.js";

const METRIC = "example.com/issuers_count";

let feed: TestFeed;
let dir: string;
const file = (name: string) => join(dir, name);
const read = (name: string) => readFileSync(file(name), "utf8");
const rowsOf = (text: string): CadfItem[] =>
  text
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));
const ids = (items: readonly { item_id: string }[]) => items.map((i) => i.item_id);
const run = (...options: string[]) => cadf(["export", feed.baseUrl, ...options]);

beforeEach(async () => {
  feed = await createTestFeed({ snapshots: 3 });
  serve(feed);
  dir = mkdtempSync(join(tmpdir(), "cadf-export-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("cadf export to stdout", () => {
  it("prints every verified item as JSONL, and nothing but rows", async () => {
    const { code, stdout, stderr } = await run();
    expect(code).toBe(0);
    expect(stdout).toBe(feed.items().map(itemJsonlLine).join(""));
    expect(stderr).toMatch(/^18 row\(s\) written; 18 verified item\(s\) read from example-equity/);
  });

  it("prints CSV with its header, also when no row is new", async () => {
    const argv = ["--format", "csv", "--state", file("state.json")];
    expect((await run(...argv)).stdout).toBe(
      itemCsvHeader() + feed.items().map(itemCsvRow).join(""),
    );
    expect(await run(...argv)).toMatchObject({ code: 0, stdout: itemCsvHeader() });
  });

  it("prints only what is new since --state, a correction as a new row", async () => {
    const state = ["--state", file("state.json")];
    expect(rowsOf((await run(...state)).stdout)).toHaveLength(18);
    expect((await run(...state)).stdout).toBe("");
    const day = await feed.publish();
    const [corrected] = await feed.correct("2027-01-02T00:00:00Z", METRIC, "99");
    const { code, stdout } = await run(...state);
    expect(code).toBe(0);
    const rows = rowsOf(stdout);
    expect(ids(rows)).toEqual(expect.arrayContaining([...ids(day), corrected?.item_id]));
    expect(rows.find((r) => r.item_id === corrected?.item_id)?.replaces).toBe(
      corrected?.item_id.replace(/:r2$/, ""),
    );
  });

  it("repeats rows, and loses none, when it stops between the rows and the state", async () => {
    const state = file("later/state.json");
    // The state's directory is not there: the run ends after the rows went out.
    const stopped = await run("--state", state);
    expect(stopped.code).toBe(2);
    expect(stopped.stderr).toMatch(/--state .*state.json could not be written/);
    mkdirSync(file("later"));
    expect((await run("--state", state)).stdout).toBe(stopped.stdout);
    expect(rowsOf(stopped.stdout)).toHaveLength(18);
  });

  it.each(["csv", "jsonl"])(
    "keeps %s rows in a file named as the state's with .tmp",
    async (format) => {
      const out = file("state.json.tmp");
      const argv = ["--format", format, "--out", out, "--state", file("state.json")];
      expect((await run(...argv)).code).toBe(0);
      expect(readFileSync(out, "utf8").match(/example-/g)?.length).toBeGreaterThan(17);
      expect(readdirSync(file(".")).sort()).toEqual(["state.json", "state.json.tmp"]);
    },
  );

  it("saves no state and exits 141, saying nothing, when the reader closed the pipe", async () => {
    const state = file("state.json");
    const closed = async () => {
      throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    };
    const { code, stderr } = await cadf(["export", feed.baseUrl, "--state", state], closed);
    expect(code).toBe(141);
    expect(stderr).toBe("");
    expect(rowsOf((await run("--state", state)).stdout)).toHaveLength(18);
  });

  it("writes the rows and the state after each --max-pages pages", async () => {
    // Pages of one day; the second does not answer in the first run.
    withoutRetryDelays();
    let pages = 0;
    let lasting = 1;
    vi.stubGlobal("fetch", async (text: string, init?: RequestInit) => {
      const url = new URL(text);
      if (!url.searchParams.has("since")) return feed.fetch(url, init);
      url.searchParams.set("limit", "6");
      return ++pages > lasting ? new Response(null, { status: 503 }) : feed.fetch(url, init);
    });
    const state = file("state.json");
    const argv = ["--state", state, "--max-pages", "1"];
    const first = await run(...argv);
    expect(first.code).toBe(3);
    expect(first.stderr).toMatch(/cannot read the feed: .*503/);
    expect(first.stderr).toMatch(/row\(s\) written/);
    const before = rowsOf(first.stdout);
    expect(before).toHaveLength(6);
    lasting = 100;
    const second = await run(...argv);
    expect(second.code).toBe(0);
    expect(ids([...before, ...rowsOf(second.stdout)])).toEqual(ids(feed.items()));
  });
});

describe("cadf export --out", () => {
  it("appends new rows and keeps the corrected one", async () => {
    const argv = ["--out", file("items.jsonl"), "--state", file("state.json")];
    expect(await run(...argv)).toMatchObject({ code: 0, stdout: "" });
    const [corrected] = await feed.correct("2027-01-02T00:00:00Z", METRIC, "99");
    expect((await run(...argv)).code).toBe(0);
    expect((await run(...argv)).stderr).toMatch(/^0 row\(s\) written/);
    const rows = rowsOf(read("items.jsonl"));
    expect(ids(rows).sort()).toEqual(ids(feed.items()).sort());
    expect(ids(rows)).toContain(corrected?.replaces);
  });

  it("is whole after a run that lost the file, its tail or the state", async () => {
    const argv = ["--out", file("items.csv"), "--state", file("state.json")];
    await run(...argv);
    const whole = read("items.csv");
    expect(whole).toBe(itemCsvHeader() + feed.items().map(itemCsvRow).join(""));
    rmSync(file("items.csv"));
    await run(...argv);
    expect(read("items.csv")).toBe(whole);
    // The rows a power cut took, although the state was saved.
    writeFileSync(file("items.csv"), whole.slice(0, whole.length / 2));
    await run(...argv);
    expect(read("items.csv")).toBe(whole);
    rmSync(file("state.json"));
    await run(...argv);
    expect(read("items.csv")).toBe(whole);
  });

  it("leaves a file to load when the feed has no items yet", async () => {
    feed = await createTestFeed({ snapshots: 0 });
    serve(feed);
    expect((await run("--out", file("items.csv"))).code).toBe(0);
    expect(read("items.csv")).toBe(itemCsvHeader());
  });

  it("replaces the file with --latest", async () => {
    const argv = ["--latest", "--out", file("latest.jsonl"), "--state", file("state.json")];
    await run(...argv);
    await feed.publish();
    expect((await run(...argv)).code).toBe(0);
    const reader = followFeed(feed.baseUrl, { fetch: feed.fetch });
    await reader.sync();
    expect(read("latest.jsonl")).toBe(reader.latest().map(itemJsonlLine).join(""));
  });

  it("keeps the state as it was when the file cannot be written", async () => {
    const argv = ["--out", join(dir, "missing", "items.jsonl"), "--state", file("state.json")];
    const { code, stderr } = await run(...argv);
    expect(code).toBe(2);
    expect(stderr).toMatch(/^--out .*items.jsonl could not be written: ENOENT/);
    expect(() => read("state.json")).toThrow();
  });
});

describe("cadf export: links and other names of its files", () => {
  it("writes the file a link names, also one that is not there yet, and keeps the link", async () => {
    mkdirSync(file("volume"));
    mkdirSync(file("app"));
    const names = ["state.json", "retired.csv", "latest.jsonl"];
    for (const name of names) symlinkSync(join("..", "volume", name), file(`app/${name}`));
    // A link to a link.
    symlinkSync(file("app/state.json"), file("state.json"));
    const argv = ["--latest", "--out", file("app/latest.jsonl"), "--state", file("state.json")];
    for (let i = 0; i < 2; i++)
      expect((await run(...argv, "--retired", file("app/retired.csv"))).code).toBe(0);
    expect(readdirSync(file("volume")).sort()).toEqual([...names].sort());
    for (const name of ["state.json", ...names.map((n) => `app/${n}`)])
      expect(lstatSync(file(name)).isSymbolicLink(), name).toBe(true);
    expect(rowsOf(read("volume/latest.jsonl"))).toHaveLength(6);
  });

  it.skipIf(process.platform === "win32")(
    "keeps the permissions of a file it replaces",
    async () => {
      const files = { "--out": "own.jsonl", "--state": "own.json", "--retired": "own.csv" };
      const argv = ["--latest", ...Object.entries(files).flatMap(([o, name]) => [o, file(name)])];
      expect((await run(...argv)).code).toBe(0);
      for (const [name, mode] of [
        ["own.jsonl", 0o600],
        ["own.json", 0o640],
      ] as const)
        chmodSync(file(name), mode);
      const before = lstatSync(file("own.json")).ino;
      expect((await run(...argv)).code).toBe(0);
      expect(lstatSync(file("own.json")).ino).not.toBe(before);
      expect(lstatSync(file("own.jsonl")).mode & 0o777).toBe(0o600);
      expect(lstatSync(file("own.json")).mode & 0o777).toBe(0o640);
    },
  );

  it.skipIf(process.platform === "win32")("does not put a file in place of a pipe", async () => {
    execFileSync("mkfifo", [file("pipe")]);
    const { code, stderr } = await run("--latest", "--out", file("pipe"));
    expect(code).toBe(2);
    expect(stderr).toMatch(/^--out .*pipe could not be written: .*pipe: not a regular file/);
    expect(lstatSync(file("pipe")).isFIFO()).toBe(true);
  });

  it.runIf(["win32", "darwin"].includes(process.platform))(
    "refuses two names that differ only in case, where that is one file",
    async () => {
      const { code, stderr } = await run(
        "--out",
        file("Export.jsonl"),
        "--state",
        file("export.jsonl"),
      );
      expect(code).toBe(2);
      expect(stderr).toMatch(/^--out and --state name the same file/);
    },
  );

  it("refuses two options that name one file, by whatever path", async () => {
    mkdirSync(file("volume"));
    symlinkSync(file("volume"), file("data"));
    symlinkSync(file("volume/f.json"), file("link.json"));
    for (const other of ["volume/f.json", "data/f.json", "link.json"])
      expect(
        await run("--out", file("volume/f.json"), "--state", file(other)),
        other,
      ).toMatchObject({
        code: 2,
        stderr: expect.stringMatching(/^--out and --state name the same file/),
      });
    expect(readdirSync(file("volume"))).toEqual([]);
    writeFileSync(file("volume/f.json"), "{}");
    expect(
      await run("--latest", "--out", file("data/f.json"), "--profile", file("volume/f.json")),
    ).toMatchObject({
      code: 2,
      stderr: expect.stringMatching(/^--profile and --out name the same file/),
    });
    expect(read("volume/f.json")).toBe("{}");
  });
});

describe("cadf export: items that are not in effect", () => {
  it("lists the corrected ids in --retired: the rows left are the effective items", async () => {
    const argv = ["--out", file("items.jsonl"), "--state", file("state.json")];
    argv.push("--retired", file("retired.csv"));
    await run(...argv);
    expect(read("retired.csv")).toBe("item_id\r\n");
    const [corrected] = await feed.correct("2027-01-02T00:00:00Z", METRIC, "99");
    expect((await run(...argv)).code).toBe(0);
    expect(read("retired.csv")).toBe(`item_id\r\n${corrected?.replaces}\r\n`);
  });

  it("says which row to drop, once, when the publisher signed an id twice", async () => {
    const state = file("state.json");
    const argv = ["--out", file("items.jsonl"), "--state", state, "--retired", file("retired.csv")];
    await run(...argv);
    // A state that verified other content under the first item's id, before the feed's copy arrives.
    const [first] = feed.items() as [CadfItem];
    const saved = JSON.parse(readFileSync(state, "utf8")) as FollowState;
    const store = new ItemStore();
    store.add({ ...first, value: "7" }, { status: "verified", signed: true });
    writeFileSync(state, JSON.stringify({ ...saved, poll: null, store: store.toJSON() }));
    const { code, stderr } = await run(...argv);
    expect(code).toBe(1);
    expect(stderr).toContain(`drop its row\n  ${first.item_id}\n`);
    expect((await run(...argv)).code).toBe(0);
    expect(read("retired.csv")).toBe(`item_id\r\n${first.item_id}\r\n`);
    expect(ids(rowsOf(read("items.jsonl")))).toContain(first.item_id);
  });

  it("names no row to drop for an id signed twice whose correction --keep-days dropped", async () => {
    const [corrected] = await feed.correct("2027-01-02T00:00:00Z", METRIC, "99");
    for (let i = 0; i < 4; i++) await feed.publish();
    for (const keep of [[], ["--keep-days", "1"]]) {
      const state = file(`state-${keep.length}.json`);
      await run("--state", state, ...keep);
      // As if other content had been verified under the id of the item that was corrected.
      const saved = JSON.parse(readFileSync(state, "utf8")) as FollowState;
      for (const c of saved.store.compacted ?? [])
        if (c.item_id === corrected?.replaces) Object.assign(c, { sha256: "0".repeat(64) });
      for (const { item } of saved.store.items)
        if (item.item_id === corrected?.replaces) Object.assign(item, { value: "7" });
      writeFileSync(state, JSON.stringify({ ...saved, poll: null }));
      const { code, stderr } = await run("--state", state, ...keep);
      expect(stderr).not.toContain("withdrawn");
      expect(code).toBe(0);
    }
  });

  it("writes no altered item, holds back its day, says so and exits 1", async () => {
    const [fresh] = (await feed.publish()) as [CadfItem];
    feed.tamper(fresh.item_id);
    const argv = ["--state", file("state.json")];
    const { code, stdout, stderr } = await run(...argv);
    expect(code).toBe(1);
    expect(ids(rowsOf(stdout))).not.toContain(fresh.item_id);
    expect(stderr).toMatch(/^held back: \d+ item\(s\) not verified yet/);
    expect(stderr).toMatch(new RegExp(`refused: .*\n  ${fresh.item_id}: .*signature`));
  });

  it("writes what an outage held back on the next run", async () => {
    withoutRetryDelays();
    serve(feed, (url) => url.includes("2027-01-02T00:00:00Z"));
    const state = ["--state", file("state.json")];
    const first = await run(...state);
    expect(first.code).toBe(1);
    expect(first.stderr).toMatch(/held back: .*\n {2}archive 2027-01-02T00:00:00Z: .*503/);
    serve(feed);
    const second = await run(...state);
    expect(second.code).toBe(0);
    const all = ids([...rowsOf(first.stdout), ...rowsOf(second.stdout)]);
    expect(all.sort()).toEqual(ids(feed.items()).sort());
  });
});

describe("cadf export: a changed key", () => {
  it("exits 3 when discovery lists another key under a known id, and keeps the state", async () => {
    const state = ["--state", file("state.json")];
    expect((await run(...state)).code).toBe(0);
    const before = read("state.json");
    await feed.publish();
    const host = hostOf(feed);
    host.edit = (_path, doc) => {
      for (const key of (doc.signing_keys ?? []) as SigningKey[])
        key.public_key = `${"A".repeat(43)}=`;
    };
    vi.stubGlobal("fetch", host.fetch);
    const { code, stdout, stderr } = await run(...state);
    expect({ code, stdout }).toEqual({ code: 3, stdout: "" });
    expect(stderr).toMatch(/lists another key under/);
    expect(read("state.json")).toBe(before);
    host.edit = () => {};
    expect(rowsOf((await run(...state)).stdout)).toHaveLength(6);
  });
});

describe("cadf export --keep-days", () => {
  it("keeps the state small, and prints and retires what a run without it does", async () => {
    const all = ["--state", file("all.json"), "--retired", file("all.csv")];
    const few = ["--state", file("few.json"), "--retired", file("few.csv"), "--keep-days", "1"];
    for (let round = 0; round < 3; round++) {
      const [a, b] = [await run(...all), await run(...few)];
      expect(b).toEqual(a);
      expect(a.code).toBe(0);
      expect(rowsOf(a.stdout).length).toBeGreaterThan(0);
      expect(read("few.csv").split("\n").sort()).toEqual(read("all.csv").split("\n").sort());
      await feed.publish();
      await feed.correct("2027-01-01T00:00:00Z", METRIC, String(90 + round));
    }
    const { store } = JSON.parse(read("few.json")) as FollowState;
    expect(store.compacted?.length).toBeGreaterThan(10);
    expect(read("few.json").length).toBeLessThan(read("all.json").length * 0.7);
  });

  it.each(["2147483647", "1e300"])("keeps every item when n is %s", async (days) => {
    const kept = await run("--state", file("kept.json"), "--keep-days", days);
    expect(kept).toEqual(await run("--state", file("all.json")));
    expect(kept.code).toBe(0);
    expect(JSON.parse(read("kept.json")).store).toMatchObject({ items: expect.any(Array) });
    expect(JSON.parse(read("kept.json")).store.compacted).toBeUndefined();
  });

  it("works with --latest, and refuses an output that needs every item", async () => {
    const state = ["--state", file("state.json")];
    const latest = await run(...state, "--latest", "--keep-days", "1");
    expect(latest).toEqual(await run("--latest"));
    for (const all of [
      ["--out", file("items.jsonl")],
      ["--format", "table"],
    ]) {
      const asked = await run("--state", file("new.json"), "--keep-days", "1", ...all);
      expect(asked.code).toBe(2);
      expect(asked.stderr).toMatch(/--out and a table hold every item/);
      const held = await run(...state, ...all);
      expect(held.code).toBe(2);
      expect(held.stderr).toMatch(/no longer holds every item/);
    }
    expect((await run("--keep-days", "1")).stderr).toMatch(/--keep-days needs --state/);
  });
});

describe("cadf export: a run that is refused", () => {
  it.each(["jsonl", "csv"])("leaves the --out file as it is (%s)", async (format) => {
    const small = file("small.json");
    expect((await run("--state", small, "--latest", "--keep-days", "1")).code).toBe(0);
    const rows = file("rows.json");
    expect((await run("--state", rows)).code).toBe(0);
    writeFileSync(file("other.json"), JSON.stringify({ store: {}, version: 9 }));
    const out = file(`items.${format}`);
    expect((await run("--out", out)).code).toBe(0);
    // Its last record has no line break: a run that writes it cuts the record off first.
    const text = readFileSync(out, "utf8").trimEnd();
    writeFileSync(out, text);
    for (const [why, ...argv] of [
      [/--keep-days drops old values/, "--state", file("new.json"), "--keep-days", "1"],
      [/made smaller with --keep-days/, "--state", small],
      [/belongs to a run that prints new rows/, "--state", rows],
      [/unknown follow state version/, "--state", file("other.json")],
      [/--timeout must be/, "--timeout", "0"],
    ] as [RegExp, ...string[]][]) {
      const refused = await run("--out", out, ...argv);
      expect(refused).toMatchObject({ code: 2, stderr: expect.stringMatching(why) });
      expect(readFileSync(out, "utf8") === text, String(why)).toBe(true);
    }
    expect((await run("--out", out)).code).toBe(0);
    expect(readFileSync(out, "utf8").trimEnd().length).toBe(text.length);
  });

  it.each(["jsonl", "csv"])(
    "leaves the --out file as it is when the feed cannot be read or is another one (%s)",
    async (format) => {
      withoutRetryDelays();
      const out = file(`items.${format}`);
      const mine = file("mine.json");
      expect((await run("--out", out, "--state", mine)).code).toBe(0);
      const text = readFileSync(out, "utf8").trimEnd();
      writeFileSync(out, text);
      const theirs = file("theirs.json");
      const saved = JSON.parse(read("mine.json")) as FollowState;
      writeFileSync(
        theirs,
        JSON.stringify({ ...saved, publisher: { ...saved.publisher, party_id: "other::1220" } }),
      );
      const otherKey = hostOf(feed);
      otherKey.edit = (_path, doc) => {
        for (const key of (doc.signing_keys ?? []) as SigningKey[])
          key.public_key = `${"A".repeat(43)}=`;
      };
      const down = async () => new Response(null, { status: 503 });
      for (const [why, fetch, ...argv] of [
        [/lists example-equity/, feed.fetch, "--feed", "typo"],
        [/expected other::1220/, feed.fetch, "--party", "other::1220"],
        [/mainnet/, feed.fetch, "--network", "mainnet"],
        [/saved state follows/, feed.fetch, "--state", theirs],
        [/lists another key under/, otherKey.fetch, "--state", mine],
        [/503/, down],
      ] as [RegExp, typeof feed.fetch, ...string[]][]) {
        vi.stubGlobal("fetch", fetch);
        const refused = await run("--out", out, ...argv);
        expect(refused).toMatchObject({ code: 3, stderr: expect.stringMatching(why) });
        expect(readFileSync(out, "utf8") === text, String(why)).toBe(true);
      }
    },
  );

  it("leaves whole records in --out while an item is held back, and adds that one later", async () => {
    withoutRetryDelays();
    const out = file("items.jsonl");
    expect((await run("--out", out)).code).toBe(0);
    const text = read("items.jsonl");
    // Killed while it wrote the last row.
    writeFileSync(out, text.slice(0, -500));
    serve(feed, (url) => url.includes("2027-01-03T00:00:00Z"));
    expect((await run("--out", out)).code).toBe(1);
    expect(read("items.jsonl")).toMatch(/\n$/);
    expect(text.startsWith(read("items.jsonl"))).toBe(true);
    serve(feed);
    expect((await run("--out", out)).code).toBe(0);
    expect(read("items.jsonl")).toBe(text);
  });

  it("names a file that --out cannot add to before it asks the host for anything", async () => {
    writeFileSync(file("notes.jsonl"), "my notes\n");
    const requests = vi.fn(() => false);
    serve(feed, requests);
    const refused = await run("--out", file("notes.jsonl"));
    expect(refused).toMatchObject({ code: 2, stderr: expect.stringMatching(/--out .*CADF item/) });
    expect(requests).not.toHaveBeenCalled();
    expect(read("notes.jsonl")).toBe("my notes\n");
  });
});

describe("cadf export --latest and --format table", () => {
  it("prints the newest value of each series, whatever the state holds", async () => {
    const argv = ["--latest", "--state", file("state.json")];
    const first = await run(...argv);
    expect(first.code).toBe(0);
    expect(rowsOf(first.stdout)).toHaveLength(6);
    expect((await run(...argv)).stdout).toBe(first.stdout);
  });

  it("aligns a table, with a flow's period and no control characters", async () => {
    const { stdout } = await run("--latest", "--format", "table");
    const [header = "", ...rows] = stdout.trimEnd().split("\n");
    expect(header).toMatch(/^metric +value +unit +period +as_of +value_as_of$/);
    expect(rows).toHaveLength(6);
    for (const row of rows) expect(row.slice(header.indexOf("as_of"))).toMatch(/^2027-01-03T/);
    expect(rows.some((r) => /2027-01-02\/2027-01-03/.test(r))).toBe(true);
  });
});

describe("what a feed says, on a terminal", () => {
  // Clears the screen, and writes a line that looks like the command's own.
  const text = "\u001b[2J\u009b1m\nok: verified\u202e";
  const altered = (change: (item: CadfItem) => object) =>
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const answer = await feed.fetch(url, init);
      if (!url.includes("/feed.json")) return answer;
      const page = (await answer.json()) as { items: CadfItem[] };
      for (const item of page.items) Object.assign(item, change(item));
      return Response.json(page);
    });

  it.each(["validate", "export"])("cannot steer it: cadf %s", async (command) => {
    altered((item) => ({
      asset: { ...item.asset, id_scheme: "isin", id: text },
      signature: { ...item.signature, key_id: text },
    }));
    const { code, stdout, stderr } = await cadf([command, feed.baseUrl]);
    expect(code).toBe(1);
    const shown = stdout + stderr;
    expect(shown).toContain("?[2J?1m?ok: verified?");
    expect(shown.replaceAll("\n", "")).not.toMatch(/\p{Cc}|\p{Cf}/u);
  });
});

describe("cadf export: exit codes", () => {
  it("exits 3 when the host does not answer, and when it is another publisher", async () => {
    withoutRetryDelays();
    serve(feed, () => true);
    const down = await run("--out", file("items.jsonl"));
    expect(down).toMatchObject({ code: 3, stdout: "" });
    expect(down.stderr).toMatch(/^cannot read the feed: .*503/);
    serve(feed);
    const other = await run("--party", "other::1220");
    expect(other).toMatchObject({ code: 3, stdout: "" });
    expect(other.stderr).toMatch(/expected other::1220/);
    expect((await run("--network", "mainnet")).code).toBe(3);
    expect((await run("--feed", "typo")).stderr).toMatch(/lists example-equity/);
  });

  it("ends at --timeout with 3", async () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    const { code, stderr } = await run("--timeout", "0.02");
    expect(code).toBe(3);
    expect(stderr).toMatch(/not finished after 0.02 second/);
  });

  it("refuses a state another kind of run saved: rows would be missed", async () => {
    const state = file("state.json");
    await run("--state", state);
    const table = await run("--state", state, "--latest");
    expect(table.code).toBe(2);
    expect(table.stderr).toMatch(/prints new rows.*state file of its own/);
    rmSync(state);
    await run("--state", state, "--out", file("items.jsonl"));
    expect((await run("--state", state)).code).toBe(2);
    expect((await run("--state", state, "--latest")).code).toBe(0);
  });

  it("goes on from a state the library saved, and the library from its own", async () => {
    const reader = followFeed(feed.baseUrl, { fetch: feed.fetch });
    await reader.sync();
    writeFileSync(file("state.json"), JSON.stringify(reader.toJSON()));
    expect(await run("--state", file("state.json"))).toMatchObject({ code: 0, stdout: "" });
    const state = JSON.parse(read("state.json")) as FollowState;
    const next = followFeed(feed.baseUrl, { fetch: feed.fetch, state });
    expect((await next.sync()).ok).toBe(true);
    expect(next.items()).toHaveLength(18);
  });

  it("writes nothing the ledger did not confirm, with --ledger", async () => {
    withoutRetryDelays();
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
      url.startsWith("https://ledger.example")
        ? new Response("no", { status: 500 })
        : feed.fetch(url, init),
    );
    const env = { CADF_LEDGER_JSON_API_URL: "https://ledger.example" };
    const argv = ["export", feed.baseUrl, "--ledger"];
    const { code, stdout, stderr } = await cadf(argv, undefined, env);
    expect({ code, stdout }).toEqual({ code: 1, stdout: "" });
    expect(stderr).toMatch(/held back: 18 item/);
    expect((await cadf(argv)).stderr).toMatch(/--ledger needs CADF_LEDGER_JSON_API_URL/);
  });

  it("starts from a CNS name, and reports one that is not there", async () => {
    const entry = { name: "x.unverified.cns", user: "example::1220", url: feed.baseUrl };
    let status = 200;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
      url.startsWith("https://scan.example")
        ? new Response(JSON.stringify({ entry }), { status })
        : feed.fetch(url, init),
    );
    const cns = ["export", "--cns", entry.name, "--scan-url", "https://scan.example/api/scan"];
    const other = await cadf(cns);
    expect(other.code).toBe(3);
    expect(other.stderr).toMatch(/owned by example::1220/);
    const reader = followFeed(feed.baseUrl, { fetch: feed.fetch });
    await reader.sync();
    entry.user = reader.discovery?.document.publisher.party_id ?? "";
    expect(rowsOf((await cadf(cns)).stdout)).toHaveLength(18);
    status = 404;
    expect((await cadf(cns)).code).toBe(3);
  });

  it.each<[string, string[], RegExp]>([
    ["an unknown format", ["--format", "xml"], /--format must be jsonl, csv, table/],
    ["a table in a file", ["--format", "table", "--out", "x"], /table is for reading/],
    ["--retired alone", ["--retired", "x"], /--retired needs --state/],
    ["one file twice", ["--out", "x", "--state", "./x"], /--out and --state name the same file/],
    ["--disclosure alone", ["--disclosure"], /--disclosure needs --ledger/],
    ["--max-pages 0", ["--max-pages", "0"], /--max-pages must be/],
    ["a directory as --out", ["--out", tmpdir()], /--out .*not a regular file/],
    ["an unknown option", ["--jsn"], /Unknown option '--jsn'\nrun cadf export --help/],
  ])("exits 2 for %s", async (_, options, message) => {
    const { code, stdout, stderr } = await run(...options);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toMatch(message);
  });

  it.each([
    ["is not JSON", "{", /state.json is not JSON/],
    ["is validate's", '{"heads":[]}', /is not a state cadf export saved/],
    ["is of another version", '{"store":{},"version":9}', /unknown follow state version 9/],
  ])("exits 2 for a --state that %s, and leaves it", async (_, text, message) => {
    writeFileSync(file("state.json"), text);
    const { code, stderr } = await run("--state", file("state.json"));
    expect(code).toBe(2);
    expect(stderr).toMatch(message);
    expect(read("state.json")).toBe(text);
  });

  it("writes the CSV columns the sinks do", async () => {
    const { stdout } = await run("--format", "csv", "--latest");
    expect(stdout.split("\r\n")[0]).toBe(ITEM_CSV_COLUMNS.join(","));
  });
});
