/** A withdrawal as a consumer reads it (SPEC.md 8): the value goes, and none takes its place. */
import { describe, expect, it } from "vitest";
import {
  flowPeriods,
  followFeed,
  ItemStore,
  itemSeriesKey,
  latestBySeries,
  withoutWithdrawn,
} from "../../src/consumer/index.js";
import { createTestFeed } from "../../src/testing/index.js";
import { validateFeed } from "../../src/validate/index.js";

const POINT = "example.com/issuers_count";
const FLOW = "equity-aggregate/shares_issued";
/** Released on the first day, and repeated by the snapshots after it. */
const HELD = "equity-aggregate/holders_count";
const DAYS = ["2027-01-01T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z"] as const;

async function followed() {
  const feed = await createTestFeed({ snapshots: 3 });
  const reader = followFeed(feed.baseUrl, { fetch: feed.fetch });
  await reader.sync();
  const latest = (metric: string) => reader.latest().find((i) => i.metric === metric);
  return { feed, reader, latest };
}

describe("a withdrawal", () => {
  it("takes the newest value back, and the one before it is the latest again", async () => {
    const { feed, reader, latest } = await followed();
    const was = latest(POINT);
    expect(was?.as_of).toBe(DAYS[2]);
    const [withdrawal] = await feed.withdraw(DAYS[2], POINT);
    const result = await reader.sync();

    expect(result.items.every((i) => i.ok)).toBe(true);
    // A database that follows the feed is told of it: an item with no value that replaces the old one.
    expect(result.newlyEffective).toEqual([withdrawal]);
    expect(withdrawal).toMatchObject({ withdrawn: true, replaces: was?.item_id });
    expect(withdrawal).not.toHaveProperty("value");
    expect(result.noLongerEffective).toEqual([was?.item_id]);
    expect(latest(POINT)?.as_of).toBe(DAYS[1]);
    expect(reader.items().some((i) => i.metric === POINT && i.as_of === DAYS[2])).toBe(false);
  });

  it("leaves a gap in a flow, until a correction gives the amount again", async () => {
    const { feed, reader } = await followed();
    const periods = () => {
      const items = reader.items().filter((i) => i.metric === FLOW);
      expect(new Set(items.map(itemSeriesKey)).size).toBe(1);
      return flowPeriods(items).map((p) => [p.period_end, p.value]);
    };
    const before = periods();
    expect(before).toHaveLength(3);
    await feed.withdraw(DAYS[1], FLOW);
    await reader.sync();
    expect(periods()).toEqual([before[0], before[2]]);
    await feed.correct(DAYS[1], FLOW, "123000");
    await reader.sync();
    expect(periods().map(([end]) => end)).toEqual([...DAYS]);
    expect(periods()[1]).not.toEqual(before[1]);
  });

  it("takes back what later snapshots repeated, and keeps it back when a value is given again", async () => {
    const { feed, reader, latest } = await followed();
    const held = reader.items().filter((i) => i.metric === HELD);
    expect(held.map((i) => i.as_of)).toEqual([...DAYS]);
    await feed.withdraw(DAYS[0], HELD);
    const taken = await reader.sync();
    // A database drops these rows: the value, and the two that repeat it.
    expect([...taken.noLongerEffective].sort()).toEqual(held.map((i) => i.item_id).sort());
    expect(reader.store.withdrawnIds()).toEqual(new Set(held.map((i) => i.item_id)));
    expect(latest(HELD)).toBeUndefined();

    const [again] = await feed.correct(DAYS[0], HELD, "17000");
    const back = await reader.sync();
    expect(back.newlyEffective).toEqual([again]);
    expect(back.noLongerEffective).toEqual([again?.replaces]);
    expect(reader.items().filter((i) => i.metric === HELD)).toEqual([again]);
    expect(latest(HELD)).toEqual(again);

    // A reader that starts now ends in the same place.
    const fresh = followFeed(feed.baseUrl, { fetch: feed.fetch });
    await fresh.sync();
    expect(new Set(fresh.items())).toEqual(new Set(reader.items()));
  });

  it("leaves the release before it in a compacted store", async () => {
    const feed = await createTestFeed({ snapshots: 8 });
    const readers = [false, true].map((small) => ({
      small,
      reader: followFeed(feed.baseUrl, { fetch: feed.fetch }),
    }));
    const latest = [];
    for (const { small, reader } of readers) {
      await reader.sync();
      if (small) expect(reader.store.compact({ keepDays: 2 })).toBeGreaterThan(0);
    }
    // The two days the small one keeps in full, and the newest of those it does not.
    for (const day of [8, 7, 6]) await feed.withdraw(`2027-01-0${day}T00:00:00Z`, POINT);
    for (const { reader } of readers) {
      await reader.sync();
      latest.push(reader.latest().map((i) => i.item_id));
    }
    expect(latest[0]?.find((id) => id.includes(POINT))).toContain("2027-01-05T00:00:00Z");
    expect(latest[1]).toEqual(latest[0]);
  });

  it("is kept by a saved and compacted store, so the old value never comes back", async () => {
    const { feed, reader } = await followed();
    const all = reader.items();
    await feed.withdraw(DAYS[2], POINT);
    await reader.sync();
    const saved = ItemStore.fromJSON(JSON.parse(JSON.stringify(reader.store)));
    expect(saved.items()).toEqual(reader.store.items());
    saved.compact({ keepDays: 1 });
    // What another reader still passes on: the values as they were before.
    const newest = latestBySeries([...saved.effective().map((s) => s.item), ...all]);
    expect(newest.find((i) => i.metric === POINT)?.as_of).toBe(DAYS[1]);
  });

  it("covers the holds of later snapshots, and nothing released after it", () => {
    const item = (as_of: string, released_at: string, over = {}) =>
      ({
        item_id: `${as_of}-${released_at}`,
        feed_id: "f",
        metric: POINT,
        unit: "count",
        asset: { id_scheme: "registry-scoped", id: "example:x" },
        dimensions: {},
        as_of,
        value: "1",
        release: { value_as_of: DAYS[0], released_at },
        ...over,
      }) as never;
    const was = item(DAYS[0], "2027-01-01T00:10:00Z");
    const hold = item(DAYS[1], "2027-01-01T00:10:00Z");
    const taken = item(DAYS[0], "2027-01-02T09:00:00Z", { value: undefined, withdrawn: true });
    const again = item(DAYS[0], "2027-01-03T09:00:00Z", { value: "2" });
    expect(withoutWithdrawn([was, hold, taken])).toEqual([]);
    expect(withoutWithdrawn([was, hold, taken, again])).toEqual([again]);
  });

  it("passes every check of the validator", async () => {
    const { feed } = await followed();
    await feed.withdraw(DAYS[1], POINT);
    await feed.withdraw(DAYS[1], FLOW);
    await feed.publish();
    const report = await validateFeed({ baseUrl: feed.baseUrl, fetch: feed.fetch as typeof fetch });
    expect(report.findings.filter((f) => f.status === "fail")).toEqual([]);
  });
});
