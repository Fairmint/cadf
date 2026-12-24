/** Reading flows (SPEC.md 9.6). */
import { describe, expect, it } from "vitest";
import { type CadfItem, flowPeriods, latestBySeries, sumFlow } from "../../src/consumer/index.js";
import { addDays, at } from "../helpers/time.js";
import { example } from "./publisher.js";

const BASE = example("item-flow.json") as unknown as CadfItem;
const ID = "example-equity:equity-aggregate/shares_issued:all";

/**
 * A flow item of the example series on `date` for `[start, end)`. Released by
 * default the day `end` names at 00:31Z, as a daily release is; a hold
 * repeats its release's `released_at`, a correction carries a later one.
 */
function flow(
  asOf: string,
  start: string,
  end: string,
  value: string,
  revision = 1,
  releasedAt = at(addDays(end, -1), "00:31:00"),
): CadfItem {
  const id = `${ID}:${asOf}`;
  return {
    ...BASE,
    item_id: revision === 1 ? id : `${id}:r${revision}`,
    as_of: asOf,
    period_start: addDays(start, -1),
    period_end: addDays(end, -1),
    value,
    release: { ...BASE.release, released_at: releasedAt },
    ...(revision > 1 ? { replaces: revision === 2 ? id : `${id}:r${revision - 1}` } : {}),
  };
}

describe("latestBySeries on a flow", () => {
  it("takes the newest period's latest revision, not a hold published before its correction", () => {
    const items = [
      flow("2027-01-02T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z", "3"),
      flow("2027-01-03T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z", "3"),
      flow(
        "2027-01-02T00:00:00Z",
        "2027-01-02T00:00:00Z",
        "2027-01-03T00:00:00Z",
        "4",
        2,
        "2027-01-02T12:00:00Z",
      ),
    ];
    expect(latestBySeries(items).map((i) => i.value)).toEqual(["4"]);
  });

  it("takes the newest snapshot that carries the newest period's release", () => {
    const items = [
      flow("2027-01-02T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z", "3"),
      flow("2027-01-03T00:00:00Z", "2027-01-03T00:00:00Z", "2027-01-04T00:00:00Z", "5"),
      flow("2027-01-04T00:00:00Z", "2027-01-03T00:00:00Z", "2027-01-04T00:00:00Z", "5"),
    ];
    expect(latestBySeries(items).map((i) => i.item_id)).toEqual([`${ID}:2027-01-04T00:00:00Z`]);
  });
});

describe("flowPeriods", () => {
  it("counts a held period once, oldest period first", () => {
    const items = [
      flow("2027-01-04T00:00:00Z", "2027-01-03T00:00:00Z", "2027-01-04T00:00:00Z", "5"),
      flow("2027-01-03T00:00:00Z", "2027-01-03T00:00:00Z", "2027-01-04T00:00:00Z", "5"),
      flow("2027-01-02T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z", "3"),
      flow("2027-01-05T00:00:00Z", "2027-01-03T00:00:00Z", "2027-01-04T00:00:00Z", "5"),
    ];
    expect(flowPeriods(items).map((p) => [p.period_start, p.period_end, p.value])).toEqual([
      ["2027-01-01T00:00:00Z", "2027-01-02T00:00:00Z", "3"],
      ["2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z", "5"],
    ]);
    expect(flowPeriods(items)[1]?.item.item_id).toBe(`${ID}:2027-01-03T00:00:00Z`);
  });

  it("takes the latest revision, not a hold published before the correction", () => {
    const items = [
      flow("2027-01-03T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z", "3"),
      flow("2027-01-02T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z", "3"),
      flow(
        "2027-01-02T00:00:00Z",
        "2027-01-02T00:00:00Z",
        "2027-01-03T00:00:00Z",
        "4",
        2,
        "2027-01-02T12:00:00Z",
      ),
    ];
    expect(flowPeriods(items).map((p) => p.value)).toEqual(["4"]);
  });

  it("with holds only, takes the one that repeats the latest revision", () => {
    // The hold of 2027-01-03T00:00:00Z repeats revision 1; the correction (not held) came
    // after it, and the hold of 2027-01-06T00:00:00Z repeats the correction.
    const items = [
      flow("2027-01-03T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z", "4"),
      flow(
        "2027-01-06T00:00:00Z",
        "2027-01-02T00:00:00Z",
        "2027-01-03T00:00:00Z",
        "6",
        1,
        "2027-01-03T12:00:00Z",
      ),
    ];
    expect(flowPeriods(items).map((p) => p.value)).toEqual(["6"]);
    expect(flowPeriods([...items].reverse()).map((p) => p.value)).toEqual(["6"]);
  });

  it("takes a later hold of a correction the reader does not hold over the release", () => {
    const items = [
      flow("2027-01-02T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z", "4"),
      flow(
        "2027-01-06T00:00:00Z",
        "2027-01-02T00:00:00Z",
        "2027-01-03T00:00:00Z",
        "6",
        1,
        "2027-01-03T12:00:00Z",
      ),
    ];
    expect(flowPeriods(items).map((p) => p.value)).toEqual(["6"]);
  });

  it("reads a multi-day period as one amount", () => {
    const items = [
      flow("2027-01-04T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-05T00:00:00Z", "9"),
    ];
    expect(flowPeriods(items)).toEqual([
      {
        period_start: "2027-01-01T00:00:00Z",
        period_end: "2027-01-04T00:00:00Z",
        value: "9",
        item: items[0],
      },
    ]);
  });

  it("refuses a point and items of more than one series", () => {
    const {
      period_start: _s,
      period_end: _e,
      ...point
    } = flow("2027-01-02T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z", "1");
    expect(() => flowPeriods([point])).toThrow(`${ID}:2027-01-02T00:00:00Z has no period`);
    const other = {
      ...flow("2027-01-02T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z", "1"),
      unit: "count",
    };
    expect(() =>
      flowPeriods([
        flow("2027-01-02T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z", "1"),
        other,
      ]),
    ).toThrow("one series");
  });
});

describe("sumFlow", () => {
  const items = [
    flow("2027-01-02T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z", "3"),
    flow("2027-01-03T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z", "3"),
    flow("2027-01-05T00:00:00Z", "2027-01-03T00:00:00Z", "2027-01-06T00:00:00Z", "10.5"),
    flow("2027-01-06T00:00:00Z", "2027-01-06T00:00:00Z", "2027-01-07T00:00:00Z", "2"),
  ];
  const at = (asOf: string) => addDays(asOf, -1);

  it("adds the distinct periods in the range, a held one once", () => {
    expect(sumFlow(items, at("2027-01-02T00:00:00Z"), at("2027-01-07T00:00:00Z"))).toBe("15.5");
    expect(sumFlow(items, at("2027-01-03T00:00:00Z"), at("2027-01-06T00:00:00Z"))).toBe("10.5");
  });

  it("never splits a period", () => {
    expect(() => sumFlow(items, at("2027-01-04T00:00:00Z"), at("2027-01-07T00:00:00Z"))).toThrow(
      "splits the period 2027-01-02T00:00:00Z/2027-01-05T00:00:00Z",
    );
  });

  it("refuses time no period covers: before the series, a gap, or not yet released", () => {
    expect(() => sumFlow(items, at("2027-01-01T00:00:00Z"), at("2027-01-03T00:00:00Z"))).toThrow(
      "2026-12-31T00:00:00Z/2027-01-01T00:00:00Z has no released period",
    );
    expect(() => sumFlow(items, at("2027-01-06T00:00:00Z"), at("2027-01-08T00:00:00Z"))).toThrow(
      "2027-01-06T00:00:00Z/2027-01-07T00:00:00Z has no released period",
    );
    const gap = items.filter((i) => i.period_start !== at("2027-01-03T00:00:00Z"));
    expect(() => sumFlow(gap, at("2027-01-02T00:00:00Z"), at("2027-01-07T00:00:00Z"))).toThrow(
      "2027-01-02T00:00:00Z/2027-01-05T00:00:00Z has no released period",
    );
  });

  it("refuses overlapping periods", () => {
    const overlap = [
      ...items,
      flow("2027-01-04T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-04T00:00:00Z", "1"),
    ];
    expect(() => sumFlow(overlap, at("2027-01-02T00:00:00Z"), at("2027-01-07T00:00:00Z"))).toThrow(
      "overlaps",
    );
  });

  it("refuses an edge that is no instant, and a range that is empty or reversed", () => {
    expect(() => sumFlow(items, "2027-01-01", at("2027-01-07T00:00:00Z"))).toThrow(
      "2027-01-01 is not an instant",
    );
    expect(() => sumFlow(items, "2027-01-01T12:00:00Z", at("2027-01-07T00:00:00Z"))).toThrow(
      "splits the period",
    );
    expect(() => sumFlow(items, at("2027-01-07T00:00:00Z"), at("2027-01-02T00:00:00Z"))).toThrow(
      "empty or reversed",
    );
    expect(() => sumFlow(items, at("2027-01-02T00:00:00Z"), at("2027-01-02T00:00:00Z"))).toThrow(
      "empty or reversed",
    );
    // A day that does not exist is off the grid, not a gap.
    expect(() => sumFlow(items, at("2027-01-02T00:00:00Z"), "2027-02-30T00:00:00Z")).toThrow(
      "2027-02-30T00:00:00Z is not an instant",
    );
  });
});
