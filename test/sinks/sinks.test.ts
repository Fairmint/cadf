/**
 * The CSV and JSONL formats and the file sinks, on the items a real sync of
 * the example feed verified.
 */
import {
  appendFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CadfItem,
  followFeed,
  ITEM_CSV_COLUMNS,
  itemCsvHeader,
  itemCsvRow,
  itemJsonlLine,
} from "../../src/consumer/index.js";
import { canonicalize } from "../../src/core/canonical-json.js";
import { syncDirectory } from "../../src/internal/sync-dir.js";
import { csvFileSink, jsonlFileSink } from "../../src/sinks/index.js";
import { BASE, fakePublisher } from "../consumer/publisher.js";

vi.mock("../../src/internal/sync-dir.js", async (original) => {
  const real = await original<typeof import("../../src/internal/sync-dir.js")>();
  return { ...real, syncDirectory: vi.fn(real.syncDirectory) };
});

async function verifiedItems(): Promise<CadfItem[]> {
  const feed = followFeed(BASE, { fetch: fakePublisher().fetch });
  return (await feed.sync()).newlyEffective.slice();
}

async function firstItem(): Promise<CadfItem> {
  const [item] = await verifiedItems();
  if (!item) throw new Error("the example feed has no item");
  return item;
}

const withAsset = (item: CadfItem, asset: Partial<CadfItem["asset"]>): CadfItem => ({
  ...item,
  asset: { ...item.asset, ...asset },
});

const lines = async (path: string): Promise<string[]> =>
  (await readFile(path, "utf8")).split("\n").slice(0, -1);

let dir: string;
beforeEach(async () => {
  // The real path: the temporary directory itself is a link on macOS.
  dir = await realpath(await mkdtemp(join(tmpdir(), "cadf-sinks-")));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("formats", () => {
  it("writes the header and a row for the example item, an absent member as an empty cell", async () => {
    const item = (await verifiedItems()).find((i) => i.metric === "equity-aggregate/holders_count");
    if (!item) throw new Error("no holders_count item");
    expect(itemCsvHeader()).toBe(`${ITEM_CSV_COLUMNS.join(",")}\r\n`);
    const cells = itemCsvRow(item).trimEnd().split(",");
    const cell = (name: string) => cells[ITEM_CSV_COLUMNS.indexOf(name)];
    expect(cells).toHaveLength(ITEM_CSV_COLUMNS.length);
    expect(cell("item_id")).toBe(
      "example-equity:equity-aggregate/holders_count:registry-scoped/example%3Aall-registers:all:2027-01-01T00:00:00Z",
    );
    expect(cell("value")).toBe("12000");
    expect(cell("dimensions")).toBe("{}");
    expect(cell("value_as_of")).toBe("2027-01-01T00:00:00Z");
    expect(cell("next_release_not_before")).toBe("2027-04-01T00:00:00Z");
    expect(cell("period_start")).toBe("");
    expect(cell("revision")).toBe("1");
    expect(cell("replaces")).toBe("");
  });

  it("quotes a field with a comma, a quote or a line break, and doubles its quotes", async () => {
    const item = await firstItem();
    const row = itemCsvRow(withAsset(item, { name: 'Acme, "Inc"\nline two', symbol: "A B" }));
    expect(row).toContain(',"Acme, ""Inc""\nline two",A B,');
    expect(
      itemCsvRow({ ...item, item_id: `${item.item_id}:r3` }).split(",")[
        ITEM_CSV_COLUMNS.indexOf("revision")
      ],
    ).toBe("3");
    expect(itemCsvRow({ ...item, dimensions: { class_type: "common" } })).toContain(
      '"{""class_type"":""common""}"',
    );
  });

  it("writes an item as its canonical JSON on one line", async () => {
    for (const item of await verifiedItems()) {
      const line = itemJsonlLine(item);
      expect(line).toBe(`${canonicalize(item)}\n`);
      expect(line.slice(0, -1)).not.toContain("\n");
      expect(JSON.parse(line)).toEqual(item);
    }
  });
});

describe("jsonlFileSink", () => {
  it("appends new items and skips the ones already in the file, also from a new sink", async () => {
    const items = await verifiedItems();
    const path = join(dir, "items.jsonl");
    const first = await jsonlFileSink(path);
    expect(await first.write(items.slice(0, 3))).toBe(3);
    expect(await first.write(items.slice(0, 4))).toBe(1);
    // A resumed run that repeats everything, as after a crash before the state was saved.
    const resumed = await jsonlFileSink(path);
    expect(await resumed.write([...items, ...items])).toBe(items.length - 4);
    expect((await lines(path)).map((l) => JSON.parse(l).item_id)).toEqual(
      items.map((i) => i.item_id),
    );
  });

  it("appends a correction as a new line and leaves the corrected line", async () => {
    const original = await firstItem();
    const correction: CadfItem = {
      ...original,
      item_id: `${original.item_id}:r2`,
      value: "1",
      replaces: original.item_id,
    };
    const path = join(dir, "items.jsonl");
    const sink = await jsonlFileSink(path);
    await sink.write([original]);
    await sink.write([correction]);
    const rows = (await lines(path)).map((l) => JSON.parse(l));
    expect(rows.map((r) => [r.item_id, r.replaces])).toEqual([
      [original.item_id, undefined],
      [correction.item_id, original.item_id],
    ]);
  });

  it("drops a last line a crash left without its line break, so the retry writes it whole", async () => {
    const items = (await verifiedItems()).slice(0, 2);
    const path = join(dir, "items.jsonl");
    await (await jsonlFileSink(path)).write(items.slice(0, 1));
    await appendFile(path, itemJsonlLine(items[1] as CadfItem).slice(0, 40));
    const resumed = await jsonlFileSink(path);
    expect(await resumed.write(items)).toBe(1);
    expect(await readFile(path, "utf8")).toBe(items.map(itemJsonlLine).join(""));
  });

  it("cuts a torn first line only when it is one of an item: another file stays as it is", async () => {
    const item = await firstItem();
    const path = join(dir, "items.jsonl");
    for (const torn of [itemJsonlLine(item).slice(0, 4), itemJsonlLine(item).slice(0, 40)]) {
      await writeFile(path, torn);
      expect(await (await jsonlFileSink(path)).write([item])).toBe(1);
      expect(await readFile(path, "utf8")).toBe(itemJsonlLine(item));
    }
    for (const [other, line] of [
      ['{"name":"the only copy"}', 1],
      ['\n{"name":"the only copy"}', 2],
    ] as const) {
      await writeFile(path, other);
      await expect(jsonlFileSink(path)).rejects.toThrow(`line ${line} is not a CADF item`);
      expect(await readFile(path, "utf8")).toBe(other);
    }
  });

  it("refuses to write after a failed append, and a new sink resumes", async () => {
    const items = (await verifiedItems()).slice(0, 2);
    const path = join(dir, "missing", "items.jsonl");
    const sink = await jsonlFileSink(path);
    await expect(sink.write(items)).rejects.toThrow(/ENOENT/);
    await mkdir(join(dir, "missing"));
    await expect(sink.write(items)).rejects.toThrow(/open a new sink/);
    expect(await (await jsonlFileSink(path)).write(items)).toBe(2);
  });

  it("waits until the rows are on the disk, so that a state saved next never claims lost ones", async () => {
    const path = join(dir, "items.jsonl");
    const probe = await open(join(dir, "probe"), "w");
    const synced = vi.spyOn(Object.getPrototypeOf(probe), "sync");
    await probe.close();
    await (await jsonlFileSink(path)).write(await verifiedItems());
    expect(synced).toHaveBeenCalledTimes(1);
    synced.mockRestore();
  });

  it("refuses a path that is not a regular file", async () => {
    await expect(jsonlFileSink(dir)).rejects.toThrow(/not a regular file/);
    await expect(csvFileSink(dir)).rejects.toThrow(/not a regular file/);
  });

  it("refuses a line that is not strict CADF JSON, so it reserves no id", async () => {
    const path = join(dir, "loose.jsonl");
    await writeFile(path, '{"item_id":"a","item_id":"b"}\n');
    await expect(jsonlFileSink(path)).rejects.toThrow(/line 1 is not a CADF item/);
  });

  it("refuses a line that is only an item_id, so it reserves no id", async () => {
    const item = await firstItem();
    const path = join(dir, "stub.jsonl");
    await writeFile(path, `${JSON.stringify({ item_id: item.item_id })}\n`);
    await expect(jsonlFileSink(path)).rejects.toThrow(/line 1 is not a CADF item/);
  });

  it("refuses a file that is not CADF items", async () => {
    const path = join(dir, "other.jsonl");
    await writeFile(path, '{"a":1}\n');
    await expect(jsonlFileSink(path)).rejects.toThrow(/line 1 is not a CADF item/);
  });
});

describe("csvFileSink", () => {
  it("refuses a row with too few cells or no id, so it reserves no id", async () => {
    const item = await firstItem();
    const short = join(dir, "short.csv");
    await writeFile(short, `${itemCsvHeader()}${itemCsvRow(item)}${item.item_id}\r\n`);
    await expect(csvFileSink(short)).rejects.toThrow(/line 3 is not a CADF item/);
    const blank = join(dir, "blank.csv");
    await writeFile(blank, itemCsvHeader() + itemCsvRow({ ...item, item_id: "" }));
    await expect(csvFileSink(blank)).rejects.toThrow(/line 2 is not a CADF item/);
  });

  it("writes the header once and skips items already in the file", async () => {
    const items = await verifiedItems();
    const path = join(dir, "items.csv");
    const sink = await csvFileSink(path);
    expect(await sink.write([])).toBe(0);
    await expect(readFile(path, "utf8")).rejects.toThrow();
    expect(await sink.write(items.slice(0, 2))).toBe(2);
    const resumed = await csvFileSink(path);
    expect(await resumed.write(items)).toBe(items.length - 2);
    expect(await readFile(path, "utf8")).toBe(itemCsvHeader() + items.map(itemCsvRow).join(""));
  });

  it("reads the ids of rows with quoted line breaks, and drops a torn last row", async () => {
    const item = await firstItem();
    const awkward = withAsset(item, { name: 'a,"b"\r\nc' });
    const path = join(dir, "items.csv");
    await (await csvFileSink(path)).write([awkward]);
    await appendFile(path, itemCsvRow({ ...item, item_id: `${item.item_id}:r2` }).slice(0, 30));
    const resumed = await csvFileSink(path);
    expect(await resumed.write([awkward])).toBe(0);
    expect(await readFile(path, "utf8")).toBe(itemCsvHeader() + itemCsvRow(awkward));
  });

  it("rewrites a header a crash left unfinished", async () => {
    const item = await firstItem();
    const path = join(dir, "items.csv");
    await writeFile(path, itemCsvHeader().slice(0, 20));
    expect(await (await csvFileSink(path)).write([item])).toBe(1);
    expect(await readFile(path, "utf8")).toBe(itemCsvHeader() + itemCsvRow(item));
  });

  it("refuses a file with other columns", async () => {
    const path = join(dir, "old.csv");
    await writeFile(path, "item_id,value\r\n");
    await expect(csvFileSink(path)).rejects.toThrow(/header is not the CADF item columns/);
    await writeFile(path, "item_id,value");
    await expect(csvFileSink(path)).rejects.toThrow(/header is not the CADF item columns/);
    expect(await readFile(path, "utf8")).toBe("item_id,value");
  });
});

it.each([
  ["JSONL", jsonlFileSink],
  ["CSV", csvFileSink],
])("puts the name of a new %s file on the disk, once", async (_name, openSink) => {
  vi.mocked(syncDirectory).mockClear();
  const [first, second] = await verifiedItems();
  if (!first || !second) throw new Error("the example feed has too few items");
  const sink = await openSink(join(dir, "items"));
  await sink.write([first]);
  expect(vi.mocked(syncDirectory).mock.calls).toEqual([[dir]]);
  await sink.write([second]);
  expect(syncDirectory).toHaveBeenCalledTimes(1);
});

it("puts the name of a new file on the disk where a link to it leads", async () => {
  await mkdir(join(dir, "volume"));
  await symlink(join("volume", "items"), join(dir, "link"));
  vi.mocked(syncDirectory).mockClear();
  await (await jsonlFileSink(join(dir, "link"))).write(await verifiedItems());
  expect(vi.mocked(syncDirectory).mock.calls).toEqual([[join(dir, "volume")]]);
});

it.each([
  ["JSONL", jsonlFileSink, itemJsonlLine, ""],
  ["CSV", csvFileSink, itemCsvRow, itemCsvHeader()],
] as const)(
  "cuts a torn last %s record when it writes, not when it opens",
  async (_name, openSink, row, header) => {
    const [first, second] = (await verifiedItems()) as [CadfItem, CadfItem];
    const path = join(dir, "items");
    const torn = header + row(first) + row(second).trimEnd();
    await writeFile(path, torn);
    const sink = await openSink(path);
    expect(await readFile(path, "utf8")).toBe(torn);
    expect(await sink.write([first])).toBe(0);
    expect(await readFile(path, "utf8")).toBe(header + row(first));
    expect(await sink.write([first, second])).toBe(1);
    expect(await readFile(path, "utf8")).toBe(header + row(first) + row(second));
    // Another program finished the record in between: its rows are not cut off.
    await writeFile(path, torn);
    const late = await openSink(path);
    await appendFile(path, "\n");
    await expect(late.write([second])).rejects.toThrow(/changed since it was opened/);
    expect(await readFile(path, "utf8")).toBe(`${torn}\n`);
  },
);

it("syncs rows that are in the file already before it says they are written", async () => {
  const [item] = await verifiedItems();
  if (!item) throw new Error("the example feed has no item");
  // As a process leaves it that was killed before it synced the file.
  const path = join(dir, "items.jsonl");
  await writeFile(path, itemJsonlLine(item));
  const sink = await jsonlFileSink(path);
  vi.mocked(syncDirectory).mockClear();
  expect(await sink.write([item])).toBe(0);
  expect(vi.mocked(syncDirectory).mock.calls).toEqual([[dir]]);
  expect(await sink.write([item])).toBe(0);
  expect(syncDirectory).toHaveBeenCalledTimes(1);
});
