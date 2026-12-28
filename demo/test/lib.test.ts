import type { ArchiveVerification, CadfItem, MethodologyFetch } from "@fairmint/cadf/consumer";
import { canonicalize } from "@fairmint/cadf/core";
import { describe, expect, it } from "vitest";
import { example } from "../../test/consumer/publisher";
import {
  ANCHOR_AS_SERVED,
  declarationsOf,
  LEDGER_CHECK_URL,
  NO_CANTON_TEXT,
  runFinishedLine,
  WHO_CAN_CHECK,
} from "../src/lib/canton";
import {
  compactValue,
  describeMetric,
  dimensionsLabel,
  formatDate,
  formatDay,
  formatPeriod,
  formatStartTick,
  formatTimestamp,
  formatValue,
  formatValueInstant,
  formatValueTick,
  heldState,
  shorten,
  valueDate,
} from "../src/lib/format";
import { SAMPLE_BASE_URL } from "../src/lib/sample";
import {
  buildSeries,
  chartValue,
  flowBars,
  heldLine,
  latestValue,
  sparklineValues,
  zeroBasedDomain,
} from "../src/lib/series";
import type { ItemRecord, Step } from "../src/lib/session";
import {
  baseUrlProblem,
  EXAMPLE_FEED,
  EXAMPLE_SOURCE,
  SAMPLE_SOURCE,
  searchFor,
  sourceFromParam,
  sourceToParam,
} from "../src/lib/source";
import { failureAdvice } from "../src/lib/status";
import { tabFromHash } from "../src/lib/tabs";

function item(overrides: {
  as_of?: string;
  suppression?: string;
  release?: Partial<CadfItem["release"]>;
}): CadfItem {
  const base = structuredClone(example("item.json")) as unknown as CadfItem;
  return {
    ...base,
    as_of: overrides.as_of ?? "2027-01-01T00:00:00Z",
    privacy: { ...base.privacy, suppression: overrides.suppression ?? "none" },
    release: {
      value_as_of: "2027-01-01T00:00:00Z",
      released_at: "2027-01-01T00:31:10Z",
      next_release_not_before: "2027-01-02T00:00:00Z",
      ...overrides.release,
    },
  };
}

describe("source", () => {
  it("opens on the sample feed", () => {
    const sample = { kind: "sample", baseUrl: SAMPLE_BASE_URL };
    expect(sourceFromParam(null)).toMatchObject(sample);
    expect(sourceFromParam("")).toMatchObject(sample);
    expect(sourceFromParam("sample")).toMatchObject(sample);
  });

  it("reads ?feed=, with the links made before the sample", () => {
    const example = { kind: "example", baseUrl: EXAMPLE_FEED.baseUrl };
    // The live feed was the default then, so a link could name only its feed id.
    expect(sourceFromParam(null, "some-feed")).toMatchObject(example);
    expect(sourceFromParam("example")).toMatchObject(example);
    // Links made before the example feed was named keep working.
    expect(sourceFromParam("devnet")).toMatchObject(example);
    expect(sourceFromParam(`${EXAMPLE_FEED.baseUrl}/`)).toMatchObject(example);
    expect(sourceFromParam("https://feed.example.com/cadf/")).toMatchObject({
      kind: "custom",
      baseUrl: "https://feed.example.com/cadf",
    });
  });

  it("never selects a URL that is not absolute http(s)", () => {
    for (const bad of [
      "javascript:alert(1)",
      "ftp://feed.example.com",
      "feed.example.com",
      "/cadf",
      "data:text/plain,x",
      "https://user:pw@feed.example.com",
      "https://feed.example.com/?x=1",
    ]) {
      expect(baseUrlProblem(bad), bad).not.toBeNull();
      expect(sourceFromParam(bad)).toMatchObject({ kind: "custom", baseUrl: "", draft: bad });
    }
    expect(baseUrlProblem("http://localhost:3000/cadf")).toBeNull();
    expect(baseUrlProblem("https://feed.example.com")).toBeNull();
  });

  it("round-trips a source through the query string", () => {
    const custom = { kind: "custom", baseUrl: "https://feed.example.com" } as const;
    expect(sourceToParam(SAMPLE_SOURCE, "")).toBeNull();
    // Never null: a reload must not turn the live feed into the sample.
    expect(sourceToParam(EXAMPLE_SOURCE, "")).toBe("example");
    expect(searchFor("?x=1", custom, "", "example-equity")).toBe(
      "?x=1&feed=https%3A%2F%2Ffeed.example.com&feed_id=example-equity",
    );
    expect(searchFor("?feed=x&feed_id=a", SAMPLE_SOURCE, "", null)).toBe("");
    // The sample with a feed id says so: without `feed`, that link opens the example.
    const sample = searchFor("?feed=sample&feed_id=a", SAMPLE_SOURCE, "", "a");
    expect(sample).toBe("?feed=sample&feed_id=a");
    expect(sourceFromParam(new URLSearchParams(sample).get("feed"), "a").kind).toBe("sample");
    const search = searchFor("", custom, "", null);
    expect(sourceFromParam(new URLSearchParams(search).get("feed"))).toMatchObject(custom);
  });
});

describe("format", () => {
  it("formats decimal strings exactly", () => {
    expect(formatValue("1234567.891", "usd")).toBe("$1,234,567.891");
    expect(formatValue("-1500", "usd")).toBe("-$1,500");
    expect(formatValue("12", "count")).toBe("12");
    expect(formatValue("100000000000000000001", "shares")).toBe(
      "100,000,000,000,000,000,001 shares",
    );
    expect(formatValue("7", "shares")).toBe("7 shares");
  });

  it("tells a released value from a held one (SPEC 4.2)", () => {
    const released = item({});
    expect(heldState(released)).toMatchObject({ held: false, reason: null });
    // Older than its snapshot, but released for it: it lags, and is not held.
    expect(heldState(item({ release: { value_as_of: "2026-12-30T00:00:00Z" } })).held).toBe(false);
    // Released before this snapshot's instant: it repeats an earlier release.
    const held = heldState(
      item({
        release: {
          released_at: "2026-10-01T00:31:10Z",
          next_release_not_before: "2027-04-01T00:00:00Z",
        },
      }),
    );
    expect(held).toMatchObject({ held: true, nextRelease: "Not before Apr 1, 2027" });
    expect(held.reason).toContain("Oct 1, 2026, 00:31 UTC");
    // A run that catches up releases late: only an earlier snapshot tells.
    const earlier = { ...released, as_of: "2026-12-31T00:00:00Z" };
    expect(heldState(released, [earlier, released]).held).toBe(true);
    expect(heldState(released, [released]).held).toBe(false);
    const { next_release_not_before: _, ...release } = released.release;
    expect(heldState({ ...released, release }).nextRelease).toBe("Not stated");
  });

  it("names metrics from the methodology, without repeating the name", () => {
    const methodology = {
      metrics: [
        { key: "example.com/cap_tables_count", description: "Cap tables: registers held." },
        { key: "example.com/traffic_bytes", description: "Synchronizer traffic, in bytes." },
      ],
    } as unknown as Parameters<typeof describeMetric>[1];
    expect(describeMetric("example.com/cap_tables_count", methodology)).toEqual({
      name: "Cap tables",
      description: "Registers held.",
    });
    expect(describeMetric("example.com/traffic_bytes", methodology)).toEqual({
      name: "Traffic bytes",
      description: "Synchronizer traffic, in bytes.",
    });
    // Without a methodology entry, the key in words, a trailing "count" dropped.
    expect(describeMetric("equity-aggregate/holders_count", null)).toEqual({
      name: "Holders",
      description: null,
    });
    expect(describeMetric("example.com/companies_onboarded_count", null).name).toBe(
      "Companies onboarded",
    );
    expect(dimensionsLabel({ b: "2", a: "1" })).toBe("a=1,b=2");
    expect(dimensionsLabel({})).toBe("all");
    expect(shorten("abcdefghijklmnopqrstuvwxyz", 3)).toBe("abc…xyz");
  });

  it("formats dates in UTC, long for text and short for chart labels", () => {
    expect(formatDate("2026-12-03")).toBe("Dec 3, 2026");
    expect(formatDate("2026-12-03T23:59:59Z")).toBe("Dec 3, 2026");
    expect(formatDate("not scheduled (frozen)")).toBe("not scheduled (frozen)");
    // A day that does not exist is shown as served, not rolled over to March.
    expect(formatDate("2026-02-31")).toBe("2026-02-31");
    expect(formatDay("2026-12-03")).toBe("Dec 3");
    expect(formatTimestamp("2026-12-04T00:30:12Z")).toBe("Dec 4, 2026, 00:30 UTC");
    expect(formatTimestamp("soon")).toBe("soon");
    expect(compactValue(1234, "count")).toBe("1.2K");
    expect(compactValue(3_400_000, "usd")).toBe("$3.4M");
  });
});

/** A stored record of `item` for buildSeries, which reads the item and its raw copy. */
function record(
  over: {
    metric?: string;
    asset?: CadfItem["asset"];
    dimensions?: Record<string, string>;
    as_of: string;
    value_as_of?: string;
    /** A correction's revision: 2 or higher appends `:r<n>` to the id and replaces the previous one. */
    revision?: number;
  },
  outcome: ItemRecord["outcome"] = "added",
): ItemRecord {
  const base = item({
    as_of: over.as_of,
    release: { value_as_of: over.value_as_of ?? over.as_of },
  });
  const metric = over.metric ?? "example.com/a_count";
  const dims = over.dimensions ?? {};
  const id = (revision: number) =>
    `${metric} ${over.asset?.id ?? ""} ${JSON.stringify(dims)} ${over.as_of}${revision > 1 ? `:r${revision}` : ""}`;
  const it = {
    ...base,
    metric,
    ...(over.asset ? { asset: over.asset } : {}),
    dimensions: dims,
    item_id: id(over.revision ?? 1),
    ...(over.revision ? { replaces: id(over.revision - 1) } : {}),
  };
  return {
    key: it.item_id,
    raw: it,
    verification: { item: it, ok: outcome === "added" },
    archiveProblems: [],
    outcome,
  } as unknown as ItemRecord;
}

describe("buildSeries", () => {
  const url = item({}).evidence.methodology;
  const methodologies = new Map<string, MethodologyFetch>([
    [
      url,
      {
        ok: true,
        methodology: {
          metrics: [
            { key: "example.com/b_count", description: "Beta items: second." },
            { key: "example.com/a_count", description: "Alpha items: first." },
          ],
        },
      } as unknown as MethodologyFetch,
    ],
  ]);
  // The copies the store holds as effective, as `ConsumerSession.effectiveCopies` gives them.
  const ids = (records: ItemRecord[]) => new Set(records.map((r) => canonicalize(r.raw)));

  it("groups by metric and dimensions, in the methodology's order", () => {
    const records = [
      record({ as_of: "2026-12-02T00:00:00Z" }),
      record({ as_of: "2026-12-02T00:00:00Z", metric: "example.com/b_count" }),
      record({ as_of: "2026-12-02T00:00:00Z", dimensions: { class: "x" } }),
    ];
    const series = buildSeries(records, ids(records), methodologies);
    expect(series.map((s) => s.name)).toEqual([
      "Beta items",
      "Alpha items",
      "Alpha items (class=x)",
    ]);
    expect(series.map((s) => s.description)).toEqual(["Second.", "First.", "First."]);
  });

  it("gives one point per value_as_of, oldest first, the newest snapshot of a held value winning", () => {
    const records = [
      record({ as_of: "2026-12-04T00:00:00Z", value_as_of: "2026-12-02T00:00:00Z" }),
      record({ as_of: "2026-12-02T00:00:00Z" }),
      record({ as_of: "2026-12-03T00:00:00Z", value_as_of: "2026-12-02T00:00:00Z" }),
      record({ as_of: "2026-12-01T00:00:00Z" }),
    ];
    const [series] = buildSeries(records, ids(records), methodologies);
    expect(series?.points.map((p) => [p.item.release.value_as_of, p.item.as_of])).toEqual([
      ["2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"],
      ["2026-12-02T00:00:00Z", "2026-12-04T00:00:00Z"],
    ]);
  });

  it("keeps a value that cannot be used as a point marked not effective, never dropping it", () => {
    const ok = record({ as_of: "2026-12-02T00:00:00Z" });
    const failed = record({ as_of: "2026-12-03T00:00:00Z" });
    const conflict = record({ as_of: "2026-12-04T00:00:00Z" }, "conflict");
    const records = [ok, failed, conflict];
    // Only `ok` is effective: `failed` failed a check, `conflict` was served with other bytes.
    const [series] = buildSeries(records, ids([ok]), methodologies);
    expect(series?.points.map((p) => p.effective)).toEqual([true, false, false]);
  });

  it("charts a copy as usable only when that copy is the effective one, not just its id", () => {
    const genuine = record({ as_of: "2026-12-02T00:00:00Z" });
    const item = genuine.verification.item as CadfItem;
    const forged = {
      ...genuine,
      key: `${item.item_id}#2`,
      raw: { ...item, asset: { ...item.asset, id: "someone-else" } },
      verification: { item: { ...item, asset: { ...item.asset, id: "someone-else" } }, ok: false },
    } as unknown as ItemRecord;
    const series = buildSeries([genuine, forged], ids([genuine]), methodologies);
    const points = series.flatMap((s) => s.points);
    expect(points).toHaveLength(2);
    expect(points.filter((p) => p.effective).map((p) => p.item.asset.id)).toEqual([item.asset.id]);
  });

  it("shows a withdrawn value as withdrawn, with the hold of a later snapshot", () => {
    const at = "2027-01-01T00:00:00Z";
    const was = record({ as_of: at });
    const hold = record({ as_of: "2027-01-02T00:00:00Z", value_as_of: at });
    const next = record({ as_of: "2027-01-03T00:00:00Z" });
    const { value: _gone, ...rest } = structuredClone(was.verification.item) as CadfItem;
    const taken = {
      ...rest,
      item_id: `${rest.item_id}:r2`,
      withdrawn: true,
      replaces: rest.item_id,
      release: { ...rest.release, released_at: "2027-01-05T09:00:00Z" },
    };
    const withdrawal = {
      ...was,
      key: taken.item_id,
      raw: taken,
      verification: { item: taken, ok: true },
    } as unknown as ItemRecord;
    const [series] = buildSeries(
      [was, hold, next, withdrawal],
      ids([hold, next, withdrawal]),
      methodologies,
    );
    expect(series?.points.map((p) => [p.item.item_id, chartValue(p)])).toEqual([
      [taken.item_id, null],
      [next.verification.item?.item_id, Number(next.verification.item?.value)],
    ]);
    expect(formatValue(series?.points[0]?.item.value, "count")).toBe("Withdrawn");
  });

  it("dates a card by the value it shows when the newest one was withdrawn", () => {
    const shown = record({ as_of: "2027-01-01T00:00:00Z" });
    const was = record({ as_of: "2027-01-03T00:00:00Z" });
    const { value: _gone, ...rest } = structuredClone(was.verification.item) as CadfItem;
    const taken = { ...rest, item_id: `${rest.item_id}:r2`, withdrawn: true };
    const withdrawal = {
      ...was,
      key: taken.item_id,
      raw: taken,
      verification: { item: taken, ok: true },
    } as unknown as ItemRecord;
    const [series] = buildSeries([shown, withdrawal], ids([shown, withdrawal]), methodologies);
    const [alone] = buildSeries([shown], ids([shown]), methodologies);
    if (!series || !alone) throw new Error("no series");
    expect(latestValue(series)).toBe(shown.verification.item);
    const line = heldLine(series, "2027-01-03T00:00:00Z");
    expect(line).toBe(heldLine(alone, "2027-01-03T00:00:00Z"));
    expect(line).toMatch(/^As of /);
  });

  it("lets a usable value stand for its date over one that is not", () => {
    const usable = record({ as_of: "2026-12-02T00:00:00Z" });
    const failed = record({ as_of: "2026-12-03T00:00:00Z", value_as_of: "2026-12-02T00:00:00Z" });
    const [series] = buildSeries([usable, failed], ids([usable]), methodologies);
    expect(series?.points.map((p) => [p.item.as_of, p.effective])).toEqual([
      ["2026-12-02T00:00:00Z", true],
    ]);
  });

  it("takes a series' unit from a usable copy, not from an older failed one", () => {
    const failed = record({ as_of: "2026-12-02T00:00:00Z" });
    const usable = record({ as_of: "2026-12-03T00:00:00Z" });
    (failed.verification.item as { unit: string }).unit = "usd";
    const [series] = buildSeries([failed, usable], ids([usable]), methodologies);
    expect(series?.unit).toBe(usable.verification.item?.unit);
  });

  it("starts a new, named series when a metric's unit changes", () => {
    const before = record({ as_of: "2026-12-02T00:00:00Z" });
    const after = record({ as_of: "2026-12-03T00:00:00Z" });
    (after.verification.item as { unit: string }).unit = "shares";
    const failed = record({ as_of: "2026-12-04T00:00:00Z" });
    (failed.verification.item as { unit: string }).unit = "usd";
    const series = buildSeries([before, after, failed], ids([before, after]), methodologies);
    expect(series.map((s) => [s.unit, s.points.length])).toEqual(
      expect.arrayContaining([
        [before.verification.item?.unit, 1],
        // A failed copy's unit may be tampered with: it joins the latest usable series.
        ["shares", 2],
      ]),
    );
    expect(series).toHaveLength(2);
    expect(new Set(series.map((s) => s.name)).size).toBe(2);
    expect(new Set(series.map((s) => s.key)).size).toBe(2);
  });

  it("puts a failed copy of another unit in the series in use on its date", () => {
    const early = record({ as_of: "2026-12-02T00:00:00Z" });
    const late = record({ as_of: "2026-12-06T00:00:00Z" });
    (late.verification.item as { unit: string }).unit = "shares";
    // A newer snapshot of Dec 1 that failed, its unit tampered with.
    const failed = record({ as_of: "2026-12-07T00:00:00Z", value_as_of: "2026-12-02T00:00:00Z" });
    (failed.verification.item as { unit: string }).unit = "usd";
    const series = buildSeries([early, late, failed], ids([early, late]), methodologies);
    // It meets the usable Dec 1 value, which stands for the date.
    expect(
      series.map((s) => s.points.map((p) => [p.item.release.value_as_of, p.effective])),
    ).toEqual(
      expect.arrayContaining([[["2026-12-02T00:00:00Z", true]], [["2026-12-06T00:00:00Z", true]]]),
    );
    expect(series).toHaveLength(2);
  });

  it("retires a value only along links a verified copy signed", () => {
    // X failed on its own. A failed copy B claims to replace X; a usable C replaces B.
    const x = record({ as_of: "2026-12-03T00:00:00Z" });
    const b = record({ as_of: "2026-12-02T00:00:00Z" });
    const c = record({ as_of: "2026-12-02T00:00:00Z", revision: 2 });
    const bItem = b.verification.item as { replaces?: string };
    bItem.replaces = x.key;
    (b.verification as { ok: boolean }).ok = false;
    const [series] = buildSeries([x, b, c], ids([c]), methodologies);
    // X stays a failure on the chart; only B, which C replaced, is retired.
    expect(series?.points.map((p) => [p.item.item_id, p.effective])).toEqual([
      [c.key, true],
      [x.key, false],
    ]);
  });

  it("never starts a series for a tampered unit when nothing is usable", () => {
    const original = record({ as_of: "2026-12-02T00:00:00Z" });
    const copy = record({ as_of: "2026-12-02T00:00:00Z" }, "conflict");
    (copy.verification.item as { unit: string }).unit = "usd";
    const series = buildSeries([original, copy], new Set(), methodologies);
    expect(series.map((s) => [s.unit, s.points.length])).toEqual([
      [original.verification.item?.unit, 1],
    ]);
  });

  it("lets a correction stand for its snapshot when neither copy can be used, a usable one first", () => {
    const original = record({ as_of: "2026-12-02T00:00:00Z" });
    const correction = record({ as_of: "2026-12-02T00:00:00Z", revision: 2 }, "conflict");
    // The correction is in conflict, so neither it nor the original it replaced is effective.
    for (const records of [
      [original, correction],
      [correction, original],
    ]) {
      const [series] = buildSeries(records, new Set(), methodologies);
      expect(series?.points.map((p) => p.item.item_id)).toEqual([correction.key]);
    }
    const [series] = buildSeries([original, correction], ids([original]), methodologies);
    expect(series?.points.map((p) => [p.item.item_id, p.effective])).toEqual([
      [original.key, true],
    ]);
  });
});

describe("buildSeries corrections", () => {
  // The copies the store holds as effective, as `ConsumerSession.effectiveCopies` gives them.
  const ids = (records: ItemRecord[]) => new Set(records.map((r) => canonicalize(r.raw)));
  const methodologies = new Map<string, MethodologyFetch>();

  it("leaves out a value a usable correction replaced, even when the correction moved its date", () => {
    const original = record({ as_of: "2027-01-01T00:00:00Z" });
    // A held correction: same snapshot, released for the previous day.
    const correction = record({
      as_of: "2027-01-01T00:00:00Z",
      value_as_of: "2026-12-31T00:00:00Z",
      revision: 2,
    });
    const [series] = buildSeries([original, correction], ids([correction]), methodologies);
    expect(
      series?.points.map((p) => [p.item.release.value_as_of, p.item.item_id, p.effective]),
    ).toEqual([["2026-12-31T00:00:00Z", correction.key, true]]);
  });

  it("leaves out every earlier revision of a usable correction, whatever its date", () => {
    const at = "2027-01-01T00:00:00Z";
    const r1 = record({ as_of: at });
    const r2 = record({ as_of: at, value_as_of: "2026-12-31T00:00:00Z", revision: 2 });
    const r3 = record({ as_of: at, value_as_of: "2026-12-30T00:00:00Z", revision: 3 });
    const [series] = buildSeries([r1, r2, r3], ids([r3]), methodologies);
    expect(series?.points.map((p) => p.item.item_id)).toEqual([r3.key]);
  });

  it("lets the newest correction stand when a link between two usable ones is unusable, in any order", () => {
    const at = "2026-12-02T00:00:00Z";
    const [r1, r2, r3, r4] = [1, 2, 3, 4].map((n) =>
      record({ as_of: at, ...(n > 1 ? { revision: n } : {}) }),
    );
    // r3 failed a check, so the store keeps r2 usable alongside r4.
    for (const records of [
      [r1, r2, r3, r4],
      [r4, r3, r2, r1],
    ] as ItemRecord[][]) {
      const [series] = buildSeries(records, ids([r2, r4] as ItemRecord[]), methodologies);
      expect(series?.points.map((p) => p.item.item_id)).toEqual([r4?.key]);
    }
  });
});

/** A stored record of a flow item (SPEC 3.3) of one series, released or held on `date` for `[start, end)`. */
function flowRecord(
  date: string,
  start: string,
  end: string,
  value: string,
  revision = 1,
  // Released the day `end` names, as a daily release is; a correction is released later.
  releasedAt = `${end}T00:31:00Z`,
): ItemRecord {
  const base = structuredClone(example("item-flow.json")) as unknown as CadfItem;
  const id = `example-equity:equity-aggregate/shares_issued:all:${date}`;
  const it: CadfItem = {
    ...base,
    item_id: revision === 1 ? id : `${id}:r${revision}`,
    ...(revision > 1 ? { replaces: revision === 2 ? id : `${id}:r${revision - 1}` } : {}),
    as_of: new Date(Date.parse(date) + 86_400_000).toISOString().replace(".000Z", "Z"),
    period_start: `${start}T00:00:00Z`,
    period_end: `${end}T00:00:00Z`,
    value,
    // SPEC 3.3: a flow's value_as_of is its period's end.
    release: {
      ...base.release,
      value_as_of: `${end}T00:00:00Z`,
      released_at: releasedAt,
    },
  };
  return {
    key: it.item_id,
    raw: it,
    verification: { item: it, ok: true },
    archiveProblems: [],
    outcome: "added",
  } as unknown as ItemRecord;
}

describe("flows (SPEC 9.6)", () => {
  const ids = (records: ItemRecord[]) => new Set(records.map((r) => canonicalize(r.raw)));
  const methodologies = new Map<string, MethodologyFetch>();

  it("give one point per distinct period, the newest hold standing for its release", () => {
    const records = [
      flowRecord("2026-12-01", "2026-12-01", "2026-12-02", "3"),
      flowRecord("2026-12-04", "2026-12-02", "2026-12-05", "9"),
      flowRecord("2026-12-05", "2026-12-02", "2026-12-05", "9"),
      flowRecord("2026-12-06", "2026-12-02", "2026-12-05", "9"),
    ];
    const [series] = buildSeries(records, ids(records), methodologies);
    expect(series?.kind).toBe("flow");
    expect(series?.points.map((p) => [p.item.period_start, p.item.as_of, p.item.value])).toEqual([
      ["2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z", "3"],
      ["2026-12-02T00:00:00Z", "2026-12-07T00:00:00Z", "9"],
    ]);
    expect(
      buildSeries([record({ as_of: "2026-12-02T00:00:00Z" })], new Set(), methodologies)[0]?.kind,
    ).toBe("point");
  });

  it("say a flow is held, and that it is missing from the newest snapshot", () => {
    const records = [
      flowRecord("2026-12-04", "2026-12-02", "2026-12-05", "9"),
      flowRecord("2026-12-05", "2026-12-02", "2026-12-05", "9"),
      flowRecord("2026-12-06", "2026-12-02", "2026-12-05", "9"),
    ];
    const [series] = buildSeries(records, ids(records), methodologies);
    if (!series) throw new Error("no series");
    expect(heldLine(series, "2026-12-07T00:00:00Z")).toBe("Dec 2 – Dec 4, 2026 · held");
    expect(heldLine(series, "2026-12-09T00:00:00Z")).toBe(
      "Dec 2 – Dec 4, 2026 · held · as of Dec 6, 2026",
    );
    const released = buildSeries(records.slice(0, 1), ids(records), methodologies)[0];
    if (!released) throw new Error("no series");
    expect(heldLine(released, "2026-12-05T00:00:00Z")).toBe("Dec 2 – Dec 4, 2026");
  });

  it("hold a period a catch-up run released earlier, though the newest snapshot stands for it", () => {
    // One run on Dec 11 publishes the snapshot of Dec 9, with the release, and
    // the one of Dec 10, which repeats it.
    const late = "2026-12-11T00:31:10Z";
    const records = [
      flowRecord("2026-12-09", "2026-12-09", "2026-12-10", "5", 1, late),
      flowRecord("2026-12-10", "2026-12-09", "2026-12-10", "5", 1, late),
    ];
    const [series] = buildSeries(records, ids(records), methodologies);
    if (!series) throw new Error("no series");
    expect(series.points.map((p) => p.item.as_of)).toEqual(["2026-12-11T00:00:00Z"]);
    expect(series.snapshots.map((i) => i.as_of)).toEqual([
      "2026-12-10T00:00:00Z",
      "2026-12-11T00:00:00Z",
    ]);
    expect(heldLine(series, "2026-12-11T00:00:00Z")).toBe("Dec 9, 2026 · held");
  });

  it("take the latest revision over a hold published before the correction", () => {
    const records = [
      flowRecord("2026-12-01", "2026-12-01", "2026-12-02", "3"),
      flowRecord("2026-12-02", "2026-12-01", "2026-12-02", "3"),
      flowRecord("2026-12-01", "2026-12-01", "2026-12-02", "4", 2, "2026-12-02T12:00:00Z"),
    ];
    const usable = [records[1], records[2]] as ItemRecord[];
    const [series] = buildSeries(records, ids(usable), methodologies);
    expect(series?.points.map((p) => p.item.value)).toEqual(["4"]);
  });

  it("draw a multi-day period as one wide bar and a day no period covers as a gap", () => {
    const records = [
      flowRecord("2026-12-01", "2026-12-01", "2026-12-02", "3"),
      flowRecord("2026-12-05", "2026-12-02", "2026-12-05", "9"),
      flowRecord("2026-12-07", "2026-12-06", "2026-12-07", "1"),
    ];
    const [series] = buildSeries(records, ids(records), methodologies);
    const rows = flowBars(series?.points ?? [], formatPeriod);
    expect(rows.map((r) => [r.date, r.value, r.span, r.period])).toEqual([
      ["2026-12-01T00:00:00Z", 3, 1, "Dec 1, 2026"],
      ["2026-12-02T00:00:00Z", 9, 3, "Dec 2 – Dec 4, 2026"],
      ["2026-12-03T00:00:00Z", null, 3, "Dec 2 – Dec 4, 2026"],
      ["2026-12-04T00:00:00Z", null, 3, "Dec 2 – Dec 4, 2026"],
      ["2026-12-05T00:00:00Z", null, 1, null],
      ["2026-12-06T00:00:00Z", 1, 1, "Dec 6, 2026"],
    ]);
    // Every day of a period carries its exact value, so its tooltip shows it.
    expect(rows[3]?.exact).toBe("9");
    // The card's sparkline spans the same days: a plateau over the period, not a spike.
    expect(series ? sparklineValues(series) : []).toEqual([3, 9, 9, 9, null, 1]);
  });

  it("draw one bar per period when periods overlap, and no value for one that cannot be used", () => {
    const records = [
      flowRecord("2026-12-02", "2026-12-01", "2026-12-03", "5"),
      flowRecord("2026-12-03", "2026-12-02", "2026-12-04", "6"),
    ];
    const [series] = buildSeries(records, ids([records[0] as ItemRecord]), methodologies);
    const rows = flowBars(series?.points ?? [], formatPeriod);
    expect(rows.map((r) => [r.date, r.value, r.exact, r.span])).toEqual([
      ["2026-12-01T00:00:00Z/2026-12-03T00:00:00Z", 5, "5", 1],
      ["2026-12-02T00:00:00Z/2026-12-04T00:00:00Z", null, null, 1],
    ]);
  });

  it("draw hourly periods an hour wide", () => {
    const hour = (n: number, value: string) => {
      const record = flowRecord("2026-12-01", "2026-12-01", "2026-12-02", value);
      const item = record.verification.item as CadfItem;
      const at = (h: number) => `2026-12-01T${String(h).padStart(2, "0")}:00:00Z`;
      const it = {
        ...item,
        item_id: `${n}`,
        as_of: at(n + 1),
        period_start: at(n),
        period_end: at(n + 1),
      };
      return {
        ...record,
        key: `${n}`,
        raw: it,
        verification: { item: it, ok: true },
      } as unknown as ItemRecord;
    };
    const records = [hour(9, "3"), hour(10, "4"), hour(12, "5")];
    const [series] = buildSeries(records, ids(records), methodologies);
    const rows = flowBars(series?.points ?? [], formatPeriod);
    expect(rows.map((r) => [r.date, r.value, r.period])).toEqual([
      ["2026-12-01T09:00:00Z", 3, "Dec 1, 2026, 09:00 – 10:00 UTC"],
      ["2026-12-01T10:00:00Z", 4, "Dec 1, 2026, 10:00 – 11:00 UTC"],
      ["2026-12-01T11:00:00Z", null, null],
      ["2026-12-01T12:00:00Z", 5, "Dec 1, 2026, 12:00 – 13:00 UTC"],
    ]);
  });

  it("name an instant by the day that ended there, or its time", () => {
    expect(formatValueInstant("2027-01-01T00:00:00Z")).toBe("Dec 31, 2026");
    expect(formatValueInstant("2027-01-01T14:00:00Z")).toBe("Jan 1, 2027, 14:00 UTC");
    expect(formatValueTick("2027-01-01T00:00:00Z")).toBe("Dec 31");
    expect(formatValueTick("2027-01-01T14:00:00Z")).toBe("Jan 1, 14:00");
    expect(formatStartTick("2027-01-01T00:00:00Z")).toBe("Jan 1");
  });

  it("name a period by the days it covers", () => {
    expect(formatPeriod("2026-12-09T00:00:00Z", "2026-12-10T00:00:00Z")).toBe("Dec 9, 2026");
    expect(formatPeriod("2026-10-01T00:00:00Z", "2027-01-01T00:00:00Z")).toBe(
      "Oct 1 – Dec 31, 2026",
    );
    expect(formatPeriod("2026-12-30T00:00:00Z", "2027-01-02T00:00:00Z")).toBe(
      "Dec 30, 2026 – Jan 1, 2027",
    );
    const flow = flowRecord("2026-12-09", "2026-12-09", "2026-12-10", "1").verification.item;
    expect(flow && valueDate(flow)).toBe("Dec 9, 2026");
    expect(valueDate(item({}))).toBe("Dec 31, 2026");
  });
});

describe("zeroBasedDomain", () => {
  it("keeps zero on the axis on the side the values do not reach", () => {
    expect(zeroBasedDomain([45, 50])).toEqual([0, "auto"]);
    expect(zeroBasedDomain([0, 0])).toEqual([0, "auto"]);
    expect(zeroBasedDomain([])).toEqual([0, "auto"]);
    expect(zeroBasedDomain([-100, -99])).toEqual(["auto", 0]);
    expect(zeroBasedDomain([-1, 0])).toEqual(["auto", 0]);
    expect(zeroBasedDomain([-1, 1])).toEqual(["auto", "auto"]);
  });
});

describe("failureAdvice", () => {
  const step = (id: Step["id"], ...statuses: (number | null)[]): Step => ({
    id,
    title: "",
    status: "fail",
    summary: "",
    details: [],
    requests: statuses.map((status) => ({
      url: "https://feed.example.com",
      status,
      ms: 1,
      conditional: false,
      error: status === null ? "Failed to fetch" : null,
    })),
  });

  it("does not send a reader of the sample feed to a publisher", () => {
    expect(failureAdvice(step("discovery", null), "sample")).toContain("in this browser");
  });

  it("suggests CORS only when a custom publisher's discovery got no answer", () => {
    expect(failureAdvice(step("discovery", null), "custom")).toContain("CORS");
    expect(failureAdvice(step("discovery", null), "example")).toContain("did not answer");
    expect(failureAdvice(step("discovery", 500), "custom")).toContain("did not answer");
    expect(failureAdvice(step("discovery", 200), "custom")).toContain("does not pass the checks");
    expect(failureAdvice(step("discovery", 404), "custom")).toBe("Check the URL.");
    expect(failureAdvice(step("poll", 403), "custom")).toBe("The publisher refused a request.");
    expect(failureAdvice(step("poll", 200, null), "custom")).toContain("did not answer");
    expect(failureAdvice(step("discovery", 429), "custom")).toContain("did not answer");
    expect(failureAdvice(step("poll", 408), "example")).toContain("did not answer");
  });

  it("names a spec version mismatch", () => {
    const older = {
      ...step("discovery", 200),
      summary:
        "https://feed.example.com/.well-known/canton-asset-feed.json serves spec_version 0.2; this consumer reads 0.5 and the later versions of the same major",
    };
    expect(failureAdvice(older, "custom")).toBe(
      "The feed serves CADF spec version 0.2 and this page reads 0.5 and the later versions of the same major, so the publisher must upgrade first.",
    );
    const newer = {
      ...step("discovery", 200),
      summary:
        "https://feed.example.com/.well-known/canton-asset-feed.json serves spec_version 1.0; this consumer reads 0.5 and the later versions of the same major",
    };
    expect(failureAdvice(newer, "custom")).toBe(
      "The feed serves CADF spec version 1.0 and this page reads 0.5 and the later versions of the same major, so this page must upgrade first.",
    );
    const odd = {
      ...older,
      summary:
        "x serves spec_version draft; this consumer reads 0.5 and the later versions of the same major",
    };
    expect(failureAdvice(odd, "custom")).toBe(
      "The feed serves CADF spec version draft and this page reads 0.5 and the later versions of the same major.",
    );
    const page = { ...step("poll", 200), details: ["$.spec_version does not match ^0"] };
    expect(failureAdvice(page, "example")).toContain("this page cannot read");
  });
});

describe("buildSeries names", () => {
  it("names two metrics apart when their descriptions start alike", () => {
    const url = item({}).evidence.methodology;
    const alike = new Map<string, MethodologyFetch>([
      [
        url,
        {
          ok: true,
          methodology: {
            metrics: [
              { key: "example.com/a_count", description: "Extension metric: ants." },
              { key: "example.com/b_count", description: "Extension metric: bees." },
            ],
          },
        } as unknown as MethodologyFetch,
      ],
    ]);
    const records = [
      record({ as_of: "2026-12-02T00:00:00Z", metric: "example.com/a_count" }),
      record({ as_of: "2026-12-02T00:00:00Z", metric: "example.com/b_count" }),
    ];
    const ids = new Set(records.map((r) => (r.verification.item as CadfItem).item_id));
    expect(buildSeries(records, ids, alike).map((s) => s.name)).toEqual(["A", "B"]);
  });

  it("names the asset, and describes each series by its own entry, when a metric has several assets", () => {
    const gold = { id_scheme: "registry-scoped", id: "example:gold", symbol: "GLD" };
    const silver = { id_scheme: "registry-scoped", id: "example:silver", name: "Silver" };
    const metric = "example.com/traded";
    const entry = (asset: object, venue: string, description: string) => ({
      key: metric,
      asset,
      dimensions: { venue },
      description,
    });
    const methodologies = new Map<string, MethodologyFetch>([
      [
        item({}).evidence.methodology,
        {
          ok: true,
          methodology: {
            metrics: [
              entry(gold, "all", "Gold on every venue."),
              entry(gold, "a", "Gold on venue a."),
              entry(silver, "all", "Silver on every venue."),
            ],
          },
        } as unknown as MethodologyFetch,
      ],
    ]);
    const as_of = "2026-12-02T00:00:00Z";
    const records = [
      record({ as_of, metric, asset: gold, dimensions: { venue: "all" } }),
      record({ as_of, metric, asset: gold, dimensions: { venue: "a" } }),
      record({ as_of, metric, asset: silver, dimensions: { venue: "all" } }),
    ];
    const ids = new Set(records.map((r) => canonicalize(r.raw)));
    const series = buildSeries(records, ids, methodologies);
    expect(series.map((s) => [s.name, s.description])).toEqual([
      ["Traded (GLD, venue=a)", "Gold on venue a."],
      ["Traded (GLD, venue=all)", "Gold on every venue."],
      ["Traded (Silver, venue=all)", "Silver on every venue."],
    ]);
  });
});

describe("tabs", () => {
  it("names a tab only for a known tab hash", () => {
    expect(tabFromHash("#metrics")).toBe("metrics");
    expect(tabFromHash("#code")).toBe("code");
    expect(tabFromHash("#reports")).toBeNull();
    expect(tabFromHash("")).toBeNull();
  });
});

describe("canton wording", () => {
  it("qualifies a finished run so it never reads as an on-ledger check", () => {
    expect(runFinishedLine(1, "ok")).toBe(
      "Run 1 finished: ok (verified from the served data; not checked on Canton).",
    );
    expect(runFinishedLine(2, "warn")).toBe(
      "Run 2 finished: warn (some items did not pass or need attention; not checked on Canton).",
    );
    expect(runFinishedLine(2, "warn")).not.toContain("verified");
    expect(runFinishedLine(3, "fail")).toBe(
      "Run 3 finished: fail (the run stopped; see the failed step).",
    );
    expect(runFinishedLine(1, "pick-feed")).not.toContain("verified");
    expect(runFinishedLine(1, "ok", true)).toBe("Run 1 finished: the feed has no items yet.");
  });

  it("says a snapshot is checked through the head, and finds declarations by contract id", () => {
    expect(WHO_CAN_CHECK).toMatch(/^Through the feed's head/);
    const declaration = { contract_id: "00c1" };
    const byContract = declarationsOf(
      [{ archive: { snapshots: [{ declaration }] } }, { archive: null }].map(
        (a) => a as unknown as ArchiveVerification,
      ),
    );
    expect([...byContract.keys()]).toEqual(["00c1"]);
  });

  it("says the page does not check Canton and the anchor is as served", () => {
    expect(NO_CANTON_TEXT).toContain("the feed's head");
    expect(NO_CANTON_TEXT).toContain("on the ledger and still active");
    expect(NO_CANTON_TEXT).toContain("no Canton participant or Ledger JSON API");
    expect(ANCHOR_AS_SERVED).toContain("did not check them against the ledger");
    expect(LEDGER_CHECK_URL).toBe(
      "https://github.com/Fairmint/cadf/blob/main/spec/VERIFY.md#check-a-declaration-on-canton",
    );
  });
});
