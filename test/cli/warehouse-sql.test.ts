/**
 * The schema and the views of docs/data-platform-mapping.md, run on SQLite
 * over what `cadf export` wrote: they must read the rows as the consumer
 * reads the items. The views use only standard SQL, so what holds here holds
 * on the engine the page is written for.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  type CadfItem,
  type FollowedFeed,
  flowPeriods,
  followFeed,
  ITEM_CSV_COLUMNS,
  itemCsvRow,
  latestBySeries,
} from "../../src/consumer/index.js";
import { createTestFeed } from "../../src/testing/index.js";
import { cadf, serve } from "./run.js";

const page = readFileSync(new URL("../../docs/data-platform-mapping.md", import.meta.url), "utf8");

/** The SQL block marked `<!-- sql: name -->`. */
function sql(name: string): string {
  const block = page.split(`<!-- sql: ${name} -->\n\`\`\`sql\n`)[1]?.split("```")[0];
  if (!block) throw new Error(`no SQL block ${name} on the page`);
  return block;
}

/** The cells of one CSV record with no line break in it; an empty one is NULL, as COPY reads it. */
const cells = (row: string): (string | null)[] =>
  [...`${row.trimEnd()},`.matchAll(/("(?:[^"]|"")*"|[^,]*),/g)].map(([, cell = ""]) =>
    cell === "" ? null : cell.replace(/^"|"$/g, "").replaceAll('""', '"'),
  );

const rowsOf = (csv: string) => csv.split("\r\n").slice(1, -1).map(cells);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cadf-sql-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

/** Runs every marked block in page order: a reader pastes them from the top. */
function database(items: (string | null)[][], retired: (string | null)[][]) {
  const db = new DatabaseSync(":memory:");
  const names = [...page.matchAll(/^<!-- sql: (\w+) -->$/gm)].map(([, name = ""]) => name);
  expect(names[0]).toBe("schema");
  expect(names).toHaveLength(5);
  // As the page says for SQLite, whose numeric is a float.
  db.exec(sql("schema").replace("value numeric", "value text"));
  const marks = ITEM_CSV_COLUMNS.map(() => "?").join(",");
  const insert = db.prepare(`insert into cadf_item values (${marks})`);
  for (const row of items) insert.run(...row);
  for (const row of retired) db.prepare("insert into cadf_retired values (?)").run(...row);
  for (const name of names) if (name !== "schema") db.exec(sql(name));
  return {
    ids: (query: string) =>
      db
        .prepare(query)
        .all()
        .map((r) => String(r.item_id)),
    all: (query: string) => db.prepare(query).all(),
  };
}

const idsOf = (items: readonly CadfItem[]) => items.map((i) => i.item_id).sort();

it("the table has the columns of the CSV, in its order", () => {
  const names = [
    ...(sql("schema")
      .split("create table cadf_retired")[0]
      ?.matchAll(/^ {2}(\w+) /gm) ?? []),
  ];
  expect(names.map((m) => m[1])).toEqual(ITEM_CSV_COLUMNS);
});

it("the views read an export with corrections as the consumer reads the feed", async () => {
  const feed = await createTestFeed({ snapshots: 4 });
  serve(feed);
  const file = (name: string) => join(dir, name);
  const argv = ["export", feed.baseUrl, "--state", file("state"), "--out", file("items.csv")];
  argv.push("--retired", file("retired.csv"));
  await cadf(argv);
  await feed.correct("2027-01-02T00:00:00Z", "example.com/issuers_count", "45");
  await feed.correct("2027-01-02T00:00:00Z", "equity-aggregate/shares_issued", "9000");
  expect((await cadf(argv)).code).toBe(0);

  const read = (name: string) => rowsOf(readFileSync(file(name), "utf8"));
  const reader: FollowedFeed = followFeed(feed.baseUrl, { fetch: feed.fetch });
  await reader.sync();
  const retired = read("retired.csv");
  expect(retired).toHaveLength(2);
  // With the retired ids, and by revision alone.
  for (const ids of [retired, []]) {
    const db = database(read("items.csv"), ids);
    expect(db.ids("select item_id from cadf_effective").sort()).toEqual(idsOf(reader.items()));
    expect(db.ids("select item_id from cadf_latest").sort()).toEqual(idsOf(reader.latest()));
  }
});

it("a held flow counts once, a held point once per release, and a withdrawn id never", async () => {
  const feed = await createTestFeed({ snapshots: 3 });
  const items = feed.items();
  const last = items.filter((i) => i.as_of.startsWith("2027-01-03T00:00:00Z"));
  // The next day holds everything: each value again, under a new id.
  const held = last.map((i) => ({
    ...i,
    item_id: i.item_id.replace("2027-01-03T00:00:00Z", "2027-01-04T00:00:00Z"),
    as_of: "2027-01-04T00:00:00Z",
  }));
  const [withdrawn] = held as [CadfItem];
  const rows = [...items, ...held].map((i) => cells(itemCsvRow(i)));
  const db = database(rows, [[withdrawn.item_id]]);
  const effective = [...items, ...held].filter((i) => i !== withdrawn);
  expect(db.ids("select item_id from cadf_effective").sort()).toEqual(idsOf(effective));
  expect(db.ids("select item_id from cadf_latest").sort()).toEqual(
    idsOf(latestBySeries(effective)),
  );

  const flows = effective.filter((i) => i.metric === "equity-aggregate/shares_issued");
  const periods = db.all("select period_start, value from cadf_flow_period order by period_start");
  expect(periods.map((p) => [p.period_start, p.value])).toEqual(
    flowPeriods(flows).map((p) => [p.period_start, p.value]),
  );
  const releases = db.ids(sql("releases").replace(";", ""));
  const points = effective.filter((i) => i.period_start === undefined);
  const released = new Map<string, string>();
  for (const i of points)
    released.set(
      `${i.metric} ${i.release.value_as_of}`,
      released.get(`${i.metric} ${i.release.value_as_of}`) ?? i.item_id,
    );
  expect(releases.sort()).toEqual([...released.values()].sort());
});
