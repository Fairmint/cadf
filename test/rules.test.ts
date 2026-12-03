import { describe, expect, it } from "vitest";
import type {
  Contribution,
  MethodologyMetric,
  PreviousRelease,
  ReleaseRule,
} from "../src/publisher/types.js";
import {
  addDays,
  countContributors,
  decideMetric,
  decisionReport,
  decRoundDown,
  decSub,
  holdoutThreshold,
  isQuarterEnd,
  isReleaseDay,
  nextReleaseDate,
  nextReleaseNotBefore,
  normalizeDecimal,
  previewNextRelease,
  type RuleInput,
  seriesKey,
  suppressionString,
} from "../src/rules/index.js";

const M = 1_000_000;
const usd = (millions: number) => String(millions * M);

const totalRule = (over: Partial<ReleaseRule> = {}): ReleaseRule => ({
  schedule: "quarter_start",
  lag_days: "0",
  round_down: "100000000",
  never_decrease: true,
  large_change_holdout: {
    threshold_by: "test/registers_count",
    steps: [
      { at_least: "0", threshold: "90000000" },
      { at_least: "500", threshold: "130000000" },
      { at_least: "2000", threshold: "330000000" },
    ],
    exempt: ["public", "agreed"],
  },
  max_share: "0.3",
  min_contributors: null,
  freeze: false,
  ...over,
});

const metric = (rule: ReleaseRule, over: Partial<MethodologyMetric> = {}): MethodologyMetric => ({
  key: "test/total_usd",
  unit: "usd",
  profile: "equity/0.1",
  source_key: "fixture",
  source_params: {},
  description: "",
  dimensions: {},
  trust: "declared",
  aggregation: "publisher",
  tags: [],
  rule,
  ...over,
});

const ten = (): Contribution[] =>
  Array.from({ length: 10 }, (_, i) => ({
    contributor_id: `c${String(i).padStart(2, "0")}`,
    value: usd(100),
    disclosure: null,
  }));

const previous = (counted: Contribution[], published: string): PreviousRelease => ({
  metric_key: "test/total_usd",
  date: "2026-09-30",
  published_value: published,
  value_as_of: "2026-09-30",
  released_at: "2026-10-01T00:31:00Z",
  counted,
});

const input = (
  contributions: Contribution[] | undefined,
  over: Partial<RuleInput> = {},
): RuleInput => ({
  metric: metric(totalRule()),
  frozen: false,
  date: "2026-12-31",
  value: {
    metric_key: "test/total_usd",
    cutoff: "2027-01-01T00:00:00Z",
    value: contributions
      ? String(contributions.reduce((s, c) => s + Number(c.value), 0))
      : usd(1000),
    ...(contributions ? { contributions } : {}),
    input_hashes: [],
  },
  threshold_by_value: "100",
  previous: previous(ten(), usd(1000)),
  released_at: "2027-01-01T00:31:00Z",
  ...over,
});

const set = (
  cs: Contribution[],
  id: string,
  value: string,
  disclosure: Contribution["disclosure"] = null,
) => {
  const out = cs.filter((c) => c.contributor_id !== id);
  out.push({ contributor_id: id, value, disclosure });
  return out;
};

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

describe("dates and schedules", () => {
  it("knows quarter ends", () => {
    expect(["2026-03-31", "2026-06-30", "2026-09-30", "2026-12-31"].every(isQuarterEnd)).toBe(true);
    expect(["2026-03-30", "2026-04-01", "2026-12-30", "2027-01-01"].some(isQuarterEnd)).toBe(false);
    expect(isReleaseDay("daily", "2026-11-27")).toBe(true);
    expect(isReleaseDay("quarter_start", "2026-11-27")).toBe(false);
  });
  it("computes the next release and next_release_not_before as in SPEC.md 4.1", () => {
    expect(nextReleaseDate("quarter_start", "2026-12-31")).toBe("2027-03-31");
    expect(nextReleaseNotBefore("quarter_start", "2026-12-31")).toBe("2027-04-01");
    expect(nextReleaseNotBefore("quarter_start", "2027-01-15")).toBe("2027-04-01");
    expect(nextReleaseNotBefore("quarter_start", "2026-10-01")).toBe("2027-01-01");
    expect(nextReleaseNotBefore("daily", "2026-12-31")).toBe("2027-01-02");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
  });
});

describe("decimals", () => {
  it("rounds down to a step, exactly", () => {
    expect(decRoundDown("1999999999.99", "100000000")).toBe("1900000000");
    expect(decRoundDown("12999", "1000")).toBe("12000");
    expect(decRoundDown("-1", "1000")).toBe("-1000");
    expect(decSub("0.3", "0.1")).toBe("0.2");
    expect(normalizeDecimal("1.500")).toBe("1.5");
  });
});

describe("suppression strings", () => {
  it("lists configured parts in SPEC.md table order", () => {
    expect(suppressionString(totalRule(), false)).toBe(
      "quarter_start; round_down-100000000; never_decrease; large_change_holdout; max_share-0.3",
    );
    expect(
      suppressionString(
        {
          ...totalRule(),
          schedule: "daily",
          lag_days: "2",
          large_change_holdout: null,
          max_share: null,
          round_down: null,
          never_decrease: false,
          min_contributors: "3",
        },
        true,
      ),
    ).toBe("daily; lag_days-2; min_contributors-3; freeze");
  });
});

describe("holdout threshold comes from configuration", () => {
  const h = must(totalRule().large_change_holdout);
  it("selects the step by the threshold_by value", () => {
    expect(holdoutThreshold(h, "100")).toBe("90000000");
    expect(holdoutThreshold(h, "500")).toBe("130000000");
    expect(holdoutThreshold(h, "2500")).toBe("330000000");
  });
  it("uses the strictest step when the selecting value is unknown", () => {
    expect(holdoutThreshold(h, null)).toBe("90000000");
  });
});

describe("total value algorithm", () => {
  it("a typical round changes nothing visible", () => {
    const r = decideMetric(input(set(ten(), "c03", usd(140))));
    expect(r.decision.action).toBe("release");
    expect(r.decision.held_out).toBeUndefined();
    expect(r.decision.true_value).toBe(usd(1040));
    expect(r.decision.published_value).toBe(usd(1000));
    expect(r.decision.outcomes).toContain("unchanged");
    expect(r.release?.value_as_of).toBe("2026-12-31");
    expect(r.release?.released_at).toBe("2027-01-01T00:31:00Z");
  });

  it("holds out a $250M arrival", () => {
    const r = decideMetric(
      input([...ten(), { contributor_id: "new", value: usd(250), disclosure: null }]),
    );
    expect(r.decision.held_out).toEqual([{ contributor_id: "new", rule: "large_change_holdout" }]);
    expect(r.decision.published_value).toBe(usd(1000));
    expect(r.decision.counted?.find((c) => c.contributor_id === "new")?.value).toBe("0");
    expect(r.decision.outcomes).toEqual(
      expect.arrayContaining(["released", "held_out", "unchanged"]),
    );
  });

  it("counts a public or agreed contributor", () => {
    for (const d of ["public", "agreed"] as const) {
      const r = decideMetric(
        input([...ten(), { contributor_id: "new", value: usd(250), disclosure: d }]),
      );
      expect(r.decision.held_out).toBeUndefined();
      expect(r.decision.published_value).toBe(usd(1200));
    }
  });

  it("grows the threshold with the threshold_by metric", () => {
    const cs = set(ten(), "c01", usd(220));
    expect(decideMetric(input(cs)).decision.held_out).toHaveLength(1);
    expect(
      decideMetric(input(cs, { threshold_by_value: "600" })).decision.held_out,
    ).toBeUndefined();
  });

  it("holds a decrease under never_decrease", () => {
    const r = decideMetric(input(set(ten(), "c05", usd(20))));
    expect(r.decision.true_value).toBe(usd(920));
    expect(r.decision.published_value).toBe(usd(1000));
    expect(r.decision.outcomes).toContain("decrease_held");
    expect(r.decision.counted?.find((c) => c.contributor_id === "c05")?.value).toBe(usd(20));
  });

  it("holds out a contributor above max_share", () => {
    const three = ten().slice(0, 3);
    const r = decideMetric(
      input(set(three, "c00", usd(180)), { previous: previous(three, usd(300)) }),
    );
    expect(r.decision.held_out).toEqual([{ contributor_id: "c00", rule: "max_share" }]);
    expect(r.decision.published_value).toBe(usd(300));
  });

  it("values a contributor that left the scope at 0", () => {
    const r = countContributors(totalRule({ never_decrease: false }), ten().slice(1), ten(), "100");
    expect(r.total).toBe(usd(900));
    expect(r.counted.some((c) => c.contributor_id === "c00")).toBe(false);
  });

  it("min_contributors keeps the number until enough contributors changed", () => {
    const rule = totalRule({ min_contributors: "2", round_down: null });
    const one = decideMetric(input(set(ten(), "c01", usd(150)), { metric: metric(rule) }));
    expect(one.decision.action).toBe("release");
    expect(one.decision.published_value).toBe(usd(1000));
    expect(one.decision.outcomes).toContain("min_contributors_not_met");
    expect(one.release?.value_as_of).toBe("2026-12-31");
    const two = decideMetric(
      input(set(set(ten(), "c01", usd(150)), "c02", usd(150)), { metric: metric(rule) }),
    );
    expect(two.decision.published_value).toBe(usd(1100));
  });

  it("fails closed when the rule needs contributors the source did not give", () => {
    const r = decideMetric(input(undefined));
    expect(r.decision.action).toBe("hold");
    expect(r.decision.outcomes).toContain("rule_input_missing");
    expect(r.decision.published_value).toBe(usd(1000));
  });
});

describe("held values and absence", () => {
  it("repeats value, value_as_of and released_at on a day the schedule does not allow", () => {
    const r = decideMetric(input(set(ten(), "c01", usd(150)), { date: "2027-01-15" }));
    expect(r.decision.action).toBe("hold");
    expect(r.decision.published_value).toBe(usd(1000));
    expect(r.release).toEqual({
      schedule: "quarter_start",
      value_as_of: "2026-09-30",
      released_at: "2026-10-01T00:31:00Z",
      next_release_not_before: "2027-04-01",
    });
  });
  it("holds a frozen metric with next_release_not_before null", () => {
    const r = decideMetric(input(ten(), { frozen: true }));
    expect(r.decision.outcomes).toEqual(["frozen"]);
    expect(r.release?.next_release_not_before).toBeNull();
    expect(r.suppression.endsWith("; freeze")).toBe(true);
  });
  it("is absent until its first release", () => {
    const r = decideMetric(input(ten(), { previous: null, date: "2026-12-30" }));
    expect(r.release).toBeNull();
    expect(r.decision.published_value).toBeNull();
    expect(r.decision.outcomes).toContain("absent");
  });
  it("applies lag_days to value_as_of", () => {
    const m = metric({
      ...totalRule(),
      schedule: "daily",
      lag_days: "2",
      large_change_holdout: null,
      max_share: null,
      round_down: null,
    });
    const r = decideMetric(input(undefined, { metric: m, previous: null, date: "2026-11-27" }));
    expect(r.release?.value_as_of).toBe("2026-11-25");
    expect(r.release?.next_release_not_before).toBe("2026-11-29");
  });
});

describe("preview and report", () => {
  it("previews what the next quarter start would release", () => {
    const p = previewNextRelease(
      input([...ten(), { contributor_id: "new", value: usd(250), disclosure: null }], {
        date: "2027-03-20",
      }),
    );
    expect(p.release_date).toBe("2027-03-31");
    expect(p.decision.action).toBe("release");
    expect(p.decision.held_out?.[0]?.contributor_id).toBe("new");
  });
  it("summarises decisions without naming contributors", () => {
    const r = decideMetric(
      input([...ten(), { contributor_id: "secret-co", value: usd(250), disclosure: null }]),
    );
    const report = decisionReport({ feed_id: "f", date: "2026-12-31", revision: 1 }, [r.decision]);
    expect(report.restricted).toBe(true);
    expect(report.summary.join("\n")).not.toContain("secret-co");
    expect(report.summary[0]).toContain("1 held out");
  });
  it("series keys include sorted dimensions", () => {
    expect(seriesKey({ key: "a/b", dimensions: {} })).toBe("a/b");
    expect(seriesKey({ key: "a/b", dimensions: { z: "1", a: "2" } })).toBe("a/b:a=2,z=1");
  });
});
