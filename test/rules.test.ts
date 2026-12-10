import { describe, expect, it } from "vitest";
import type {
  Contribution,
  MethodologyMetric,
  PreviousRelease,
  ReleaseRule,
} from "../src/publisher/types.js";
import { decAbs, decAdd } from "../src/rules/decimal.js";
import {
  addDays,
  countContributors,
  dateOfCutoff,
  dayCutoff,
  daysBetween,
  decCmp,
  decideMetric,
  decisionReport,
  decMul,
  decRoundDown,
  decSub,
  decSum,
  holdoutThreshold,
  isDecimal,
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
  kind: "point",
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
  thresholdByValue: "100",
  previous: previous(ten(), usd(1000)),
  releasedAt: "2027-01-01T00:31:00Z",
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

describe("decimal arithmetic", () => {
  it.each([
    ["decAdd", decAdd("1.25", "-0.25"), "1"],
    ["decAdd", decAdd("-0.1", "-0.02"), "-0.12"],
    ["decAdd", decAdd("999999999999999999999", "1"), "1000000000000000000000"],
    ["decSub", decSub("1", "1.000"), "0"],
    ["decSub", decSub("-1.5", "0.5"), "-2"],
    ["decMul", decMul("-1.5", "2.0"), "-3"],
    ["decMul", decMul("0.1", "0.1"), "0.01"],
    ["decMul", decMul("-2", "-0.25"), "0.5"],
    ["decSum", decSum([]), "0"],
    ["decSum", decSum(["0.1", "0.2", "-0.3"]), "0"],
    ["decAbs", decAbs("-0.5"), "0.5"],
    ["decAbs", decAbs("7.10"), "7.1"],
    ["decRoundDown", decRoundDown("-1.5", "1"), "-2"],
    ["decRoundDown", decRoundDown("-2", "1"), "-2"],
    ["decRoundDown", decRoundDown("0.99", "0.25"), "0.75"],
    ["decRoundDown", decRoundDown("-0.01", "0.25"), "-0.25"],
    ["decRoundDown", decRoundDown("5", "0.5"), "5"],
  ])("%s gives %s", (_name, actual, expected) => {
    expect(actual).toBe(expected);
  });

  it("compares across scales and signs", () => {
    expect(decCmp("1.10", "1.1")).toBe(0);
    expect(decCmp("-0.01", "0")).toBe(-1);
    expect(decCmp("10", "9.999")).toBe(1);
    expect(decCmp("-10", "-9.999")).toBe(-1);
  });

  it("normalizes to one canonical form, with no negative zero", () => {
    expect(normalizeDecimal("-0.0")).toBe("0");
    expect(normalizeDecimal("-00")).toBe("0");
    expect(normalizeDecimal("007.50")).toBe("7.5");
    expect(isDecimal("0")).toBe(true);
    expect(isDecimal("-0.5")).toBe(true);
    expect(isDecimal("-0")).toBe(false);
    expect(isDecimal("1.50")).toBe(false);
    expect(isDecimal("01")).toBe(false);
    expect(isDecimal(1)).toBe(false);
  });

  it.each(["1.", "+1", "1e3", "", ".5", "1,5", " 1"])("refuses %j", (text) => {
    expect(() => normalizeDecimal(text)).toThrow(/not a decimal string/);
    expect(() => decAdd(text, "1")).toThrow(/not a decimal string/);
  });

  it("refuses a round_down step that is not positive", () => {
    expect(() => decRoundDown("10", "0")).toThrow(/must be positive/);
    expect(() => decRoundDown("10", "-1")).toThrow(/must be positive/);
  });

  it("matches scaled BigInt arithmetic on random values", () => {
    let seed = 0x2545f491;
    const next = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    const SCALE = 6;
    /** `units` scaled by 10^-scale, as a decimal string. */
    const text = (units: bigint, scale: number) => {
      const neg = units < 0n;
      const digits = (neg ? -units : units).toString().padStart(scale + 1, "0");
      const int = digits.slice(0, digits.length - scale);
      const frac = scale > 0 ? `.${digits.slice(digits.length - scale)}` : "";
      return normalizeDecimal(`${neg ? "-" : ""}${int}${frac}`);
    };
    const random = (): [string, bigint] => {
      const units = BigInt(next() % 2_000_000_000) - 1_000_000_000n;
      const scale = next() % (SCALE + 1);
      return [text(units, scale), units * 10n ** BigInt(SCALE - scale)];
    };
    const toText = (scaled: bigint) => text(scaled, SCALE);
    for (let i = 0; i < 2000; i++) {
      const [a, x] = random();
      const [b, y] = random();
      expect(decAdd(a, b)).toBe(toText(x + y));
      expect(decSub(a, b)).toBe(toText(x - y));
      expect(decCmp(a, b)).toBe(x < y ? -1 : x > y ? 1 : 0);
    }
  });
});

describe("UTC dates", () => {
  it.each([
    ["2026-03-30", "2026-03-31"],
    ["2026-03-31", "2026-06-30"],
    ["2026-06-30", "2026-09-30"],
    ["2026-09-30", "2026-12-31"],
    ["2026-12-31", "2027-03-31"],
    ["2026-01-01", "2026-03-31"],
  ])("the quarter_start release after %s is %s", (date, next) => {
    expect(nextReleaseDate("quarter_start", date)).toBe(next);
    expect(isQuarterEnd(next)).toBe(true);
  });

  it("refuses dates that are not YYYY-MM-DD calendar dates", () => {
    expect(() => addDays("2026-02-30", 1)).toThrow(/not a calendar date/);
    expect(() => addDays("2026-2-1", 1)).toThrow(/not a date/);
    expect(() => daysBetween("2026-13-01", "2026-01-01")).toThrow(/not a (calendar )?date/);
    expect(() => isQuarterEnd("2026-06-31")).toThrow(/not a calendar date/);
  });

  it("counts days in UTC across leap days and year ends", () => {
    expect(addDays("2028-03-01", -1)).toBe("2028-02-29");
    expect(daysBetween("2026-12-31", "2027-01-01")).toBe(1);
    expect(daysBetween("2028-01-01", "2029-01-01")).toBe(366);
    expect(addDays("2026-03-28", 2)).toBe("2026-03-30");
  });

  it("maps a cutoff to the day it closes", () => {
    expect(dayCutoff("2026-12-31").toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(dateOfCutoff("2027-01-01T00:00:00Z")).toBe("2026-12-31");
    // A cutoff inside a day closes that day.
    expect(dateOfCutoff("2027-01-01T12:00:00Z")).toBe("2027-01-01");
    expect(dateOfCutoff(new Date("2027-01-01T00:00:00.001Z"))).toBe("2027-01-01");
    expect(() => dateOfCutoff("garbage")).toThrow(/not a cutoff time/);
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
    expect(decideMetric(input(cs, { thresholdByValue: "600" })).decision.held_out).toBeUndefined();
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
    expect(p.releaseDate).toBe("2027-03-31");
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
