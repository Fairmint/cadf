import type { CadfItem, MethodologyFetch } from "@fairmint/cadf/consumer";
import { describe, expect, it } from "vitest";
import { example } from "../../test/consumer/publisher";
import {
  ANCHOR_AS_SERVED,
  LEDGER_CHECK_URL,
  NO_CANTON_TEXT,
  NO_CANTON_TITLE,
  runFinishedLine,
} from "../src/lib/canton";
import {
  compactValue,
  describeMetric,
  dimensionsLabel,
  formatDate,
  formatValue,
  heldLabel,
  heldState,
  lagDaysOf,
  shorten,
} from "../src/lib/format";
import { buildSeries, type Point } from "../src/lib/series";
import {
  baseUrlProblem,
  EXAMPLE_FEED,
  searchFor,
  sourceFromParam,
  sourceToParam,
} from "../src/lib/source";
import { tabFromHash } from "../src/lib/tabs";

function item(overrides: {
  as_of?: string;
  suppression?: string;
  release?: Partial<CadfItem["release"]>;
}): CadfItem {
  const base = structuredClone(example("item.json")) as unknown as CadfItem;
  return {
    ...base,
    as_of: overrides.as_of ?? "2026-12-31T23:59:59Z",
    privacy: { ...base.privacy, suppression: overrides.suppression ?? "daily" },
    release: {
      schedule: "daily",
      value_as_of: "2026-12-31",
      released_at: "2027-01-01T00:31:10Z",
      next_release_not_before: "2027-01-02",
      ...overrides.release,
    },
  };
}

describe("source", () => {
  it("defaults to the example feed and reads ?feed=", () => {
    const example = { kind: "example", baseUrl: EXAMPLE_FEED.baseUrl };
    expect(sourceFromParam(null)).toMatchObject(example);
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
    expect(sourceToParam({ kind: "example", baseUrl: EXAMPLE_FEED.baseUrl }, "")).toBeNull();
    expect(searchFor("?x=1", custom, "", "example-equity")).toBe(
      "?x=1&feed=https%3A%2F%2Ffeed.example.com&feed_id=example-equity",
    );
    expect(searchFor("?feed=x&feed_id=a", { kind: "example", baseUrl: "" }, "", null)).toBe("");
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
    expect(heldState(item({})).held).toBe(false);
    expect(lagDaysOf("daily; lag_days-2; never_decrease")).toBe(2);
    expect(
      heldState(item({ suppression: "daily; lag_days-2", release: { value_as_of: "2026-12-29" } }))
        .held,
    ).toBe(false);
    const held = heldState(
      item({
        suppression: "quarter_start; round_down-100",
        release: {
          schedule: "quarter_start",
          value_as_of: "2026-09-30",
          next_release_not_before: "2027-01-01",
        },
      }),
    );
    expect(held).toMatchObject({ held: true, nextRelease: "2027-01-01" });
    expect(held.reason).toContain("once a quarter");
    const frozen = heldState(
      item({
        suppression: "daily; freeze",
        release: { value_as_of: "2026-11-30", next_release_not_before: null },
      }),
    );
    expect(frozen.reason).toContain("Frozen");
    expect(frozen.nextRelease).toContain("frozen");
  });

  it("formats dates and chart axis values", () => {
    expect(formatDate("2026-12-03")).toBe("Dec 3, 2026");
    expect(formatDate("2026-12-31T23:59:59Z")).toBe("Dec 31, 2026");
    expect(formatDate("not a date")).toBe("not a date");
    expect(compactValue(1234, "count")).toBe("1.2K");
    expect(compactValue(3_400_000, "usd")).toBe("$3.4M");
  });

  it("names metrics from the methodology", () => {
    const methodology = {
      metrics: [
        { key: "example.com/cap_tables_count", description: "Cap tables: registers held." },
      ],
    } as unknown as Parameters<typeof describeMetric>[1];
    expect(describeMetric("example.com/cap_tables_count", methodology)).toEqual({
      name: "Cap tables",
      description: "Cap tables: registers held.",
    });
    expect(describeMetric("equity/holders_count", null).name).toBe("Holders");
    expect(describeMetric("example.com/companies_onboarded_count", null).name).toBe(
      "Companies onboarded",
    );
    expect(dimensionsLabel({ b: "2", a: "1" })).toBe("a=1,b=2");
    expect(dimensionsLabel({})).toBe("all");
    expect(shorten("abcdefghijklmnopqrstuvwxyz", 3)).toBe("abc…xyz");
  });
});

describe("heldState with values it cannot compute", () => {
  it("renders an unknown held state for an extreme lag instead of throwing", () => {
    const extreme = item({ suppression: "daily; lag_days-1000000000" });
    const state = heldState(extreme);
    expect(state.held).toBeNull();
    expect(heldLabel(extreme)).toBe("Held state unknown");
    expect(heldLabel(item({}))).toBeNull();
    expect(state.reason).toContain("cannot");
  });

  it("renders an unknown held state for an invalid as_of", () => {
    const state = heldState(item({ as_of: "2026-13-45T00:00:00Z" }));
    expect(state.held).toBeNull();
  });
});

describe("buildSeries", () => {
  const METHODOLOGY = "https://feed.example.com/methodology/m";
  /** The methodology every test point cites, with only the fields buildSeries reads. */
  const cited = (metrics: { key: string; description: string }[]) =>
    new Map<string, MethodologyFetch>([
      [METHODOLOGY, { ok: true, methodology: { metrics } } as unknown as MethodologyFetch],
    ]);
  const methodologies = cited([
    { key: "x/b_count", description: "Bees: how many." },
    { key: "x/a_count", description: "Ants: how many." },
  ]);

  function point(
    metric: string,
    date: string,
    value: string,
    extra: Partial<CadfItem> = {},
  ): Point {
    const base = item({ as_of: `${date}T23:59:59Z` });
    const it: CadfItem = {
      ...base,
      metric,
      value,
      evidence: { ...base.evidence, methodology: METHODOLOGY },
      item_id: `f:${metric}:${date}${extra.replaces ? ":r2" : ""}`,
      ...extra,
    };
    return { key: it.item_id, item: it } as unknown as Point;
  }

  it("groups by metric and dimensions, one point per date, oldest first, in methodology order", () => {
    const series = buildSeries(
      [
        point("x/a_count", "2026-12-02", "2"),
        point("x/a_count", "2026-12-01", "1"),
        point("x/b_count", "2026-12-01", "5"),
        point("x/b_count", "2026-12-01", "6", { dimensions: { class: "common" } }),
      ],
      methodologies,
    );
    expect(series.map((s) => s.name)).toEqual(["Bees", "Bees (class=common)", "Ants"]);
    expect(series[2]?.points.map((p) => p.item.value)).toEqual(["1", "2"]);
  });

  it("never mixes units in one series", () => {
    const series = buildSeries(
      [
        point("x/a_count", "2026-12-01", "1"),
        point("x/a_count", "2026-12-02", "2", { unit: "shares" }),
      ],
      methodologies,
    );
    expect(series.map((s) => s.name).sort()).toEqual(["Ants (count)", "Ants (shares)"]);
    expect(series.every((s) => s.points.every((p) => p.item.unit === s.unit))).toBe(true);
  });

  it("names two metrics apart when their descriptions start alike", () => {
    const alike = cited([
      { key: "x/a_count", description: "Extension metric: ants." },
      { key: "x/b_count", description: "Extension metric: bees." },
    ]);
    const series = buildSeries(
      [point("x/a_count", "2026-12-01", "1"), point("x/b_count", "2026-12-01", "2")],
      alike,
    );
    expect(series.map((s) => s.name)).toEqual(["A", "B"]);
  });

  it("keeps the correction for its date", () => {
    for (const order of [1, -1]) {
      const points = [
        point("x/a_count", "2026-12-01", "1"),
        point("x/a_count", "2026-12-01", "9", { replaces: "f:x/a_count:2026-12-01" }),
      ];
      if (order === -1) points.reverse();
      const [series] = buildSeries(points, methodologies);
      expect(series?.points.map((p) => p.item.value)).toEqual(["9"]);
    }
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
  });

  it("says the page does not check Canton and the anchor is as served", () => {
    expect(NO_CANTON_TITLE).toBe("This page does not check Canton");
    expect(NO_CANTON_TEXT).toContain("on the ledger and still active");
    expect(ANCHOR_AS_SERVED).toContain("did not check them against the ledger");
    expect(LEDGER_CHECK_URL).toBe(
      "https://github.com/Fairmint/cadf/blob/main/spec/VERIFY.md#check-a-declaration-on-canton",
    );
  });
});
